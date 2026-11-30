import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.LAYER_DB = join(mkdtempSync(join(tmpdir(), "layer-analytics-")), "panel.db");
process.env.LAYER_FAKE_AGENT = "1";

const { db } = await import("./db");
const { readState } = await import("./panel-state");
const { analyticsOverview, analyticsSummary, buildLiveSnapshot, countryFromIp, fetchLiveAnalytics, ingestAnalytics, ingestProject } = await import("./analytics");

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
  });
});
