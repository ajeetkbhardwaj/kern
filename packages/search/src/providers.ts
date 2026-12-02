import { decodeHtmlEntities } from "./ranking.js";
import type { ParsedDomainRule } from "./domains.js";
import type {
  ConcreteSearchProvider,
  RawSearchResult,
  SearchDepth,
  SearchProviderConfig,
  SearchRecency,
} from "./types.js";

export interface ProviderSearchInput {
  queries: string[];
  maxResults: number;
  recency?: SearchRecency;
  searchDepth: SearchDepth;
  allowed: ParsedDomainRule[];
  blocked: ParsedDomainRule[];
  signal: AbortSignal;
  fetchImpl: typeof fetch;
  config: SearchProviderConfig;
}

function recencyStartIso(recency: SearchRecency): string {
  const days = recency === "day" ? 1 : recency === "week" ? 7 : recency === "month" ? 30 : 365;
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function buildDomainQuerySuffix(allowed: ParsedDomainRule[], blocked: ParsedDomainRule[]): string {
  const parts: string[] = [];
  if (allowed.length > 0 && allowed.length <= 5) {
    const terms = allowed.map((r) => `site:${r.host}${r.pathPrefix}`);
    parts.push(terms.length === 1 ? terms[0]! : `(${terms.join(" OR ")})`);
  }
  if (blocked.length > 0 && blocked.length <= 8) {
    for (const r of blocked) {
      parts.push(`-site:${r.host}${r.pathPrefix}`);
    }
  }
  return parts.join(" ");
}

function withDomainOperators(query: string, allowed: ParsedDomainRule[], blocked: ParsedDomainRule[]): string {
  const suffix = buildDomainQuerySuffix(allowed, blocked);
  return suffix ? `${query} ${suffix}` : query;
}

async function readErrorSummary(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.trim().slice(0, 240);
  } catch {
    return res.statusText || "request failed";
  }
}

export async function searchWithExa(input: ProviderSearchInput): Promise<RawSearchResult[]> {
  const apiKey = input.config.exaApiKey?.trim() || process.env["EXA_API_KEY"]?.trim();
  if (!apiKey) {
    throw new Error("EXA_API_KEY is not configured");
  }
  const perQueryMax = Math.max(2, Math.min(20, input.maxResults));
  const includeDomains = input.allowed.map((r) => `${r.host}${r.pathPrefix}`);
  const excludeDomains = input.blocked.map((r) => `${r.host}${r.pathPrefix}`);

  const batches = await Promise.all(
    input.queries.map(async (q) => {
      const body: Record<string, unknown> = {
        query: q,
        numResults: perQueryMax,
        type: "auto",
        contents:
          input.searchDepth === "advanced"
            ? { text: { maxCharacters: 2000 }, highlights: { numSentences: 3 } }
            : { highlights: { numSentences: 3 } },
      };
      if (includeDomains.length > 0) body["includeDomains"] = includeDomains;
      if (excludeDomains.length > 0) body["excludeDomains"] = excludeDomains;
      if (input.recency) body["startPublishedDate"] = recencyStartIso(input.recency);

      const res = await input.fetchImpl("https://api.exa.ai/search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
        },
        body: JSON.stringify(body),
        signal: input.signal,
      });
      if (!res.ok) {
        throw new Error(`Exa search failed (HTTP ${res.status}): ${await readErrorSummary(res)}`);
      }
      const data = (await res.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          publishedDate?: string;
          highlights?: string[];
          text?: string;
          score?: number;
        }>;
      };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
        .map((r, idx): RawSearchResult => ({
          title: (r.title ?? r.url ?? "").trim(),
          url: r.url!.trim(),
          snippet: (r.highlights?.join(" ... ") || r.text || "").slice(0, 800),
          ...(typeof r.text === "string" && r.text.trim() ? { content: r.text.slice(0, 2500) } : {}),
          ...(typeof r.publishedDate === "string" && r.publishedDate ? { publishedDate: r.publishedDate } : {}),
          provider: "exa",
          providerRank: idx,
          ...(typeof r.score === "number" ? { providerScore: r.score } : {}),
        }));
    }),
  );

  return batches.flat();
}

