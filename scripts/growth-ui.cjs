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
  if (!process.argv.includes("--workspace-only")) {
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
  }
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
  const timestamp = new Date(Date.now() - 30000).toISOString();
  const sheet =
    fs.readFileSync("../PulseShelf-web/public/shelf-report-template.csv", "utf8") +
    "Blinkit,Mumbai,400053,oats,Test Account,true,OATS,Classic rolled oats,4,,4,ORGANIC,100,g,100,95,," +
    timestamp +
    ",,true\n" +
    "Blinkit,Mumbai,400053,oats,Brand B,false,OATS2,Oats,1,,1,ORGANIC,100,g,100,75,," +
    timestamp +
    ",OATS,true";
  await page
    .locator("input[type=file]")
    .last()
    .setInputFiles({ name: "shelf.csv", mimeType: "text/csv", buffer: Buffer.from(sheet) });
  await page
    .getByText(/Imported shelf.csv/)
    .first()
    .waitFor();
  await button("Assign action").waitFor();
  await page.getByLabel("Filter PIN").selectOption("400053");
  await page.getByLabel("Filter category").selectOption("general");
  await button("Shelf mix").click();
  await wait("PIN reach");
  await capture("shelf-mix");
  await mobile("shelf-mix");
  await button("Competitors").click();
  await button("Watch brand").click();
  assert.equal(await page.getByPlaceholder("Competitor brands").inputValue(), "Brand B");
  await button("Save").click();
  await button("Unwatch").waitFor();
  await mobile("competitors");
  await button("Discovery").click();
  await button("Track idea").click();
  assert.equal(
    await page.getByPlaceholder("Keyword (e.g. protein bar)").inputValue(),
    "classic rolled oats",
  );
  await button("Cancel").click();
  await button("Opportunities").click();
  await page.locator("summary").filter({ hasText: "Rank history" }).first().click();
  await wait("Conflicts");
  await button("Assign action").click();
  await page.getByLabel("Owner", { exact: true }).fill("Growth team");
  await page.getByLabel("Due date", { exact: true }).fill("2030-01-01");
  await button("Save action").click();
  await button("Mark applied").click();
  await button("Measure outcome").waitFor();
  assert(await button("Measure outcome").isDisabled());
  const updated =
    sheet.split("\n")[0] +
    "\nBlinkit,Mumbai,400053,oats,Test Account,true,OATS,Classic rolled oats,2,,2,ORGANIC,100,g,100,95,," +
    new Date().toISOString() +
    ",,true";
  await page
    .locator("input[type=file]")
    .last()
    .setInputFiles({ name: "after.csv", mimeType: "text/csv", buffer: Buffer.from(updated) });
  await button("Measure outcome").click();
  await page.getByText(/Rank change \+2/).waitFor();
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
    if (role !== "agency_buyer") {
      await go("/growth/collection");
      await wait("Coverage by dataset");
      await page.getByText("Coverage settings", { exact: true }).click();
      assert.equal(await button("Save coverage").count(), role === "ca" ? 1 : 0);
    } else {
      assert.equal(await page.locator('a[href="/growth/collection"]').count(), 0);
    }
    await go("/growth/ads");
    await wait("Spend by marketplace");
    assert.equal(await button("Import CSV or XLSX").count(), role === "agency_buyer" ? 0 : 1);
    assert.equal(await button("Managed ads").count(), role === "ops" ? 0 : 1);
    await go("/growth/search-rank");
    await wait("Top-20 Share of Shelf");
    await button("Actions (1)").click();
    await page.getByText(/Rank change \+2/).waitFor();
    await button("Opportunities").click();
    assert.equal(await button("Assign action").count(), role === "agency_buyer" ? 0 : 1);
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
    "Growth workspace setup, collection permissions, rank, pricing, ads, managed fees, PDF, financial overview, mobile and four roles passed.",
  );
};
