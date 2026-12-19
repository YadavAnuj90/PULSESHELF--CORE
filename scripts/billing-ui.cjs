const { chromium } = require("playwright-core"),
  assert = require("node:assert"),
  fs = require("fs"),
  path = require("path");
const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ps-operations-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  RAZORPAY_WEBHOOK_SECRET: "",
  BILLING_NOTICES: "off",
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
      const page = await browser.newPage({ viewport: { width: 1366, height: 920 } });
      page.setDefaultTimeout(16000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.addInitScript((t) => localStorage.setItem("ps_token", t), founder);
      await page.route("**/*", async (route) => {
        const u = new URL(route.request().url());
        if (u.origin !== base) return route.abort();
        if (!u.pathname.startsWith("/api/")) return route.continue();
        try {
          const r = await route.fetch({ url: api + u.pathname + u.search });
          if (!r.ok()) errors.push(r.status() + u.pathname + " " + (await r.text()).slice(0, 300));
          await route.fulfill({ response: r });
        } catch {}
      });
      try {
        const goto = () =>
          page.goto(base + "/settings?tab=billing", {
            waitUntil: "domcontentloaded",
            timeout: 30000,
          });
        await goto();
        await page
          .getByText(/14d remaining/)
          .first()
          .waitFor();
        await page.getByRole("button", { name: "Review price", exact: true }).first().click();
        await page.getByRole("button", { name: /Activate Growth/ }).click();
        await page
          .getByText(/Payment ID sandbox_/)
          .first()
          .waitFor();
        await page
          .getByText(/Service from .* IST to .* IST/)
          .first()
          .waitFor();
        const read = () =>
          db.findMany("subscriptionInvoices", { organizationId: activeOrganization.id });
        const [paid] = await read();
        assert.equal(paid.terms.start, paid.paidAt);
        assert.equal(paid.totalAmountInr, 17698.82);
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          page
            .getByRole("button", { name: /GST PDF/ })
            .first()
            .click(),
        ]);
        assert.equal(
          fs
            .readFileSync(await download.path())
            .subarray(0, 5)
            .toString(),
          "%PDF-",
        );
        await page.getByRole("button", { name: "Review price", exact: true }).first().click();
        await page.getByRole("button", { name: "Renew early" }).click();
        await page
          .getByText(/Payment ID sandbox_/)
          .nth(1)
          .waitFor();
        assert((await read()).some((i) => i.terms.start === paid.terms.end));
        const [csv] = await Promise.all([
          page.waitForEvent("download"),
          page.getByRole("button", { name: "Export payments CSV" }).click(),
        ]);
        const ledger = fs.readFileSync(await csv.path(), "utf8");
        assert(ledger.includes(paid.razorpayPaymentId));
        assert.equal(ledger.trim().split(/\r?\n/).length, 3);
        for (const [days, status] of [
          [1, "grace left"],
          [5, "expired"],
        ]) {
          await db.updateOne(
            "organizations",
            { id: activeOrganization.id },
            { paidUntil: new Date(Date.now() - days * 86400000).toISOString() },
          );
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.getByText(new RegExp(status, "i")).first().waitFor();
        }
        await page.setViewportSize({ width: 390, height: 840 });
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
          "Mobile overflow",
        );
        assert.deepEqual(errors, []);
        console.log(
          "Trial, checkout, exact service period, renewal, PDF, CSV, grace, expiry and mobile passed",
        );
      } catch (e) {
        console.log(errors, (await page.locator("body").innerText()).slice(-800));
        throw e;
      } finally {
        await page.close();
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
