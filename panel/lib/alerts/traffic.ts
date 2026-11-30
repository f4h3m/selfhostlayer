// Traffic-based alerts (5xx error-rate surges, hourly traffic spikes) and
// the weekly traffic digest sent to configured alert channels.
import { agent } from "../agent";
import { globalAnalyticsOverview, trafficSpikeStats } from "../analytics";
import { boxConfig } from "../box";
import { readState, writeState } from "../panel-state";
import { listProjects } from "../projects";
import { notifyAll, openIncident, raise, resolve } from "./engine";
import { errorRateVerdict, spikeVerdict } from "./rules";

const FIVE_MIN = 5 * 60_000;
const WEEK_MS = 7 * 24 * 3_600_000;
const DIGEST_STATE_KEY = "analytics:last-digest";

const panelUrl = (path: string) => {
  try {
    return `https://${boxConfig().panelHost}${path}`;
  } catch {
    return path;
  }
};

interface TailRequest {
  at: number;
  status: number;
}

export async function checkTrafficAlerts(now = Date.now()): Promise<void> {
  const since = now - FIVE_MIN;
  for (const p of listProjects()) {
    // 1. 5xx error rate over the last 5 minutes
    const tail = await agent<{ requests: TailRequest[] }>("requests.tail", { slug: p.slug, limit: 500 }).catch(() => null);
    if (tail) {
      const recent = tail.requests.filter((r) => r.at >= since);
      const errors5xx = recent.filter((r) => r.status >= 500).length;
      const errKey = `err5xx:${p.slug}`;
      const v = errorRateVerdict(recent.length, errors5xx, !!openIncident(errKey));
      if (v === "alert") {
        const pct = Math.round((errors5xx / recent.length) * 100);
        await raise(errKey, {
          title: `${p.slug}: ${pct}% 5xx errors`,
          detail: `${errors5xx} of ${recent.length} requests in the last 5 minutes returned 5xx.`,
          link: panelUrl(`/projects/${p.slug}/logs?tab=requests`),
          projectId: p.id,
        });
      } else if (v === "recover") {
        await resolve(errKey, "5xx error rate is back to normal.");
      }
    }

    // 2. Traffic spike vs 7-day hourly baseline
    const spikeKey = `spike:${p.slug}`;
    const { currentHourViews, baselineHourlyAvg } = trafficSpikeStats(p.id, now);
    const sv = spikeVerdict(currentHourViews, baselineHourlyAvg, !!openIncident(spikeKey));
    if (sv === "alert") {
      await raise(spikeKey, {
        title: `Traffic spike on ${p.slug}: ${currentHourViews} views/hr`,
        detail: `Current hour traffic is ${(currentHourViews / baselineHourlyAvg).toFixed(1)}× the 7-day hourly average (${Math.round(baselineHourlyAvg)} views/hr).`,
        link: panelUrl(`/projects/${p.slug}/analytics`),
        projectId: p.id,
      });
    } else if (sv === "recover") {
      await resolve(spikeKey, "Traffic returned near baseline.");
    }
  }
}

export function formatWeeklyDigest(now = Date.now()): { title: string; detail: string; link: string } | null {
  const overview = globalAnalyticsOverview("7d", now);
  if (overview.totalViews === 0) return null;

  const activeProjects = overview.byProject.filter((p) => p.views > 0).slice(0, 4);
  const topLines = activeProjects.map((p) => `• ${p.slug}: ${p.views.toLocaleString()} views (${p.visitors.toLocaleString()} visitors)`);
  const topPage = overview.topPages[0];
  const detail = [
    `Last 7 days: ${overview.totalViews.toLocaleString()} views from ${overview.totalVisitors.toLocaleString()} visitors.`,
    ...topLines,
    topPage ? `Top page: ${topPage.slug}${topPage.path} (${topPage.views.toLocaleString()} views)` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    title: "Weekly traffic digest",
    detail,
    link: panelUrl("/analytics"),
  };
}

export async function sendWeeklyDigestIfDue(now = Date.now()): Promise<boolean> {
  const raw = readState(DIGEST_STATE_KEY);
  const last = raw ? Number(raw) : NaN;
  if (!Number.isFinite(last) || last <= 0) {
    writeState(DIGEST_STATE_KEY, String(now));
    return false;
  }
  if (now - last < WEEK_MS) return false;

  writeState(DIGEST_STATE_KEY, String(now));
  const msg = formatWeeklyDigest(now);
  if (!msg) return false;

  await notifyAll({
    event: "test",
    key: "weekly-digest",
    title: msg.title,
    detail: msg.detail,
    link: msg.link,
    at: new Date(now).toISOString(),
  });
  return true;
}
