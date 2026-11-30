import { notFound } from "next/navigation";
import { LiveAnalytics } from "@/components/live-analytics";
import { CARD, Empty, PageHeader, Section, Segmented, Stats, TableHead, TableRow } from "@/components/page";
import { UsageChart } from "@/components/usage-chart";
import { analyticsOverview, fetchLiveAnalytics, type AnalyticsRange } from "@/lib/analytics";
import { getProjectBySlug } from "@/lib/projects";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";
export const metadata = { title: "Analytics" };

const RANGES: AnalyticsRange[] = ["24h", "7d", "30d"];
const rangeLabel = (r: AnalyticsRange) => (r === "24h" ? "24 hours" : r === "7d" ? "7 days" : "30 days");

function num(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
function countryLabel(code: string): string {
  if (!code || code === "Unknown") return "Unknown";
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

export default async function AnalyticsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  await requireUser();
  const project = getProjectBySlug((await params).slug);
  if (!project) notFound();

  const sp = await searchParams;
  const range: AnalyticsRange = RANGES.includes(sp.range as AnalyticsRange) ? (sp.range as AnalyticsRange) : "24h";
  const now = Date.now();
  const [data, live] = await Promise.all([
    Promise.resolve(analyticsOverview(project.id, range, now)),
    fetchLiveAnalytics(project.slug, now).catch(() => null),
  ]);
  const base = `/projects/${project.slug}/analytics`;

  const rangeMs = range === "24h" ? 86_400_000 : range === "7d" ? 7 * 86_400_000 : 30 * 86_400_000;
  const from = now - rangeMs;
  const gapMs = range === "24h" ? 2 * 3_600_000 : range === "7d" ? 2 * 86_400_000 : 3 * 86_400_000;

  const viewsPerVisitor =
    data.totalVisitors > 0 ? (data.totalViews / data.totalVisitors).toFixed(1) : "—";

  const columns = "minmax(0,1fr) 64px 64px";

  return (
    <>
      <PageHeader
        title={project.slug}
        crumb="Analytics"
        meta="Page views from Caddy access logs"
        actions={
          <Segmented
            items={RANGES.map((r) => ({
              href: r === "24h" ? base : `${base}?range=${r}`,
              label: rangeLabel(r),
              active: range === r,
            }))}
          />
        }
      />

      <Stats
        items={[
          { label: "Page views", value: num(data.totalViews), detail: `Last ${rangeLabel(range)}` },
          { label: "Visitors", value: num(data.totalVisitors), detail: "Unique per hour" },
          { label: "Views / visitor", value: viewsPerVisitor, detail: "Average pages per visit" },
        ]}
      />

      <LiveAnalytics slug={project.slug} initial={live} />

      <Section title="Traffic" description={`Page views and visitors over the last ${rangeLabel(range)}`}>
        <div className="grid gap-x-10 gap-y-6 border-t border-border px-3.5 py-5 lg:grid-cols-2">
          <UsageChart
            title="Page views"
            unit="views"
            points={data.timeSeries.map((p) => ({ at: p.at, value: p.views }))}
            from={from}
            to={now}
            gapMs={gapMs}
            floor={5}
          />
          <UsageChart
            title="Visitors"
            unit="visitors"
            points={data.timeSeries.map((p) => ({ at: p.at, value: p.visitors }))}
            from={from}
            to={now}
            gapMs={gapMs}
            floor={5}
          />
        </div>
      </Section>

      <div className="grid gap-3.5 lg:grid-cols-3">
        <section className={CARD}>
          <h3 className="border-b border-border px-3.5 py-3 text-[13px] font-bold">Top Pages</h3>
          <TableHead columns={columns}>
            <span>Path</span>
            <span className="text-right">Views</span>
            <span className="text-right">Visitors</span>
          </TableHead>
          {data.topPages.length === 0 && <Empty>No page views yet.</Empty>}
          {data.topPages.map((p) => (
            <TableRow key={p.label} columns={columns}>
              <span className="min-w-0 truncate font-mono text-[12.5px]" title={p.label}>
                {p.label}
              </span>
              <span className="text-right tabular-nums">{num(p.views)}</span>
              <span className="text-right tabular-nums text-muted">{num(p.visitors)}</span>
            </TableRow>
          ))}
        </section>

        <section className={CARD}>
          <h3 className="border-b border-border px-3.5 py-3 text-[13px] font-bold">Top Referrers</h3>
          <TableHead columns={columns}>
            <span>Source</span>
            <span className="text-right">Views</span>
            <span className="text-right">Visitors</span>
          </TableHead>
          {data.topReferrers.length === 0 && <Empty>No referrer data yet.</Empty>}
          {data.topReferrers.map((r) => (
            <TableRow key={r.label} columns={columns}>
              <span className="min-w-0 truncate text-[13px]" title={r.label}>
                {r.label}
              </span>
              <span className="text-right tabular-nums">{num(r.views)}</span>
              <span className="text-right tabular-nums text-muted">{num(r.visitors)}</span>
            </TableRow>
          ))}
        </section>

        <section className={CARD}>
          <h3 className="border-b border-border px-3.5 py-3 text-[13px] font-bold">Top Countries</h3>
          <TableHead columns={columns}>
            <span>Country</span>
            <span className="text-right">Views</span>
            <span className="text-right">Visitors</span>
          </TableHead>
          {data.topCountries.length === 0 && <Empty>No country data yet.</Empty>}
          {data.topCountries.map((c) => (
            <TableRow key={c.label} columns={columns}>
              <span className="min-w-0 truncate text-[13px]" title={c.label}>
                {countryLabel(c.label)}
              </span>
              <span className="text-right tabular-nums">{num(c.views)}</span>
              <span className="text-right tabular-nums text-muted">{num(c.visitors)}</span>
            </TableRow>
          ))}
        </section>
      </div>
    </>
  );
}
