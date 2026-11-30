import { recordCustomEvent, recordSpaPageView, recordVital, VITAL_METRICS, type VitalMetric } from "@/lib/analytics";
import { config } from "@/lib/config";
import { servingConfig } from "@/lib/domains";
import { getProjectBySlug } from "@/lib/projects";

export const dynamic = "force-dynamic";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function allowedOrigin(origin: string | null, projectId: number, fallbackDomains: string[]): boolean {
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!config.isProd && (host === "localhost" || host === "127.0.0.1")) return true;
  const serving = servingConfig(projectId);
  const allowed = new Set([...serving.domains, ...fallbackDomains].map((d) => d.toLowerCase()));
  return allowed.has(host);
}

function normalisePath(raw: unknown): string {
  const s = typeof raw === "string" ? raw : "/";
  let p = s.split("?")[0]!.split("#")[0]!;
  if (!p.startsWith("/")) p = `/${p}`;
  if (p !== "/" && p.endsWith("/")) p = p.slice(0, -1);
  return (p || "/").slice(0, 500);
}

function referrerHost(raw: unknown): string {
  if (typeof raw !== "string" || !raw) return "";
  try {
    return new URL(raw).hostname.slice(0, 253);
  } catch {
    return "";
  }
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > 4096) return new Response("payload too large", { status: 413, headers: CORS });
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return new Response("invalid json", { status: 400, headers: CORS });
  }

  const slug = typeof body.project === "string" ? body.project : "";
  const project = slug ? getProjectBySlug(slug) : null;
  if (!project) return new Response("unknown project", { status: 404, headers: CORS });

  if (!allowedOrigin(request.headers.get("origin"), project.id, project.domains)) {
    return new Response("origin not allowed", { status: 403, headers: CORS });
  }

  const now = Date.now();
  const type = body.type;

  if (type === "vital") {
    const metric = body.metric as VitalMetric;
    const value = Number(body.value);
    if (VITAL_METRICS.includes(metric) && Number.isFinite(value) && value >= 0 && value < 300_000) {
      recordVital(project.id, metric, value, now);
    }
    return new Response(null, { status: 204, headers: CORS });
  }

  if (type === "event") {
    if (typeof body.name === "string" && body.name.trim()) {
      recordCustomEvent(project.id, body.name, now);
    }
    return new Response(null, { status: 204, headers: CORS });
  }

  if (type === "spa") {
    // Only record client-side SPA navigations for static SPAs (SSR frameworks send Caddy requests).
    if (project.runtime.kind === "static" && project.runtime.spa) {
      const ip = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
      const country = request.headers.get("cf-ipcountry")?.trim().toUpperCase() ?? "";
      recordSpaPageView(
        project.id,
        {
          at: now,
          path: normalisePath(body.path),
          ip,
          referrer: referrerHost(body.referrer),
          country: /^[A-Z]{2}$/.test(country) && country !== "XX" && country !== "T1" ? country : "",
          userAgent: (request.headers.get("user-agent") ?? "").slice(0, 200),
        },
        now,
      );
    }
    return new Response(null, { status: 204, headers: CORS });
  }

  return new Response("unknown beacon type", { status: 400, headers: CORS });
}
