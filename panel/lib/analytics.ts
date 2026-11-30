// Website analytics: ingests page-view events from Caddy access logs (via the
// agent's analytics.ingest action) and client beacons (Web Vitals, SPA routes,
// custom events), storing hourly aggregates in SQLite.
import { createHash } from "node:crypto";
import geoip from "geoip-country";
import { agent } from "./agent";
import { db } from "./db";
import { readState, writeState } from "./panel-state";
import { getProjectBySlug, listProjects } from "./projects";
import { parseUserAgent } from "./ua";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RETENTION_MS = 90 * DAY;

// ── State (survives Next.js hot reloads) ────────────────────────────

interface IngestState {
  lastSince: Map<string, number>;
  salt: string;
  saltDay: number;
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

interface ClientKey {
  projectId: number;
  bucket: number;
  device: string;
  browser: string;
  os: string;
}

function stripWww(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, "");
}

function ownHostSet(projectId: number): Set<string> {
  const rows = db()
    .prepare("SELECT host FROM project_domains WHERE project_id = ?")
    .all(projectId) as { host: string }[];
  return new Set(rows.map((r) => stripWww(r.host)));
}

function normaliseReferrer(raw: string, ownHosts: Set<string>): string {
  if (!raw) return "";
  return ownHosts.has(stripWww(raw)) ? "" : raw;
}

