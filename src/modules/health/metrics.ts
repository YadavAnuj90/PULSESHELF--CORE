const areas = ["billing", "integrations", "dashboard", "identity", "other"] as const;
type Area = (typeof areas)[number];
const groups = new Map<
  Area,
  { requests: number; errors: number; throttled: number; recent: number[] }
>();
function area(route: string): Area {
  if (/\/(billing|webhooks\/razorpay)(\/|$)/.test(route)) return "billing";
  if (/\/(connectors|ingestion|webhooks)(\/|$)/.test(route)) return "integrations";
  if (/\/(growth|workspace)(\/|$)/.test(route)) return "dashboard";
  if (/\/(auth|platform-auth)(\/|$)/.test(route)) return "identity";
  return "other";
}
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
  const key = area(route ?? "");
  const group = groups.get(key) ?? { requests: 0, errors: 0, throttled: 0, recent: [] as number[] };
  group.recent[group.requests++ % 1000] = ms;
  if (status >= 500) group.errors++;
  if (status === 429) group.throttled++;
  groups.set(key, group);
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
    groups: Object.fromEntries(
      [...groups].map(([key, { requests, errors, throttled, recent }]) => [
        key,
        {
          requests,
          errors,
          throttled,
          p95Ms: [...recent].sort((a, b) => a - b)[Math.ceil(0.95 * recent.length) - 1] ?? 0,
        },
      ]),
    ),
    requests,
    errors,
    p95Ms: t[Math.ceil(0.95 * t.length) - 1] ?? 0,
    sample: t.length,
    rss: process.memoryUsage().rss,
    uptime: process.uptime(),
  };
}
