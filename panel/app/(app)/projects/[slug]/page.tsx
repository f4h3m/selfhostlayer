import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { redeploy } from "@/app/actions/projects";
import { DeploymentRows } from "@/components/deployment-rows";
import { SubmitButton } from "@/components/form";
import { Icon } from "@/components/icon";
import { KeyValues, Notice, PageHeader, PillLink, Section, Segmented, Stats } from "@/components/page";
import { SitePreviewFrame, SitePreviewSkeleton } from "@/components/site-preview";
import { UsageChart } from "@/components/usage-chart";
import { DeployStatusBadge, duration, timeAgo } from "@/components/status";
import { agent } from "@/lib/agent";
import { frameworkLabel } from "@/lib/detect";
import { FINISHED, listDeployments, liveDeployment } from "@/lib/deploy";
import { servingConfig } from "@/lib/domains";
import { history, latestDisk, type Point, type Range } from "@/lib/metrics";
import { getProjectBySlug } from "@/lib/projects";
import { analyticsSummary } from "@/lib/analytics";
import { getServer, listServers } from "@/lib/servers";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return { title: (await params).slug };
}

interface UnitStatus {
  live: "blue" | "green" | null;
  blue?: { memoryMb: number | null; port: number | null; restarts: number };
  green?: { memoryMb: number | null; port: number | null; restarts: number };
}

