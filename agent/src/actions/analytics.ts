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

/** Non-HTML server/backup/probe extensions that are never page views on Node/static apps. */
const SCANNER_EXT = /\.(php\w*|alfa|phtml|phar|asp\w*|jsp\w*|cgi|pl|py|rb|sh|sql|bak|old|orig|tmp|swp|zip|tar|gz|bz2|rar|7z|yml|yaml|toml|ini|conf|log|lock|exe|dll|db|sqlite|pem|key|crt|csr)$/i;

/** Path prefixes that are framework internals, not page views. */
const SKIP_PREFIX = ["/_next/", "/static/", "/__nextjs", "/api/", "/favicon", "/_astro/", "/assets/", "/robots.txt", "/sitemap.xml"];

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
  "/boaform/",
  "/cgi-bin/",
  "/actuator",
  "/autodiscover",
  "/owa/",
  "/ecp/",
];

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

function isPageView(status: number, method: string, rawPath: string, path: string, ua: string, headers: Record<string, string[]> | undefined, excludeScanners: boolean): boolean {
  if (method && method.toUpperCase() !== "GET") return false;
  if (!((status >= 200 && status < 300) || status === 304)) return false;
  if (ASSET_EXT.test(path)) return false;
  if (SKIP_PREFIX.some((p) => path === p || path.startsWith(p))) return false;
  if (excludeScanners && isScanner(rawPath, path)) return false;
  if (isPrefetch(headers)) return false;
  if (isNonHtmlFetch(headers)) return false;
  if (isBot(ua)) return false;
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

  const events: AnalyticsEvent[] = [];
  for (const line of tailLines(join(ctx.paths.caddyLogDir, `${slug}.log`), 2 ** 20)) {
    let e: {
      ts?: number;
      status?: number;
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
    if (at <= since) continue;

    const uri = String(e.request.uri ?? "");
    const rawPath = rawUriPath(uri);
    const path = normalisePath(rawPath);
    const method = String(e.request.method ?? "");
    const headers = e.request.headers;
    const ua = header(headers, "User-Agent");
    const status = e.status ?? 0;

    if (!isPageView(status, method, rawPath, path, ua, headers, excludeScanners)) continue;

    events.push({
      at,
      path: path.slice(0, 500),
      ip: String(e.request.client_ip ?? e.request.remote_ip ?? ""),
      referrer: referrerDomain(header(headers, "Referer"), String(e.request.host ?? "")).slice(0, 253),
      country: countryCode(headers),
      userAgent: ua.slice(0, 200),
    });

    if (events.length >= limit) break;
  }

  return { slug, events };
}

export const analyticsActions: ActionTable = {
  "analytics.ingest": { mutates: false, run: analyticsIngest },
};
