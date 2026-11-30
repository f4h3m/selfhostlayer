import { fetchLiveAnalytics } from "@/lib/analytics";
import { getProjectBySlug } from "@/lib/projects";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const POLL_MS = 3_000;
const PING_MS = 15_000;
const MAX_STREAM_MS = 60 * 60_000;

/** Server-Sent Events: live 5-minute website analytics snapshot updated every 3 seconds. */
export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const session = await getSession();
  if (!session?.mfaOk) return new Response("unauthorized", { status: 401 });
  const project = getProjectBySlug((await params).slug);
  if (!project) return new Response("not found", { status: 404 });

  const encoder = new TextEncoder();
  let stopped = false;
  let cleanup = () => {};

  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, data: unknown) => {
        if (stopped) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          stopped = true;
          cleanup();
        }
      };

      let lastFingerprint = "";
      let inFlight = false;

      const push = async () => {
        if (stopped || inFlight) return;
        inFlight = true;
        try {
          const excludeScanners = !(project.source === "site" && project.catalogApp === "wordpress");
          const isSpa = project.runtime.kind === "static" && project.runtime.spa === true;
          const snap = await fetchLiveAnalytics(project.slug, Date.now(), excludeScanners, isSpa);
          // Compare content excluding `at` so idle clients don't receive redundant redraws.
          const fingerprint = JSON.stringify({
            v: snap.activeVisitors,
            n: snap.viewsLast5m,
            m: snap.perMinute,
            p: snap.activePages,
            r: snap.recent,
          });
          if (fingerprint !== lastFingerprint) {
            lastFingerprint = fingerprint;
            send("snapshot", snap);
          }
        } catch (err) {
          send("status", { error: (err as Error).message });
        } finally {
          inFlight = false;
        }
      };

      void push();
      const pollTimer = setInterval(() => void push(), POLL_MS);
      const pingTimer = setInterval(() => send("ping", Date.now()), PING_MS);
      const maxTimer = setTimeout(() => {
        send("end", "");
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      }, MAX_STREAM_MS);

      cleanup = () => {
        stopped = true;
        clearInterval(pollTimer);
        clearInterval(pingTimer);
        clearTimeout(maxTimer);
      };

      request.signal.addEventListener("abort", cleanup, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
