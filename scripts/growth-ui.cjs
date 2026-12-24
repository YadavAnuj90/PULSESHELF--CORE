const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
module.exports = async function checkGrowth({ page, base, post, founder, password, errors }) {
  const go = async (route) => {
    await page.goto(base + route, { waitUntil: "domcontentloaded" });
  };
  const button = (name) => page.getByRole("button", { name, exact: true }).first();
  const wait = (txt) => page.getByText(txt, { exact: true }).first().waitFor();
  const capture = async (name) =>
    page.screenshot({ path: path.join(require("node:os").tmpdir(), "ps45-" + name + ".png") });
  const mobile = async (name) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    await capture(name + "-mobile");
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "Overflow on " + name,
    );
    await page.setViewportSize({ width: 1366, height: 920 });
  };
  await go("/");
  await wait("Sample data");
  await capture("landing");
  await button("Prices").click();
  await wait("Which pack costs less?");
  await button("Ads").click();
  await wait("3.5×");
  await mobile("landing");
  await wait("What needs attention this week?");
  await page.getByText("Explore finance, reconciliation and revenue recovery").click();
  await page.locator("#simulator").waitFor();
  await go("/pricing");
  await page.getByRole("heading", { level: 1 }).first().waitFor();
  await go("/product");
  await page.getByText("Explore growth intelligence", { exact: true }).first().waitFor();
  await go("/dashboard");
  await wait("Set up growth tracking");
  assert.equal(await page.getByText("Financial overview", { exact: true }).count(), 1);
  await mobile("setup");
  await go("/growth/search-rank");
  await button("Track Keyword").waitFor();
  await wait("CSV template");
  assert.equal(await button("Load Sandbox Feed").count(), 0);
  await button("Track Keyword").click();
  await page.getByPlaceholder("Keyword (e.g. protein bar)").fill("oats");
  await page.getByPlaceholder("Cities (required)").fill("Mumbai");
  await button("Save").click();
  await wait("Hero keyword saved to watchlist.");
  const sheet =
    fs.readFileSync("../PulseShelf-web/public/shelf-report-template.csv", "utf8") +
    "Blinkit,Mumbai,400053,oats,Test Account,true,OATS,Oats,4,,4,ORGANIC,100,g,100,95,,2026-04-25T10:00:00.000Z,\n" +
    "Blinkit,Mumbai,400053,oats,Brand B,false,OATS2,Oats,1,,1,ORGANIC,100,g,100,75,,2026-04-25T10:00:00.000Z,OATS";
  await page
    .locator("input[type=file]")
    .last()
    .setInputFiles({ name: "shelf.csv", mimeType: "text/csv", buffer: Buffer.from(sheet) });
  await page
    .getByText(/Imported shelf.csv/)
    .first()
    .waitFor();
  await mobile("search");
  await go("/growth/pricing");
  await page
    .getByText(/Brand B/)
    .first()
    .waitFor();
  await mobile("pricing");
  await go("/growth/ads");
  await wait("Spend by marketplace");
  const file = {
    name: "ads.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "date,platform,city,campaign,sku,keyword,spend,total_sales,orders,clicks,impressions\n2026-04-25,Blinkit,Mumbai,Launch,OATS,oats,1400,0,0,100,2600",
    ),
  };
  await page.getByLabel("Ad report", { exact: true }).setInputFiles(file);
  await wait("1 row added · 0 updated");
  await wait("Spend by marketplace");
  await capture("ads");
  await mobile("ads");
  await page.getByRole("combobox", { name: "Platform", exact: true }).selectOption("Zepto");
  await button("Apply filters").click();
  await wait("No matching observations.");
  await button("Clear").click();
  await wait("2026-04-25");
  await button("Keywords & SKUs").click();
  await wait("Launch");
  await mobile("targets");
  await button("Recommendations").click();
  await button("Approve").click();
  await button("I applied this in the ad console").click();
  await wait("Recorded your manual console change.");
  await mobile("recommendations");
  await button("Managed ads").click();
  await page.getByLabel("Include management fee").check();
  await button("Save settings").click();
  await wait("Terms saved and recommendations refreshed");
  await wait("₹105.00");
  const [filePDF] = await Promise.all([
    page.waitForEvent("download"),
    button("Download PDF").click(),
  ]);
  assert.equal(
    fs
      .readFileSync(await filePDF.path())
      .subarray(0, 4)
      .toString(),
    "%PDF",
  );
  await mobile("fees");
  await go("/dashboard");
  await wait("Marketplace coverage");
  await page
    .getByText(/Brand B/)
    .first()
    .waitFor();
  await capture("dashboard");
  await mobile("dashboard");
  await go("/financial-overview");
  await wait("Upload file");
  for (const role of ["ca", "ops", "agency_buyer"]) {
    const { invite } = await post("team/invite", { role, email: role + "45@example.com" }, founder);
    const { token } = await post("team/accept", {
      token: invite.token,
      name: "QA " + role,
      password,
    });
    assert(token);
    await page.evaluate((t) => sessionStorage.setItem("qa-role-token", t), token);
    await go("/dashboard");
    await wait("Marketplace coverage");
    await go("/growth/ads");
    await wait("Spend by marketplace");
    assert.equal(await button("Import CSV or XLSX").count(), role === "agency_buyer" ? 0 : 1);
    assert.equal(await button("Managed ads").count(), role === "ops" ? 0 : 1);
    await go("/growth/search-rank");
    await wait("Top-20 Share of Shelf");
    assert.equal(await button("Track Keyword").count(), role === "agency_buyer" ? 0 : 1);
    await go("/growth/pricing");
    await page
      .getByText(/Brand B/)
      .first()
      .waitFor();
    await go("/financial-overview");
    await wait("Upload file");
  }
  assert.deepEqual(errors, []);
  console.log(
    "Growth preview, setup, rank, pricing, ads, managed fees, PDF, financial overview, mobile and four roles passed.",
  );
};
