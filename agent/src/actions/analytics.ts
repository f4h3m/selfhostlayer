// Website analytics: parses Caddy's JSON access logs for a project and returns
// page-view events (HTML document GET requests only, not assets, prefetches, or
// bots). The panel calls this once a minute and aggregates into analytics_events.
import { join } from "node:path";
import { assertInt, assertSlug, ValidationError } from "@layer/protocol";
import type { ActionTable, Context, Params } from "../context.ts";
import { tailLines } from "../fsutil.ts";

export interface AnalyticsEvent {
  /** Unix ms. */
  at: number;
  path: string;
  ip: string;
  referrer: string;
  country: string;
  userAgent: string;
}

/** Extensions that are never page views. */
const ASSET_EXT = /\.(js|mjs|css|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|map|webp|avif|mp4|webm|json|xml|txt)$/i;

/** Interactive frontend asset extensions fetched by real browsers executing a page. */
const BROWSER_ASSET_EXT = /\.(js|mjs|css|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|map|webp|avif|mp4|webm)$/i;

/** Non-HTML server/backup/probe extensions that are never page views on Node/static apps. */
const SCANNER_EXT = /\.(php\w*|alfa|phtml|phar|asp\w*|jsp\w*|cgi|pl|py|rb|sh|sql|bak|old|orig|tmp|swp|zip|tar|gz|bz2|rar|7z|yml|yaml|toml|ini|conf|log|lock|exe|dll|db|sqlite|pem|key|crt|csr)$/i;

/** Path prefixes that are framework internals, not page views. */
const SKIP_PREFIX = ["/_next/", "/static/", "/__nextjs", "/api/", "/favicon", "/_astro/", "/assets/", "/robots.txt", "/sitemap.xml"];

/** Internal asset prefixes that indicate real browser subresource loading. */
const SUBRESOURCE_PREFIX = ["/_next/", "/static/", "/__nextjs", "/_astro/", "/assets/"];

/** How long to hold back unverified cold SPA document hits so next-tick asset fetches aren't missed. */
const SPA_HOLDBACK_MS = 10_000;

/** Common automated vulnerability scanner / probe paths (skipped for non-WordPress apps). */
const SCANNER_PATHS = [
  "/wp",
  "/wordpress",
  "/wp-admin",
  "/wp-login.php",
  "/wp-content/",
  "/wp-includes/",
  "/xmlrpc.php",
  "/phpmyadmin",
  "/pma",
  "/vendor",
  "/uploads",
  "/files",
  "/images",
  "/sites/default",
  "/admin/controller",
  "/administrator",
  "/boaform/",
  "/cgi-bin/",
  "/actuator",
  "/autodiscover",
  "/owa/",
  "/ecp/",
  "/v2/keys",
  "/storage/sessions",
  "/storage/framework/",
  "/php-opcache-status",
  "/opcache-status",
  "/debug/pprof",
  "/telescope",
  "/horizon",
  "/server-status",
  "/swagger",
  "/swagger-ui",
  "/_debug_toolbar",
  "/_debugbar",
  "/_profiler",
  "/_ignition",
  "/__clockwork",
  "/_wdt",
];

/** Dedicated security/reconnaissance tool UAs that taint an IP across the log window. */
const SCANNER_TOOL_UA = ["zgrab", "censys", "shodan", "masscan", "nuclei", "nikto", "sqlmap", "wpscan", "httpx"];

/** Common bot substrings in user-agent strings. */
const BOT_UA = [
  "bot", "crawl", "spider", "slurp", "mediapartners", "facebookexternalhit",
  "linkedinbot", "twitterbot", "applebot", "bingpreview", "yandex",
  "semrush", "ahref", "mj12bot", "dotbot", "petalbot", "bytespider",
  "gptbot", "claudebot", "chatgpt", "ia_archiver", "archive.org",
  "uptime", "healthcheck", "curl/", "wget/", "python-requests", "go-http-client",
  "headless", "phantomjs", "playwright", "puppeteer", "selenium",
  "zgrab", "censys", "shodan", "masscan", "nuclei", "nikto", "sqlmap", "wpscan",
  "httpx", "aiohttp", "axios/", "node-fetch", "undici", "okhttp", "java/",
  "python/", "ruby", "perl", "scrapy", "libwww", "lwp-", "postman", "insomnia",
  "whatsapp", "telegram", "discord", "slack", "apachebench", "k6/",
];

function isBot(ua: string): boolean {
  const trimmed = ua.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  // Bare "Mozilla/5.0" with no OS/platform details is virtually always a scanner/scraper.
  if (lower === "mozilla/5.0" || lower === "mozilla/4.0") return true;
  return BOT_UA.some((b) => lower.includes(b));
}

