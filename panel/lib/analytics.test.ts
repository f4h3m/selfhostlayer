import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.LAYER_DB = join(mkdtempSync(join(tmpdir(), "layer-analytics-")), "panel.db");
process.env.LAYER_FAKE_AGENT = "1";

const { db, MIGRATIONS } = await import("./db");
const { readState } = await import("./panel-state");
const {
  analyticsOverview,
  analyticsSummary,
  buildLiveSnapshot,
  countryFromIp,
  exportAnalyticsCsv,
  fetchLiveAnalytics,
  globalAnalyticsOverview,
  ingestAnalytics,
  ingestProject,
  recordCustomEvent,
  recordSpaPageView,
  recordVital,
  trafficSpikeStats,
} = await import("./analytics");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function createTestProject(slug: string): number {
  const res = db()
    .prepare(
      `INSERT INTO projects (slug, repo_owner, repo_name, branch, framework, package_manager, node_version, runtime, domains, created_at)
       VALUES (?, 'owner', ?, 'main', 'nextjs', 'npm', '22', '{}', '["example.com"]', 1000)`,
    )
    .run(slug, slug);
  return Number(res.lastInsertRowid);
}

describe("analytics", () => {
  it("ingests events, deduplicates visitors per hour, persists cursor, and queries overview", async () => {
    const projectId = createTestProject("piqo");
    const now = Date.now();
    // First ingest via FAKE["analytics.ingest"] (returns 5 events: 2 from 203.0.113.24 on / and /docs, 3 others).
    await ingestProject(projectId, "piqo", now);

    const overview = analyticsOverview(projectId, "24h", now);
    expect(overview.totalViews).toBe(5);
    // 203.0.113.24 visited both / and /docs within the same hour -> 4 unique visitors total.
    expect(overview.totalVisitors).toBe(4);
    expect(overview.topPages[0]).toEqual({ label: "/", views: 2, visitors: 2 });
    expect(overview.topReferrers.map((r) => r.label)).toContain("Direct");
    expect(overview.topCountries.map((c) => c.label)).toContain("US");
    expect(overview.timeSeries.length).toBeGreaterThanOrEqual(23);

    const summary = analyticsSummary(projectId, now);
    expect(summary).toEqual({ views: 5, visitors: 4 });

    // Cursor was persisted in panel_state so re-running (even after clearing in-memory cache) does not double-count.
    expect(Number(readState("analytics:since:piqo"))).toBeGreaterThan(0);
    (globalThis as unknown as { layerAnalytics: { lastSince: Map<string, number> } }).layerAnalytics.lastSince.clear();
    await ingestProject(projectId, "piqo", now);
    expect(analyticsOverview(projectId, "24h", now).totalViews).toBe(5);
  });

  it("prunes rows older than 90 days during ingestAnalytics", async () => {
    const projectId = createTestProject("old-app");
    const now = Date.now();
    const oldBucket = Math.floor((now - 95 * DAY) / HOUR) * HOUR;
    const recentBucket = Math.floor((now - 2 * DAY) / HOUR) * HOUR;

    const insertHourly = db().prepare(
      "INSERT INTO analytics_hourly (project_id, bucket, views, visitors) VALUES (?, ?, 10, 5)",
    );
    const insertEvent = db().prepare(
      "INSERT INTO analytics_events (project_id, bucket, path, referrer, country, views, visitors) VALUES (?, ?, '/', '', '', 10, 5)",
    );
    insertHourly.run(projectId, oldBucket);
    insertHourly.run(projectId, recentBucket);
    insertEvent.run(projectId, oldBucket);
    insertEvent.run(projectId, recentBucket);

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await ingestAnalytics(now);
    spy.mockRestore();

    const hourlyRows = db().prepare("SELECT bucket FROM analytics_hourly WHERE project_id = ?").all(projectId) as { bucket: number }[];
    expect(hourlyRows.map((r) => r.bucket)).toContain(recentBucket);
    expect(hourlyRows.map((r) => r.bucket)).not.toContain(oldBucket);

    const eventRows = db().prepare("SELECT bucket FROM analytics_events WHERE project_id = ?").all(projectId) as { bucket: number }[];
    expect(eventRows.map((r) => r.bucket)).toContain(recentBucket);
    expect(eventRows.map((r) => r.bucket)).not.toContain(oldBucket);
  });

  it("returns null summary and empty series when a project has no traffic", () => {
    const projectId = createTestProject("empty-app");
    const now = Date.now();
    expect(analyticsSummary(projectId, now)).toBeNull();
    const overview = analyticsOverview(projectId, "30d", now);
    expect(overview.totalViews).toBe(0);
    expect(overview.totalVisitors).toBe(0);
    expect(overview.timeSeries).toEqual([]);
  });

  it("resolves country codes from public IPs and ignores private/empty IPs", () => {
    expect(countryFromIp("8.8.8.8")).toBe("US");
    expect(countryFromIp("8.8.8.8:443")).toBe("US");
    expect(countryFromIp("103.115.24.1")).toBe("BD");
    expect(countryFromIp("::ffff:8.8.8.8")).toBe("US");
    expect(countryFromIp("127.0.0.1")).toBe("");
    expect(countryFromIp("")).toBe("");
  });

  it("builds a 5-minute live snapshot without exposing raw IPs", async () => {
    const now = Date.UTC(2026, 10, 30, 12, 10, 0);
    const snap = buildLiveSnapshot(
      [
        { at: now - 10 * 60_000, path: "/old", ip: "8.8.8.8", referrer: "", userAgent: "Mozilla/5.0" },
        { at: now - 90_000, path: "/", ip: "8.8.8.8", referrer: "google.com", userAgent: "Mozilla/5.0" },
        { at: now - 30_000, path: "/pricing", ip: "8.8.8.8", referrer: "", userAgent: "Mozilla/5.0" },
        { at: now - 5_000, path: "/", ip: "103.115.24.1", referrer: "github.com", userAgent: "Mozilla/5.0" },
      ],
      now,
    );
    expect(snap.activeVisitors).toBe(2);
    expect(snap.viewsLast5m).toBe(3);
    expect(snap.perMinute).toHaveLength(5);
    expect(snap.activePages[0]).toEqual({ path: "/", views: 2, visitors: 2 });
    expect(snap.recent[0]).toEqual({ at: now - 5_000, path: "/", referrer: "github.com", country: "BD" });
    expect(JSON.stringify(snap)).not.toContain("103.115.24.1");

    const liveFromAgent = await fetchLiveAnalytics("piqo");
    expect(liveFromAgent.viewsLast5m).toBe(5);
    expect(liveFromAgent.activeVisitors).toBe(4);
    expect(liveFromAgent.recent[0]?.referrer).toBe("google.com");
  });

  it("supports device/browser/OS breakdowns, click filters, CSV export, global overview, vitals, custom events, and spike stats", () => {
    const projectId = createTestProject("web-app");
    const now = Date.UTC(2026, 10, 30, 15, 30, 0);
    const hour = Math.floor(now / HOUR) * HOUR;

    // Baseline traffic over 8 prior hours (~10 views/hr) + spike in current hour (150 views)
    const insHourly = db().prepare("INSERT INTO analytics_hourly (project_id, bucket, views, visitors) VALUES (?, ?, ?, ?)");
    for (let i = 1; i <= 8; i++) insHourly.run(projectId, hour - i * HOUR, 10, 8);

    recordSpaPageView(
      projectId,
      {
        at: now - 10_000,
        path: "/pricing",
        ip: "8.8.8.8",
        referrer: "google.com",
        country: "US",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      },
      now,
    );
    recordSpaPageView(
      projectId,
      {
        at: now - 5_000,
        path: "=cmd|'/C calc'!A0",
        ip: "103.115.24.1",
        referrer: "",
        country: "BD",
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1",
      },
      now,
    );
    recordVital(projectId, "LCP", 1200, now);
    recordVital(projectId, "LCP", 1800, now);
    recordCustomEvent(projectId, "signup", now);
    recordCustomEvent(projectId, "signup", now);

    const overview = analyticsOverview(projectId, "24h", now);
    expect(overview.topDevices.map((d) => d.label)).toEqual(expect.arrayContaining(["Desktop", "Mobile"]));
    expect(overview.topBrowsers.map((b) => b.label)).toEqual(expect.arrayContaining(["Chrome", "Safari"]));
    expect(overview.topOS.map((o) => o.label)).toEqual(expect.arrayContaining(["macOS", "iOS"]));
    expect(overview.webVitals).toEqual([{ metric: "LCP", samples: 2, average: 1500 }]);
    expect(overview.customEvents).toEqual([{ name: "signup", count: 2 }]);

    // Dimension filter
    const filtered = analyticsOverview(projectId, "24h", now, { country: "US" });
    expect(filtered.totalViews).toBe(1);
    expect(filtered.topPages).toEqual([{ label: "/pricing", views: 1, visitors: 1 }]);

    // CSV export neutralizes formula injection
    const csv = exportAnalyticsCsv(projectId, "24h", {}, now);
    expect(csv).toContain("hour_utc,path,referrer,country,views,visitors");
    expect(csv).toContain("'=cmd");

    // Global overview aggregates across projects
    const global = globalAnalyticsOverview("24h", now);
    expect(global.totalViews).toBeGreaterThanOrEqual(82);
    expect(global.byProject.some((p) => p.slug === "web-app")).toBe(true);

    // Spike stats
    const spike = trafficSpikeStats(projectId, now);
    expect(spike.baselineHourlyAvg).toBe(10);
    expect(spike.currentHourViews).toBe(2);
  });

  it("cleans up evasion paths in DB migration without deleting /2025, /v2e, or WordPress paths", () => {
    const mem = new DatabaseSync(":memory:");
    for (let i = 0; i < MIGRATIONS.length - 3; i++) {
      mem.exec(MIGRATIONS[i]!);
    }

    const appId = Number(
      mem
        .prepare(
          `INSERT INTO projects (slug, repo_owner, repo_name, branch, framework, package_manager, node_version, runtime, domains, created_at)
           VALUES ('spa', 'owner', 'spa', 'main', 'nextjs', 'npm', '22', '{}', '["spa.test"]', 1000)`,
        )
        .run().lastInsertRowid,
    );
    const wpId = Number(
      mem
        .prepare(
          `INSERT INTO projects (slug, repo_owner, repo_name, branch, framework, package_manager, node_version, runtime, domains, source, catalog_app, created_at)
           VALUES ('wp', 'owner', 'wp', 'main', 'php', 'npm', '22', '{}', '["wp.test"]', 'site', 'wordpress', 1000)`,
        )
        .run().lastInsertRowid,
    );

    const ins = mem.prepare(
      "INSERT INTO analytics_events (project_id, bucket, path, referrer, country, views, visitors) VALUES (?, 1000, ?, '', '', 1, 1)",
    );
    for (const p of ["//wp", "/foo//bar", "/%2Egit/index", "/%252Egit/config", "/wp", "/wp/login", "/wordpress", "/wordpress/admin", "/2025", "/blog/2025-recap", "/v2e", "/pricing"]) {
      ins.run(appId, p);
    }
    ins.run(wpId, "/wp");
    ins.run(wpId, "/wordpress/admin");

    mem.exec(MIGRATIONS[MIGRATIONS.length - 3]!);

    const appPaths = (mem.prepare("SELECT path FROM analytics_events WHERE project_id = ? ORDER BY path").all(appId) as { path: string }[]).map((r) => r.path);
    expect(appPaths).toEqual(["/2025", "/blog/2025-recap", "/pricing", "/v2e"]);

    const wpPaths = (mem.prepare("SELECT path FROM analytics_events WHERE project_id = ? ORDER BY path").all(wpId) as { path: string }[]).map((r) => r.path);
    expect(wpPaths).toEqual(["/wordpress/admin", "/wp"]);
    mem.close();
  });

  it("cleans up catch-all probe paths and low-count /mcp or /backup rows while keeping high-traffic /mcp routes", () => {
    const mem = new DatabaseSync(":memory:");
    for (let i = 0; i < MIGRATIONS.length - 2; i++) {
      mem.exec(MIGRATIONS[i]!);
    }

    const spaId = Number(
      mem
        .prepare(
          `INSERT INTO projects (slug, repo_owner, repo_name, branch, framework, package_manager, node_version, runtime, domains, created_at)
           VALUES ('spa', 'owner', 'spa', 'main', 'vite', 'npm', '22', '{"kind":"static","outputDir":"dist","spa":true}', '["spa.test"]', 1000)`,
        )
        .run().lastInsertRowid,
    );
    const mcpAppId = Number(
      mem
        .prepare(
          `INSERT INTO projects (slug, repo_owner, repo_name, branch, framework, package_manager, node_version, runtime, domains, created_at)
           VALUES ('mcpapp', 'owner', 'mcpapp', 'main', 'nextjs', 'npm', '22', '{}', '["mcp.test"]', 1000)`,
        )
        .run().lastInsertRowid,
    );
    const wpId = Number(
      mem
        .prepare(
          `INSERT INTO projects (slug, repo_owner, repo_name, branch, framework, package_manager, node_version, runtime, domains, source, catalog_app, created_at)
           VALUES ('wp', 'owner', 'wp', 'main', 'php', 'npm', '22', '{}', '["wp.test"]', 'site', 'wordpress', 1000)`,
        )
        .run().lastInsertRowid,
    );

    const ins = mem.prepare(
      "INSERT INTO analytics_events (project_id, bucket, path, referrer, country, views, visitors) VALUES (?, ?, ?, '', '', ?, ?)",
    );
    for (const p of ["/administrator", "/v2/keys", "/storage/sessions", "/storage/framework/sessions", "/php-opcache-status", "/opcache-status", "/debug/pprof", "/telescope", "/horizon", "/server-status", "/swagger-ui", "/mcp", "/backup"]) {
      ins.run(spaId, 1000, p, 1, 1);
    }
    ins.run(spaId, 1000, "/", 24, 20);
    ins.run(mcpAppId, 1000, "/mcp", 12, 10);
    ins.run(wpId, 1000, "/administrator", 2, 2);

    mem.exec(MIGRATIONS[MIGRATIONS.length - 2]!);

    const spaPaths = (mem.prepare("SELECT path FROM analytics_events WHERE project_id = ? ORDER BY path").all(spaId) as { path: string }[]).map((r) => r.path);
    expect(spaPaths).toEqual(["/"]);

    const mcpPaths = (mem.prepare("SELECT path FROM analytics_events WHERE project_id = ? ORDER BY path").all(mcpAppId) as { path: string }[]).map((r) => r.path);
    expect(mcpPaths).toEqual(["/mcp"]);

    const wpPaths = (mem.prepare("SELECT path FROM analytics_events WHERE project_id = ? ORDER BY path").all(wpId) as { path: string }[]).map((r) => r.path);
    expect(wpPaths).toEqual(["/administrator"]);
    mem.close();
  });

  it("cleans up framework debug toolbars, legacy scanner paths, and probe extensions in migration #24", () => {
    const mem = new DatabaseSync(":memory:");
    for (let i = 0; i < MIGRATIONS.length - 1; i++) {
      mem.exec(MIGRATIONS[i]!);
    }

    const spaId = Number(
      mem
        .prepare(
          `INSERT INTO projects (slug, repo_owner, repo_name, branch, framework, package_manager, node_version, runtime, domains, created_at)
           VALUES ('spa', 'owner', 'spa', 'main', 'vite', 'npm', '22', '{"kind":"static","outputDir":"dist","spa":true}', '["spa.test"]', 1000)`,
        )
        .run().lastInsertRowid,
    );

    const ins = mem.prepare(
      "INSERT INTO analytics_events (project_id, bucket, path, referrer, country, views, visitors) VALUES (?, 1000, ?, '', '', 1, 1)",
    );
    for (const p of ["/_debug_toolbar", "/_debugbar/open", "/_profiler", "/_ignition/health-check", "/__clockwork", "/actuator/env", "/autodiscover/autodiscover.xml", "/config.yml", "/backup.zip", "/"]) {
      ins.run(spaId, p);
    }

    mem.exec(MIGRATIONS[MIGRATIONS.length - 1]!);

    const spaPaths = (mem.prepare("SELECT path FROM analytics_events WHERE project_id = ? ORDER BY path").all(spaId) as { path: string }[]).map((r) => r.path);
    expect(spaPaths).toEqual(["/"]);
    mem.close();
  });
});
