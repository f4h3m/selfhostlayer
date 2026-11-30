"use client";

import { useEffect, useState } from "react";
import { CARD, Empty, TableHead, TableRow } from "@/components/page";
import { Button, StatusDot } from "@/components/ui";
import type { LiveSnapshot } from "@/lib/analytics";

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
function countryLabel(code: string): string {
  if (!code || code === "Unknown") return "Unknown";
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

function fmtTime(at: number): string {
  return new Date(at).toLocaleTimeString("en-GB", { hour12: false, timeZone: "UTC" });
}

export function LiveAnalytics({ slug, initial }: { slug: string; initial: LiveSnapshot | null }) {
  const [snap, setSnap] = useState<LiveSnapshot | null>(initial);
  const [paused, setPaused] = useState(false);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (paused) {
      setConnected(false);
      return;
    }
    const source = new EventSource(`/api/projects/${slug}/analytics/live`);
    source.onopen = () => setConnected(true);
    source.addEventListener("snapshot", (e) => {
      setConnected(true);
      setSnap(JSON.parse((e as MessageEvent).data) as LiveSnapshot);
    });
    source.addEventListener("end", () => {
      setConnected(false);
      source.close();
    });
    source.onerror = () => {
      setConnected(false);
    };
    return () => {
      source.close();
      setConnected(false);
    };
  }, [slug, paused]);

  const bars = snap?.perMinute ?? [];
  const maxViews = Math.max(1, ...bars.map((b) => b.views));

  return (
    <section className={CARD} data-testid="live-analytics">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border px-3.5 py-3">
        <div className="flex flex-wrap items-center gap-6">
          <div className="flex items-center gap-2">
            <StatusDot status={paused ? "idle" : connected ? "ok" : "warn"} pulse={!paused && connected} />
            <span className="text-[14px] font-bold">Real-time</span>
            <span className="text-[12px] text-muted">
              {paused ? "Paused" : connected ? "Live · last 5 min" : "Connecting…"}
            </span>
          </div>

          <div className="flex items-baseline gap-6">
            <div>
              <span className="text-[18px] font-bold tabular-nums">{snap ? snap.activeVisitors : "—"}</span>
              <span className="ml-1.5 text-[12px] text-muted">active visitor{snap?.activeVisitors === 1 ? "" : "s"}</span>
            </div>
            <div>
              <span className="text-[18px] font-bold tabular-nums">{snap ? snap.viewsLast5m : "—"}</span>
              <span className="ml-1.5 text-[12px] text-muted">views (5m)</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {bars.length > 0 && (
            <div className="flex h-6 items-end gap-1" aria-label="Views per minute over the last 5 minutes">
              {bars.map((b) => {
                const heightPct = b.views === 0 ? 12 : Math.max(20, Math.round((b.views / maxViews) * 100));
                return (
                  <span
                    key={b.at}
                    title={`${fmtTime(b.at)} UTC · ${b.views} view${b.views === 1 ? "" : "s"}`}
                    className={b.views > 0 ? "w-2 rounded-xs bg-chart transition-all duration-300" : "w-2 rounded-xs bg-border"}
                    style={{ height: `${heightPct}%` }}
                  />
                );
              })}
            </div>
          )}
          <Button type="button" variant="secondary" size="sm" onClick={() => setPaused((p) => !p)}>
            {paused ? "Resume" : "Pause"}
          </Button>
        </div>
      </div>

      <div className="grid lg:grid-cols-2">
        <div className="border-b border-border lg:border-b-0 lg:border-r">
          <h3 className="border-b border-border px-3.5 py-2.5 text-[12px] font-bold uppercase tracking-wide text-muted">
            Active pages (5m)
          </h3>
          <TableHead columns="minmax(0,1fr) 64px 64px">
            <span>Path</span>
            <span className="text-right">Views</span>
            <span className="text-right">Visitors</span>
          </TableHead>
          {(!snap || snap.activePages.length === 0) && <Empty>No active visitors in the last 5 minutes.</Empty>}
          {snap?.activePages.map((p) => (
            <TableRow key={p.path} columns="minmax(0,1fr) 64px 64px">
              <span className="min-w-0 truncate font-mono text-[12.5px]" title={p.path}>
                {p.path}
              </span>
              <span className="text-right tabular-nums">{p.views}</span>
              <span className="text-right tabular-nums text-muted">{p.visitors}</span>
            </TableRow>
          ))}
        </div>

        <div>
          <h3 className="border-b border-border px-3.5 py-2.5 text-[12px] font-bold uppercase tracking-wide text-muted">
            Recent visits (UTC)
          </h3>
          <TableHead columns="68px minmax(0,1fr) 110px 100px">
            <span>Time</span>
            <span>Page</span>
            <span>Referrer</span>
            <span>Country</span>
          </TableHead>
          {(!snap || snap.recent.length === 0) && <Empty>Waiting for incoming visits…</Empty>}
          {snap?.recent.map((v, i) => (
            <TableRow key={`${v.at}-${v.path}-${i}`} columns="68px minmax(0,1fr) 110px 100px">
              <span className="tabular-nums text-[12px] text-muted">{fmtTime(v.at)}</span>
              <span className="min-w-0 truncate font-mono text-[12.5px]" title={v.path}>
                {v.path}
              </span>
              <span className="min-w-0 truncate text-[12.5px] text-muted" title={v.referrer}>
                {v.referrer}
              </span>
              <span className="min-w-0 truncate text-[12.5px]" title={v.country}>
                {countryLabel(v.country)}
              </span>
            </TableRow>
          ))}
        </div>
      </div>
    </section>
  );
}
