const { chromium } = require("playwright-core"),
  assert = require("node:assert"),
  fs = require("fs"),
  path = require("path");
const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ps-operations-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  METRICS_TOKEN: require("node:crypto").randomUUID(),
  DB_DRIVER: "json",
  DATA_FILE: path.join(root, "db.json"),
  MONGODB_URI: "",
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
  CONNECTOR_SCHEDULER: "off",
  ACTION_SCHEDULER: "off",
  PINCODE_TELEMETRY_API_URL: "",
  ORDER_SHEETS_JSON: "{}",
  RESEND_API_KEY: "",
  LOCAL_STORAGE_DIR: root,
});
const req = require("module").createRequire(path.resolve("package.json"));
const { NestFactory } = req("@nestjs/core");
(async () => {
  const app = await NestFactory.create(req("./dist/app.module").AppModule, {
    logger: false,
    abortOnError: false,
  });
  req("./dist/app.setup").configureApp(app, { authRateLimitMax: 100, globalRateLimitMax: 50000 });
  await app.listen(0, "127.0.0.1");
  const api = await app.getUrl();
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const post = async (p, b, t) =>
      (
        await fetch(api + "/api/" + p, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(t ? { authorization: "Bearer " + t } : {}),
          },
          body: JSON.stringify(b),
        })
      ).json();
    const probe = async (secret) =>
      new Promise((resolve, reject) => {
        const child = require("node:child_process").spawn(
          process.execPath,
          [path.join(__dirname, "operations-health.cjs")],
          {
            env: {
              ...process.env,
              PORT: new URL(api).port,
              METRICS_TOKEN: secret,
              OPS_SAMPLE_SECONDS: "1",
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("exit", resolve);
      });
    assert.equal(await probe("invalid"), 1);
    assert.equal(await probe(process.env.METRICS_TOKEN), 0);
    const password = "Password@123";
    const { token: founder, activeOrganization } = await post("auth/signup", {
      name: "Test Owner",
      email: "owner@example.com",
      password,
      role: "brand",
      brandName: "Test Account",
    });
    const db = app.get(req("./dist/database/database.service").DatabaseService);
    assert.equal(db.driverInfo.activeDriver, "json");
    const meta = {
      organizationId: activeOrganization.id,
      internalSku: "QA35",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await db.insertOne("skus", {
      ...meta,
      id: "master",
      title: "Fixture",
      ean13Barcode: "4006381333931",
      mrp: 50,
      baseCogs: 10,
      supplyModel: "OUTRIGHT",
      platformMappings: [],
      shelfLifeDays: 100,
    });
    await db.insertOne("inventoryBatches", {
      ...meta,
      id: "lot",
      batchNumber: "DEMO",
      warehouseLocation: "EAST",
      qtyAvailable: 10,
      cartonCount: 0,
      manufacturedDate: "2025-01-01",
      expiryDate: "2099-12-31",
    });
    const tokens = { founder };
    for (const role of ["ca", "ops", "agency"]) {
      const a = await post(
        "team/invite",
        { email: role + "@example.com", role: role === "agency" ? "agency_buyer" : role },
        founder,
      );
      tokens[role] = (
        await post("team/accept", { token: a.invite.token, name: "Test " + role, password })
      ).token;
      assert(tokens[role]);
    }

    assert.equal(
      (
        await fetch(api + "/api/operations", {
          headers: { authorization: "Bearer " + tokens.agency },
        })
      ).status,
      403,
    );
    const next = require(path.resolve("../PulseShelf-web/node_modules/next"))({
      dir: path.resolve("../PulseShelf-web"),
      dev: false,
      hostname: "127.0.0.1",
      port: 3284,
    });
    await next.prepare();
    const server = require("http").createServer(next.getRequestHandler());
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = "http://127.0.0.1:" + server.address().port;
      const mon = await post(
        "simulator/pincode-monitors",
        {
          platform: "Blinkit",
          pinCode: "560001",
          city: "Bengaluru",
          internalSku: "OATS",
          dailyRunRate: 4,
          safetyStockDays: 3,
        },
        founder,
      );
      assert(mon.ok, JSON.stringify(mon));
      for (const role of ["founder", "ops", "ca"]) {
        const page = await browser.newPage({
          viewport:
            role === "ops"
              ? { width: 390, height: 820 }
              : role === "ca"
                ? { width: 820, height: 1024 }
                : { width: 1400, height: 940 },
        });
        page.setDefaultTimeout(12000);
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.addInitScript((t) => localStorage.setItem("ps_token", t), tokens[role]);
        await page.route("**/*", async (route) => {
          const u = new URL(route.request().url());
          if (u.origin !== base) return route.abort();
          if (!u.pathname.startsWith("/api/")) return route.continue();
          try {
            const r = await route.fetch({ url: api + u.pathname + u.search });
            if (!r.ok())
              errors.push(r.status() + u.pathname + " " + (await r.text()).slice(0, 300));
            await route.fulfill({ response: r });
          } catch {}
        });
        try {
          await page.goto(base + "/operations", { waitUntil: "domcontentloaded", timeout: 30000 });
          for (const name of [
            "Orders",
            "PIN alerts",
            "Warehouse",
            "Finance checks",
            "Sources",
            "Review",
            "Forecasts",
            "Returns",
          ]) {
            const tab = page.getByRole("button", { name, exact: true });
            if (role === "ops" && name === "Finance checks") {
              assert.equal(await tab.count(), 0);
              continue;
            }
            await tab.click();
            if (name === "Orders" && role === "founder") {
              await page.getByText("Import purchase orders", { exact: true }).click();
              const file = page.locator("input[type=file]");
              await file.setInputFiles({
                name: "orders.csv",
                mimeType: "text/csv",
                buffer: Buffer.from(
                  "platform,po,sku,units,unit_price,model,credit_days\nBlinkit,PN1,QA35,2,5,OUTRIGHT,7\nBlinkit,PN2,QA35,2,5,SOR,7",
                ),
              });
              await page.locator("input[name=evidence]:visible").fill("Import QA");
              await page.getByRole("button", { name: "Import orders", exact: true }).click();
              await page.getByText(/2 new order lines/).waitFor();
              await page.getByText("Bulk PO decisions", { exact: true }).click();
              const bulk = page.locator("form").filter({ hasText: "Apply decisions" });
              await bulk.locator("input[name=lines]").first().check();
              await bulk.locator("input[name=lines]").last().check();
              await bulk.locator("select").selectOption("accept");
              await bulk.locator("input[name=due]").fill("2098-01-01");
              await bulk.locator("input[name=evidence]").fill("Decision QA");
              await bulk.getByRole("button").click();
              await page
                .getByText(/Accepted · 0\/2/)
                .first()
                .waitFor();
            }
            if (name === "Orders" && role !== "founder") {
              await page.locator("summary").filter({ hasText: "PN2" }).first().waitFor();
              assert.equal(
                await page.getByText("Print posted invoice").count(),
                role === "ca" ? 2 : 0,
              );
            }
            if (name === "Forecasts") await page.getByText(/Demand outlook/).waitFor();
            if (name === "Returns") {
              await page.getByText(/Returns and credits/).waitFor();
              if (role === "founder") {
                await page.getByText("Open a return", { exact: true }).click();
                const ret = page.locator("form").filter({ hasText: "Open case" });
                await ret.locator("select[name=route]").selectOption({ index: 1 });
                await ret.locator("input[name=party]").fill("Vendor");
                await ret.locator("input[name=qty]").fill("2");
                await ret.locator("input[name=expected]").fill("20.50");
                await ret.locator("input[name=evidence]").fill("CASE35");
                await ret.getByRole("button").click();
              }
              await page.getByText(/CASE35 · Supplier/).waitFor();
              assert.equal(await page.getByText("Open a return").count(), role === "ops" ? 0 : 1);
            }
            if (name === "Review") {
              for (const q of [
                "Order exceptions",
                "PIN incidents",
                "Replenishment",
                "Suppliers",
                "Data quality",
              ]) {
                await page
                  .getByRole("button", { name: new RegExp("^" + q) })
                  .first()
                  .click();
                if (q === "PIN incidents") {
                  await page.getByText(/First observed/).waitFor();
                  if (role === "founder") {
                    await page.locator("input[name=owner]").fill("Lead");
                    await page.locator("input[name=evidence]").fill("Follow up");
                    await page.getByRole("button", { name: "Assign incident" }).click();
                  }
                  await page.getByRole("button", { name: "Update incident" }).waitFor();
                }
                if (q === "Replenishment") await page.getByText(/12 units needed/).waitFor();
                if (q === "Data quality")
                  await page.getByText(/Monitor has no matching SKU/).waitFor();
                assert(
                  await page.evaluate(
                    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
                  ),
                  q + " overflow",
                );
              }
            }
            if (name === "PIN alerts") {
              await page
                .getByText(/OATS · Blinkit/)
                .first()
                .waitFor();
              if (role === "founder") {
                await page.getByText("Record a manual observation").click();
                await page.locator("input[name=qty]").fill("0");
                await page.locator("input[name=eta]").fill("15");
                await page.getByRole("button", { name: "Save observation" }).click();
              }
              await page.getByText(/12 suggested/).waitFor();
            }
            assert(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth + 1,
              ),
              name + " overflow",
            );
          }
          if (role === "ca") {
            const deleted = await fetch(api + "/api/simulator/pincode-monitors/" + mon.monitor.id, {
              method: "DELETE",
              headers: { authorization: "Bearer " + tokens.ca },
            });
            assert(deleted.ok);
            await page.goto(base + "/operations?tab=review", {
              waitUntil: "domcontentloaded",
              timeout: 30000,
            });
            const incidents = page.getByRole("button", { name: /^PIN incidents/ });
            await incidents.click();
            assert((await incidents.innerText()).endsWith("0"));
            await page.getByText("Archived", { exact: true }).waitFor();
          }
          if (role === "founder") {
            const supply = async () =>
              (
                await fetch(api + "/api/supply", {
                  headers: { authorization: "Bearer " + founder },
                })
              ).json();
            const act = async (action, token = founder) => {
              const result = await post(
                "supply",
                { revision: (await supply()).revision, action: { ...action, evidence: "UI-QA" } },
                token,
              );
              assert(!result.error && !result.statusCode, JSON.stringify(result));
            };
            const day = req("./dist/modules/tax/finance").today();
            for (const poNumber of ["PN1", "PN2"]) {
              const po = (
                await db.findOne("poRecords", {
                  organizationId: meta.organizationId,
                  poNumber,
                })
              ).id;

              await act({
                kind: "reserve",
                po,
                qty: 2,
                warehouse: "EAST",
                dispatch: day,
                appointment: day,
              });
              const asn = (await supply()).shipments.find((s) => s.po.id === po).asn;
              for (const kind of ["pick", "pack"]) await act({ kind, asn });
              await act({
                kind: "inspect",
                asn,
                scans: [
                  { lot: "lot", batch: "DEMO", ean: "4006381333931", mrp: "50", label: true },
                ],
              });
              await act({ kind: "approve", asn }, tokens.ca);
              await act({ kind: "dispatch", asn });
              await act({ kind: "deliver", asn });
              const source = { ...meta, platform: "Blinkit", poNumber, batchId: "test" };
              await db.insertOne("grnRecords", {
                ...source,
                id: "g" + poNumber,
                grnDate: day,
                invoicedQty: 2,
                grnAcceptedQty: 2,
                grnRejectedQty: 0,
              });
              await act({ kind: "receive", asn, grn: "g" + poNumber, accepted: [2] });
              await db.insertOne("payoutRecords", {
                ...source,
                id: "p" + poNumber,
                payoutDate: day,
                grossSalesInr: 10,
                commissionInr: 0,
                adSpendInr: 0,
                netPaidInr: 10,
                expectedNetInr: 10,
              });
            }
            const file = {
              platform: "Blinkit",
              docType: "SOR_STOCK",
              fileName: "sales.csv",
              autoReconcile: "false",
              content:
                "PO Number,SKU,PO Qty,Sold Units,Closing Stock,Doc Date,Supply Model,Variance INR\nPN2,QA35,2,2,0," +
                day +
                ",SOR,0",
            };
            const upload = await post("imports/upload", file, founder);
            assert(upload.ok, JSON.stringify(upload));
            assert((await post("imports/upload", file, founder)).deduplicated);
            const reports = await db.findMany("sorSnapshots", {
              organizationId: meta.organizationId,
            });
            assert.equal(reports.length, 1);
            assert.equal(reports[0].soldUnits, 2);
            assert.equal(reports[0].reportDate, day);
            const getDesk = async (token) =>
              (
                await fetch(api + "/api/operations", {
                  headers: { authorization: "Bearer " + token },
                })
              ).json();
            const opsDesk = await getDesk(tokens.ops);
            assert.deepEqual(opsDesk.billing, []);
            assert(opsDesk.orders.every((order) => !order.books));
            const founderDesk = await getDesk(founder);
            const option = founderDesk.billing.find((b) => b.po === "PN2");
            assert.equal(option.available, 2);
            const denied = await post(
              "operations",
              {
                version: opsDesk.version,
                action: {
                  kind: "invoice",
                  invoice: "DENIED",
                  asn: option.asn,
                  snapshot: option.snapshot,
                  units: 2,
                  gross: "10",
                  seller: "QA",
                  sellerAddress: "Pune",
                  sellerGstin: "27ABCDE1234F1Z5",
                  buyer: "Buyer",
                  buyerAddress: "Mumbai",
                  gstin: "27ABCDE1234F1Z5",
                  place: "Pune",
                  hsn: "1234",
                  date: day,
                  due: day,
                  igst: "0",
                  cgst: "0",
                  sgst: "0",
                },
              },
              tokens.ops,
            );
            assert(
              JSON.stringify(denied).includes("Finance access required"),
              JSON.stringify(denied),
            );
            assert.equal((await getDesk(founder)).version, founderDesk.version);
            await page.goto(base + "/operations", { waitUntil: "domcontentloaded" });
            const expand = async (po = "PN1") => {
              const summary = page.locator("summary").filter({ hasText: po }).first();
              await summary.waitFor();
              if (!(await summary.evaluate((el) => el.parentElement.open))) await summary.click();
            };
            await expand();
            await page.getByText(/Post shipment invoice/).click();
            await page
              .locator("select:visible")
              .filter({ hasText: "Choose an eligible shipment" })
              .selectOption({ index: 1 });
            await page.locator("input[name=units]:visible").fill("1");
            await page.getByText(/2 POs .*15.00/).waitFor();
            await page.locator("input[name=units]:visible").fill("2");
            await page.getByText(/2 POs .*20.00/).waitFor();
            await page.setViewportSize({ width: 390, height: 820 });
            assert(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth + 1,
              ),
              "Split form overflow",
            );
            await page.setViewportSize({ width: 1400, height: 940 });
            const fill = async (label, values) => {
              const button = page.getByRole("button", { name: label, exact: true });
              const form = button.locator("xpath=ancestor::form");
              for (const [k, v] of Object.entries(values))
                await form.locator("input[name=" + k + "]").fill(v);
              for (const choice of await form.locator("select").all())
                await choice.selectOption({ index: 1 });
              await button.click();
            };
            await fill("Post invoice", {
              invoice: "INV1",
              due: day,
              seller: "QA",
              sellerAddress: "Pune",
              sellerGstin: "27ABCDE1234F1Z5",
              buyer: "Buyer",
              buyerAddress: "Mumbai",
              gstin: "27ABCDE1234F1Z5",
              place: "Mumbai",
              hsn: "1234",
            });
            await page.getByText("Print posted invoice").first().waitFor({ state: "attached" });
            await expand();
            const [invoiceWindow] = await Promise.all([
              page.waitForEvent("popup"),
              page.getByRole("button", { name: "Print posted invoice" }).click(),
            ]);
            const printed = await invoiceWindow.locator("body").innerText();
            assert(
              printed.includes("PN1") &&
                printed.includes("PN2") &&
                printed.includes("20.00") &&
                printed.includes(reports[0].batchId),
              printed,
            );
            await invoiceWindow.close();
            await page
              .locator("summary:visible")
              .filter({ hasText: "Allocate bank receipt" })
              .click();
            await fill("Record allocation", {
              bank: "QA",
              utr: "UTR1",
              receipt: "20",
              reference: "REF1",
              amount: "10",
            });
            await page
              .getByText(/UTR UTR1/)
              .first()
              .waitFor({ state: "attached" });
            await page.reload({ waitUntil: "domcontentloaded" });
            await expand("PN2");
            await page
              .locator("summary:visible")
              .filter({ hasText: "Allocate bank receipt" })
              .click();
            await page
              .getByLabel("Use a receipt already in Finance")
              .filter({ visible: true })
              .check();
            await fill("Record allocation", { utr: "UTR1", reference: "REF2", amount: "10" });
            await page
              .getByText(/Cash matched/)
              .nth(1)
              .waitFor({ state: "attached" });
          }
          if (role !== "ops") {
            await page.goto(base + "/market", { waitUntil: "domcontentloaded", timeout: 30000 });
            await page.getByRole("button", { name: "Digital shelf", exact: true }).click();
            await page.getByText(/Seller checks use/).waitFor();
          }
          assert.deepEqual(errors, []);
          console.log(role, "passed");
        } catch (e) {
          console.log(errors, (await page.locator("body").innerText()).slice(-800));
          throw e;
        } finally {
          await page.close();
        }
      }
    } finally {
      server.close();
      await next.close();
    }
  } finally {
    await browser.close();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
