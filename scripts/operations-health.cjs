// Run beside the API. A nonzero exit can be routed to an existing supervisor or alert manager.
const { setTimeout: wait } = require("node:timers/promises");
const number = (name, fallback, min, max) => {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw Error("Invalid " + name);
  return value;
};
async function check() {
  const port = number("PORT", 4000, 1, 65535);
  const token = process.env.METRICS_TOKEN;
  if (!token) throw Error("Set METRICS_TOKEN for this probe");
  const limit = number("OPS_P95_LIMIT_MS", 2000, 1, 600000);
  const interval = number("OPS_SAMPLE_SECONDS", 10, 1, 300);
  async function read(path) {
    const response = await fetch("http://127.0.0.1:" + port + "/api/health/" + path, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: path === "metrics" ? { authorization: "Bearer " + token } : {},
    });
    if (!response.ok) throw Error(path + " returned HTTP " + response.status);
    return response.json();
  }
  async function sample() {
    if ((await read("status")).ok !== true) throw Error("Database readiness failed");
    const data = await read("metrics");
    if (
      !["requests", "errors", "p95Ms", "uptime"].every(
        (k) => Number.isFinite(data[k]) && data[k] >= 0,
      )
    )
      throw Error("Invalid counters");
    return data;
  }
  const before = await sample();
  await wait(interval * 1000);
  const after = await sample();
  if (
    after.uptime < before.uptime ||
    after.requests < before.requests ||
    after.errors < before.errors
  )
    throw Error("API restarted during probe");
  const errors = after.errors - before.errors;
  const result = {
    requests: after.requests - before.requests,
    errors,
    groups: Object.fromEntries(
      Object.entries(after.groups || {}).map(([area, g]) => [
        area,
        {
          requests: g.requests - (before.groups?.[area]?.requests ?? 0),
          errors: g.errors - (before.groups?.[area]?.errors ?? 0),
          throttled: g.throttled - (before.groups?.[area]?.throttled ?? 0),
          rollingP95Ms: g.p95Ms,
        },
      ]),
    ),
    rollingP95Ms: after.p95Ms,
    limit,
    ok: !errors && after.p95Ms <= limit,
  };
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
check().catch((e) => {
  console.error(JSON.stringify({ ok: false, error: e.message }));
  process.exitCode = 1;
});