export async function searchWithPerplexity(input: ProviderSearchInput): Promise<RawSearchResult[]> {
  const apiKey = input.config.perplexityApiKey?.trim() || process.env["PERPLEXITY_API_KEY"]?.trim();
  if (!apiKey) {
    throw new Error("PERPLEXITY_API_KEY is not configured");
  }
  const domainFilter =
    input.allowed.length > 0
      ? input.allowed.slice(0, 20).map((r) => r.host)
      : input.blocked.length > 0
        ? input.blocked.slice(0, 20).map((r) => `-${r.host}`)
        : undefined;

  const body: Record<string, unknown> = {
    query: input.queries.length > 1 ? input.queries.slice(0, 5) : input.queries[0]!,
    max_results: Math.max(1, Math.min(20, input.maxResults)),
    ...(input.recency ? { search_recency_filter: input.recency } : {}),
    ...(domainFilter ? { search_domain_filter: domainFilter } : {}),
    ...(input.searchDepth === "advanced" ? { max_tokens_per_page: 2048 } : {}),
  };

  const res = await input.fetchImpl("https://api.perplexity.ai/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: input.signal,
  });
  if (!res.ok) {
    throw new Error(`Perplexity search failed (HTTP ${res.status}): ${await readErrorSummary(res)}`);
  }
  const data = (await res.json()) as {
    results?: Array<{
      title?: string;
      url?: string;
      snippet?: string;
      date?: string;
      last_updated?: string;
    }>;
  };
  return (data.results ?? [])
    .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
    .map((r, idx): RawSearchResult => ({
      title: (r.title ?? r.url ?? "").trim(),
      url: r.url!.trim(),
      snippet: (r.snippet ?? "").trim(),
      ...(typeof (r.date ?? r.last_updated) === "string" ? { publishedDate: r.date ?? r.last_updated } : {}),
      provider: "perplexity",
      providerRank: idx,
    }));
}

export async function searchWithTavily(input: ProviderSearchInput): Promise<RawSearchResult[]> {
  const apiKey = input.config.tavilyApiKey?.trim() || process.env["TAVILY_API_KEY"]?.trim();
  if (!apiKey) {
    throw new Error("TAVILY_API_KEY is not configured");
  }
  const timeRangeMap: Record<SearchRecency, string> = {
    day: "day",
    week: "week",
    month: "month",
    year: "year",
  };
  const batches = await Promise.all(
    input.queries.map(async (q) => {
      const body: Record<string, unknown> = {
        api_key: apiKey,
        query: q,
        max_results: Math.max(1, Math.min(20, input.maxResults)),
        search_depth: input.searchDepth,
        include_raw_content: input.searchDepth === "advanced",
        ...(input.allowed.length > 0 ? { include_domains: input.allowed.map((r) => r.host) } : {}),
        ...(input.blocked.length > 0 ? { exclude_domains: input.blocked.map((r) => r.host) } : {}),
        ...(input.recency ? { time_range: timeRangeMap[input.recency] } : {}),
      };
      const res = await input.fetchImpl("https://api.tavily.com/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: input.signal,
      });
      if (!res.ok) {
        throw new Error(`Tavily search failed (HTTP ${res.status}): ${await readErrorSummary(res)}`);
      }
      const data = (await res.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          content?: string;
          raw_content?: string;
          score?: number;
          published_date?: string;
        }>;
      };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
        .map((r, idx): RawSearchResult => ({
          title: (r.title ?? r.url ?? "").trim(),
          url: r.url!.trim(),
          snippet: (r.content ?? "").slice(0, 800),
          ...(typeof r.raw_content === "string" && r.raw_content.trim()
            ? { content: r.raw_content.slice(0, 2500) }
            : {}),
          ...(typeof r.published_date === "string" && r.published_date ? { publishedDate: r.published_date } : {}),
          provider: "tavily",
          providerRank: idx,
          ...(typeof r.score === "number" ? { providerScore: r.score } : {}),
        }));
    }),
  );
  return batches.flat();
}

