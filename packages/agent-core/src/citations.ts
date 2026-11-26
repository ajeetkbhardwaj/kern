import type { ToolResultBlock } from "@kern/protocol";

export interface CollectedCitationSource {
  citationId: number;
  title: string;
  url: string;
  domain?: string;
}

export class CitationTracker {
  private readonly batches: Array<Map<number, CollectedCitationSource>> = [];
  private readonly fetched: CollectedCitationSource[] = [];
  private readonly seenUrls = new Set<string>();

  isEmpty(): boolean {
    return this.batches.length === 0 && this.fetched.length === 0;
  }

  recordSearchBatch(items: CollectedCitationSource[]): void {
    const map = new Map<number, CollectedCitationSource>();
    for (const item of items) {
      if (!item.url) continue;
      map.set(item.citationId, item);
      this.seenUrls.add(item.url);
    }
    if (map.size > 0) {
      this.batches.push(map);
    }
  }

  recordFetchedUrl(url: string, title?: string): void {
    const clean = url.trim();
    if (!clean) return;
    if (this.seenUrls.has(clean)) return;
    this.seenUrls.add(clean);
    this.fetched.push({
      citationId: this.latestMaxId() + this.fetched.length + 1,
      title: title?.trim() || clean,
      url: clean,
    });
  }

  private latestMaxId(): number {
    const latest = this.batches[this.batches.length - 1];
    if (!latest) return 0;
    let max = 0;
    for (const id of latest.keys()) {
      if (id > max) max = id;
    }
    return max;
  }

  resolveId(id: number): CollectedCitationSource | undefined {
    for (let i = this.batches.length - 1; i >= 0; i--) {
      const hit = this.batches[i]!.get(id);
      if (hit) return hit;
    }
    return this.fetched.find((f) => f.citationId === id);
  }

  listFallbackSources(limit = 5): CollectedCitationSource[] {
    const out: CollectedCitationSource[] = [];
    const latest = this.batches[this.batches.length - 1];
    if (latest) {
      for (const id of [...latest.keys()].sort((a, b) => a - b)) {
        out.push(latest.get(id)!);
        if (out.length >= limit) return out;
      }
    }
    for (const f of this.fetched) {
      if (!out.some((x) => x.url === f.url)) {
        out.push(f);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  listFetchedSources(): CollectedCitationSource[] {
    return [...this.fetched];
  }
}

export function collectWebSourcesFromToolResult(
  toolName: string,
  result: ToolResultBlock,
  tracker: CitationTracker,
): void {
  if (result.isError || !result.details) return;
  if (toolName === "web-search" && Array.isArray(result.details["results"])) {
    const items: CollectedCitationSource[] = [];
    for (const raw of result.details["results"]) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const url = typeof rec["url"] === "string" ? rec["url"].trim() : "";
      const title = typeof rec["title"] === "string" ? rec["title"].trim() : url;
      const citationId = typeof rec["citationId"] === "number" ? rec["citationId"] : items.length + 1;
      const domain = typeof rec["domain"] === "string" ? rec["domain"] : undefined;
      if (url) {
        items.push({ citationId, title: title || url, url, ...(domain ? { domain } : {}) });
      }
    }
    tracker.recordSearchBatch(items);
    return;
  }

  if (toolName === "web-fetch" && typeof result.details["url"] === "string") {
    tracker.recordFetchedUrl(result.details["url"]);
  }
}

/**
 * Extract numeric inline citation tags like `[1]` or `[1, 5, 8]` while ignoring
 * Markdown links `[label](url)` and checkboxes `[ ]`.
 */
export function extractCitedIds(text: string): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const re = /\[(\d+(?:\s*,\s*\d+)*)\](?!\()/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const group = match[1] ?? "";
    for (const part of group.split(",")) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

/**
 * Deterministic citation verifier & reference appendix:
 * If the model cited `[n]` tags or answered using web-search/web-fetch evidence
 * without listing the matching URLs in a References/Sources section, append a
 * verified `### References` section mapping each cited `[n]` to its title + URL.
 */
export function verifyAndAppendReferences(responseText: string, tracker: CitationTracker): string | null {
  if (tracker.isEmpty() || !responseText.trim()) return null;

  const hasReferencesSection =
    /(?:^|\n)\s*(?:#{1,4}\s*|\*\*)?(?:references|sources)\b/i.test(responseText) &&
    /https?:\/\/\S+/i.test(responseText);
  if (hasReferencesSection) return null;

  const citedIds = extractCitedIds(responseText);
  const resolved: CollectedCitationSource[] = [];
  const unverifiedIds: number[] = [];

  if (citedIds.length > 0) {
    for (const id of citedIds) {
      const hit = tracker.resolveId(id);
      if (!hit) {
        unverifiedIds.push(id);
        continue;
      }
      if (!responseText.includes(hit.url) && !resolved.some((r) => r.url === hit.url)) {
        resolved.push(hit);
      }
    }
    for (const fetched of tracker.listFetchedSources()) {
      if (!responseText.includes(fetched.url) && !resolved.some((r) => r.url === fetched.url)) {
        resolved.push(fetched);
      }
    }
    if (resolved.length === 0 && unverifiedIds.length === 0) {
      return null;
    }
  } else {
    // Model summarized web results without inline [n] tags or URLs: attach top verified sources
    if (/https?:\/\/\S+/i.test(responseText)) return null;
    resolved.push(...tracker.listFallbackSources(5));
    if (resolved.length === 0) return null;
  }

  const lines: string[] = ["", "", "### References"];
  for (const src of resolved) {
    lines.push(`- [${src.citationId}] ${src.title} — ${src.url}`);
  }
  if (unverifiedIds.length > 0) {
    lines.push(`- Note: Unverified citation tag(s): ${unverifiedIds.map((id) => `[${id}]`).join(", ")}`);
  }
  return lines.join("\n");
}
