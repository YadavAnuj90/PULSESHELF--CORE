const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
module.exports = async function checkGrowth({ page, base, post, founder, password, errors,db,organizationId }) {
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
  await wait("Top-10 Shelf Share");
  await wait("Price & Undercuts");
  await mobile("setup");
  await go("/growth/search-rank");
  await button("Track keyword").waitFor();
  await wait("Template");
  assert.equal(await button("Load sandbox feed").count(), 0);
  await button("Track keyword").click();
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
  const choose = async (name, option) => {
    await button(name).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  await choose("Filter PIN", "400053");
  await choose("Filter category", "general");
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
  await wait("Equivalent price");
  await choose("Filter PIN", "400053");
  await choose("Filter rival", "Brand B");
  await choose("Undercut threshold", "Undercut ≥ 20%");
  const [download] = await Promise.all([page.waitForEvent("download"), button("CSV").click()]);
  const parity = fs.readFileSync(await download.path(), "utf8");
  assert(parity.includes("400053") && parity.includes("OATS2") && parity.includes("UNDERCUT"));
  await button("Reset").click();
  await wait("Equivalent price");
  await page.getByRole("region", { name: "Pricing intelligence" }).scrollIntoViewIfNeeded();
  await capture("price-matches");
  await button("Movements").click();
  await page.getByLabel("Link OATS2").waitFor();
  await page.locator("summary").filter({ hasText: "Quote history" }).first().click();
  await wait("Source batch");
  await mobile("price-history");
  await button("Promotions").click();
  await page
    .getByText(/Promo days count/)
    .first()
    .waitFor();
  await button("Markets").click();
  await wait("Low market");
  await button("Price matches").click();
  await button("Model price").click();
  await page.getByLabel("Minimum ₹").fill("85");
  await button("Save rule").click();
  await wait("Pricing record saved.");
  await page.getByLabel("Cost per pack ₹").fill("40");
  await page.getByLabel("Test price ₹").fill("75");
  await button("Calculate margin").click();
  await wait("Below the approved price floor");
  assert.equal(await button("Record price test").count(), 0);
  await page.getByLabel("Test price ₹").fill("90");
  await button("Calculate margin").click();
  await page.getByLabel("Price test note").fill("Mumbai retail review");
  await button("Record price test").click();
  await button("Verify price").waitFor();
  assert(await button("Verify price").isDisabled());
  const priceUpdate =
    sheet.split("\n")[0] +
    "\nBlinkit,Mumbai,400053,,Test Account,true,OATS,Classic rolled oats,,,,,100,g,100,90,Offer," +
    new Date().toISOString() +
    ",,true";
  await page
    .locator("input[type=file]")
    .last()
    .setInputFiles({
      name: "price-update.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(priceUpdate),
    });
  await button("Verify price").click();
  await wait("Target observed");
  await capture("verified-price");
  await mobile("pricing");
  await go("/growth/ads");
  await wait("Track quick-commerce ad spend against payouts and stockouts");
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
  await button("Efficiency").click();
  await wait("Export targets");
  await choose("Campaign","Launch");
  const [adFile]=await Promise.all([page.waitForEvent("download"),button("Export targets").click()]);
  assert(fs.readFileSync(await adFile.path(),"utf8").includes("Launch"));
  await mobile("efficiency");
  await button("Budget planner").click();
  await wait("Monthly budget pacing");
  await mobile("budget");
  await button("Performance").click();
  await choose("Platform", "Zepto");
  await wait("Track quick-commerce ad spend against payouts and stockouts");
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
  const checked=new Date().toISOString();
  await db.insertOne("pinCodeMonitors",{
    id:"budget-ui",organizationId,platform:"Blinkit",city:"Delhi",pinCode:"110001",
    darkStoreCode:"DL1",internalSku:"UIWIN",dailyRunRate:2,safetyStockDays:2,dailyAdSpendInr:100,
    enabled:true,lastStatus:"IN_STOCK",lastCheckedAt:checked,observationSource:"test",createdAt:checked,
  });
  const allocation=["date,platform,city,campaign,sku,keyword,spend,total_sales,orders,clicks,impressions"];
  for(let n=1;n<=7;n++){
    const day=new Date(Date.now()+19800000-n*86400000).toISOString().slice(0,10);
    allocation.push(day+",Blinkit,Delhi,Winner,UIWIN,top,500,5000,10,30,300",
      day+",Blinkit,Delhi,Waste,UICUT,weak,500,0,0,30,300");
  }
  await go("/growth/ads?tab=planner");
  await wait("Monthly budget pacing");
  await page.getByLabel("Ad report", {exact:true}).setInputFiles({...file,buffer:Buffer.from(allocation.join("\n"))});
  await wait("14 rows added · 0 updated");
  await page.getByLabel("Reduce spend").selectOption({index:1});
  await page.getByLabel("Add spend").selectOption({index:1});
  await page.getByLabel(/Daily transfer/).fill("50");
  await page.getByLabel("Proposal note").fill("Improve returns");
  await mobile("transfer");
  await button("Propose transfer").click();
  await button("Approve transfer").click();
  await button("I applied both changes in the console").click();
  await button("Measure results").waitFor();
  assert(await button("Measure results").isDisabled());
  await mobile("transfer-history");
  await go("/growth/weekly");
  await wait("What to do next");
  await capture("weekly");
  await mobile("weekly");
  await button("Save snapshot").click();
  await wait("Weekly snapshot saved.");
  await wait("Saved snapshot");
  await page.locator("summary").filter({hasText:"Assign action"}).first().click();
  await page.getByLabel("Owner",{exact:true}).first().fill("Reporting team");
  await page.getByLabel("Note or outcome",{exact:true}).first().fill("Check feed");
  await button("Save action").click();
  await wait("Action saved.");
  await wait("Check feed");
  const printed=await require("pdf-parse")(await page.pdf({format:"A4",printBackground:true}));
  assert(printed.text.includes("Marketplace breakdown")&&printed.text.includes("Reporting team"),"Weekly print must contain the assigned follow-up and channel table");
  const [weeklyCsv]=await Promise.all([page.waitForEvent("download"),button("Export week").click()]);
  assert(fs.readFileSync(await weeklyCsv.path(),"utf8").includes("Reporting team"));
  await button("Archive").click();
  await wait("Saved reports");
  await mobile("weekly-archive");
  await button("Delivery").click();
  await wait("Monday delivery");
  page.once("dialog",async dialog=>dialog.accept());
  await button("Run weekly delivery").click();
  await wait("Simulation recorded. No message was sent.");
  await wait("Monday delivery");
  await mobile("weekly-delivery");
  await go("/dashboard");
  await wait("Omnichannel Command Matrix");
  await page.getByRole("link",{name:/Price & Undercuts/}).filter({hasText:/1/}).waitFor();
  await wait("Brand health");
  await button("Start brand setup").waitFor();
  const pickDesk=async(label,value,root=page)=>{
    await root.getByRole("button",{name:label,exact:true}).click();
    await page.getByRole("option",{name:value}).first().click();
  };
  await Promise.all([page.waitForResponse(r=>{
    const url = new URL(r.url());
    return url.pathname.endsWith("/growth/command") && url.searchParams.get("platform")==="Blinkit" && url.searchParams.get("view")==="overview" && r.ok();
  }),pickDesk("Marketplace","Blinkit")]);
  await page.getByText("Save current view",{exact:true}).click();
  await page.getByLabel("View name").fill("My Blinkit");
  await button("Save view").click();
  await button("My Blinkit").waitFor();
  await button("Reset").click();
  await button("My Blinkit").click();
  await page.getByLabel("Delete view My Blinkit").click();
  await wait("View removed.");
  await button("Reset").click();
  await capture("dashboard");
  await mobile("dashboard");
  await page.setViewportSize({width:390,height:844});
  await button("Last 7 days").click();
  const picker=page.getByRole("dialog",{name:"Choose IST date range"});
  const bounds=await picker.boundingBox();
  assert(bounds&&bounds.x>=0&&bounds.x+bounds.width<=391,"Date picker fits on mobile");
  await picker.getByRole("button",{name:"Today",exact:true}).click();
  await page.getByText(/1 day · IST/).first().waitFor();
  await button("Reset").click();
  await page.setViewportSize({width:768,height:1024});
  await page.emulateMedia({colorScheme:"dark"});
  await page.locator('[data-ui-theme="dark"]').first().waitFor();
  await capture("tablet-dark");
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"Tablet overflow");
  await page.emulateMedia({colorScheme:"light"});
  await page.setViewportSize({width:1366,height:920});
  await button("Brand setup").click();
  await page.getByLabel("Catalogue CSV").setInputFiles({name:"catalogue.csv",mimeType:"text/csv",buffer:Buffer.from("internalSku,title,mrp,baseCogs,hsnCode,gstSlab,shelfLifeDays,supplyModel,blinkitId,zeptoId,instamartId\nUISETUP,Trail Mix,399,118,21069099,18,365,OUTRIGHT,BL-810,ZP-810,IM-810")});
  await button("Import catalogue").click();
  await wait("1 created · 0 updated · 0 skipped");
  await pickDesk("Hero SKU","UISETUP");
  await page.locator('input[name="city"]').fill("Delhi");
  await page.locator('input[name="pin"]').fill("110001");
  await page.locator('input[name="market"][value="Zepto"]').check();
  await page.locator('input[name="keywords"]').fill("trail mix");
  await page.locator('input[name="competitors"]').fill("Rival");
  await button("Save brand setup").click();
  await wait("Brand setup saved. Review your sources and open the first growth report.");
  await mobile("brand-setup");
  await button("Daily actions").click();
  const task=page.locator("article").filter({hasText:"Review Waste"}).first();
  await task.locator("summary").click();
  await pickDesk("Owner","Test Owner",task);
  await task.getByRole("button",{name:"Save update"}).click();
  await task.getByText("Manage action · 1 updates",{exact:true}).click();
  await pickDesk("Action","Resolve",task);
  await task.locator('input[name="note"]').fill("Stopped spend");
  await task.locator('input[name="evidence"]').fill("UI-52");
  await task.locator('input[name="after"]').fill("0");
  await task.getByRole("button",{name:"Save update"}).click();
  await task.waitFor({state:"hidden"});
  await pickDesk("Status","Resolved");
  await task.locator("summary").click();
  await wait("Evidence · UI-52");
  await mobile("daily-actions");
  await page.keyboard.press("Control+k");
  await page.getByLabel("Search pages, SKUs, orders and locations").fill("UISETUP");
  await page.getByRole("button",{name:/UISETUP.*SKU/}).first().click();
  await page.waitForURL("**/skus?q=UISETUP");
  await page.waitForFunction(()=>[...document.querySelectorAll('input')].some(el=>el.value==="UISETUP"));
  await go("/dashboard");
  await button("Finance overview").click();
  await button("Back to growth overview").click();
  await wait("Brand health");
  await wait("Growth opportunities");
  await page.getByLabel("Ask about growth").fill("Which keywords lost search rank?");
  await button("Ask about growth").click();
  await page.getByRole("button",{name:/^Search .*\d+$/,pressed:true}).waitFor();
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
    await wait("Omnichannel Command Matrix");
    assert.equal(await button("Brand setup").count(),role==="agency_buyer"?0:1);
    assert.equal(await button("Finance overview").count(),role==="ca"?1:0);
    await button("Daily actions").click();
    if(role==="agency_buyer")await wait("Read only");
    if (role !== "agency_buyer") {
      await go("/growth/collection");
      await wait("Coverage by dataset");
      await page.getByText("Coverage settings", { exact: true }).click();
      assert.equal(await button("Save coverage").count(), role === "ca" ? 1 : 0);
    } else {
      assert.equal(await page.locator('a[href="/growth/collection"]').count(), 0);
    }
    if(role!=="agency_buyer"){
      await go("/growth/weekly");
      await wait("Check feed");
      assert.equal(await button("Delivery").count(),role==="ops"?0:1);
    }else{
      assert.equal(await page.locator('a[href="/growth/weekly"]').count(),0);
    }
    await go("/growth/ads");
    await wait("Spend by marketplace");
    assert.equal(await button("Import report").count(), role === "agency_buyer" ? 0 : 1);
    assert.equal(await button("Managed ads").count(), role === "ops" ? 0 : 1);
    await button("Budget planner").click();
    await wait("Decision history");
    assert.equal(await button("Measure results").count(),role==="agency_buyer"?0:1);
    await go("/growth/search-rank");
    await wait("Top-20 shelf share");
    await button("Actions (1)").click();
    await page.getByText(/Rank change \+2/).waitFor();
    await button("Opportunities").click();
    assert.equal(await button("Assign action").count(), role === "agency_buyer" ? 0 : 1);
    assert.equal(await button("Track keyword").count(), role === "agency_buyer" ? 0 : 1);
    await go("/growth/pricing");
    await page
      .getByText(/Brand B/)
      .first()
      .waitFor();
    await button("Price tests").click();
    await wait("Target observed");
    assert.equal(await button("Save rule").count(), role === "agency_buyer" ? 0 : 1);
    assert.equal(await button("Calculate margin").count(), role === "agency_buyer" ? 0 : 1);
    await go("/financial-overview");
    await wait("Upload file");
  }
  assert.deepEqual(errors, []);
  console.log(
    "Growth workspace setup, collection permissions, rank, price history, rules, CSV, margin simulation, price verification, ads, managed fees, PDF, weekly reports, actions, simulated delivery, financial overview, mobile and four roles passed.",
  );
};