function header(headers: Record<string, string[]> | undefined, name: string): string {
  if (!headers) return "";
  const direct = headers[name]?.[0];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && v[0] !== undefined) return v[0];
  }
  return "";
}

function isPrefetch(headers: Record<string, string[]> | undefined): boolean {
  if (!headers) return false;
  if (header(headers, "Next-Router-Prefetch") === "1") return true;
  if (header(headers, "Purpose").toLowerCase() === "prefetch") return true;
  if (header(headers, "Sec-Purpose").toLowerCase().includes("prefetch")) return true;
  return false;
}

function isScanner(rawPath: string, path: string): boolean {
  const rawLower = rawPath.toLowerCase();
  // Double slashes (//wp, //blog, /%2f%2f) and percent-encoded dots/double-encodings (%2e, %25) are scanner evasions.
  if (rawLower.includes("//") || rawLower.includes("%2f%2f") || rawLower.includes("%2e") || rawLower.includes("%25")) return true;
  const lower = path.toLowerCase();
  // Any hidden dotfile/dotdir segment (e.g. /.env, /.git, /.stripe, /.well-known).
  if (/\/\.[^/]+/.test(lower)) return true;
  if (SCANNER_EXT.test(lower)) return true;
  return SCANNER_PATHS.some((p) => lower === p || lower.startsWith(p.endsWith("/") ? p : `${p}/`) || (p.endsWith("/") && lower === p.slice(0, -1)));
}

function isNonHtmlFetch(headers: Record<string, string[]> | undefined): boolean {
  const accept = header(headers, "Accept").toLowerCase();
  if (!accept) return false;
  if (accept.includes("text/html") || accept.includes("application/xhtml+xml")) return false;
  // Next.js App Router client-side navigations send Accept: */* with Rsc: 1.
  if (header(headers, "Rsc") === "1") return false;
  return true;
}

/** Modern desktop/Android browsers that unconditionally send Sec-Fetch-* on HTTPS navigations. */
function claimsModernFetchMetadataBrowser(ua: string): boolean {
  const lower = ua.toLowerCase();
  if (!lower.includes("crios/")) {
    const m = /\bchrome\/(\d+)/i.exec(ua);
    if (m && Number(m[1]) >= 90) return true;
  }
  if (!lower.includes("edgios/")) {
    const m = /\bedg\/(\d+)/i.exec(ua);
    if (m && Number(m[1]) >= 90) return true;
  }
  if (!lower.includes("fxios/")) {
    const m = /\bfirefox\/(\d+)/i.exec(ua);
    if (m && Number(m[1]) >= 90) return true;
  }
  return false;
}

function hasValidBrowserHeaders(
  ua: string,
  headers: Record<string, string[]> | undefined,
  respHeaders: Record<string, string[]> | undefined,
  status: number,
): boolean {
  // Real browsers always send Accept-Language on page navigations and RSC fetches.
  if (!header(headers, "Accept-Language").trim()) return false;

  const rsc = header(headers, "Rsc") === "1";
  const secDest = header(headers, "Sec-Fetch-Dest").trim().toLowerCase();
  const secMode = header(headers, "Sec-Fetch-Mode").trim().toLowerCase();

  if (!rsc) {
    if (secDest && secDest !== "document") return false;
    if (secMode && secMode !== "navigate") return false;
  }

  // Spoofed modern Chrome/Edge/Firefox UAs without Sec-Fetch-Mode are raw HTTP clients/scanners.
  if (!secMode && claimsModernFetchMetadataBrowser(ua)) return false;

  // Reject non-HTML responses (APIs, text/plain endpoints) when Caddy logged resp_headers.
  if (!rsc && status !== 304) {
    const respCt = header(respHeaders, "Content-Type").trim().toLowerCase();
    if (respCt && !respCt.includes("text/html") && !respCt.includes("application/xhtml+xml")) {
      return false;
    }
  }

  return true;
}

function isPageView(
  status: number,
  method: string,
  rawPath: string,
  path: string,
  ua: string,
  headers: Record<string, string[]> | undefined,
  respHeaders: Record<string, string[]> | undefined,
  excludeScanners: boolean,
): boolean {
  if (method && method.toUpperCase() !== "GET") return false;
  if (!((status >= 200 && status < 300) || status === 304)) return false;
  if (ASSET_EXT.test(path)) return false;
  if (SKIP_PREFIX.some((p) => path === p || path.startsWith(p))) return false;
  if (excludeScanners && isScanner(rawPath, path)) return false;
  if (isPrefetch(headers)) return false;
  if (isNonHtmlFetch(headers)) return false;
  if (isBot(ua)) return false;
  if (!hasValidBrowserHeaders(ua, headers, respHeaders, status)) return false;
  return true;
}