export async function searchWithBrave(input: ProviderSearchInput): Promise<RawSearchResult[]> {
  const apiKey =
    input.config.braveApiKey?.trim() ||
    process.env["BRAVE_API_KEY"]?.trim() ||
    process.env["BRAVE_SEARCH_API_KEY"]?.trim();
  if (!apiKey) {
    throw new Error("BRAVE_API_KEY is not configured");
  }
  const freshnessMap: Record<SearchRecency, string> = {
    day: "pd",
    week: "pw",
    month: "pm",
    year: "py",
  };
  const batches = await Promise.all(
    input.queries.map(async (q) => {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", withDomainOperators(q, input.allowed, input.blocked));
      url.searchParams.set("count", String(Math.max(1, Math.min(20, input.maxResults))));
      if (input.recency) url.searchParams.set("freshness", freshnessMap[input.recency]);

      const res = await input.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          accept: "application/json",
          "x-subscription-token": apiKey,
        },
        signal: input.signal,
      });
      if (!res.ok) {
        throw new Error(`Brave search failed (HTTP ${res.status}): ${await readErrorSummary(res)}`);
      }
      const data = (await res.json()) as {
        web?: {
          results?: Array<{
            title?: string;
            url?: string;
            description?: string;
            page_age?: string;
          }>;
        };
      };
      return (data.web?.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
        .map((r, idx): RawSearchResult => ({
          title: (r.title ?? r.url ?? "").trim(),
          url: r.url!.trim(),
          snippet: (r.description ?? "").trim(),
          ...(typeof r.page_age === "string" && r.page_age ? { publishedDate: r.page_age } : {}),
          provider: "brave",
          providerRank: idx,
        }));
    }),
  );
  return batches.flat();
}

export async function searchWithSearxng(input: ProviderSearchInput): Promise<RawSearchResult[]> {
  const baseUrl = (
    input.config.searxngUrl?.trim() ||
    process.env["KERN_SEARXNG_URL"]?.trim() ||
    process.env["SEARXNG_URL"]?.trim() ||
    ""
  ).replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("SEARXNG_URL (or KERN_SEARXNG_URL) is not configured");
  }
  const batches = await Promise.all(
    input.queries.map(async (q) => {
      const url = new URL(`${baseUrl}/search`);
      url.searchParams.set("format", "json");
      url.searchParams.set("q", withDomainOperators(q, input.allowed, input.blocked));
      if (input.recency) url.searchParams.set("time_range", input.recency);

      const res = await input.fetchImpl(url.toString(), {
        method: "GET",
        headers: { accept: "application/json" },
        signal: input.signal,
      });
      if (!res.ok) {
        throw new Error(`SearXNG search failed (HTTP ${res.status}): ${await readErrorSummary(res)}`);
      }
      const data = (await res.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          content?: string;
          publishedDate?: string;
          score?: number;
        }>;
      };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
        .map((r, idx): RawSearchResult => ({
          title: (r.title ?? r.url ?? "").trim(),
          url: r.url!.trim(),
          snippet: (r.content ?? "").trim(),
          ...(typeof r.publishedDate === "string" && r.publishedDate ? { publishedDate: r.publishedDate } : {}),
          provider: "searxng",
          providerRank: idx,
          ...(typeof r.score === "number" ? { providerScore: Math.min(1, r.score) } : {}),
        }));
    }),
  );
  return batches.flat();
}

function unwrapDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  const full = decoded.startsWith("//") ? `https:${decoded}` : decoded.startsWith("/") ? `https://duckduckgo.com${decoded}` : decoded;
  try {
    const parsed = new URL(full);
    const uddg = parsed.searchParams.get("uddg");
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    if (/^https?:\/\//i.test(full) && !parsed.hostname.endsWith("duckduckgo.com")) {
      return full;
    }
  } catch {
    // ignore invalid URL
  }
  return /^https?:\/\//i.test(decoded) ? decoded : "";
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export function parseDuckDuckGoHtml(html: string): RawSearchResult[] {
  const out: RawSearchResult[] = [];
  const anchorRe = /<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const matches: Array<{ url: string; title: string; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const url = unwrapDuckDuckGoHref(m[1] ?? "");
    const title = stripTags(m[2] ?? "");
    if (!url || !title) continue;
    matches.push({ url, title, index: m.index });
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const endIdx = i + 1 < matches.length ? matches[i + 1]!.index : Math.min(html.length, cur.index + 2500);
    const windowSlice = html.slice(cur.index, endIdx);
    const snippetMatch = windowSlice.match(/<(?:a|div|span)[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const snippet = snippetMatch ? stripTags(snippetMatch[1] ?? "") : "";
    out.push({
      title: cur.title,
      url: cur.url,
      snippet,
      provider: "duckduckgo",
      providerRank: i,
    });
  }
  return out;
}

export async function searchWithDuckDuckGo(input: ProviderSearchInput): Promise<RawSearchResult[]> {
  const dfMap: Record<SearchRecency, string> = {
    day: "d",
    week: "w",
    month: "m",
    year: "y",
  };
  const batches = await Promise.all(
    input.queries.map(async (q) => {
      const effectiveQuery = withDomainOperators(q, input.allowed, input.blocked);
      const url = new URL("https://html.duckduckgo.com/html/");
      url.searchParams.set("q", effectiveQuery);
      if (input.recency) url.searchParams.set("df", dfMap[input.recency]);

      const res = await input.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          "user-agent": "abhikarta-coding-agent/1.0",
          accept: "text/html,application/xhtml+xml,application/json;q=0.8",
        },
        signal: input.signal,
      });
      if (!res.ok) {
        throw new Error(`DuckDuckGo search failed (HTTP ${res.status}): ${await readErrorSummary(res)}`);
      }
      const body = await res.text();
      const htmlParsed = parseDuckDuckGoHtml(body);
      if (htmlParsed.length > 0) return htmlParsed;

      // Secondary Instant Answer API fallback when DDG HTML serves zero cards
      const iaUrl = new URL("https://api.duckduckgo.com/");
      iaUrl.searchParams.set("q", effectiveQuery);
      iaUrl.searchParams.set("format", "json");
      iaUrl.searchParams.set("no_html", "1");
      iaUrl.searchParams.set("skip_disambig", "1");
      const iaRes = await input.fetchImpl(iaUrl.toString(), {
        method: "GET",
        headers: { accept: "application/json", "user-agent": "abhikarta-coding-agent/1.0" },
        signal: input.signal,
      });
      if (!iaRes.ok) return [];
      const ia = (await iaRes.json()) as {
        Heading?: string;
        AbstractURL?: string;
        AbstractText?: string;
        RelatedTopics?: Array<{ FirstURL?: string; Text?: string; Topics?: Array<{ FirstURL?: string; Text?: string }> }>;
      };
      const items: RawSearchResult[] = [];
      if (ia.AbstractURL && ia.AbstractText) {
        items.push({
          title: ia.Heading || ia.AbstractURL,
          url: ia.AbstractURL,
          snippet: ia.AbstractText,
          provider: "duckduckgo",
          providerRank: 0,
        });
      }
      for (const topic of ia.RelatedTopics ?? []) {
        const sub = topic.Topics ? topic.Topics : [topic];
        for (const t of sub) {
          if (t.FirstURL && t.Text) {
            items.push({
              title: t.Text.split(" - ")[0]?.trim() || t.FirstURL,
              url: t.FirstURL,
              snippet: t.Text,
              provider: "duckduckgo",
              providerRank: items.length,
            });
          }
        }
      }
      return items;
    }),
  );
  return batches.flat();
}

export async function runSearchProvider(
  provider: ConcreteSearchProvider,
  input: ProviderSearchInput,
): Promise<RawSearchResult[]> {
  switch (provider) {
    case "exa":
      return searchWithExa(input);
    case "perplexity":
      return searchWithPerplexity(input);
    case "tavily":
      return searchWithTavily(input);
    case "brave":
      return searchWithBrave(input);
    case "searxng":
      return searchWithSearxng(input);
    case "duckduckgo":
      return searchWithDuckDuckGo(input);
  }
}
