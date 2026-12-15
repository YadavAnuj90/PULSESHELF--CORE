const recent: number[] = [];
let requests = 0,
  errors = 0;
export function observe(
  id: string,
  method: string,
  route: string | undefined,
  status: number,
  ms: number,
) {
  requests++;
  if (status >= 500) errors++;
  recent[requests % 1000] = ms;
  if (process.env.NODE_ENV === "production" || process.env.REQUEST_LOG === "on")
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        id,
        method,
        route: route || "unmatched",
        status,
        ms,
      }),
    );
}
export function metrics() {
  const t = recent.filter(Number.isFinite).sort((a, b) => a - b);
  return {
    requests,
    errors,
    p95Ms: t[Math.ceil(0.95 * t.length) - 1] ?? 0,
    sample: t.length,
    rss: process.memoryUsage().rss,
    uptime: process.uptime(),
  };
}
