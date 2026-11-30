import { DownloadIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Icon } from "@/components/icon";
import { LiveAnalytics } from "@/components/live-analytics";
import { CARD, Empty, PageHeader, PillLink, Section, Segmented, Stats, TableHead, TableRow } from "@/components/page";
import { StatusDot } from "@/components/ui";
import { UsageChart } from "@/components/usage-chart";
import { analyticsOverview, fetchLiveAnalytics, type AnalyticsFilters, type AnalyticsRange, type TopEntry, type VitalMetric } from "@/lib/analytics";
import { countryLabel, formatCount } from "@/lib/analytics-format";
import { boxConfig } from "@/lib/box";
import { getProjectBySlug } from "@/lib/projects";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";
export const metadata = { title: "Analytics" };

const RANGES: AnalyticsRange[] = ["24h", "7d", "30d"];
const rangeLabel = (r: AnalyticsRange) => (r === "24h" ? "24 hours" : r === "7d" ? "7 days" : "30 days");

function vitalTone(metric: VitalMetric, avg: number): "ok" | "warn" | "err" {
  switch (metric) {
    case "LCP":
      return avg <= 2500 ? "ok" : avg <= 4000 ? "warn" : "err";
    case "INP":
      return avg <= 200 ? "ok" : avg <= 500 ? "warn" : "err";
    case "CLS":
      return avg <= 0.1 ? "ok" : avg <= 0.25 ? "warn" : "err";
    case "TTFB":
      return avg <= 800 ? "ok" : avg <= 1800 ? "warn" : "err";
    case "FCP":
      return avg <= 1800 ? "ok" : avg <= 3000 ? "warn" : "err";
  }
}

function formatVital(metric: VitalMetric, avg: number): string {
  if (metric === "CLS") return avg.toFixed(3);
  return avg >= 1000 ? `${(avg / 1000).toFixed(2)} s` : `${Math.round(avg)} ms`;
}

function queryHref(base: string, range: AnalyticsRange, filters: AnalyticsFilters, patch: Partial<AnalyticsFilters> = {}): string {
  const next: AnalyticsFilters = { ...filters, ...patch };
  const qs = new URLSearchParams();
  if (range !== "24h") qs.set("range", range);
  if (next.path) qs.set("path", next.path);
  if (next.referrer) qs.set("referrer", next.referrer);
  if (next.country) qs.set("country", next.country);
  const s = qs.toString();
  return s ? `${base}?${s}` : base;
}

function BreakdownCard({
  title,
  columnLabel,
  rows,
  emptyText,
  columns,
  formatLabel,
  rowHref,
  activeValue,
}: {
  title: string;
  columnLabel: string;
  rows: TopEntry[];
  emptyText: string;
  columns: string;
  formatLabel?: (label: string) => string;
  rowHref?: (label: string) => string;
  activeValue?: string;
}) {
  return (
    <section className={CARD}>
      <h3 className="border-b border-border px-3.5 py-3 text-[13px] font-bold">{title}</h3>
      <TableHead columns={columns}>
        <span>{columnLabel}</span>
        <span className="text-right">Views</span>
        <span className="text-right">Visitors</span>
      </TableHead>
      {rows.length === 0 && <Empty>{emptyText}</Empty>}
      {rows.map((r) => {
        const display = formatLabel ? formatLabel(r.label) : r.label;
        const selected = activeValue !== undefined && activeValue === r.label;
        return (
          <TableRow
            key={r.label}
            columns={columns}
            href={rowHref ? rowHref(r.label) : undefined}
            highlight={selected}
          >
            <span className="min-w-0 truncate text-[13px]" title={r.label}>
              {display}
            </span>
            <span className="text-right tabular-nums">{formatCount(r.views)}</span>
            <span className="text-right tabular-nums text-muted">{formatCount(r.visitors)}</span>
          </TableRow>
        );
      })}
    </section>
  );
}

