import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "yclid",
  "igshid",
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

/** SSRF protection: reject loopback, private, link-local, CGNAT, and multicast IP ranges. */
export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, "");
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    const b0 = (n >>> 24) & 0xff;
    const b1 = (n >>> 16) & 0xff;
    if (b0 === 0) return true; // 0.0.0.0/8
    if (b0 === 10) return true; // 10.0.0.0/8
    if (b0 === 127) return true; // 127.0.0.0/8
    if (b0 === 169 && b1 === 254) return true; // 169.254.0.0/16
    if (b0 === 172 && b1 >= 16 && b1 <= 31) return true; // 172.16.0.0/12
    if (b0 === 192 && b1 === 168) return true; // 192.168.0.0/16
    if (b0 === 100 && b1 >= 64 && b1 <= 127) return true; // 100.64.0.0/10
    if (b0 >= 224) return true; // multicast / reserved
    return false;
  }
  if (kind === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) {
      return isBlockedIp(ip.slice("::ffff:".length));
    }
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true;
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) return true;
    if (ip.startsWith("ff")) return true;
    return false;
  }
  return true;
}

export function isLocalOrPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  if (isIP(h)) {
    return isBlockedIp(h);
  }
  return false;
}

export interface ParsedDomainRule {
  host: string;
  pathPrefix: string;
}

/** Normalize a domain rule (`docs.anthropic.com` or `github.com/org`); rejects schemes, wildcards, IPs, localhost. */
export function normalizeDomainRule(raw: string): ParsedDomainRule {
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned) {
    throw new Error("Domain rule must be non-empty");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  }
  const slashIdx = cleaned.indexOf("/");
  const host = (slashIdx === -1 ? cleaned : cleaned.slice(0, slashIdx)).replace(/:\d+$/, "").replace(/^\.+|\.+$/g, "");
  const pathPrefix = slashIdx === -1 ? "" : cleaned.slice(slashIdx).replace(/\/+$/, "");

  if (!host || /\s|\*/.test(host) || !host.includes(".")) {
    throw new Error(`Invalid domain rule "${raw}": provide a plain hostname like "docs.python.org" or "github.com/org"`);
  }
  if (isLocalOrPrivateHost(host)) {
    throw new Error(`Disallowed local/private domain rule "${raw}"`);
  }
  return { host, pathPrefix };
}

export function validateDomainLists(
  allowedDomains?: string[],
  blockedDomains?: string[],
): { allowed: ParsedDomainRule[]; blocked: ParsedDomainRule[] } {
  const allowedClean = (allowedDomains ?? []).map((d) => d.trim()).filter(Boolean);
  const blockedClean = (blockedDomains ?? []).map((d) => d.trim()).filter(Boolean);
  if (allowedClean.length > 0 && blockedClean.length > 0) {
    throw new Error("allowedDomains and blockedDomains are mutually exclusive — specify only one.");
  }
  return {
    allowed: allowedClean.map(normalizeDomainRule),
    blocked: blockedClean.map(normalizeDomainRule),
  };
}

function matchesRule(url: URL, rule: ParsedDomainRule): boolean {
  const host = url.hostname.toLowerCase();
  const hostMatch = host === rule.host || host.endsWith(`.${rule.host}`);
  if (!hostMatch) return false;
  if (!rule.pathPrefix) return true;
  const path = url.pathname.toLowerCase();
  return path === rule.pathPrefix || path.startsWith(`${rule.pathPrefix}/`);
}

export function isUrlAllowed(
  rawUrl: string,
  rules: { allowed?: ParsedDomainRule[]; blocked?: ParsedDomainRule[] },
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (isLocalOrPrivateHost(url.hostname)) return false;

  if (rules.allowed && rules.allowed.length > 0) {
    return rules.allowed.some((r) => matchesRule(url, r));
  }
  if (rules.blocked && rules.blocked.length > 0) {
    return !rules.blocked.some((r) => matchesRule(url, r));
  }
  return true;
}

export async function assertSafePublicUrl(
  rawUrl: string,
  rules: { allowed?: ParsedDomainRule[]; blocked?: ParsedDomainRule[] } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${url.protocol}": only http and https are allowed`);
  }
  const host = url.hostname.toLowerCase();
  if (isLocalOrPrivateHost(host)) {
    throw new Error(`Blocked host "${host}" (local/private addresses are disallowed)`);
  }
  if (!isUrlAllowed(url.toString(), rules)) {
    throw new Error(`Blocked URL "${url.toString()}" by domain filter`);
  }
  if (isIP(host)) {
    return url;
  }
  const resolved = await lookup(host, { all: true });
  if (resolved.length === 0) {
    throw new Error(`Could not resolve host "${host}"`);
  }
  for (const addr of resolved) {
    if (isBlockedIp(addr.address)) {
      throw new Error(`Blocked host "${host}" (resolves to private/local address ${addr.address})`);
    }
  }
  return url;
}

export function canonicalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        u.searchParams.delete(key);
      }
    }
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    }
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

export function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}
