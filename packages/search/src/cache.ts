import { assertSafePublicUrl, type ParsedDomainRule } from "./domains.js";
import { extractMainReadableText, sanitizeUntrustedWebText } from "./ranking.js";
import type { SearchResponse } from "./types.js";

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 64;
const MAX_PAGE_BYTES = 512_000;
const MAX_REDIRECTS = 4;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class SearchCache {
  private readonly store = new Map<string, CacheEntry<SearchResponse>>();
  private readonly pageStore = new Map<string, CacheEntry<string>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  getSearch(key: string): SearchResponse | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    // LRU touch
    this.store.delete(key);
    this.store.set(key, entry);
    return { ...entry.value, cached: true };
  }

  setSearch(key: string, value: SearchResponse): void {
    if (this.ttlMs <= 0) return;
    if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  getPage(url: string): string | null {
    const entry = this.pageStore.get(url);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.pageStore.delete(url);
      return null;
    }
    return entry.value;
  }

  setPage(url: string, content: string): void {
    if (this.ttlMs <= 0) return;
    if (this.pageStore.size >= this.maxEntries) {
      const oldest = this.pageStore.keys().next().value;
      if (oldest !== undefined) this.pageStore.delete(oldest);
    }
    this.pageStore.set(url, { value: content, expiresAt: Date.now() + this.ttlMs });
  }

  clear(): void {
    this.store.clear();
    this.pageStore.clear();
  }
}

export async function fetchReadablePage(
  rawUrl: string,
  opts: {
    allowed?: ParsedDomainRule[];
    blocked?: ParsedDomainRule[];
    signal: AbortSignal;
    fetchImpl?: typeof fetch;
    cache?: SearchCache;
  },
): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    let currentUrl = await assertSafePublicUrl(rawUrl, {
      allowed: opts.allowed,
      blocked: opts.blocked,
    });
    const cached = opts.cache?.getPage(rawUrl);
    if (cached !== null && cached !== undefined) return cached;
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      response = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: opts.signal,
        headers: {
          "user-agent": "abhikarta-coding-agent/1.0",
          accept: "text/markdown, text/plain, text/html;q=0.9, application/json;q=0.8",
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers.get("location");
        if (!loc || hop === MAX_REDIRECTS) return null;
        const nextUrl = new URL(loc, currentUrl).toString();
        currentUrl = await assertSafePublicUrl(nextUrl, {
          allowed: opts.allowed,
          blocked: opts.blocked,
        });
        continue;
      }
      break;
    }
    if (!response || !response.ok || !response.body) return null;

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (total + value.byteLength > MAX_PAGE_BYTES) {
          const keep = MAX_PAGE_BYTES - total;
          if (keep > 0) chunks.push(value.subarray(0, keep));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    let extracted: string;
    if (contentType.includes("text/html") || /^\s*<!doctype\s+html/i.test(raw) || /^\s*<html\b/i.test(raw)) {
      extracted = extractMainReadableText(raw);
    } else if (contentType.includes("application/json")) {
      try {
        extracted = sanitizeUntrustedWebText(JSON.stringify(JSON.parse(raw), null, 2));
      } catch {
        extracted = sanitizeUntrustedWebText(raw);
      }
    } else {
      extracted = sanitizeUntrustedWebText(raw);
    }
    const bounded = extracted.slice(0, 4000);
    if (bounded) opts.cache?.setPage(rawUrl, bounded);
    return bounded || null;
  } catch {
    return null;
  }
}
