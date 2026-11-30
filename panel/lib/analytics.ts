// Website analytics: ingests page-view events from Caddy access logs (via the
// agent's analytics.ingest action) and stores hourly aggregates in SQLite.
// Queried by the Analytics page for time series, top pages, referrers and countries.
import { createHash } from "node:crypto";
import geoip from "geoip-country";
import { agent } from "./agent";
import { db } from "./db";
import { readState, writeState } from "./panel-state";
import { listProjects } from "./projects";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RETENTION_MS = 90 * DAY;

// ── State (survives Next.js hot reloads) ────────────────────────────

interface IngestState {
  /** Last ingested timestamp per slug (unix ms), hydrated from panel_state. */
  lastSince: Map<string, number>;
  /** Daily-rotating salt for IP hashing. */
  salt: string;
  saltDay: number;
  /** Hashed visitor keys already counted in each recent hourly bucket, to avoid double-counting across 1-min ticks. */
  seenVisitors: Map<number, Set<string>>;
}

const g = globalThis as unknown as { layerAnalytics?: IngestState };
const state: IngestState = (g.layerAnalytics ??= {
  lastSince: new Map(),
  salt: createHash("sha256").update(String(Math.random())).digest("hex"),
  saltDay: Math.floor(Date.now() / DAY),
  seenVisitors: new Map(),
});
if (!(state.lastSince instanceof Map)) state.lastSince = new Map();
if (!(state.seenVisitors instanceof Map)) state.seenVisitors = new Map();

function hashIp(ip: string, now = Date.now()): string {
  const today = Math.floor(now / DAY);
  if (today !== state.saltDay) {
    state.salt = createHash("sha256").update(String(Math.random())).digest("hex");
    state.saltDay = today;
  }
  return createHash("sha256").update(`${ip}:${state.salt}`).digest("hex").slice(0, 16);
}

export function countryFromIp(ip: string): string {
  if (!ip) return "";
  const clean = ip.includes(".") && ip.includes(":") && !ip.startsWith("::") ? ip.split(":")[0]! : ip;
  const hit = geoip.lookup(clean);
  return hit?.country ? hit.country.toUpperCase() : "";
}

function getLastSince(slug: string): number {
  const cached = state.lastSince.get(slug);
  if (cached !== undefined) return cached;
  const stored = Number(readState(`analytics:since:${slug}`) ?? "0");
  const val = Number.isFinite(stored) && stored > 0 ? stored : 0;
  state.lastSince.set(slug, val);
  return val;
}

function setLastSince(slug: string, value: number): void {
  state.lastSince.set(slug, value);
  writeState(`analytics:since:${slug}`, String(value));
}

function isNewVisitor(bucket: number, key: string): boolean {
  let set = state.seenVisitors.get(bucket);
  if (!set) {
    set = new Set();
    state.seenVisitors.set(bucket, set);
  }
  if (set.has(key)) return false;
  set.add(key);
  return true;
}

function pruneSeenVisitors(now = Date.now()): void {
  const cutoff = Math.floor((now - 2 * HOUR) / HOUR) * HOUR;
  for (const bucket of state.seenVisitors.keys()) {
    if (bucket < cutoff) state.seenVisitors.delete(bucket);
  }
}

// ── Ingest ──────────────────────────────────────────────────────────

export interface RawEvent {
  at: number;
  path: string;
  ip: string;
  referrer: string;
  country?: string;
  userAgent: string;
}

interface BucketKey {
  projectId: number;
  bucket: number;
  path: string;
  referrer: string;
  country: string;
}

/**
 * Called by the monitor every minute. For every project, fetches new access-log
 * events from the agent, deduplicates visitors by hashed IP per hour, and
 * UPSERTs counts into analytics_hourly and analytics_events. Old rows are pruned.
 */
export async function ingestAnalytics(now = Date.now()): Promise<void> {
  const projects = listProjects();
  for (const p of projects) {
    try {
      await ingestProject(p.id, p.slug, now);
    } catch (err) {
      console.error(`analytics: ingest failed for ${p.slug}:`, (err as Error).message);
    }
  }
  pruneSeenVisitors(now);
  const cutoff = now - RETENTION_MS;
  db().prepare("DELETE FROM analytics_hourly WHERE bucket < ?").run(cutoff);
  db().prepare("DELETE FROM analytics_events WHERE bucket < ?").run(cutoff);
}

