import Link from "next/link";
import { CARD, Empty, PageHeader, Section, Segmented, Stats, TableHead, TableRow } from "@/components/page";
import { UsageChart } from "@/components/usage-chart";
import { globalAnalyticsOverview, type AnalyticsRange } from "@/lib/analytics";
import { countryLabel, formatCount } from "@/lib/analytics-format";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";
export const metadata = { title: "Analytics" };

const RANGES: AnalyticsRange[] = ["24h", "7d", "30d"];
const rangeLabel = (r: AnalyticsRange) => (r === "24h" ? "24 hours" : r === "7d" ? "7 days" : "30 days");

export default async function GlobalAnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  await requireUser();
  const sp = await searchParams;
  const range: AnalyticsRange = RANGES.includes(sp.range as AnalyticsRange) ? (sp.range as AnalyticsRange) : "24h";
  const now = Date.now();
  const data = globalAnalyticsOverview(range, now);

  const rangeMs = range === "24h" ? 86_400_000 : range === "7d" ? 7 * 86_400_000 : 30 * 86_400_000;
  const from = now - rangeMs;
  const gapMs = range === "24h" ? 2 * 3_600_000 : range === "7d" ? 2 * 86_400_000 : 3 * 86_400_000;
  const viewsPerVisitor = data.totalVisitors > 0 ? (data.totalViews / data.totalVisitors).toFixed(1) : "—";
  const activeProjects = data.byProject.filter((p) => p.views > 0).length;
  const columns = "minmax(0,1fr) 64px 64px";

  return (
    <>
      <PageHeader
        title="Analytics"
        meta="Website traffic across every project"
        actions={
          <Segmented
            items={RANGES.map((r) => ({
              href: r === "24h" ? "/analytics" : `/analytics?range=${r}`,
              label: rangeLabel(r),
              active: range === r,
            }))}
          />
        }
      />

      <Stats
        items={[
          { label: "Page views", value: formatCount(data.totalViews), detail: `Last ${rangeLabel(range)}` },
          { label: "Visitors", value: formatCount(data.totalVisitors), detail: "Unique per hour" },
          { label: "Views / visitor", value: viewsPerVisitor, detail: "Average pages per visit" },
          { label: "Active projects", value: String(activeProjects), small: `of ${data.byProject.length}`, detail: "With traffic in range" },
        ]}
      />

      <Section title="Traffic" description={`Combined page views and visitors over the last ${rangeLabel(range)}`}>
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

      <div className="grid gap-3.5 lg:grid-cols-2">
        <section className={CARD}>
          <h3 className="border-b border-border px-3.5 py-3 text-[13px] font-bold">Projects</h3>
          <TableHead columns={columns}>
            <span>Project</span>
            <span className="text-right">Views</span>
            <span className="text-right">Visitors</span>
          </TableHead>
          {data.byProject.length === 0 && <Empty>No projects yet.</Empty>}
          {data.byProject.map((p) => (
            <TableRow
              key={p.slug}
              columns={columns}
              href={`/projects/${p.slug}/analytics${range === "24h" ? "" : `?range=${range}`}`}
            >
              <span className="min-w-0 truncate font-medium">{p.slug}</span>
              <span className="text-right tabular-nums">{formatCount(p.views)}</span>
              <span className="text-right tabular-nums text-muted">{formatCount(p.visitors)}</span>
            </TableRow>
          ))}
        </section>

        <section className={CARD}>
          <h3 className="border-b border-border px-3.5 py-3 text-[13px] font-bold">Top Pages</h3>
          <TableHead columns={columns}>
            <span>Page</span>
            <span className="text-right">Views</span>
            <span className="text-right">Visitors</span>
          </TableHead>
          {data.topPages.length === 0 && <Empty>No page views yet.</Empty>}
          {data.topPages.map((p) => (
            <TableRow
              key={`${p.slug}:${p.path}`}
              columns={columns}
              href={`/projects/${p.slug}/analytics?${new URLSearchParams({ ...(range === "24h" ? {} : { range }), path: p.path }).toString()}`}
            >
              <span className="min-w-0 truncate font-mono text-[12.5px]" title={`${p.slug}${p.path}`}>
                <span className="text-muted">{p.slug}</span>
                {p.path}
              </span>
              <span className="text-right tabular-nums">{formatCount(p.views)}</span>
              <span className="text-right tabular-nums text-muted">{formatCount(p.visitors)}</span>
            </TableRow>
          ))}
        </section>
      </div>

      <div className="grid gap-3.5 lg:grid-cols-2">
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
              <span className="text-right tabular-nums">{formatCount(r.views)}</span>
              <span className="text-right tabular-nums text-muted">{formatCount(r.visitors)}</span>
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
              <span className="text-right tabular-nums">{formatCount(c.views)}</span>
              <span className="text-right tabular-nums text-muted">{formatCount(c.visitors)}</span>
            </TableRow>
          ))}
        </section>
      </div>
    </>
  );
}
