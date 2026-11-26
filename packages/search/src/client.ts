import { nullLogger } from "@kern/protocol";
import { SearchCache, fetchReadablePage } from "./cache.js";
import { isUrlAllowed, validateDomainLists } from "./domains.js";
import { runSearchProvider } from "./providers.js";
import { deduplicateAndRankResults } from "./ranking.js";
import type {
  ConcreteSearchProvider,
  RawSearchResult,
  SearchProviderConfig,
  SearchProviderName,
  SearchQueryOptions,
  SearchResponse,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;

function resolveProviderChain(
  requested: SearchProviderName | undefined,
  config: SearchProviderConfig,
): ConcreteSearchProvider[] {
  const configured = requested ?? config.provider ?? (process.env["KERN_SEARCH_PROVIDER"] as SearchProviderName | undefined) ?? "auto";
  const allowFallback = config.fallbackToDuckDuckGo ?? true;

  if (configured !== "auto") {
    return allowFallback && configured !== "duckduckgo" ? [configured, "duckduckgo"] : [configured];
  }

  const chain: ConcreteSearchProvider[] = [];
  if (config.searxngUrl || process.env["KERN_SEARXNG_URL"] || process.env["SEARXNG_URL"]) {
    chain.push("searxng");
  }
  if (config.perplexityApiKey || process.env["PERPLEXITY_API_KEY"]) {
    chain.push("perplexity");
  }
  if (config.exaApiKey || process.env["EXA_API_KEY"]) {
    chain.push("exa");
  }
  if (config.tavilyApiKey || process.env["TAVILY_API_KEY"]) {
    chain.push("tavily");
  }
  if (config.braveApiKey || process.env["BRAVE_API_KEY"] || process.env["BRAVE_SEARCH_API_KEY"]) {
    chain.push("brave");
  }
  chain.push("duckduckgo");
  return [...new Set(chain)];
}

export class SearchClient {
  private readonly config: SearchProviderConfig;
  private readonly cache: SearchCache;

  constructor(config: SearchProviderConfig = {}) {
    this.config = config;
    this.cache = new SearchCache({
      ttlMs: config.cacheTtlMs,
      maxEntries: config.maxCacheEntries,
    });
  }

  clearCache(): void {
    this.cache.clear();
  }

  async search(options: SearchQueryOptions): Promise<SearchResponse> {
    const logger = this.config.logger ?? nullLogger;
    const primaryQuery = options.query?.trim() ?? "";
    const extraQueries = (options.queries ?? []).map((q) => q.trim()).filter(Boolean);
    const queries = [...new Set([primaryQuery, ...extraQueries].filter(Boolean))].slice(0, 5);
    if (queries.length === 0) {
      throw new Error("Search query must be non-empty");
    }

    const allowedInput = options.allowedDomains ?? this.config.defaultAllowedDomains;
    const blockedInput = options.blockedDomains ?? this.config.defaultBlockedDomains;
    const { allowed, blocked } = validateDomainLists(allowedInput, blockedInput);

    const maxResults = Math.max(1, Math.min(20, options.maxResults ?? 8));
    const searchDepth = options.searchDepth ?? "basic";
    const fetchTopContent = Math.max(
      0,
      Math.min(3, options.fetchTopContent ?? (searchDepth === "advanced" ? 2 : 0)),
    );
    const chain = resolveProviderChain(options.provider, this.config);

    const cacheKey = JSON.stringify({
      queries,
      provider: options.provider ?? this.config.provider ?? "auto",
      maxResults,
      recency: options.recency ?? null,
      searchDepth,
      fetchTopContent,
      allowed: allowed.map((r) => `${r.host}${r.pathPrefix}`),
      blocked: blocked.map((r) => `${r.host}${r.pathPrefix}`),
    });

    if (!options.bypassCache) {
      const hit = this.cache.getSearch(cacheKey);
      if (hit) return hit;
    }

    const timeoutMs = Math.max(2_000, Math.min(45_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (options.signal?.aborted) {
      throw new Error("Search aborted");
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const fetchImpl = options.fetchImpl ?? this.config.fetchImpl ?? fetch;
    const warnings: string[] = [];
    const attemptedProviders: ConcreteSearchProvider[] = [];
    let winningProvider: ConcreteSearchProvider = chain[0] ?? "duckduckgo";
    let rawResults: RawSearchResult[] = [];
    let lastError: unknown;

    try {
      for (const provider of chain) {
        if (ctrl.signal.aborted) {
          throw new Error("Search aborted");
        }
        attemptedProviders.push(provider);
        try {
          const candidateRaw = await runSearchProvider(provider, {
            queries,
            maxResults,
            recency: options.recency,
            searchDepth,
            allowed,
            blocked,
            signal: ctrl.signal,
            fetchImpl,
            config: this.config,
          });
          const domainFiltered = candidateRaw.filter((item) => isUrlAllowed(item.url, { allowed, blocked }));
          rawResults = domainFiltered;
          winningProvider = provider;
          if (domainFiltered.length > 0 || provider === chain[chain.length - 1]) {
            break;
          }
          warnings.push(`Provider ${provider} returned 0 matching results; trying next provider`);
        } catch (err) {
          lastError = err;
          if (ctrl.signal.aborted) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`Provider ${provider} failed: ${msg}`);
          logger.warn("web_search_provider_failed", { provider, message: msg });
        }
      }

      if (rawResults.length === 0 && attemptedProviders.length === warnings.length && lastError) {
        throw lastError;
      }

      const fetchedAt = new Date().toISOString();
      const ranked = deduplicateAndRankResults(queries, rawResults, maxResults, fetchedAt);

      if (fetchTopContent > 0 && ranked.length > 0) {
        const targets = ranked.slice(0, fetchTopContent);
        await Promise.all(
          targets.map(async (item) => {
            if (item.content && item.content.length >= 250) return;
            const extracted = await fetchReadablePage(item.url, {
              allowed,
              blocked,
              signal: ctrl.signal,
              fetchImpl,
              cache: this.cache,
            });
            if (extracted) {
              item.content = extracted;
            }
          }),
        );
      }

      const response: SearchResponse = {
        query: queries[0]!,
        queries,
        provider: winningProvider,
        attemptedProviders,
        cached: false,
        fetchedAt,
        results: ranked,
        warnings,
      };
      this.cache.setSearch(cacheKey, response);
      return response;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}

export function createSearchClient(config: SearchProviderConfig = {}): SearchClient {
  return new SearchClient(config);
}
