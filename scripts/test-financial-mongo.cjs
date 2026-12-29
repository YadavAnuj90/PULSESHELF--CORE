const { MongoMemoryReplSet } = require("mongodb-memory-server-core");
const { spawn } = require("node:child_process");
async function test() {
  const server = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  try {
    const child = spawn(
      process.execPath,
      [
        // The MongoDB driver dynamically imports the Node OS adapter inside Jest's VM.
        "--experimental-vm-modules",
        require.resolve("jest/bin/jest"),
        "--runInBand",
        "availability-forecast.spec","collection.spec","marketplace.spec","price-intelligence.spec","weekly-report.spec","ad-optimization.spec","digital-shelf.spec","growth-intelligence.spec","operations.spec","financial-core","assurance.spec","plan13-ai-intelligence",
        "integration-automation",
        "investigation","claims-desk","finance-desk","margins","supply","planning","market-intelligence","action-centre","enterprise","platform.spec","benchmarks.spec","commerce.spec","customer-success","revenue",
      ],
      {
        stdio: "inherit",
        env: { ...process.env, PS_TEST_REPLICA: server.getUri("financial_core_test") },
      },
    );
    process.exitCode = await new Promise((resolve, reject) =>
      child.once("error", reject).once("exit", (code) => resolve(code ?? 1)),
    );
  } finally {
    await server.stop();
  }
}
test().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