function upsertBatch(projectId: number, events: RawEvent[], now: number): void {
  const hourly = new Map<number, { views: number; newVisitors: number }>();
  const groups = new Map<string, { key: BucketKey; views: number; newVisitors: number }>();
  const clients = new Map<string, { key: ClientKey; views: number; newVisitors: number }>();
  const ownHosts = ownHostSet(projectId);

  for (const e of events) {
    const bucket = Math.floor(e.at / HOUR) * HOUR;
    const country = (e.country || countryFromIp(e.ip)).toUpperCase();
    const referrer = normaliseReferrer(e.referrer, ownHosts);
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

    const groupKey = `${bucket}\0${e.path}\0${referrer}\0${country}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { key: { projectId, bucket, path: e.path, referrer, country }, views: 0, newVisitors: 0 };
      groups.set(groupKey, group);
    }
    group.views++;
    if (isNewVisitor(bucket, `e:${projectId}:${groupKey}:${ipHash}`)) {
      group.newVisitors++;
    }

    const ua = parseUserAgent(e.userAgent);
    const clientKey = `${bucket}\0${ua.device}\0${ua.browser}\0${ua.os}`;
    let client = clients.get(clientKey);
    if (!client) {
      client = { key: { projectId, bucket, ...ua }, views: 0, newVisitors: 0 };
      clients.set(clientKey, client);
    }
    client.views++;
    if (isNewVisitor(bucket, `c:${projectId}:${clientKey}:${ipHash}`)) {
      client.newVisitors++;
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
  const upsertClient = db().prepare(
    `INSERT INTO analytics_clients (project_id, bucket, device, browser, os, views, visitors)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, bucket, device, browser, os)
     DO UPDATE SET views = views + excluded.views, visitors = visitors + excluded.visitors`,
  );

  for (const [bucket, h] of hourly) {
    upsertHourly.run(projectId, bucket, h.views, h.newVisitors);
  }
  for (const { key, views, newVisitors } of groups.values()) {
    upsertEvent.run(key.projectId, key.bucket, key.path, key.referrer, key.country, views, newVisitors);
  }
  for (const { key, views, newVisitors } of clients.values()) {
    upsertClient.run(key.projectId, key.bucket, key.device, key.browser, key.os, views, newVisitors);
  }
}

/**
 * Called by the monitor every minute. Fetches new access-log events for every
 * project, aggregates hourly totals/breakdowns, and prunes rows older than 90 days.
 */
export async function ingestAnalytics(now = Date.now()): Promise<void> {
  const projects = listProjects();
  for (const p of projects) {
    try {
      const excludeScanners = !(p.source === "site" && p.catalogApp === "wordpress");
      const isSpa = p.runtime.kind === "static" && p.runtime.spa === true;
      await ingestProject(p.id, p.slug, now, excludeScanners, isSpa);
    } catch (err) {
      console.error(`analytics: ingest failed for ${p.slug}:`, (err as Error).message);
    }
  }
  pruneSeenVisitors(now);
  const cutoff = now - RETENTION_MS;
  for (const table of ["analytics_hourly", "analytics_events", "analytics_clients", "analytics_vitals", "analytics_custom_events"]) {
    db().prepare(`DELETE FROM ${table} WHERE bucket < ?`).run(cutoff);
  }
}

export async function ingestProject(projectId: number, slug: string, now = Date.now(), excludeScanners = true, isSpa = false): Promise<void> {
  const since = getLastSince(slug);
  const { events } = await agent<{ slug: string; events: RawEvent[] }>(
    "analytics.ingest",
    { slug, since, limit: 5000, excludeScanners, isSpa, now },
  );
  const fresh = events.filter((e) => e.at > since);
  if (fresh.length === 0) return;

  let maxAt = since;
  for (const e of fresh) {
    if (e.at > maxAt) maxAt = e.at;
  }

  db().exec("BEGIN");
  try {
    upsertBatch(projectId, fresh, now);
    setLastSince(slug, maxAt);
    db().exec("COMMIT");
  } catch (err) {
    db().exec("ROLLBACK");
    throw err;
  }
}

// ── Client beacon ingestion (Web Vitals, SPA routes, custom events) ─

export const VITAL_METRICS = ["LCP", "INP", "CLS", "TTFB", "FCP"] as const;
export type VitalMetric = (typeof VITAL_METRICS)[number];

export function recordVital(projectId: number, metric: VitalMetric, value: number, now = Date.now()): void {
  if (!Number.isFinite(value) || value < 0) return;
  const bucket = Math.floor(now / HOUR) * HOUR;
  db()
    .prepare(
      `INSERT INTO analytics_vitals (project_id, bucket, metric, samples, sum_val)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (project_id, bucket, metric)
       DO UPDATE SET samples = samples + 1, sum_val = sum_val + excluded.sum_val`,
    )
    .run(projectId, bucket, metric, value);
}

export function recordCustomEvent(projectId: number, name: string, now = Date.now()): void {
  const clean = name.trim().slice(0, 80);
  if (!clean) return;
  const bucket = Math.floor(now / HOUR) * HOUR;
  db()
    .prepare(
      `INSERT INTO analytics_custom_events (project_id, bucket, name, count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT (project_id, bucket, name)
       DO UPDATE SET count = count + 1`,
    )
    .run(projectId, bucket, clean);
}

export function recordSpaPageView(projectId: number, event: RawEvent, now = Date.now()): void {
  db().exec("BEGIN");
  try {
    upsertBatch(projectId, [event], now);
    db().exec("COMMIT");
  } catch (err) {
    db().exec("ROLLBACK");
    throw err;
  }
}

// ── Query ───────────────────────────────────────────────────────────

export type AnalyticsRange = "24h" | "7d" | "30d";

export interface AnalyticsFilters {
  path?: string;
  referrer?: string;
  country?: string;
}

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

export interface VitalSummary {
  metric: VitalMetric;
  average: number;
  samples: number;
}

export interface CustomEventSummary {
  name: string;
  count: number;
}

export interface AnalyticsOverview {
  totalViews: number;
  totalVisitors: number;
  timeSeries: AnalyticsPoint[];
  topPages: TopEntry[];
  topReferrers: TopEntry[];
  topCountries: TopEntry[];
  topDevices: TopEntry[];
  topBrowsers: TopEntry[];
  topOS: TopEntry[];
  webVitals: VitalSummary[];
  customEvents: CustomEventSummary[];
}

function rangeMs(range: AnalyticsRange): number {
  return range === "24h" ? DAY : range === "7d" ? 7 * DAY : 30 * DAY;
}

function bucketSize(range: AnalyticsRange): number {
  return range === "24h" ? HOUR : DAY;
}

function zeroFillSeries(tsRows: { ts: number; views: number; visitors: number }[], from: number, now: number, step: number, hasData: boolean): AnalyticsPoint[] {
  if (!hasData) return [];
  const byTs = new Map(tsRows.map((r) => [r.ts, r]));
  const first = Math.ceil(from / step) * step;
  const last = Math.floor(now / step) * step;
  const out: AnalyticsPoint[] = [];
  for (let ts = first; ts <= last; ts += step) {
    const row = byTs.get(ts);
    out.push({ at: ts, views: row?.views ?? 0, visitors: row?.visitors ?? 0 });
  }
  return out;
}

function eventWhere(projectId: number, sinceBucket: number, filters: AnalyticsFilters): { sql: string; args: (string | number)[] } {
  const clauses = ["project_id = ?", "bucket >= ?"];
  const args: (string | number)[] = [projectId, sinceBucket];
  if (filters.path !== undefined) {
    clauses.push("path = ?");
    args.push(filters.path);
  }
  if (filters.referrer !== undefined) {
    clauses.push("referrer = ?");
    args.push(filters.referrer === "Direct" ? "" : filters.referrer);
  }
  if (filters.country !== undefined) {
    clauses.push("country = ?");
    args.push(filters.country === "Unknown" ? "" : filters.country);
  }
  return { sql: clauses.join(" AND "), args };
}

export function analyticsOverview(projectId: number, range: AnalyticsRange, now = Date.now(), filters: AnalyticsFilters = {}): AnalyticsOverview {
  const from = now - rangeMs(range);
  const step = bucketSize(range);
  const sinceBucket = Math.floor(from / HOUR) * HOUR;
  const hasFilters = filters.path !== undefined || filters.referrer !== undefined || filters.country !== undefined;
  const w = eventWhere(projectId, sinceBucket, filters);

  // Use site-wide hourly table when unfiltered for accurate multi-page visitor deduplication.
  const tsRows = (hasFilters
    ? db()
        .prepare(`SELECT (bucket / ?) * ? AS ts, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_events WHERE ${w.sql} GROUP BY ts ORDER BY ts`)
        .all(step, step, ...w.args)
    : db()
        .prepare("SELECT (bucket / ?) * ? AS ts, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_hourly WHERE project_id = ? AND bucket >= ? GROUP BY ts ORDER BY ts")
        .all(step, step, projectId, sinceBucket)) as { ts: number; views: number; visitors: number }[];

  const totals = (hasFilters
    ? db().prepare(`SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors FROM analytics_events WHERE ${w.sql}`).get(...w.args)
    : db().prepare("SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors FROM analytics_hourly WHERE project_id = ? AND bucket >= ?").get(projectId, sinceBucket)) as { views: number; visitors: number };

  const timeSeries = zeroFillSeries(tsRows, from, now, step, totals.views > 0);

  const topPages = db()
    .prepare(`SELECT path AS label, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_events WHERE ${w.sql} GROUP BY path ORDER BY views DESC LIMIT 10`)
    .all(...w.args) as unknown as TopEntry[];

  const topReferrers = db()
    .prepare(
      `SELECT CASE
                WHEN referrer = '' OR EXISTS (
                  SELECT 1 FROM project_domains d
                  WHERE d.project_id = analytics_events.project_id
                    AND (d.host = analytics_events.referrer OR 'www.' || d.host = analytics_events.referrer OR d.host = 'www.' || analytics_events.referrer)
                ) THEN 'Direct'
                ELSE referrer
              END AS label,
              SUM(views) AS views, SUM(visitors) AS visitors
       FROM analytics_events WHERE ${w.sql}
       GROUP BY label ORDER BY views DESC LIMIT 10`,
    )
    .all(...w.args) as unknown as TopEntry[];

  const topCountries = db()
    .prepare(`SELECT CASE WHEN country = '' THEN 'Unknown' ELSE country END AS label, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_events WHERE ${w.sql} GROUP BY country ORDER BY views DESC LIMIT 10`)
    .all(...w.args) as unknown as TopEntry[];

  const topDevices = db()
    .prepare("SELECT device AS label, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_clients WHERE project_id = ? AND bucket >= ? GROUP BY device ORDER BY views DESC LIMIT 10")
    .all(projectId, sinceBucket) as unknown as TopEntry[];

  const topBrowsers = db()
    .prepare("SELECT browser AS label, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_clients WHERE project_id = ? AND bucket >= ? GROUP BY browser ORDER BY views DESC LIMIT 10")
    .all(projectId, sinceBucket) as unknown as TopEntry[];

  const topOS = db()
    .prepare("SELECT os AS label, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_clients WHERE project_id = ? AND bucket >= ? GROUP BY os ORDER BY views DESC LIMIT 10")
    .all(projectId, sinceBucket) as unknown as TopEntry[];

  const vitalRows = db()
    .prepare("SELECT metric, SUM(samples) AS samples, SUM(sum_val) AS sum_val FROM analytics_vitals WHERE project_id = ? AND bucket >= ? GROUP BY metric")
    .all(projectId, sinceBucket) as unknown as { metric: VitalMetric; samples: number; sum_val: number }[];
  const byMetric = new Map(vitalRows.map((r) => [r.metric, r]));
  const webVitals: VitalSummary[] = VITAL_METRICS.flatMap((m) => {
    const r = byMetric.get(m);
    return r && r.samples > 0 ? [{ metric: m, samples: r.samples, average: r.sum_val / r.samples }] : [];
  });

  const customEvents = db()
    .prepare("SELECT name, SUM(count) AS count FROM analytics_custom_events WHERE project_id = ? AND bucket >= ? GROUP BY name ORDER BY count DESC LIMIT 15")
    .all(projectId, sinceBucket) as unknown as CustomEventSummary[];

  return {
    totalViews: totals.views,
    totalVisitors: totals.visitors,
    timeSeries,
    topPages,
    topReferrers,
    topCountries,
    topDevices,
    topBrowsers,
    topOS,
    webVitals,
    customEvents,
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

// ── Global cross-project analytics ──────────────────────────────────

export interface ProjectTrafficRow {
  slug: string;
  views: number;
  visitors: number;
}

export interface GlobalAnalyticsOverview {
  totalViews: number;
  totalVisitors: number;
  timeSeries: AnalyticsPoint[];
  byProject: ProjectTrafficRow[];
  topPages: { slug: string; path: string; views: number; visitors: number }[];
  topReferrers: TopEntry[];
  topCountries: TopEntry[];
}

export function globalAnalyticsOverview(range: AnalyticsRange, now = Date.now()): GlobalAnalyticsOverview {
  const from = now - rangeMs(range);
  const step = bucketSize(range);
  const sinceBucket = Math.floor(from / HOUR) * HOUR;

  const tsRows = db()
    .prepare("SELECT (bucket / ?) * ? AS ts, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_hourly WHERE bucket >= ? GROUP BY ts ORDER BY ts")
    .all(step, step, sinceBucket) as { ts: number; views: number; visitors: number }[];

  const totals = db()
    .prepare("SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors FROM analytics_hourly WHERE bucket >= ?")
    .get(sinceBucket) as { views: number; visitors: number };

  const byProject = db()
    .prepare(
      `SELECT p.slug, COALESCE(SUM(h.views), 0) AS views, COALESCE(SUM(h.visitors), 0) AS visitors
       FROM projects p
       LEFT JOIN analytics_hourly h ON h.project_id = p.id AND h.bucket >= ?
       GROUP BY p.id
       ORDER BY views DESC, p.slug ASC`,
    )
    .all(sinceBucket) as unknown as ProjectTrafficRow[];

  const topPages = db()
    .prepare(
      `SELECT p.slug, e.path, SUM(e.views) AS views, SUM(e.visitors) AS visitors
       FROM analytics_events e
       JOIN projects p ON p.id = e.project_id
       WHERE e.bucket >= ?
       GROUP BY p.id, e.path
       ORDER BY views DESC LIMIT 12`,
    )
    .all(sinceBucket) as unknown as { slug: string; path: string; views: number; visitors: number }[];

  const topReferrers = db()
    .prepare(
      `SELECT CASE
                WHEN referrer = '' OR EXISTS (
                  SELECT 1 FROM project_domains d
                  WHERE d.project_id = analytics_events.project_id
                    AND (d.host = analytics_events.referrer OR 'www.' || d.host = analytics_events.referrer OR d.host = 'www.' || analytics_events.referrer)
                ) THEN 'Direct'
                ELSE referrer
              END AS label,
              SUM(views) AS views, SUM(visitors) AS visitors
       FROM analytics_events WHERE bucket >= ?
       GROUP BY label ORDER BY views DESC LIMIT 10`,
    )
    .all(sinceBucket) as unknown as TopEntry[];

  const topCountries = db()
    .prepare("SELECT CASE WHEN country = '' THEN 'Unknown' ELSE country END AS label, SUM(views) AS views, SUM(visitors) AS visitors FROM analytics_events WHERE bucket >= ? GROUP BY country ORDER BY views DESC LIMIT 10")
    .all(sinceBucket) as unknown as TopEntry[];

  return {
    totalViews: totals.views,
    totalVisitors: totals.visitors,
    timeSeries: zeroFillSeries(tsRows, from, now, step, totals.views > 0),
    byProject,
    topPages,
    topReferrers,
    topCountries,
  };
}

// ── CSV Export ──────────────────────────────────────────────────────

function csvCell(val: string | number): string {
  const s = String(val);
  // Neutralize spreadsheet formula prefixes (=, +, -, @) and escape quotes.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function exportAnalyticsCsv(projectId: number, range: AnalyticsRange, filters: AnalyticsFilters = {}, now = Date.now()): string {
  const sinceBucket = Math.floor((now - rangeMs(range)) / HOUR) * HOUR;
  const w = eventWhere(projectId, sinceBucket, filters);
  const rows = db()
    .prepare(`SELECT bucket, path, referrer, country, views, visitors FROM analytics_events WHERE ${w.sql} ORDER BY bucket DESC, views DESC`)
    .all(...w.args) as { bucket: number; path: string; referrer: string; country: string; views: number; visitors: number }[];

  const lines = ["hour_utc,path,referrer,country,views,visitors"];
  for (const r of rows) {
    lines.push([
      csvCell(new Date(r.bucket).toISOString()),
      csvCell(r.path),
      csvCell(r.referrer || "Direct"),
      csvCell(r.country || "Unknown"),
      r.views,
      r.visitors,
    ].join(","));
  }
  return lines.join("\n") + "\n";
}

// ── Spike baseline & Weekly digest helpers ──────────────────────────

/** Current hour's views vs trailing 7-day average hourly views (excluding current hour). */
export function trafficSpikeStats(projectId: number, now = Date.now()): { currentHourViews: number; baselineHourlyAvg: number } {
  const currentBucket = Math.floor(now / HOUR) * HOUR;
  const weekAgo = currentBucket - 7 * DAY;
  const curr = db()
    .prepare("SELECT COALESCE(views, 0) AS views FROM analytics_hourly WHERE project_id = ? AND bucket = ?")
    .get(projectId, currentBucket) as { views: number } | undefined;
  const base = db()
    .prepare("SELECT AVG(views) AS avg_views, COUNT(*) AS hours FROM analytics_hourly WHERE project_id = ? AND bucket >= ? AND bucket < ?")
    .get(projectId, weekAgo, currentBucket) as { avg_views: number | null; hours: number };
  return {
    currentHourViews: curr?.views ?? 0,
    baselineHourlyAvg: base.hours >= 6 && base.avg_views !== null ? base.avg_views : 0,
  };
}

// ── Live (last 5 minutes) ───────────────────────────────────────────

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

export function buildLiveSnapshot(events: RawEvent[], now = Date.now(), ownHosts = new Set<string>()): LiveSnapshot {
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
        referrer: normaliseReferrer(e.referrer, ownHosts) || "Direct",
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

export async function fetchLiveAnalytics(slug: string, now = Date.now(), excludeScanners = true, isSpa = false): Promise<LiveSnapshot> {
  const { events } = await agent<{ slug: string; events: RawEvent[] }>(
    "analytics.ingest",
    { slug, since: now - LIVE_WINDOW_MS, limit: 2000, excludeScanners, isSpa, now },
  );
  const project = getProjectBySlug(slug);
  return buildLiveSnapshot(events, now, project ? ownHostSet(project.id) : new Set());
}
