export const dynamic = "force-static";

const SCRIPT = `(() => {
  if (typeof window === "undefined") return;
  const s = document.currentScript;
  if (!s) return;
  const project = s.getAttribute("data-project");
  if (!project) return;
  const endpoint = new URL("/api/analytics/collect", s.src).href;

  function send(payload) {
    const body = JSON.stringify({ project, ...payload });
    if (navigator.sendBeacon) {
      navigator.sendBeacon(endpoint, new Blob([body], { type: "text/plain" }));
    } else {
      fetch(endpoint, { method: "POST", body, keepalive: true, headers: { "Content-Type": "text/plain" } }).catch(() => {});
    }
  }

  // SPA navigation tracking (initial document load is already logged by Caddy).
  let lastPath = location.pathname;
  function onNav() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    send({ type: "spa", path: location.pathname, referrer: document.referrer || "" });
  }
  const origPush = history.pushState;
  history.pushState = function () {
    origPush.apply(this, arguments);
    onNav();
  };
  addEventListener("popstate", onNav);

  // Core Web Vitals via PerformanceObserver (zero dependencies).
  const sent = {};
  function reportVital(metric, value) {
    if (sent[metric] || typeof value !== "number" || !isFinite(value) || value < 0) return;
    sent[metric] = true;
    send({ type: "vital", metric, value });
  }

  if (typeof PerformanceObserver !== "undefined") {
    try {
      const nav = performance.getEntriesByType("navigation")[0];
      if (nav && nav.responseStart > 0) reportVital("TTFB", Math.round(nav.responseStart));
    } catch {}

    let lcp = 0;
    try {
      new PerformanceObserver((list) => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) lcp = Math.round(last.startTime);
      }).observe({ type: "largest-contentful-paint", buffered: true });
    } catch {}

    let cls = 0;
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (!e.hadRecentInput) cls += e.value || 0;
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch {}

    let inp = 0;
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.duration > inp) inp = Math.round(e.duration);
        }
      }).observe({ type: "event", buffered: true, durationThreshold: 16 });
    } catch {}

    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.name === "first-contentful-paint") reportVital("FCP", Math.round(e.startTime));
        }
      }).observe({ type: "paint", buffered: true });
    } catch {}

    addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") return;
      if (lcp > 0) reportVital("LCP", lcp);
      if (inp > 0) reportVital("INP", inp);
      reportVital("CLS", Math.round(cls * 1000) / 1000);
    });
  }

  window.layerAnalytics = {
    track: (name) => {
      if (typeof name === "string" && name.trim()) send({ type: "event", name: name.trim().slice(0, 80) });
    },
  };
})();
`;

export async function GET() {
  return new Response(SCRIPT, {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
