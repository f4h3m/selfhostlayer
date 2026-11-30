import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyticsActions } from "../src/actions/analytics.ts";
import { NO_IO } from "../src/context.ts";
import { testEnv, type TestEnv } from "./helpers.ts";

let env: TestEnv;
beforeEach(() => (env = testEnv()));
afterEach(() => env.cleanup());

const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI_16_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1";

function browserHeaders(extra: Record<string, string[]> = {}): Record<string, string[]> {
  return {
    "User-Agent": [CHROME_UA],
    "Accept-Language": ["en-US,en;q=0.9"],
    "Sec-Fetch-Mode": ["navigate"],
    "Sec-Fetch-Dest": ["document"],
    ...extra,
  };
}

function logEntry(opts: {
  ts: number;
  status?: number;
  method?: string;
  host?: string;
  uri: string;
  ip?: string;
  headers?: Record<string, string[]>;
  respHeaders?: Record<string, string[]>;
}) {
  return JSON.stringify({
    level: "info",
    ts: opts.ts,
    msg: "handled request",
    status: opts.status ?? 200,
    ...(opts.respHeaders ? { resp_headers: opts.respHeaders } : {}),
    request: {
      remote_ip: opts.ip ?? "203.0.113.7",
      client_ip: opts.ip ?? "203.0.113.7",
      method: opts.method ?? "GET",
      host: opts.host ?? "piqo.app",
      uri: opts.uri,
      headers: opts.headers ?? browserHeaders(),
    },
  });
}