/** Strip query string and fragment, decode up to 2 passes, collapse slashes, and normalise trailing slash. */
function rawUriPath(uri: string): string {
  return uri.split("?")[0]!.split("#")[0]!;
}

function normalisePath(rawPath: string): string {
  let path = rawPath;
  for (let i = 0; i < 2; i++) {
    try {
      const dec = decodeURIComponent(path);
      if (dec === path) break;
      path = dec;
    } catch {
      break;
    }
  }
  path = path.replace(/\/{2,}/g, "/");
  if (path !== "/" && path.endsWith("/")) path = path.slice(0, -1);
  return path || "/";
}

function isSameOriginReferer(raw: string, requestHost: string): boolean {
  if (!raw || !requestHost) return false;
  try {
    const refHost = new URL(raw).hostname.toLowerCase();
    const stripWww = (h: string) => h.replace(/^www\./, "");
    return stripWww(refHost) === stripWww(requestHost.toLowerCase());
  } catch {
    return false;
  }
}

/** Extract the external domain from a Referer header value (returns "" for self-referrals). */
function referrerDomain(raw: string, requestHost: string): string {
  if (!raw) return "";
  try {
    const refHost = new URL(raw).hostname.toLowerCase();
    const stripWww = (h: string) => h.replace(/^www\./, "");
    if (requestHost && stripWww(refHost) === stripWww(requestHost.toLowerCase())) return "";
    return refHost;
  } catch {
    return "";
  }
}

/** Extract a 2-letter ISO country code from Cloudflare's header when present. */
function countryCode(headers: Record<string, string[]> | undefined): string {
  const raw = header(headers, "Cf-Ipcountry").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(raw) || raw === "XX" || raw === "T1") return "";
  return raw;
}

interface ParsedLine {
  at: number;
  status: number;
  method: string;
  host: string;
  rawPath: string;
  path: string;
  ip: string;
  headers: Record<string, string[]> | undefined;
  respHeaders: Record<string, string[]> | undefined;
  ua: string;
}

interface IpStats {
  hitTrap: boolean;
  errorPaths: Set<string>;
  htmlPaths: Set<string>;
  hasSubresource: boolean;
  hasConditional: boolean;
}

