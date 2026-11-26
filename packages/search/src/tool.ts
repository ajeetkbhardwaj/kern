import type { ToolDefinition, ToolResult } from "@kern/protocol";
import { boundText, textResult } from "@kern/protocol";
import { SearchClient } from "./client.js";
import { formatEvidencePacket } from "./ranking.js";
import type {
  SearchDepth,
  SearchProviderConfig,
  SearchProviderName,
  SearchRecency,
} from "./types.js";

export interface WebSearchToolArgs {
  query: string;
  queries?: string[];
  provider?: SearchProviderName;
  maxResults?: number;
  recency?: SearchRecency;
  searchDepth?: SearchDepth;
  allowedDomains?: string[];
  blockedDomains?: string[];
  fetchTopContent?: number;
  bypassCache?: boolean;
}

export interface CreateWebSearchToolOptions {
  client?: SearchClient;
  config?: SearchProviderConfig;
}

export function createWebSearchTool(options: CreateWebSearchToolOptions = {}): ToolDefinition<WebSearchToolArgs> {
  const client = options.client ?? new SearchClient(options.config);

  return {
    name: "web-search",
    description:
      "Search the live internet for up-to-date docs, APIs, issues, or research with citation provenance, domain filtering (allowedDomains or blockedDomains), recency filtering, and optional top-page content extraction.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Primary web search query" },
        queries: {
          type: "array",
          items: { type: "string" },
          maxItems: 5,
          description: "Optional additional sub-queries run in parallel and merged/reranked (Perplexity Search-as-Code pattern)",
        },
        provider: {
          type: "string",
          enum: ["auto", "exa", "perplexity", "tavily", "brave", "searxng", "duckduckgo"],
          default: "auto",
          description: "Search backend; auto uses configured SearXNG/Perplexity/Exa/Tavily/Brave or keyless DuckDuckGo",
        },
        maxResults: { type: "integer", minimum: 1, maximum: 20, default: 8 },
        recency: {
          type: "string",
          enum: ["day", "week", "month", "year"],
          description: "Restrict/boost results by freshness window",
        },
        searchDepth: {
          type: "string",
          enum: ["basic", "advanced"],
          default: "basic",
          description: "Use 'advanced' to fetch deeper readable content excerpts for top hits",
        },
        allowedDomains: {
          type: "array",
          items: { type: "string" },
          description: "Allowlist of hostnames or host/path rules (mutually exclusive with blockedDomains)",
        },
        blockedDomains: {
          type: "array",
          items: { type: "string" },
          description: "Blocklist of hostnames or host/path rules (mutually exclusive with allowedDomains)",
        },
        fetchTopContent: {
          type: "integer",
          minimum: 0,
          maximum: 3,
          description: "Fetch readable content for top N results (0-3) in one round-trip",
        },
        bypassCache: { type: "boolean", default: false },
      },
      required: ["query"],
    },
    sideEffect: "network",
    annotations: { readOnlyHint: true, openWorldHint: true },
    instructions: [
      "When snippets alone do not answer exact details (e.g., release dates, pricing, API parameters), pass searchDepth=\"advanced\" (or fetchTopContent=2) or follow up with web-fetch on the top authoritative result URL.",
      "Cite factual claims inline as [n] and ALWAYS end your final response with a '### References' section listing every cited [n] with its title and full URL (e.g. '- [1] Title — https://...').",
    ].join("\n"),
    async execute(args, ctx): Promise<ToolResult> {
      if (ctx.signal.aborted) {
        return textResult("web-search aborted", true, { code: "E_CANCELLED" });
      }
      if (!args.query || !args.query.trim()) {
        return textResult("query must be non-empty", true, { code: "E_TOOL_INVALID_ARGS" });
      }
      if ((args.allowedDomains?.length ?? 0) > 0 && (args.blockedDomains?.length ?? 0) > 0) {
        return textResult("allowedDomains and blockedDomains cannot both be specified", true, {
          code: "E_TOOL_INVALID_ARGS",
        });
      }

      try {
        const res = await client.search({
          query: args.query,
          queries: args.queries,
          provider: args.provider,
          maxResults: args.maxResults,
          recency: args.recency,
          searchDepth: args.searchDepth,
          allowedDomains: args.allowedDomains,
          blockedDomains: args.blockedDomains,
          fetchTopContent: args.fetchTopContent,
          bypassCache: args.bypassCache,
          signal: ctx.signal,
        });

        const formatted = formatEvidencePacket(res);
        const bounded = boundText(formatted);
        return {
          content: [{ type: "text", text: bounded.text }],
          isError: false,
          details: {
            query: res.query,
            queries: res.queries,
            provider: res.provider,
            attemptedProviders: res.attemptedProviders,
            cached: res.cached,
            fetchedAt: res.fetchedAt,
            resultCount: res.results.length,
            results: res.results,
            warnings: res.warnings,
            truncated: bounded.truncated,
          },
        };
      } catch (error) {
        if (ctx.signal.aborted) {
          return textResult("web-search aborted", true, { code: "E_CANCELLED" });
        }
        const msg = error instanceof Error ? error.message : String(error);
        const isPolicyOrArg =
          msg.includes("mutually exclusive") ||
          msg.includes("Invalid domain") ||
          msg.includes("Disallowed local");
        return textResult(msg, true, { code: isPolicyOrArg ? "E_TOOL_INVALID_ARGS" : "E_TOOL_FAILED" });
      }
    },
  };
}
