// Runs only against a disposable local MongoDB process. No application configuration or credentials.
const { MongoMemoryServer } = require("mongodb-memory-server-core");
const mongoose = require("mongoose");
const assert = require("node:assert/strict");
const { claimReport } = require("../dist/database/claim-report");
const { ReconciliationModel } = require("../dist/database/mongo.schemas");
async function main() {
  const size = Number(process.argv[2] || 1000000);
  assert(Number.isInteger(size) && size > 0 && size <= 1000000);
  const server = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
  try {
    await mongoose.connect(server.getUri("ledger_benchmark"), { autoIndex: false });
    const collection = ReconciliationModel.collection;
    await ReconciliationModel.createIndexes();
    const start = performance.now();
    let expected = 0;
    for (let offset = 0; offset < size; offset += 5000) {
      const docs = [];
      for (let i = offset; i < Math.min(size, offset + 5000); i++) {
        const n = (i % 999) + 1;
        expected += n;
        docs.push({
          id: "c" + i,
          organizationId: "bench",
          createdAt: "2026-01-01T00:00:00.000Z",
          amountInr: n / 100,
          poNumber: "PO-" + i,
          internalSku: "SKU",
          platform: i % 2 ? "Blinkit" : "Zepto",
          issueType: "Shortage",
          status: "OPEN",
          deadlineHours: 72,
        });
      }
      await collection.insertMany(docs);
    }
    const loaded = performance.now();
    const db = { driverInfo: { mongoConnected: true } };
    const page = await claimReport(db, "bench", { sort: "amount", page: 1 });
    const finish = performance.now();
    assert.equal(page.count, size);
    assert.equal(page.summary.outstanding, expected / 100);
    assert.equal(page.rows.length, Math.min(25, size));
    assert.equal(page.rows[0].amountPaisa, Math.min(999, size));
    const selected = await claimReport(db, "bench", {
      sort: "date",
      page: 1,
      platform: "Zepto",
      status: "OPEN",
    });
    assert.equal(selected.count, Math.ceil(size / 2));
    console.log(
      JSON.stringify({
        rows: size,
        loadMs: Math.round(loaded - start),
        reportMs: Math.round(finish - loaded),
        filteredMs: Math.round(performance.now() - finish),
        outstanding: page.summary.outstanding,
        clientPeakMB: Math.round(process.resourceUsage().maxRSS / 1024),
      }),
    );
  } finally {
    await mongoose.disconnect();
    await server.stop();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
