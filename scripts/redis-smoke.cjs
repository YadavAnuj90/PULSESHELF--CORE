// Runs only against this process's disposable Redis. Never read REDIS_URL from a workspace.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { setTimeout: pause } = require("node:timers/promises");
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 120000, windowsHide: true }).trim();
async function run() {
  const container = docker(
    "run",
    "-d",
    "--rm",
    "--memory",
    "96m",
    "-p",
    "127.0.0.1::6379",
    "redis:7-alpine",
    "redis-server",
    "--save",
    "",
    "--appendonly",
    "no",
  );
  assert.match(container, /^[0-9a-f]{64}$/);
  let queue, second, worker;
  try {
    const address = docker("port", container, "6379/tcp");
    assert.match(address, /^127[.]0[.]0[.]1:[0-9]+$/);
    Object.assign(process.env, {
      NODE_ENV: "test",
      QUEUE_DRIVER: "bullmq",
      REDIS_URL: "redis://" + address,
    });
    const { QueueService } = require("../dist/modules/queue/queue.service");
    const { Worker } = require("bullmq");
    const db = { driverInfo: { mongoConnected: true } };
    queue = new QueueService(db);
    second = new QueueService(db);
    for (let i = 0; i < 60 && (!(await queue.queueReady()) || !(await second.queueReady())); i++)
      await pause(100);
    assert((await queue.queueReady()) && (await second.queueReady()));
    let attempts = 0;
    await assert.rejects(
      queue.withDistributedLock("sweep", 5000, async () => {
        attempts++;
        const conflict = await second.withDistributedLock("sweep", 5000, async () => {
          attempts++;
        });
        assert.equal(conflict.acquired, false);
        throw Error("expected failure");
      }),
      /expected failure/,
    );
    assert.equal(attempts, 1);
    assert.equal((await second.withDistributedLock("sweep", 5000, async () => 42)).result, 42);
    await queue.postalCache("Delhi", () => ["110001"]);
    await queue.queueReady();
    assert.deepEqual(await second.postalCache("Delhi", () => []), ["110001"]);
    assert.deepEqual(await second.postalCache("Mumbai", () => ["400001"]), ["400001"]);
    const received = [];
    worker = new Worker(
      "pulseshelf-jobs",
      async (job) => {
        received.push([job.name, job.data]);
      },
      { connection: { host: "127.0.0.1", port: Number(address.split(":")[1]) } },
    );
    await Promise.all(
      [queue, second].map((q) => q.scheduleFinancialCheck("synthetic", "2026-01-01")),
    );
    for (let i = 0; i < 50 && !received.length; i++) await pause(100);
    await worker.close();
    worker = null;
    assert.deepEqual(received, [
      ["financial-check", { organizationId: "synthetic", day: "2026-01-01" }],
    ]);
    console.log(
      "Redis readiness, lock contention, exception propagation, cache sharing and BullMQ deduplication passed.",
    );
  } finally {
    try {
      await worker?.close(true);
      await Promise.all([queue?.onModuleDestroy(), second?.onModuleDestroy()]);
    } finally {
      docker("stop", "-t", "2", container);
    }
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
