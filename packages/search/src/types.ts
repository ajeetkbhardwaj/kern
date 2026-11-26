import type { Logger } from "@kern/protocol";

export type ConcreteSearchProvider =
  | "exa"
  | "perplexity"
  | "tavily"
  | "brave"
  | "searxng"
  | "duckduckgo";

export type SearchProviderName = "auto" | ConcreteSearchProvider;

export type SearchRecency = "day" | "week" | "month" | "year";

export type SearchDepth = "basic" | "advanced";

export interface SearchQueryOptions {
  query: string;
  /** Optional parallel sub-queries (Perplexity Search-as-Code pattern, up to 5). */
  queries?: string[];
  provider?: SearchProviderName;
  maxResults?: number;
  recency?: SearchRecency;
  searchDepth?: SearchDepth;
  /** Allow only these domains (mutually exclusive with blockedDomains). */
  allowedDomains?: string[];
  /** Exclude these domains (mutually exclusive with allowedDomains). */
  blockedDomains?: string[];
  /** Fetch readable content for the top N ranked results (0-3). */
  fetchTopContent?: number;
  bypassCache?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface RawSearchResult {
  title: string;
  url: string;
  snippet: string;
  content?: string;
  publishedDate?: string;
  provider: ConcreteSearchProvider;
  providerRank: number;
  providerScore?: number;
}

export interface SearchResultItem {
  citationId: number;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  content?: string;
  publishedDate?: string;
  fetchedAt: string;
  provider: ConcreteSearchProvider;
  score: number;
}

export interface SearchResponse {
  query: string;
  queries: string[];
  provider: ConcreteSearchProvider;
  attemptedProviders: ConcreteSearchProvider[];
  cached: boolean;
  fetchedAt: string;
  results: SearchResultItem[];
  warnings: string[];
}

export interface SearchProviderConfig {
  provider?: SearchProviderName;
  exaApiKey?: string;
  perplexityApiKey?: string;
  tavilyApiKey?: string;
  braveApiKey?: string;
  searxngUrl?: string;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  /** Fall back to keyless DuckDuckGo when auto/primary fails transiently. Default true. */
  fallbackToDuckDuckGo?: boolean;
  /** Default domain allowlist applied across searches unless overridden. */
  defaultAllowedDomains?: string[];
  /** Default domain blocklist merged with per-query blockedDomains. */
  defaultBlockedDomains?: string[];
  fetchImpl?: typeof fetch;
  logger?: Logger;
}
