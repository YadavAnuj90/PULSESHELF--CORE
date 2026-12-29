// Isolated replica-set exercise. No remote URI, host or customer credentials accepted.
const { MongoMemoryReplSet } = require("mongodb-memory-server-core");
const { mkdtempSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const n = process.argv.includes("--million") ? 1000000 : 10000;
const skuCount = 10000;
const root = mkdtempSync(join(require("node:os").tmpdir(), "ps-growth-"));
async function benchmark() {
  const mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ["--wiredTigerCacheSizeGB", "0.5"] }],
  });
  let app;
  try {
    Object.assign(process.env, {
      NODE_ENV: "test",
      DB_DRIVER: "mongodb",
      MONGODB_URI: mongo.getUri("ps_benchmark"),
      QUEUE_DRIVER: "memory",
      REDIS_URL: "",
      RAZORPAY_KEY_ID: "",
      RAZORPAY_KEY_SECRET: "",
      RESEND_API_KEY: "",
      LOCAL_STORAGE_DIR: root,
      DATA_FILE: join(root, "db.json"),
      MARKETPLACE_FEEDS_JSON: "{}",
      MARKETPLACE_GROWTH_FEEDS_JSON: "{}",
      ORDER_SHEETS_JSON: "{}",
      CONNECTOR_SCHEDULER: "off",
      STOCKOUT_SCHEDULER: "off",
      ACTION_SCHEDULER: "off",
      BILLING_NOTICES: "off",
    });
    const { NestFactory } = require("@nestjs/core");
    const { AppModule } = require("../dist/app.module");
    const { configureApp } = require("../dist/app.setup");
    const {
      GrowthPriceObservationModel: price,
      SkuMasterModel: sku,
    } = require("../dist/database/mongo.schemas");
    const { DatabaseService } = require("../dist/database/database.service");
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    configureApp(app, { globalRateLimitMax: 500, authRateLimitMax: 500 });
    await app.listen(0, "127.0.0.1");
    assert.equal(app.get(DatabaseService).driverInfo.activeDriver, "mongodb");
    const url = await app.getUrl();
    const register = async (i) => {
      const signup = await fetch(url + "/api/auth/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "growth" + i + "@example.invalid",
          name: "Performance lab",
          brandName: "Synthetic" + i,
          role: "brand",
          password: "LocalTest123!",
        }),
      });
      assert(signup.ok, "Local setup failed");
      const {
        token,
        activeOrganization: { id: organizationId },
      } = await signup.json();
      return { token, organizationId };
    };
    const users = [await register(0)];
    const { organizationId } = users[0];
    if (process.argv.includes("--users")) {
      for (let i = 1; i < 100; i += 3)
        users.push(...(await Promise.all([i, i + 1, i + 2].map(register))));
      assert.equal(new Set(users.map((user) => user.organizationId)).size, 100);
    }
    const get = async (path, token) => {
      const t = performance.now();
      const res = await fetch(url + "/api/" + path, {
        headers: { authorization: "Bearer " + token },
        signal: AbortSignal.timeout(60000),
      });
      assert(res.ok, path + " returned " + res.status);
      const body = await res.json();
      return { ms: Math.ceil(performance.now() - t), body };
    };
    const profile = async (path, count, concurrent, validate, accounts = users.slice(0, 1)) => {
      let times = [];
      for (let i = 0; i < count; i += concurrent)
        await Promise.all(
          Array.from({ length: Math.min(count - i, concurrent) }, async (_, j) => {
            const { token, organizationId: expected } = accounts[(i + j) % accounts.length];
            const { ms, body } = await get(path, token);
            validate(body, expected);
            times.push(ms);
          }),
        );
      times.sort((a, b) => a - b);
      return {
        path,
        count,
        concurrent,
        users: accounts.length,
        p95Ms: times[Math.ceil(0.95 * times.length) - 1],
      };
    };
    const createdAt = new Date().toISOString();
    await Promise.all([price.init(), sku.init()]);
    await sku.collection.insertMany(
      Array.from({ length: skuCount }, (_, i) => ({
        id: "sku" + i,
        organizationId,
        internalSku: "S" + i,
        title: "Sample " + i,
        mrp: 100,
        baseCogs: 40,
        hsnCode: "1234",
        gstSlab: 5,
        platformMappings: [],
        supplyModel: "OUTRIGHT",
        createdAt,
        updatedAt: createdAt,
      })),
    );
    // Each series includes a fresh final capture. Older observations stay outside the reporting period.
    const seedStart = Date.now();
    for (let offset = 0; offset < n; offset += 5000) {
      const observedAt = new Date(
        seedStart - 60000 - Math.floor(offset / skuCount) * 8 * 86400000,
      ).toISOString();
      await price.collection.insertMany(
        Array.from({ length: 5000 }, (_, j) => {
          const i = j + offset,
            skuCode = "S" + (i % skuCount);
          return {
            id: "p" + i,
            organizationId,
            dedupHash: "h" + i,
            provider: "AUTHORIZED_FEED",
            batchRef: "bench",
            platform: "Blinkit",
            city: "Delhi",
            pinCode: "110001",
            skuCode,
            productTitle: skuCode,
            brandName: "Synthetic",
            isOwnBrand: true,
            stockKnown: true,
            inStock: true,
            packSizeValue: 100,
            packSizeUnit: "g",
            mrpPaisa: 10000,
            sellingPricePaisa: 9000,
            discountPaisa: 1000,
            discountPct: 10,
            effectivePer100Paisa: 9000,
            observedAt,
            createdAt,
          };
        }),
      );
      if ((offset + 5000) % 100000 === 0) console.log(JSON.stringify({ seeded: offset + 5000 }));
    }
    const db = app.get(DatabaseService);
    assert.equal((await db.coverageEvidence(organizationId, Date.now())).prices.length, skuCount);
    assert.equal((await db.coverageEvidence("other", Date.now())).prices.length, 0);
    const api = await profile(
      "auth/me",
      100,
      100,
      (r, expected) => assert.equal(r.activeOrganization.id, expected),
      users,
    );
    console.log(JSON.stringify(api));
    const setup = await get("growth/command", users[0].token);
    assert.equal(setup.body.setup.catalog.length, skuCount);
    assert.equal(setup.body.setup.prices, n);
    console.log(JSON.stringify({ setupMs: setup.ms }));
    const dashboard = await profile("growth/command?view=overview", 10, 1, (r) => {
      assert.equal(r.setup, null);
      assert(r.total.priceAt);
    });
    const ok = dashboard.p95Ms < 3000 && api.p95Ms < 500;
    console.log(JSON.stringify({ skuCount, observations: n, api, dashboard, ok }));
    if (!ok && process.argv.includes("--enforce")) process.exitCode = 1;
  } finally {
    try {
      await app?.close();
    } finally {
      await mongo.stop();
    }
  }
}
benchmark()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => rmSync(root, { force: true, recursive: true }));