export default async function AnalyticsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string; path?: string; referrer?: string; country?: string }>;
}) {
  await requireUser();
  const project = getProjectBySlug((await params).slug);
  if (!project) notFound();

  const sp = await searchParams;
  const range: AnalyticsRange = RANGES.includes(sp.range as AnalyticsRange) ? (sp.range as AnalyticsRange) : "24h";
  const filters: AnalyticsFilters = {
    ...(sp.path ? { path: sp.path } : {}),
    ...(sp.referrer ? { referrer: sp.referrer } : {}),
    ...(sp.country ? { country: sp.country } : {}),
  };
  const now = Date.now();
  const excludeScanners = !(project.source === "site" && project.catalogApp === "wordpress");
  const isSpa = project.runtime.kind === "static" && project.runtime.spa === true;
  const [data, live] = await Promise.all([
    Promise.resolve(analyticsOverview(project.id, range, now, filters)),
    fetchLiveAnalytics(project.slug, now, excludeScanners, isSpa).catch(() => null),
  ]);
  const base = `/projects/${project.slug}/analytics`;

  const rangeMs = range === "24h" ? 86_400_000 : range === "7d" ? 7 * 86_400_000 : 30 * 86_400_000;
  const from = now - rangeMs;
  const gapMs = range === "24h" ? 2 * 3_600_000 : range === "7d" ? 2 * 86_400_000 : 3 * 86_400_000;
  const viewsPerVisitor = data.totalVisitors > 0 ? (data.totalViews / data.totalVisitors).toFixed(1) : "—";
  const columns = "minmax(0,1fr) 64px 64px";

  const exportParams = new URLSearchParams({ range });
  if (filters.path) exportParams.set("path", filters.path);
  if (filters.referrer) exportParams.set("referrer", filters.referrer);
  if (filters.country) exportParams.set("country", filters.country);

  const activeFilters: { key: keyof AnalyticsFilters; label: string; value: string }[] = [
    ...(filters.path ? [{ key: "path" as const, label: "Path", value: filters.path }] : []),
    ...(filters.referrer ? [{ key: "referrer" as const, label: "Referrer", value: filters.referrer }] : []),
    ...(filters.country ? [{ key: "country" as const, label: "Country", value: countryLabel(filters.country) }] : []),
  ];

  let scriptOrigin = "https://your-panel-domain";
  try {
    scriptOrigin = `https://${boxConfig().panelHost}`;
  } catch {
    // dev fallback
  }
  const scriptTag = `<script defer src="${scriptOrigin}/api/analytics/script.js" data-project="${project.slug}"></script>`;

  return (
    <>
      <PageHeader
        title={project.slug}
        crumb="Analytics"
        meta="Page views from Caddy access logs"
        actions={
          <>
            <PillLink href={`/api/projects/${project.slug}/analytics/export?${exportParams.toString()}`}>
              <Icon icon={DownloadIcon} size={14} /> Export CSV
            </PillLink>
            <Segmented
              items={RANGES.map((r) => ({
                href: queryHref(base, r, filters),
                label: rangeLabel(r),
                active: range === r,
              }))}
            />
          </>
        }
      />

      {activeFilters.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border border-border bg-card px-3.5 py-2.5 text-[12.5px]">
          <span className="text-muted">Filtered by:</span>
          {activeFilters.map((f) => (
            <Link
              key={f.key}
              href={queryHref(base, range, filters, { [f.key]: undefined })}
              className="inline-flex items-center gap-1.5 border border-border bg-field px-2 py-0.5 text-foreground hover:border-border-strong"
            >
              <span className="text-muted">{f.label}:</span>
              <span className="font-medium">{f.value}</span>
              <Icon icon={XIcon} size={12} />
            </Link>
          ))}
          <Link href={queryHref(base, range, {})} className="ml-auto text-[12px] text-accent hover:underline">
            Clear all
          </Link>
        </div>
      )}

      <Stats
        items={[
          { label: "Page views", value: formatCount(data.totalViews), detail: `Last ${rangeLabel(range)}` },
          { label: "Visitors", value: formatCount(data.totalVisitors), detail: activeFilters.length ? "Filtered subset" : "Unique per hour" },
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
        <BreakdownCard
          title="Top Pages"
          columnLabel="Path"
          rows={data.topPages}
          emptyText="No page views yet."
          columns={columns}
          activeValue={filters.path}
          rowHref={(label) => queryHref(base, range, filters, { path: filters.path === label ? undefined : label })}
        />
        <BreakdownCard
          title="Top Referrers"
          columnLabel="Source"
          rows={data.topReferrers}
          emptyText="No referrer data yet."
          columns={columns}
          activeValue={filters.referrer}
          rowHref={(label) => queryHref(base, range, filters, { referrer: filters.referrer === label ? undefined : label })}
        />
        <BreakdownCard
          title="Top Countries"
          columnLabel="Country"
          rows={data.topCountries}
          emptyText="No country data yet."
          columns={columns}
          formatLabel={countryLabel}
          activeValue={filters.country}
          rowHref={(label) => queryHref(base, range, filters, { country: filters.country === label ? undefined : label })}
        />
      </div>

      <div className="grid gap-3.5 lg:grid-cols-3">
        <BreakdownCard title="Devices" columnLabel="Device" rows={data.topDevices} emptyText="No device data yet." columns={columns} />
        <BreakdownCard title="Browsers" columnLabel="Browser" rows={data.topBrowsers} emptyText="No browser data yet." columns={columns} />
        <BreakdownCard title="Operating Systems" columnLabel="OS" rows={data.topOS} emptyText="No OS data yet." columns={columns} />
      </div>

      <Section
        title="Web Vitals & Custom Events"
        description="Optional client-side telemetry (LCP, INP, CLS, TTFB, FCP, SPA routes, and custom events)"
      >
        <div className="grid gap-0 border-t border-border lg:grid-cols-2">
          <div className="border-b border-border lg:border-b-0 lg:border-r">
            <TableHead columns="minmax(0,1fr) 90px 80px">
              <span>Metric</span>
              <span className="text-right">Average</span>
              <span className="text-right">Samples</span>
            </TableHead>
            {data.webVitals.length === 0 && <Empty>No Web Vitals recorded yet.</Empty>}
            {data.webVitals.map((v) => (
              <TableRow key={v.metric} columns="minmax(0,1fr) 90px 80px">
                <span className="inline-flex items-center gap-2 font-mono text-[12.5px]">
                  <StatusDot status={vitalTone(v.metric, v.average)} />
                  {v.metric}
                </span>
                <span className="text-right tabular-nums font-medium">{formatVital(v.metric, v.average)}</span>
                <span className="text-right tabular-nums text-muted">{formatCount(v.samples)}</span>
              </TableRow>
            ))}
          </div>

          <div>
            <TableHead columns="minmax(0,1fr) 90px">
              <span>Custom Event</span>
              <span className="text-right">Count</span>
            </TableHead>
            {data.customEvents.length === 0 && <Empty>No custom events yet.</Empty>}
            {data.customEvents.map((e) => (
              <TableRow key={e.name} columns="minmax(0,1fr) 90px">
                <span className="min-w-0 truncate font-mono text-[12.5px]">{e.name}</span>
                <span className="text-right tabular-nums">{formatCount(e.count)}</span>
              </TableRow>
            ))}
          </div>
        </div>

        <details className="group border-t border-border">
          <summary className="cursor-pointer list-none px-3.5 py-3 text-[12px] text-muted hover:text-foreground">
            <span className="group-open:hidden">Show</span>
            <span className="hidden group-open:inline">Hide</span> setup snippet for Web Vitals &amp; custom events
          </summary>
          <div className="grid gap-2 border-t border-border px-3.5 py-3 text-[12.5px]">
            <p className="text-muted">Add this tag inside your app&apos;s <code className="font-mono">&lt;head&gt;</code> (only needed for Web Vitals, static SPA route changes, or custom events):</p>
            <pre className="overflow-x-auto border border-border bg-field px-3 py-2 font-mono text-[12px]">{scriptTag}</pre>
            <p className="text-muted">Track custom events from client code with <code className="font-mono">window.layerAnalytics?.track(&quot;signup&quot;)</code>.</p>
          </div>
        </details>
      </Section>
    </>
  );
}