async function analyticsIngest(params: Params, ctx: Context) {
  const slug = assertSlug(params.slug);
  let since = 0;
  if (params.since !== undefined) {
    if (typeof params.since !== "number" || !Number.isFinite(params.since) || params.since < 0) {
      throw new ValidationError("since", "must be a non-negative number");
    }
    since = params.since;
  }
  const limit = assertInt(params.limit ?? 5000, "limit", 1, 50_000);
  let excludeScanners = true;
  if (params.excludeScanners !== undefined) {
    if (typeof params.excludeScanners !== "boolean") {
      throw new ValidationError("excludeScanners", "must be true or false");
    }
    excludeScanners = params.excludeScanners;
  }
  let isSpa = false;
  if (params.isSpa !== undefined) {
    if (typeof params.isSpa !== "boolean") {
      throw new ValidationError("isSpa", "must be true or false");
    }
    isSpa = params.isSpa;
  }
  let nowParam: number | undefined;
  if (params.now !== undefined) {
    if (typeof params.now !== "number" || !Number.isFinite(params.now) || params.now < 0) {
      throw new ValidationError("now", "must be a non-negative number");
    }
    nowParam = params.now;
  }

  const parsed: ParsedLine[] = [];
  let maxLogAt = 0;

  for (const line of tailLines(join(ctx.paths.caddyLogDir, `${slug}.log`), 2 ** 20)) {
    let e: {
      ts?: number;
      status?: number;
      resp_headers?: Record<string, string[]>;
      request?: {
        method?: string;
        host?: string;
        uri?: string;
        remote_ip?: string;
        client_ip?: string;
        headers?: Record<string, string[]>;
      };
    };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e.request || typeof e.ts !== "number") continue;
    const at = Math.round(e.ts * 1000);
    if (at > maxLogAt) maxLogAt = at;

    const uri = String(e.request.uri ?? "");
    const rawPath = rawUriPath(uri);
    const path = normalisePath(rawPath);
    const method = String(e.request.method ?? "");
    const headers = e.request.headers;
    const respHeaders = e.resp_headers;
    const ua = header(headers, "User-Agent");
    const status = e.status ?? 0;
    const ip = String(e.request.client_ip ?? e.request.remote_ip ?? "");

    parsed.push({
      at,
      status,
      method,
      host: String(e.request.host ?? ""),
      rawPath,
      path,
      ip,
      headers,
      respHeaders,
      ua,
    });
  }

  // Pass 1: aggregate per-IP behavior across the whole log window (including 4xx and pre-cursor lines).
  const ipStats = new Map<string, IpStats>();
  const getStats = (ip: string): IpStats => {
    let s = ipStats.get(ip);
    if (!s) {
      s = { hitTrap: false, errorPaths: new Set(), htmlPaths: new Set(), hasSubresource: false, hasConditional: false };
      ipStats.set(ip, s);
    }
    return s;
  };

  for (const entry of parsed) {
    if (!entry.ip) continue;
    const stats = getStats(entry.ip);
    const uaLower = entry.ua.toLowerCase();
    const rsc = header(entry.headers, "Rsc") === "1";

    if (excludeScanners) {
      if (isScanner(entry.rawPath, entry.path) || SCANNER_TOOL_UA.some((t) => uaLower.includes(t))) {
        stats.hitTrap = true;
      }
    }

    if (
      entry.status === 304 ||
      header(entry.headers, "If-None-Match") !== "" ||
      header(entry.headers, "If-Modified-Since") !== ""
    ) {
      stats.hasConditional = true;
    }

    const isBrowserAsset =
      BROWSER_ASSET_EXT.test(entry.path) ||
      SUBRESOURCE_PREFIX.some((p) => entry.path === p || entry.path.startsWith(p));

    if (isBrowserAsset && entry.status >= 200 && entry.status < 400) {
      // On catch-all SPAs, probing /missing.js returns index.html (text/html). Only count real assets.
      const respCt = header(entry.respHeaders, "Content-Type").trim().toLowerCase();
      if (!respCt || !respCt.includes("text/html")) {
        stats.hasSubresource = true;
      }
    } else if (rsc && entry.status >= 200 && entry.status < 400) {
      stats.hasSubresource = true;
    }

    const isAssetOrSkip = ASSET_EXT.test(entry.path) || SKIP_PREFIX.some((p) => entry.path === p || entry.path.startsWith(p));
    if (!isAssetOrSkip) {
      if (entry.status === 400 || entry.status === 403 || entry.status === 404 || entry.status === 405) {
        stats.errorPaths.add(entry.path);
      } else if (
        (!entry.method || entry.method.toUpperCase() === "GET") &&
        ((entry.status >= 200 && entry.status < 300) || entry.status === 304) &&
        !rsc
      ) {
        stats.htmlPaths.add(entry.path);
      }
    }
  }

  const taintedIps = new Set<string>();
  if (excludeScanners) {
    for (const [ip, stats] of ipStats) {
      if (
        stats.hitTrap ||
        (stats.errorPaths.size >= 5 && !stats.hasSubresource) ||
        stats.errorPaths.size >= 10 ||
        (stats.htmlPaths.size >= 5 && !stats.hasSubresource && !stats.hasConditional)
      ) {
        taintedIps.add(ip);
      }
    }
  }

  // Pass 2: emit clean page-view events after `since`.
  const refNow = nowParam !== undefined ? Math.max(nowParam, maxLogAt) : maxLogAt;
  const events: AnalyticsEvent[] = [];
  let minPendingAt = Infinity;

  for (const entry of parsed) {
    if (entry.at <= since) continue;
    if (excludeScanners && entry.ip && taintedIps.has(entry.ip)) continue;
    if (!isPageView(entry.status, entry.method, entry.rawPath, entry.path, entry.ua, entry.headers, entry.respHeaders, excludeScanners)) {
      continue;
    }

    if (isSpa && excludeScanners) {
      const stats = entry.ip ? ipStats.get(entry.ip) : undefined;
      const referer = header(entry.headers, "Referer");
      const reqConditional =
        entry.status === 304 ||
        header(entry.headers, "If-None-Match") !== "" ||
        header(entry.headers, "If-Modified-Since") !== "";
      const verified =
        Boolean(stats?.hasSubresource) ||
        Boolean(stats?.hasConditional) ||
        reqConditional ||
        isSameOriginReferer(referer, entry.host);

      if (!verified) {
        if (refNow - entry.at < SPA_HOLDBACK_MS && entry.at < minPendingAt) {
          minPendingAt = entry.at;
        }
        continue;
      }
    }

    if (entry.at >= minPendingAt) continue;

    events.push({
      at: entry.at,
      path: entry.path.slice(0, 500),
      ip: entry.ip,
      referrer: referrerDomain(header(entry.headers, "Referer"), entry.host).slice(0, 253),
      country: countryCode(entry.headers),
      userAgent: entry.ua.slice(0, 200),
    });

    if (events.length >= limit) break;
  }

  const finalEvents = minPendingAt === Infinity ? events : events.filter((ev) => ev.at < minPendingAt);
  return { slug, events: finalEvents };
}

export const analyticsActions: ActionTable = {
  "analytics.ingest": { mutates: false, run: analyticsIngest },
};