describe("analytics.ingest", () => {
  it("extracts page views and filters out assets, API calls, non-GETs, prefetches, bots, scanners, and self-referrers", async () => {
    const log = join(env.paths.caddyLogDir, "piqo.log");
    mkdirSync(dirname(log), { recursive: true });
    const scannerIp = "203.0.113.99";
    const lines = [
      logEntry({ ts: 1798500001, uri: "/pricing/?utm_source=x.png", headers: browserHeaders({ Referer: ["https://google.com/search?q=piqo"], "Cf-Ipcountry": ["us"] }) }),
      logEntry({ ts: 1798500002, uri: "/app.js?v=123" }), // asset with query string -> filtered
      logEntry({ ts: 1798500003, uri: "/_next/static/chunk.js" }), // Next.js internal -> filtered
      logEntry({ ts: 1798500004, uri: "/api/collect", method: "POST" }), // API & POST -> filtered
      logEntry({ ts: 1798500005, uri: "/contact", method: "POST" }), // non-GET -> filtered
      logEntry({ ts: 1798500006, uri: "/about", status: 404 }), // 4xx -> filtered
      logEntry({ ts: 1798500006.5, uri: "/wp-admin", status: 301, ip: scannerIp }), // redirect -> filtered
      logEntry({ ts: 1798500007, uri: "/docs", headers: browserHeaders({ "Next-Router-Prefetch": ["1"] }) }), // prefetch -> filtered
      logEntry({ ts: 1798500008, uri: "/docs", ip: scannerIp, headers: browserHeaders({ "User-Agent": ["Googlebot/2.1"] }) }), // bot -> filtered
      logEntry({ ts: 1798500008.1, uri: "/docs", ip: scannerIp, headers: browserHeaders({ "User-Agent": ["Mozilla/5.0"] }) }), // bare UA scraper -> filtered
      logEntry({ ts: 1798500008.2, uri: "/wp-admin", ip: scannerIp }), // scanner -> filtered
      logEntry({ ts: 1798500008.3, uri: "/ws.php", ip: scannerIp }), // random .php scanner -> filtered
      logEntry({ ts: 1798500008.35, uri: "/perl.alfa", ip: scannerIp }), // non-HTML probe extension -> filtered
      logEntry({ ts: 1798500008.36, uri: "/gecko.phpa", ip: scannerIp }), // .php* probe extension -> filtered
      logEntry({ ts: 1798500008.37, uri: "/.stripe", ip: scannerIp }), // dotfile probe -> filtered
      logEntry({ ts: 1798500008.371, uri: "//wp", ip: scannerIp }), // double-slash evasion -> filtered
      logEntry({ ts: 1798500008.372, uri: "//blog", ip: scannerIp }), // double-slash evasion -> filtered
      logEntry({ ts: 1798500008.3725, uri: "/%2f%2fblog", ip: scannerIp }), // encoded double-slash evasion -> filtered
      logEntry({ ts: 1798500008.373, uri: "/%2Egit/index", ip: scannerIp }), // encoded dot -> filtered
      logEntry({ ts: 1798500008.374, uri: "/%252Egit/config", ip: scannerIp }), // double-encoded dot -> filtered
      logEntry({ ts: 1798500008.375, uri: "/wp", ip: scannerIp }), // WordPress probe -> filtered
      logEntry({ ts: 1798500008.376, uri: "/wordpress/wp-login.php", ip: scannerIp }), // WordPress subdir probe -> filtered
      logEntry({ ts: 1798500008.377, uri: "/administrator", ip: scannerIp }), // Joomla probe -> filtered
      logEntry({ ts: 1798500008.378, uri: "/v2/keys", ip: scannerIp }), // etcd probe -> filtered
      logEntry({ ts: 1798500008.379, uri: "/storage/sessions", ip: scannerIp }), // Laravel session probe -> filtered
      logEntry({ ts: 1798500008.380, uri: "/storage/framework/sessions", ip: scannerIp }), // Laravel framework probe -> filtered
      logEntry({ ts: 1798500008.381, uri: "/php-opcache-status", ip: scannerIp }), // opcache probe -> filtered
      logEntry({ ts: 1798500008.382, uri: "/opcache-status", ip: scannerIp }), // opcache probe -> filtered
      logEntry({ ts: 1798500008.383, uri: "/debug/pprof", ip: scannerIp }), // pprof probe -> filtered
      logEntry({ ts: 1798500008.384, uri: "/_debug_toolbar", ip: scannerIp }), // Django debug toolbar probe -> filtered
      logEntry({ ts: 1798500008.385, uri: "/_profiler", ip: scannerIp }), // Symfony profiler probe -> filtered
      logEntry({ ts: 1798500008.38, uri: "/sites/default/files", ip: scannerIp }), // scanner dir -> filtered
      logEntry({ ts: 1798500008.39, uri: "/docs", headers: browserHeaders({ Accept: ["*/*"] }) }), // non-HTML Accept -> filtered
      logEntry({ ts: 1798500008.4, uri: "/.env", ip: scannerIp }), // scanner -> filtered
      logEntry({ ts: 1798500008.5, uri: "/.well-known/security.txt", ip: scannerIp }), // scanner/meta -> filtered
      logEntry({ ts: 1798500009, host: "www.piqo.app", uri: "/docs#section", ip: "198.51.100.4", headers: browserHeaders({ Accept: ["*/*"], Rsc: ["1"], "Sec-Fetch-Mode": ["cors"], "Sec-Fetch-Dest": ["empty"], Referer: ["https://piqo.app/"], "Cf-Ipcountry": ["XX"] }) }),
      logEntry({ ts: 1798500010, uri: "/blog/2025-v2e", ip: "198.51.100.5" }),
      "not json",
    ];
    writeFileSync(log, lines.join("\n") + "\n");

    const res = (await analyticsActions["analytics.ingest"]!.run({ slug: "piqo" }, env.ctx, NO_IO)) as any;
    expect(res.slug).toBe("piqo");
    expect(res.events).toEqual([
      { at: 1798500001000, path: "/pricing", ip: "203.0.113.7", referrer: "google.com", country: "US", userAgent: CHROME_UA },
      { at: 1798500009000, path: "/docs", ip: "198.51.100.4", referrer: "", country: "", userAgent: CHROME_UA },
      { at: 1798500010000, path: "/blog/2025-v2e", ip: "198.51.100.5", referrer: "", country: "", userAgent: CHROME_UA },
    ]);
  });

  it("respects the since cursor and returns empty array when log is missing", async () => {
    const log = join(env.paths.caddyLogDir, "piqo.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(
      log,
      [logEntry({ ts: 1798500001, uri: "/a" }), logEntry({ ts: 1798500005, uri: "/b" })].join("\n") + "\n",
    );

    const res = (await analyticsActions["analytics.ingest"]!.run(
      { slug: "piqo", since: 1798500001000 },
      env.ctx,
      NO_IO,
    )) as any;
    expect(res.events.map((e: any) => e.path)).toEqual(["/b"]);

    const empty = (await analyticsActions["analytics.ingest"]!.run({ slug: "missing" }, env.ctx, NO_IO)) as any;
    expect(empty.events).toEqual([]);
  });

  it("allows /wp-admin when excludeScanners is false (WordPress sites)", async () => {
    const log = join(env.paths.caddyLogDir, "wp.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, logEntry({ ts: 1798500010, uri: "/wp-admin" }) + "\n");

    const filtered = (await analyticsActions["analytics.ingest"]!.run({ slug: "wp", excludeScanners: true }, env.ctx, NO_IO)) as any;
    expect(filtered.events).toEqual([]);

    const allowed = (await analyticsActions["analytics.ingest"]!.run({ slug: "wp", excludeScanners: false }, env.ctx, NO_IO)) as any;
    expect(allowed.events.map((e: any) => e.path)).toEqual(["/wp-admin"]);
  });

  it("enforces browser header invariants and HTML response Content-Type", async () => {
    const log = join(env.paths.caddyLogDir, "invariants.log");
    mkdirSync(dirname(log), { recursive: true });
    const lines = [
      // Missing Accept-Language -> filtered
      logEntry({ ts: 1798500001, uri: "/no-lang", ip: "198.51.100.1", headers: { "User-Agent": [CHROME_UA], "Sec-Fetch-Mode": ["navigate"], "Sec-Fetch-Dest": ["document"] } }),
      // Spoofed Chrome/131 with Accept-Language but missing Sec-Fetch-Mode -> filtered
      logEntry({ ts: 1798500002, uri: "/no-sec-fetch", ip: "198.51.100.2", headers: { "User-Agent": [CHROME_UA], "Accept-Language": ["en-US,en;q=0.9"] } }),
      // Wrong Sec-Fetch-Dest on non-RSC GET -> filtered
      logEntry({ ts: 1798500003, uri: "/fetch-empty", ip: "198.51.100.3", headers: browserHeaders({ "Sec-Fetch-Dest": ["empty"], "Sec-Fetch-Mode": ["cors"] }) }),
      // Non-HTML response Content-Type -> filtered
      logEntry({ ts: 1798500004, uri: "/mcp", ip: "198.51.100.4", respHeaders: { "Content-Type": ["application/json"] } }),
      logEntry({ ts: 1798500005, uri: "/health", ip: "198.51.100.5", respHeaders: { "Content-Type": ["text/plain; charset=utf-8"] } }),
      // Older Safari 16 with Accept-Language (no Sec-Fetch-Mode) + HTML Content-Type -> allowed
      logEntry({ ts: 1798500006, uri: "/safari", ip: "198.51.100.6", headers: { "User-Agent": [SAFARI_16_UA], "Accept-Language": ["en-US"] }, respHeaders: { "Content-Type": ["text/html; charset=utf-8"] } }),
      // 304 Not Modified without Content-Type -> allowed
      logEntry({ ts: 1798500007, uri: "/cached", status: 304, ip: "198.51.100.7" }),
    ];
    writeFileSync(log, lines.join("\n") + "\n");

    const res = (await analyticsActions["analytics.ingest"]!.run({ slug: "invariants" }, env.ctx, NO_IO)) as any;
    expect(res.events.map((e: any) => e.path)).toEqual(["/safari", "/cached"]);
  });

  it("taints scanner IPs across the log window (trap hits, tool UAs, 404 bursts, and asset-less 200 bursts)", async () => {
    const log = join(env.paths.caddyLogDir, "taint.log");
    mkdirSync(dirname(log), { recursive: true });
    const lines = [
      // IP 1 hits /.env BEFORE `since`, then hits `/` and `/mcp` with Chrome headers -> all tainted
      logEntry({ ts: 1798500001, uri: "/.env", status: 404, ip: "198.51.100.10" }),
      logEntry({ ts: 1798500010, uri: "/", ip: "198.51.100.10" }),
      logEntry({ ts: 1798500011, uri: "/mcp", ip: "198.51.100.10" }),
      // IP 2 uses nuclei UA, then swaps to Chrome UA -> tainted
      logEntry({ ts: 1798500012, uri: "/robots.txt", ip: "198.51.100.20", headers: { "User-Agent": ["nuclei - Open-source project"] } }),
      logEntry({ ts: 1798500013, uri: "/", ip: "198.51.100.20" }),
      // IP 3 triggers 5 distinct 404s without assets, then hits `/backup` -> tainted
      logEntry({ ts: 1798500014, uri: "/p1", status: 404, ip: "198.51.100.30" }),
      logEntry({ ts: 1798500015, uri: "/p2", status: 404, ip: "198.51.100.30" }),
      logEntry({ ts: 1798500016, uri: "/p3", status: 404, ip: "198.51.100.30" }),
      logEntry({ ts: 1798500017, uri: "/p4", status: 404, ip: "198.51.100.30" }),
      logEntry({ ts: 1798500018, uri: "/p5", status: 404, ip: "198.51.100.30" }),
      logEntry({ ts: 1798500019, uri: "/backup", ip: "198.51.100.30" }),
      // IP 4 sweeps 5 distinct 200 OK catch-all routes with zero subresources/conditional headers -> tainted
      logEntry({ ts: 1798500020, uri: "/r1", ip: "198.51.100.40" }),
      logEntry({ ts: 1798500021, uri: "/r2", ip: "198.51.100.40" }),
      logEntry({ ts: 1798500022, uri: "/r3", ip: "198.51.100.40" }),
      logEntry({ ts: 1798500023, uri: "/r4", ip: "198.51.100.40" }),
      logEntry({ ts: 1798500024, uri: "/r5", ip: "198.51.100.40" }),
      // IP 5 is a real user visiting 5 pages AND loading JS assets -> kept
      logEntry({ ts: 1798500030, uri: "/home", ip: "198.51.100.50" }),
      logEntry({ ts: 1798500030.1, uri: "/assets/app.js", ip: "198.51.100.50", respHeaders: { "Content-Type": ["application/javascript"] } }),
      logEntry({ ts: 1798500031, uri: "/pricing", ip: "198.51.100.50" }),
      logEntry({ ts: 1798500032, uri: "/docs", ip: "198.51.100.50" }),
      logEntry({ ts: 1798500033, uri: "/faq", ip: "198.51.100.50" }),
      logEntry({ ts: 1798500034, uri: "/contact", ip: "198.51.100.50" }),
    ];
    writeFileSync(log, lines.join("\n") + "\n");

    const res = (await analyticsActions["analytics.ingest"]!.run(
      { slug: "taint", since: 1798500005000 },
      env.ctx,
      NO_IO,
    )) as any;
    expect(res.events.map((e: any) => e.path)).toEqual(["/home", "/pricing", "/docs", "/faq", "/contact"]);
  });

  it("verifies Static SPA visitors via real assets/conditional requests and holds back recent cold hits across tick boundaries", async () => {
    const log = join(env.paths.caddyLogDir, "spa.log");
    mkdirSync(dirname(log), { recursive: true });

    // Initial tick at t = 60_000ms:
    // - 10s+ old bot probe at t=10s (no assets) -> dropped immediately
    // - 10s+ old warm-cache user at t=20s (If-None-Match) -> kept
    // - 10s+ old same-origin click at t=30s -> kept
    // - Missing .js probe returning text/html fallback at t=40s -> does NOT verify IP
    // - Recent cold hit at t=59.95s (still < 10s old) -> held back, blocking later events >= 59.95s
    // - Verified hit at t=59.99s -> also held back cleanly by minPendingAt so cursor doesn't skip 59.95s
    const initial = [
      logEntry({ ts: 10, uri: "/mcp", ip: "198.51.100.1", respHeaders: { "Content-Type": ["text/html"] } }),
      logEntry({ ts: 20, uri: "/warm", ip: "198.51.100.2", headers: browserHeaders({ "If-None-Match": ['"v1"'] }) }),
      logEntry({ ts: 30, uri: "/about", ip: "198.51.100.3", headers: browserHeaders({ Referer: ["https://piqo.app/"] }) }),
      logEntry({ ts: 40, uri: "/backup", ip: "198.51.100.4", respHeaders: { "Content-Type": ["text/html"] } }),
      logEntry({ ts: 40.1, uri: "/missing.js", ip: "198.51.100.4", respHeaders: { "Content-Type": ["text/html; charset=utf-8"] } }),
      logEntry({ ts: 59.95, uri: "/", ip: "198.51.100.5", respHeaders: { "Content-Type": ["text/html"] } }),
      logEntry({ ts: 59.99, uri: "/pricing", ip: "198.51.100.6", respHeaders: { "Content-Type": ["text/html"] } }),
      logEntry({ ts: 59.995, uri: "/assets/index.js", ip: "198.51.100.6", respHeaders: { "Content-Type": ["application/javascript"] } }),
    ];
    writeFileSync(log, initial.join("\n") + "\n");

    const tick1 = (await analyticsActions["analytics.ingest"]!.run(
      { slug: "spa", isSpa: true, since: 0, now: 60_000 },
      env.ctx,
      NO_IO,
    )) as any;
    expect(tick1.events.map((e: any) => e.path)).toEqual(["/warm", "/about"]);

    // Next tick at t = 120_000ms: IP 5's browser fetched /assets/index.js at t = 60.05s!
    // Panel passes since = 30_000 (maxAt from tick1). Both / (59.95s) and /pricing (59.99s) emit once.
    writeFileSync(
      log,
      [
        ...initial,
        logEntry({ ts: 60.05, uri: "/assets/index.js", ip: "198.51.100.5", respHeaders: { "Content-Type": ["application/javascript"] } }),
      ].join("\n") + "\n",
    );

    const tick2 = (await analyticsActions["analytics.ingest"]!.run(
      { slug: "spa", isSpa: true, since: 30_000, now: 120_000 },
      env.ctx,
      NO_IO,
    )) as any;
    expect(tick2.events.map((e: any) => e.path)).toEqual(["/", "/pricing"]);
  });
});
