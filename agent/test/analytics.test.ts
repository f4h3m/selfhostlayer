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

function logEntry(opts: {
  ts: number;
  status?: number;
  method?: string;
  host?: string;
  uri: string;
  ip?: string;
  headers?: Record<string, string[]>;
}) {
  return JSON.stringify({
    level: "info",
    ts: opts.ts,
    msg: "handled request",
    status: opts.status ?? 200,
    request: {
      remote_ip: opts.ip ?? "203.0.113.7",
      client_ip: opts.ip ?? "203.0.113.7",
      method: opts.method ?? "GET",
      host: opts.host ?? "piqo.app",
      uri: opts.uri,
      headers: opts.headers ?? { "User-Agent": [CHROME_UA] },
    },
  });
}

describe("analytics.ingest", () => {
  it("extracts page views and filters out assets, API calls, non-GETs, prefetches, bots, scanners, and self-referrers", async () => {
    const log = join(env.paths.caddyLogDir, "piqo.log");
    mkdirSync(dirname(log), { recursive: true });
    const lines = [
      logEntry({ ts: 1798500001, uri: "/pricing/?utm_source=x.png", headers: { "User-Agent": [CHROME_UA], Referer: ["https://google.com/search?q=piqo"], "Cf-Ipcountry": ["us"] } }),
      logEntry({ ts: 1798500002, uri: "/app.js?v=123" }), // asset with query string -> filtered
      logEntry({ ts: 1798500003, uri: "/_next/static/chunk.js" }), // Next.js internal -> filtered
      logEntry({ ts: 1798500004, uri: "/api/collect", method: "POST" }), // API & POST -> filtered
      logEntry({ ts: 1798500005, uri: "/contact", method: "POST" }), // non-GET -> filtered
      logEntry({ ts: 1798500006, uri: "/about", status: 404 }), // 4xx -> filtered
      logEntry({ ts: 1798500006.5, uri: "/wp-admin", status: 301 }), // redirect -> filtered
      logEntry({ ts: 1798500007, uri: "/docs", headers: { "User-Agent": [CHROME_UA], "Next-Router-Prefetch": ["1"] } }), // prefetch -> filtered
      logEntry({ ts: 1798500008, uri: "/docs", headers: { "User-Agent": ["Googlebot/2.1"] } }), // bot -> filtered
      logEntry({ ts: 1798500008.1, uri: "/docs", headers: { "User-Agent": ["Mozilla/5.0"] } }), // bare UA scraper -> filtered
      logEntry({ ts: 1798500008.2, uri: "/wp-admin" }), // scanner -> filtered
      logEntry({ ts: 1798500008.3, uri: "/ws.php" }), // random .php scanner -> filtered
      logEntry({ ts: 1798500008.35, uri: "/perl.alfa" }), // non-HTML probe extension -> filtered
      logEntry({ ts: 1798500008.36, uri: "/gecko.phpa" }), // .php* probe extension -> filtered
      logEntry({ ts: 1798500008.37, uri: "/.stripe" }), // dotfile probe -> filtered
      logEntry({ ts: 1798500008.371, uri: "//wp" }), // double-slash evasion -> filtered
      logEntry({ ts: 1798500008.372, uri: "//blog" }), // double-slash evasion -> filtered
      logEntry({ ts: 1798500008.3725, uri: "/%2f%2fblog" }), // encoded double-slash evasion -> filtered
      logEntry({ ts: 1798500008.373, uri: "/%2Egit/index" }), // encoded dot -> filtered
      logEntry({ ts: 1798500008.374, uri: "/%252Egit/config" }), // double-encoded dot -> filtered
      logEntry({ ts: 1798500008.375, uri: "/wp" }), // WordPress probe -> filtered
      logEntry({ ts: 1798500008.376, uri: "/wordpress/wp-login.php" }), // WordPress subdir probe -> filtered
      logEntry({ ts: 1798500008.38, uri: "/sites/default/files" }), // scanner dir -> filtered
      logEntry({ ts: 1798500008.39, uri: "/docs", headers: { "User-Agent": [CHROME_UA], Accept: ["*/*"] } }), // non-HTML Accept -> filtered
      logEntry({ ts: 1798500008.4, uri: "/.env" }), // scanner -> filtered
      logEntry({ ts: 1798500008.5, uri: "/.well-known/security.txt" }), // scanner/meta -> filtered
      logEntry({ ts: 1798500009, host: "www.piqo.app", uri: "/docs#section", ip: "198.51.100.4", headers: { "User-Agent": [CHROME_UA], Accept: ["*/*"], Rsc: ["1"], Referer: ["https://piqo.app/"], "Cf-Ipcountry": ["XX"] } }),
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
});