export async function ingestProject(projectId: number, slug: string, now = Date.now()): Promise<void> {
  const since = getLastSince(slug);
  const { events } = await agent<{ slug: string; events: RawEvent[] }>(
    "analytics.ingest",
    { slug, since, limit: 5000 },
  );
  const fresh = events.filter((e) => e.at > since);
  if (fresh.length === 0) return;

  let maxAt = since;
  for (const e of fresh) {
    if (e.at > maxAt) maxAt = e.at;
  }

  // Group both site-wide hourly totals and per-(path, referrer, country) breakdowns.
  const hourly = new Map<number, { views: number; newVisitors: number }>();
  const groups = new Map<string, { key: BucketKey; views: number; newVisitors: number }>();

  for (const e of fresh) {
    const bucket = Math.floor(e.at / HOUR) * HOUR;
    const country = (e.country || countryFromIp(e.ip)).toUpperCase();
    const ipHash = hashIp(e.ip, now);

    let hourEntry = hourly.get(bucket);
    if (!hourEntry) {
      hourEntry = { views: 0, newVisitors: 0 };
      hourly.set(bucket, hourEntry);
    }
    hourEntry.views++;
    if (isNewVisitor(bucket, `p:${projectId}:${ipHash}`)) {
      hourEntry.newVisitors++;
    }

    const groupKey = `${bucket}\0${e.path}\0${e.referrer}\0${country}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { key: { projectId, bucket, path: e.path, referrer: e.referrer, country }, views: 0, newVisitors: 0 };
      groups.set(groupKey, group);
    }
    group.views++;
    if (isNewVisitor(bucket, `e:${projectId}:${groupKey}:${ipHash}`)) {
      group.newVisitors++;
    }
  }

  const upsertHourly = db().prepare(
    `INSERT INTO analytics_hourly (project_id, bucket, views, visitors)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (project_id, bucket)
     DO UPDATE SET views = views + excluded.views, visitors = visitors + excluded.visitors`,
  );
  const upsertEvent = db().prepare(
    `INSERT INTO analytics_events (project_id, bucket, path, referrer, country, views, visitors)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, bucket, path, referrer, country)
     DO UPDATE SET views = views + excluded.views, visitors = visitors + excluded.visitors`,
  );

  db().exec("BEGIN");
  try {
    for (const [bucket, h] of hourly) {
      upsertHourly.run(projectId, bucket, h.views, h.newVisitors);
    }
    for (const { key, views, newVisitors } of groups.values()) {
      upsertEvent.run(key.projectId, key.bucket, key.path, key.referrer, key.country, views, newVisitors);
    }
    setLastSince(slug, maxAt);
    db().exec("COMMIT");
  } catch (err) {
    db().exec("ROLLBACK");
    throw err;
  }
}

// ── Query ───────────────────────────────────────────────────────────

export type AnalyticsRange = "24h" | "7d" | "30d";

export interface AnalyticsPoint {
  at: number;
  views: number;
  visitors: number;
}

export interface TopEntry {
  label: string;
  views: number;
  visitors: number;
}

export interface AnalyticsOverview {
  totalViews: number;
  totalVisitors: number;
  timeSeries: AnalyticsPoint[];
  topPages: TopEntry[];
  topReferrers: TopEntry[];
  topCountries: TopEntry[];
}

function rangeMs(range: AnalyticsRange): number {
  return range === "24h" ? DAY : range === "7d" ? 7 * DAY : 30 * DAY;
}

function bucketSize(range: AnalyticsRange): number {
  return range === "24h" ? HOUR : DAY;
}

export function analyticsOverview(projectId: number, range: AnalyticsRange, now = Date.now()): AnalyticsOverview {
  const from = now - rangeMs(range);
  const step = bucketSize(range);
  const sinceBucket = Math.floor(from / HOUR) * HOUR;

  // Time series & totals from site-wide hourly rollups.
  const tsRows = db()
    .prepare(
      `SELECT (bucket / ?) * ? AS ts, SUM(views) AS views, SUM(visitors) AS visitors
       FROM analytics_hourly
       WHERE project_id = ? AND bucket >= ?
       GROUP BY ts ORDER BY ts`,
    )
    .all(step, step, projectId, sinceBucket) as { ts: number; views: number; visitors: number }[];

  const totals = db()
    .prepare(
      `SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors
       FROM analytics_hourly WHERE project_id = ? AND bucket >= ?`,
    )
    .get(projectId, sinceBucket) as { views: number; visitors: number };

  // Zero-fill buckets in [from, now] when there is data so charts render a continuous curve.
  const timeSeries: AnalyticsPoint[] = [];
  if (totals.views > 0) {
    const byTs = new Map(tsRows.map((r) => [r.ts, r]));
    const first = Math.ceil(from / step) * step;
    const last = Math.floor(now / step) * step;
    for (let ts = first; ts <= last; ts += step) {
      const row = byTs.get(ts);
      timeSeries.push({ at: ts, views: row?.views ?? 0, visitors: row?.visitors ?? 0 });
    }
  }

  // Top pages.
  const topPages = db()
    .prepare(
      `SELECT path AS label, SUM(views) AS views, SUM(visitors) AS visitors
       FROM analytics_events WHERE project_id = ? AND bucket >= ?
       GROUP BY path ORDER BY views DESC LIMIT 10`,
    )
    .all(projectId, sinceBucket) as unknown as TopEntry[];

  // Top referrers.
  const topReferrers = db()
    .prepare(
      `SELECT CASE WHEN referrer = '' THEN 'Direct' ELSE referrer END AS label,
              SUM(views) AS views, SUM(visitors) AS visitors
       FROM analytics_events WHERE project_id = ? AND bucket >= ?
       GROUP BY referrer ORDER BY views DESC LIMIT 10`,
    )
    .all(projectId, sinceBucket) as unknown as TopEntry[];

  // Top countries.
  const topCountries = db()
    .prepare(
      `SELECT CASE WHEN country = '' THEN 'Unknown' ELSE country END AS label,
              SUM(views) AS views, SUM(visitors) AS visitors
       FROM analytics_events WHERE project_id = ? AND bucket >= ?
       GROUP BY country ORDER BY views DESC LIMIT 10`,
    )
    .all(projectId, sinceBucket) as unknown as TopEntry[];

  return {
    totalViews: totals.views,
    totalVisitors: totals.visitors,
    timeSeries,
    topPages,
    topReferrers,
    topCountries,
  };
}

/** Quick summary for the project overview: views and visitors in the last 24 hours. */
export function analyticsSummary(projectId: number, now = Date.now()): { views: number; visitors: number } | null {
  const since = Math.floor((now - DAY) / HOUR) * HOUR;
  const row = db()
    .prepare(
      `SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors
       FROM analytics_hourly WHERE project_id = ? AND bucket >= ?`,
    )
    .get(projectId, since) as { views: number; visitors: number };
  if (row.views === 0 && row.visitors === 0) return null;
  return row;
}

// ── Live (last 5 minutes) ───────────────────────────────────────────

const MINUTE = 60_000;
export const LIVE_WINDOW_MS = 5 * MINUTE;

export interface LiveVisit {
  at: number;
  path: string;
  referrer: string;
  country: string;
}

export interface LiveSnapshot {
  at: number;
  activeVisitors: number;
  viewsLast5m: number;
  perMinute: { at: number; views: number }[];
  activePages: { path: string; views: number; visitors: number }[];
  recent: LiveVisit[];
}

/**
 * Pure aggregator for the real-time 5-minute live view. Never exposes raw IPs
 * (visitors are deduplicated via daily-salted IP hashes) and never writes to DB.
 */
export function buildLiveSnapshot(events: RawEvent[], now = Date.now()): LiveSnapshot {
  const windowStart = now - LIVE_WINDOW_MS;
  const recentEvents = events
    .filter((e) => e.at >= windowStart && e.at <= now + MINUTE)
    .sort((a, b) => b.at - a.at);

  const uniqueVisitors = new Set<string>();
  const currentMin = Math.floor(now / MINUTE) * MINUTE;
  const minuteCounts = new Map<number, number>();
  for (let i = 4; i >= 0; i--) minuteCounts.set(currentMin - i * MINUTE, 0);

  const pageMap = new Map<string, { views: number; ips: Set<string> }>();
  const recent: LiveVisit[] = [];

  for (const e of recentEvents) {
    const ipHash = hashIp(e.ip, now);
    uniqueVisitors.add(ipHash);

    const minBucket = Math.floor(e.at / MINUTE) * MINUTE;
    if (minuteCounts.has(minBucket)) {
      minuteCounts.set(minBucket, minuteCounts.get(minBucket)! + 1);
    }

    let page = pageMap.get(e.path);
    if (!page) {
      page = { views: 0, ips: new Set() };
      pageMap.set(e.path, page);
    }
    page.views++;
    page.ips.add(ipHash);

    if (recent.length < 15) {
      recent.push({
        at: e.at,
        path: e.path,
        referrer: e.referrer || "Direct",
        country: (e.country || countryFromIp(e.ip)).toUpperCase() || "Unknown",
      });
    }
  }

  const perMinute = [...minuteCounts.entries()].map(([at, views]) => ({ at, views }));
  const activePages = [...pageMap.entries()]
    .map(([path, p]) => ({ path, views: p.views, visitors: p.ips.size }))
    .sort((a, b) => b.views - a.views || b.visitors - a.visitors)
    .slice(0, 6);

  return {
    at: now,
    activeVisitors: uniqueVisitors.size,
    viewsLast5m: recentEvents.length,
    perMinute,
    activePages,
    recent,
  };
}

/** Fetches the last 5 minutes of page views from the agent and builds a live snapshot. */
export async function fetchLiveAnalytics(slug: string, now = Date.now()): Promise<LiveSnapshot> {
  const { events } = await agent<{ slug: string; events: RawEvent[] }>(
    "analytics.ingest",
    { slug, since: now - LIVE_WINDOW_MS, limit: 2000 },
  );
  return buildLiveSnapshot(events, now);
}
