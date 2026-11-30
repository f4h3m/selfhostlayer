import { exportAnalyticsCsv, type AnalyticsFilters, type AnalyticsRange } from "@/lib/analytics";
import { getProjectBySlug } from "@/lib/projects";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const RANGES: AnalyticsRange[] = ["24h", "7d", "30d"];

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const session = await getSession();
  if (!session?.mfaOk) return new Response("unauthorized", { status: 401 });
  const project = getProjectBySlug((await params).slug);
  if (!project) return new Response("not found", { status: 404 });

  const sp = new URL(request.url).searchParams;
  const rParam = sp.get("range");
  const range: AnalyticsRange = RANGES.includes(rParam as AnalyticsRange) ? (rParam as AnalyticsRange) : "24h";
  const filters: AnalyticsFilters = {
    ...(sp.get("path") ? { path: sp.get("path")! } : {}),
    ...(sp.get("referrer") ? { referrer: sp.get("referrer")! } : {}),
    ...(sp.get("country") ? { country: sp.get("country")! } : {}),
  };

  const csv = exportAnalyticsCsv(project.id, range, filters);
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${project.slug}-analytics-${range}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