/** Averages per hour (a day) or per day (a week), for the table under the charts. */
function tableRows(points: Point[], range: Range): { at: number; label: string; cpu: string; memory: string }[] {
  const size = range === "24h" ? 3_600_000 : 86_400_000;
  const groups = new Map<number, Point[]>();
  for (const p of points) {
    const key = Math.floor(p.at / size) * size;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const avg = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  return [...groups.entries()].reverse().map(([at, ps]) => {
    const cpu = avg(ps.map((p) => p.cpu));
    const memory = avg(ps.map((p) => p.memoryMb));
    return {
      at,
      label: new Date(at).toLocaleString("en-GB", range === "24h" ? { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" } : { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }),
      cpu: cpu === null ? "—" : `${cpu.toFixed(1)}%`,
      memory: memory === null ? "—" : `${Math.round(memory)} MB`,
    };
  });
}

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ usage?: string }> }) {
  await requireUser();
  const project = getProjectBySlug((await params).slug);
  if (!project) notFound();
  const deployments = listDeployments(project.id, 5);
  const latest = deployments[0];
  const live = liveDeployment(project.id);
  const serving = servingConfig(project.id);
  const hosts = serving.domains.length ? serving.domains : project.domains;
  // A custom domain (not the free URL) is the one to visit, once it's live.
  const url = `https://${hosts.find((h) => h !== project.domains[0]) ?? hosts[0]}`;
  const isStatic = project.runtime.kind === "static";
  const [unit, score] = isStatic
    ? [null, null]
    : await Promise.all([
        agent<UnitStatus>("unit.status", { slug: project.slug }).catch(() => null),
        live ? agent<{ score: number; rating: string }>("security.score", { slug: project.slug, color: live.color === "green" ? "green" : "blue" }).catch(() => null) : null,
      ]);
  const color = unit?.live ? unit[unit.live] : undefined;
  const range: Range = (await searchParams).usage === "7d" ? "7d" : "24h";
  const usage = isStatic ? [] : history(project.slug, range);
  const disk = latestDisk(project.slug);
  const now = Date.now();
  const from = now - (range === "24h" ? 86_400_000 : 7 * 86_400_000);
  const building = latest && !FINISHED.includes(latest.status) ? latest : null;

  return (
    <>
      <PageHeader
        title={project.slug}
        crumb="Overview"
        meta={`${project.repoOwner}/${project.repoName}`}
        actions={
          <>
            {live && (
              <PillLink href={url} external>
                Visit <Icon icon={ArrowUpRightIcon} size={14} />
              </PillLink>
            )}
            <form action={redeploy}>
              <input type="hidden" name="slug" value={project.slug} />
              <SubmitButton pending="Starting…" className="w-auto">
                Redeploy
              </SubmitButton>
            </form>
          </>
        }
      />
      {building ? (
        <Notice lead="Building">
          <code className="font-mono text-[13px]">{building.sha.slice(0, 7)}</code> “{building.commitMessage || "deployment"}”. The live version keeps serving until it&apos;s ready.
        </Notice>
      ) : latest?.status === "failed" ? (
        <Notice lead="Failed" tone="err">
          The last deploy failed{latest.error ? ` (${latest.error})` : ""}. {live ? "The live version is unchanged." : "Nothing is live yet."}
        </Notice>
      ) : live ? (
        <Notice lead="Live" tone="ok">
          <code className="font-mono text-[13px]">{live.sha.slice(0, 7)}</code> “{live.commitMessage || "deployment"}”, deployed {timeAgo(live.finishedAt ?? live.createdAt)} by {live.trigger}.
        </Notice>
      ) : null}

      <Stats
        items={[
          {
            label: "Status",
            value: <span className="text-[17px]">{live ? <DeployStatusBadge status="ready" /> : latest ? <DeployStatusBadge status={latest.status} /> : "Not deployed"}</span>,
            detail: isStatic ? "Served by Caddy" : unit?.live ? `${unit.live} · port ${color?.port ?? "?"}` : "Not running",
          },
          { label: "Runtime", value: <span className="text-[17px]">{frameworkLabel(project.framework)}</span>, detail: isStatic ? "Static files" : `Node ${project.nodeVersion}` },
          ...(isStatic
            ? []
            : [
                { label: "Memory", value: color?.memoryMb != null ? `${color.memoryMb} MB` : "—", small: `of ${project.memoryMb}`, detail: color ? `${color.restarts} restart${color.restarts === 1 ? "" : "s"}` : "No process" },
                { label: "Sandbox", value: score ? String(score.score) : "—", small: score ? "exposure" : undefined, detail: "systemd-analyze security (0 is safest)" },
              ]),
        ]}
      />

      <Section title="Production">
        <div className="grid border-t border-border lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
          <div className="border-b border-border px-3.5 py-5 lg:border-b-0 lg:border-r">
            <Suspense fallback={<SitePreviewSkeleton host={new URL(url).host} />}>
              <SitePreviewFrame slug={project.slug} framework={project.framework} deploymentId={live?.id ?? null} url={url} own={hosts} />
            </Suspense>
          </div>
          <KeyValues
            flush
            items={[
              ...(project.serverId !== null || listServers().length
                ? [["Server", project.serverId === null ? "This server" : (getServer(project.serverId)?.name ?? "?")] as [string, string]]
                : []),
              [
                "Domains",
                <span key="d" className="flex flex-wrap gap-x-3 gap-y-1">
                  {hosts.map((d) => (
                    <a key={d} href={`https://${d}`} className="text-accent hover:underline">
                      {d}
                    </a>
                  ))}
                </span>,
              ],
              [
                "Deployed",
                live ? (
                  <span key="t">
                    {timeAgo(live.finishedAt ?? live.createdAt)} <span className="text-muted">· by {live.trigger}{live.startedAt && live.finishedAt ? ` · took ${duration((live.finishedAt - live.startedAt) * 1000)}` : ""}</span>
                  </span>
                ) : (
                  "Not yet"
                ),
              ],
              [
                "Commit",
                live ? (
                  <span key="c">
                    <code className="font-mono text-[12.5px]">{live.sha.slice(0, 7)}</code> {live.commitMessage}
                  </span>
                ) : (
                  "Nothing live yet"
                ),
              ],
              [
                "Branch",
                <span key="b">
                  {project.branch} <span className="text-muted">· {project.autoDeploy ? "pushes deploy automatically" : "deploys only when you press Redeploy"}</span>
                </span>,
              ],
              [
                "Runs as",
                isStatic ? (
                  "Caddy serves the files: no process"
                ) : (
                  <span key="r">
                    <code className="font-mono text-[12.5px]">app-{project.slug}</code> <span className="text-muted">· its own Linux user, memory capped at {project.memoryMb} MB</span>
                  </span>
                ),
              ],
            ]}
          />
        </div>
      </Section>

      {!isStatic && (
        <Section
          title="Usage"
          description={`Sampled every minute${disk !== null ? ` · ${disk >= 1024 ? `${(disk / 1024).toFixed(1)} GB` : `${disk} MB`} on disk` : ""}`}
          aside={
            <Segmented
              items={(["24h", "7d"] as const).map((r) => ({ href: r === "24h" ? `/projects/${project.slug}` : `/projects/${project.slug}?usage=7d`, label: r === "24h" ? "24 hours" : "7 days", active: range === r }))}
            />
          }
        >
          <div className="grid gap-x-10 gap-y-6 border-t border-border px-3.5 py-5 lg:grid-cols-2">
            <UsageChart title="CPU (share of the server)" unit="%" points={usage.map((p) => ({ at: p.at, value: p.cpu }))} from={from} to={now} gapMs={range === "24h" ? 15 * 60_000 : 3 * 3_600_000} />
            <UsageChart title={`Memory (limit ${project.memoryMb} MB)`} unit="MB" points={usage.map((p) => ({ at: p.at, value: p.memoryMb }))} from={from} to={now} gapMs={range === "24h" ? 15 * 60_000 : 3 * 3_600_000} />
          </div>
          {usage.length > 0 && (
            <details className="group border-t border-border">
              <summary className="cursor-pointer list-none px-3.5 py-3 text-[12px] text-muted hover:text-foreground">
                <span className="group-open:hidden">Show</span>
                <span className="hidden group-open:inline">Hide</span> the numbers as a table
              </summary>
              <table className="w-full text-[13px] tabular-nums">
                <thead>
                  <tr className="border-y border-border text-left text-dim">
                    <th className="px-3.5 py-2 font-normal">{range === "24h" ? "Hour (UTC)" : "Day (UTC)"}</th>
                    <th className="px-4 py-2 text-right font-normal">CPU</th>
                    <th className="px-4 py-2 text-right font-normal sm:pr-6">Memory</th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows(usage, range).map((r) => (
                    <tr key={r.at} className="border-b border-border last:border-b-0">
                      <td className="px-3.5 py-1.5">{r.label}</td>
                      <td className="px-4 py-1.5 text-right">{r.cpu}</td>
                      <td className="px-4 py-1.5 text-right sm:pr-6">{r.memory}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </Section>
      )}

      {(() => {
        const analytics = analyticsSummary(project.id);
        return analytics ? (
          <Section
            title="Analytics"
            description="Last 24 hours"
            aside={
              <Link href={`/projects/${project.slug}/analytics`} className="text-[12px] text-accent hover:underline">
                View all
              </Link>
            }
          >
            <div className="flex gap-8 border-t border-border px-3.5 py-4">
              <div>
                <span className="text-[22px] font-semibold tabular-nums">{analytics.views >= 1000 ? `${(analytics.views / 1000).toFixed(1)}K` : analytics.views}</span>
                <span className="ml-1.5 text-[12px] text-muted">views</span>
              </div>
              <div>
                <span className="text-[22px] font-semibold tabular-nums">{analytics.visitors >= 1000 ? `${(analytics.visitors / 1000).toFixed(1)}K` : analytics.visitors}</span>
                <span className="ml-1.5 text-[12px] text-muted">visitors</span>
              </div>
            </div>
          </Section>
        ) : null;
      })()}

      <DeploymentRows
        slug={project.slug}
        deployments={deployments}
        liveIds={live ? [live.id] : []}
        rollbacks
        head={
          <div className="flex items-center justify-between gap-4 px-3.5 pb-2.5 pt-3.5">
            <h2 className="text-[14px] font-bold">Recent deployments</h2>
            <Link href={`/projects/${project.slug}/deployments`} className="text-[12px] text-accent hover:underline">
              View all
            </Link>
          </div>
        }
      />
    </>
  );
}
