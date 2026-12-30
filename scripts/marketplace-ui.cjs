const { chromium } = require("playwright-core"),
  assert = require("node:assert"),
  fs = require("fs"),
  path = require("path");
const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ps-marketplace-"));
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
  STOCKOUT_SCHEDULER: "off",
  ACTION_SCHEDULER: "off",
  PINCODE_TELEMETRY_API_URL: "",
  MARKETPLACE_FEEDS_JSON: "{}",
  MARKETPLACE_GROWTH_FEEDS_JSON: "{}",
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
      await page.addInitScript((t) => localStorage.setItem("ps_token", sessionStorage.getItem("qa-role-token")||t), founder);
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
        const at = new Date(Date.now() - 30000).toISOString();
        await db.insertOne("skus", {
          organizationId: activeOrganization.id,
          id: "qa-product",
          internalSku: "OATS",
          title: "Classic Oats",
          mrp: 50,
          baseCogs: 10,
          hsnCode: "1234",
          gstSlab: 5,
          supplyModel: "OUTRIGHT",
          shelfLifeDays: 100,
          platformMappings: [],
          createdAt: at,
          updatedAt: at,
        });
        if(process.argv.includes("--collection")){
          process.env.MARKETPLACE_GROWTH_FEEDS_JSON=JSON.stringify({
            [activeOrganization.id]:{Blinkit:{shelf:{url:"https://partner.invalid/shelf",token:"test-token"}}}
          });
          const original=global.fetch;
          // Use a real test mock so the outbound guard can identify the offline fixture.
          require("node:test").mock.method(global, "fetch", (url,...args)=>String(url).startsWith("https://partner.invalid/shelf?")
            ?Promise.resolve(Response.json({platform:"Blinkit",priceObservations:[{
              platform:"Blinkit",city:"Delhi",pinCode:"110001",skuCode:"OATS",brandName:"Test Account",
              productTitle:"Classic Oats",packSizeValue:200,packSizeUnit:"g",mrpInr:50,sellingPriceInr:45,observedAt:at
            }]})):original(url,...args));
          const press=name=>page.getByRole("button",{name,exact:true}).click();
          await page.goto(base+"/growth/collection");
          await page.getByText("Coverage settings",{exact:true}).click();
          await page.locator('textarea[name="csv"]').fill("kind,subject,city,pin,store\nprice,OATS,Delhi,110001,\nstock,OATS,,110002,");
          await press("Save coverage");
          await page.getByRole("button",{name:/Blinkit.*Critical.*2 gaps/}).waitFor();
          await page.getByText("Data reliability · Blinkit",{exact:true}).waitFor();
          const priceIssue=page.locator("article").filter({hasText:"price coverage"}).first();
          await priceIssue.getByLabel("Note for price coverage").fill("Checking seller export");
          await priceIssue.getByRole("button",{name:"Acknowledge",exact:true}).click();
          await page.getByRole("status").filter({hasText:"Acknowledgement recorded."}).waitFor();
          await page.locator('input[name="enabled"]').check();
          await press("Save schedule");
          await page.getByText("Rank & pricing · Schedule changed").waitFor();
          await press("Sync now");
          await page.getByText("1 / 1 fresh",{exact:true}).waitFor();
          await press("Verify coverage");
          await page.getByRole("status").filter({hasText:"Coverage verified. 1 active issues."}).waitFor();
          await page.getByText("Recovery history (1)",{exact:true}).click();
          await page.getByText("price coverage · Recovered",{exact:true}).waitFor();
          const file=page.waitForEvent("download");
          await press("Export all gaps");
          const csv=fs.readFileSync(await (await file).path(),"utf8");
          assert(csv.includes("110002")&&!csv.includes("110001"));
          await page.getByText("Compare Blinkit seller export").click();
          await page.getByLabel("Seller export",{exact:true}).setInputFiles({
            name:"reference.csv", mimeType:"text/csv",
            buffer: Buffer.from(req("./dist/modules/connectors/marketplace").header+"\nA1,,1kg,Classic,Oats,110001,D1,IN_STOCK,5,20,40,50,"+at+",,,,")
          });
          await press("Compare export");
          await page.getByText(/0 of 1 matched.*1 need review/).waitFor();
          const prior = new Date(Date.parse(at)-3600000).toISOString();
          const oldLine = {listing:"A1",sku:"OATS",ean:"",pack:"1kg",variant:"Classic",title:"Oats",
            store:"D1",pin:"110001",status:"IN_STOCK",qty:5,eta:20,price:4200,mrp:5000,observed:prior,po:"",units:"",cost:"",days:""};
          for (const observed of [prior,at]) {
            await db.insertOne("marketplaceRuns",{
              organizationId:activeOrganization.id,id:require("node:crypto").randomUUID(),platform:"Blinkit",
              source:"csv",actor:activeOrganization.ownerUserId,createdAt:observed,
              payload:{status:"Success",message:"Seller upload",lines:[{...oldLine,observed}]},
            });
          }
          await page.getByLabel("Seller export",{exact:true}).setInputFiles({
            name:"review.csv",mimeType:"text/csv",
            buffer:Buffer.from(req("./dist/modules/connectors/marketplace").header+"\nA1,,1kg,Classic,Oats,110001,D1,IN_STOCK,5,20,40,50,"+prior+",,,,")
          });
          await press("Compare export");
          await press("Review correction");
          await page.getByLabel("Evidence and reason").fill("Revised seller statement 003");
          await press("Confirm historical correction");
          await page.getByText(/Historical correction recorded/).waitFor();
          await page.getByText(/1 of 1 matched.*0 need review/).waitFor();
          assert.equal(await page.getByRole("button",{name:"Review correction"}).count(),0);

          await page.setViewportSize({width:390,height:844});
          await page.reload();
          await page.getByText("1 / 1 fresh",{exact:true}).waitFor();
          assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
          await page.getByRole("button",{name:/Flipkart Minutes/}).click();
          assert.equal(await page.getByText("Advertising",{exact:true}).count(),0);
          await page.goto(base+"/growth/pricing");
          await page.getByText("OATS · Blinkit · Delhi · 110001 · 200g",{exact:true}).waitFor();
          await page.getByRole("region",{name:"Pricing intelligence"}).getByText("₹45.00",{exact:true}).first().waitFor();
          const overview=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/growth/command"&&r.ok());
          await page.goto(base+"/dashboard");
          await page.getByText("Price & Undercuts",{exact:true}).waitFor();
          const {dataHealth}=await (await overview).json();
          assert.equal(dataHealth.expected,2);
          assert.equal(dataHealth.gaps,1);
          assert.equal(dataHealth.reliability[0].state,"Critical");
          await page.getByRole("link",{name:/Blinkit.*Critical/}).click();
          await page.getByText("Data reliability · Blinkit",{exact:true}).waitFor();
          assert.deepEqual(errors,[]);
          console.log("Collection settings, manual pull, schedule, gap export, mobile layout, dashboard passed.");
          return;
        }
        if(process.argv.includes("--growth")){
          await require("./growth-ui.cjs")({page,base,post,founder,password,errors,db,organizationId:activeOrganization.id});
          return;
        }
        if(process.argv.includes("--replenishment")){
          const day=n=>new Date(Date.now()+19800000+86400000*n).toISOString().slice(0,10);
          const press=name=>page.getByRole("button",{name,exact:true}).first().click();
          const fill=(name,value)=>page.getByLabel(name,{exact:true}).first().fill(value);
          const wait=text=>page.getByText(text,{exact:true}).first().waitFor();
          const rolePage=async(role)=>{
            const {invite}=await post("team/invite",{role,email:role+"43@example.com"},founder);
            const {token}=await post("team/accept",{token:invite.token,name:"QA "+role,password});
            assert(token);
            await page.evaluate(t=>sessionStorage.setItem("qa-role-token",t),token);
            await page.reload({waitUntil:"domcontentloaded"});
            await wait("OATS");
          };
          for(let i=1;i<=22;i++){
            const input=i===22?{kind:"plan",sku:"OATS",supplier:"Oats Mill",lead:3,season:1,festival:1,promotion:1,until:day(30),evidence:"plan"}:
              {kind:"demand",sku:"OATS",date:day(-i),qty:10,evidence:"observed"};
            await db.insertOne("supplyEvents",{organizationId:activeOrganization.id,id:"qa43-"+i,sequence:i,actor:"owner@example.com",authorId:"qa",createdAt:at,payload:{input,changes:[]}});
          }
          await page.goto(base+"/replenishment",{waitUntil:"domcontentloaded"});
          await wait("140u");
          await fill("Demand %","150");
          await press("Apply scenario");
          await wait("210u");
          const [report]=await Promise.all([page.waitForEvent("download"),press("Forecasts CSV")]);
          assert(fs.readFileSync(await report.path(),"utf8").includes('"210"'));
          await press("Run Backtest");
          await wait("Model backtest snapshot saved.");
          await press("Settings & overrides");
          await page.getByPlaceholder("Override daily units").fill("12");
          await fill("Override expiry",day(30));
          await page.getByPlaceholder(/Reason/).fill("Pilot campaign");
          await press("Apply override");
          await wait("Human override applied.");
          await press("Remove override");
          await wait("Override removed.");
          await page.setViewportSize({width:390,height:844});
          for(const tab of ["Demand forecast","EOQ & capital plan",/^PO approvals/,/^Backtest \(/,"Settings & overrides"]){
            await press(tab);
            const overflow=await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1?[]:[...document.querySelectorAll("main *")].filter(el=>el.getBoundingClientRect().right>innerWidth+1).slice(0,8).map(el=>[el.tagName,el.getAttribute("class"),el.getBoundingClientRect().right]));
            assert.deepEqual(overflow,[],"Mobile overflow "+tab+" "+JSON.stringify(overflow));
          }
          await press("EOQ & capital plan");
          await press("Review PO");
          await fill("Order units","20");
          await press("Submit PO proposal");
          await wait("PENDING APPROVAL");
          assert.equal(await page.getByRole("button",{name:"Approve",exact:true}).count(),0);
          await rolePage("ca");
          await press(/^PO approvals/);
          await page.getByPlaceholder("Decision note").fill("Approved for replenishment");
          await press("Approve");
          await wait("APPROVED");
          await page.getByPlaceholder("Supplier email",{exact:true}).fill("example@example.invalid");
          page.once("dialog",d=>d.accept());
          await press("Notify supplier");
          await wait("Email is in simulation mode. No supplier email was sent.");
          await rolePage("ops");
          assert.equal(await page.getByRole("button",{name:"Settings & overrides"}).count(),0);
          await press(/^PO approvals/);
          await fill("Carrier","Test carrier");
          await fill("Tracking reference","REF43");
          await fill("Dispatched units","20");
          await fill("Expected arrival",day(1));
          await press("Record dispatch");
          await wait("DISPATCHED");
          await fill("Accepted units","20");
          await fill("GRN reference","GRN43");
          await fill("Warehouse","NORTH");
          await fill("Batch number","LOT43");
          await fill("Manufactured on",day(-5));
          await fill("Batch expiry",day(90));
          await press("Post verified receipt");
          await wait("VERIFIED RESTOCKED");
          assert.equal((await db.findOne("inventoryBatches",{organizationId:activeOrganization.id,batchNumber:"LOT43"})).qtyAvailable,20);
          assert.deepEqual(errors,[]);
          console.log("Demand, scenario CSV, backtesting, overrides, five mobile tabs, founder request, CA approval, simulated email, ops dispatch and supply receipt passed.");
          return;
        }
        if(process.argv.includes("--wms")){
          await page.goto(base+"/wms",{waitUntil:"domcontentloaded"});
          const press=name=>page.getByRole("button",{name,exact:true}).first().click();
          const fill=(name,text)=>page.getByPlaceholder(name,{exact:true}).first().fill(text);
          const wait=t=>page.getByText(t,{exact:true}).first().waitFor();
          await fill("Code (e.g. WH-GGN)","UI42");
          await fill("Name","QA warehouse");
          await press("Save Warehouse");
          await wait("Warehouse saved.");
          await press("Create Bin");
          await wait("Bin created with barcode & QR.");
          await press("Label");
          await page.waitForFunction(()=>document.querySelector("#warehouse-label canvas")?.width===168);
          assert(await page.locator("#warehouse-label svg rect").count()>15);
          const barcode=await page.locator("#warehouse-label svg text").innerText().catch(()=>page.locator("#warehouse-label svg text").textContent());
          // Feed both rendered symbols through the same camera decoder used by operators.
          const codes=await page.locator("#warehouse-label").evaluate(async label=>{
            const svg=label.querySelector("svg");
            const xml=new XMLSerializer().serializeToString(svg);
            const img=new Image();
            img.src="data:image/svg+xml,"+encodeURIComponent(xml);
            await img.decode();
            const canvas=document.createElement("canvas");
            canvas.width=img.width;canvas.height=img.height;
            canvas.getContext("2d").drawImage(img,0,0);
            const frames=[canvas,label.querySelector("canvas")];
            Object.defineProperty(navigator.mediaDevices,"getUserMedia",{value:async()=>{
              const image=frames.shift();
              const video=document.createElement("canvas");
              video.width=640;video.height=480;
              const ctx=video.getContext("2d");
              const stream=video.captureStream(8);
              const timer=setInterval(()=>{
                if(!stream.active){clearInterval(timer);return;}
                ctx.fillStyle="#fff";ctx.fillRect(0,0,640,480);
                ctx.drawImage(image,(640-image.width)/2,(480-image.height)/2);
              },100);
              return stream;
            }});
            return [svg.querySelector("text").textContent,label.lastElementChild.textContent];
          });
          await press("Close");
          await press(/^Mobile scanner/);
          for(const value of codes){
            await press("Start camera");
            await wait("Scanned: "+value);
          }
          await press("Execution & picklist");
          await fill("Batch number","BATCH42");
          await fill("Qty","8");
          await fill("Doc ref (GRN/PO/ASN)","GRN42");
          await press("Execute now");
          await wait("Recorded GOODS_RECEIPT.");
          await page.getByLabel("Movement",{exact:true}).selectOption("PUTAWAY");
          await press("Execute now");
          await wait("Recorded PUTAWAY.");
          await wait("8 units ready to pick");
          await press("Generate route-ordered picklist");
          await press("Use pick");
          await fill("Doc ref (GRN/PO/ASN)","ASN42");
          await fill("Qty","9");
          await press("Queue offline");
          await page.reload({waitUntil:"domcontentloaded"});
          await press(/^Mobile scanner .*1 queued/);
          await press("Sync conflict-safe");
          await wait("CONFLICT");
          await wait("0 posted · 0 already recorded · 1 pending");
          await fill("Scan EAN-13, batch, bin barcode, or PSLOC: QR",barcode);
          await press("Lookup");
          await page.locator("pre").filter({hasText:"BATCH42"}).waitFor();
          page.once("dialog",d=>d.accept());
          await press("Remove");
          await press("Execution & picklist");
          await page.getByLabel("Movement",{exact:true}).selectOption("RESERVE");
          await fill("Batch number","BATCH42");
          await fill("Doc ref (GRN/PO/ASN)","ASN42");
          await fill("Qty","3");
          await press("Queue offline");
          await press(/^Mobile scanner/);
          await press("Sync conflict-safe");
          await wait("1 posted · 0 already recorded · 0 pending");
          await wait("5 units ready to pick");
          await press(/^Immutable ledger/);
          await fill("Search bin, SKU, batch or hold","BATCH42");
          await wait("Stock by bin and batch (1)");
          const [file]=await Promise.all([page.waitForEvent("download"),press("Ledger CSV")]);
          assert(fs.readFileSync(await file.path(),"utf8").includes("ASN42"));
          await page.setViewportSize({width:390,height:840});
          for(const tab of [/^Warehouses & bins/,/^Immutable ledger/,"Execution & picklist",/^Audits & transfers/,/^Mobile scanner/,/^Productivity & recalls/]){
            await press(tab);
            const overflow=await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1?[]:[...document.querySelectorAll("main *")].filter(el=>el.getBoundingClientRect().right>innerWidth+1).slice(0,8).map(el=>[el.tagName,el.getAttribute("class"),el.getBoundingClientRect().right]));
            assert.deepEqual(overflow,[],"Mobile overflow "+tab+" "+JSON.stringify(overflow));
          }
          for(const role of ["ops","ca"]){
            const {invite}=await post("team/invite",{role,email:role+"42@example.com"},founder);
            const {token}=await post("team/accept",{token:invite.token,name:"QA "+role,password});
            assert(token);
            await page.evaluate(t=>sessionStorage.setItem("qa-role-token",t),token);
            await page.reload({waitUntil:"domcontentloaded"});
            await wait("5 units ready to pick");
            if(role==="ops")assert.equal(await page.getByRole("button",{name:"Save Warehouse"}).count(),0);
            await press(/^Audits & transfers/);
            if(role==="ops"){
              await fill("Batch number","BATCH42");
              await fill("Physical counted qty","4");
              await fill("Audit note / reason","One damaged during handling");
              await press("Record Count & Check Variance");
              await wait("PENDING_APPROVAL");
              assert.equal(await page.getByRole("button",{name:"Approve",exact:true}).count(),0);
            }else{
              await fill("Decision note","Verified in second count");
              await press("Approve");
              await wait("APPROVED");
              await wait("4 units ready to pick");
            }
          }
          assert.deepEqual(errors,[]);
          console.log("WMS founder, ops count, CA approval, setup, camera QR and barcode labels, movement, picklist, mobile reload, conflict retention, sync, barcode lookup, ledger, CSV and six mobile tabs passed.");
          return;
        }
        await page.goto(base + "/settings?tab=connectors", { waitUntil: "domcontentloaded" });
        const panel = page.getByRole("region", { name: "Marketplace feeds" });
        const click = async (name) => panel.getByRole("button", { name, exact: true }).first().click();
        await click("Sync data");
        const [tpl] = await Promise.all([page.waitForEvent("download"), click("CSV template")]);
        const header = fs.readFileSync(await tpl.path(), "utf8").trim();
        assert.equal(header.split(",").length, 17);
        const line = [
          "LIST1",
          "",
          "1kg",
          "Classic",
          "Oats",
          "122001",
          "DL1",
          "OOS",
          0,
          25,
          40,
          50,
          at,
          "PO-TEST-37",
          10,
          30,
          30,
        ].join(",");
        await panel.getByLabel("Choose marketplace CSV").setInputFiles({
          name: "feed.csv",
          mimeType: "text/csv",
          buffer: Buffer.from(header + "\n" + line),
        });
        await click("Import Blinkit CSV");
        await click("Review (1)");
        await panel.getByLabel("SKU for LIST1").selectOption("qa-product");
        await click("Confirm match");
        await click("Apply reviewed batch");
        await panel
          .getByText(/1 new readings/)
          .first()
          .waitFor();
        await click("Availability");
        await panel.getByText("OOS", { exact: true }).waitFor();
        await panel.getByText("20.0%").waitFor();
        assert.equal(await db.count("poRecords", { organizationId: activeOrganization.id }), 1);
        await click("History");
        await click("View changes");
        await panel.getByText(/Historical changes/).waitFor();
        await page.setViewportSize({ width: 390, height: 840 });
        assert(
          await panel.evaluate((el) => el.getBoundingClientRect().right <= innerWidth + 1),
          "Mobile feed overflow",
        );
        if (process.argv.includes("--pins")) {
          const nearby = [
            "LIST1",
            "",
            "1kg",
            "Classic",
            "Oats",
            "122002",
            "DL2",
            "IN_STOCK",
            32,
            20,
            40,
            50,
            at,
            "",
            "",
            "",
            "",
          ].join(",");
          const secondPin = await post(
            "connectors/marketplace",
            { kind: "csv", platform: "Blinkit", csv: header + "\n" + nearby },
            founder,
          );
          assert.equal(secondPin.orders, 0);
          await page.setViewportSize({ width: 1440, height: 960 });
          await page.goto(base + "/availability", { waitUntil: "domcontentloaded" });
          const press = (name) => page.getByRole("button", { name, exact: true }).first().click();
          await page.getByText("Priority PINs").waitFor();
          await page.getByText("50.0%", { exact: true }).first().waitFor();
          await press("2 PINs · zoom in");
          await press("India view");
          await press("Show heatmap");
          await press("Zoom in");
          await press("India view");
          await press("Filter Out of stock");
          await page.getByText("1. 122001", { exact: false }).first().waitFor();
          await press("Directory");
          await page.getByLabel("Search postal directory").fill("122001");
          await page.getByText("122001 · Gurgaon", { exact: true }).waitFor();
          await press("+ Territory");
          await page.getByPlaceholder("Territory name").fill("NCR");
          await press("Save territory (1)");
          await page.getByText("Territory saved.").waitFor();
          await page
            .getByLabel("PIN CSV")
            .fill(
              "pin,city,platform,sku,store,daily_units,safety_days\n122001,Gurugram,Blinkit,OATS,DL1,12,4",
            );
          await press("Add monitors");
          await page.getByText(/1 monitors added/).waitFor();
          await press("Map");
          async function chooseFilter(label,value){
            await page.getByRole("button",{name:label,exact:true}).click();
            await page.getByRole("option",{name:value,exact:true}).click();
          }
          await chooseFilter("Territory","NCR");
          await page
            .getByText(/480.*day at risk/)
            .first()
            .waitFor();
          await chooseFilter("platforms","Blinkit");
          await chooseFilter("products","OATS");
          await chooseFilter("cities / areas","Gurugram");
          await page
            .getByRole("button", { name: /122001 · Gurgaon/ })
            .first()
            .click();
          await press("Compare");
          await page.getByText("Platform comparison").waitFor();
          await page.getByText("City availability",{exact:true}).waitFor();
          await page.getByText("Geographic opportunity").waitFor();
          await page.getByText(/480 daily exposure/).waitFor();
          await chooseFilter("Comparison period","Last 30 days");
          await page.getByText(/1 priced outage · 30d/).waitFor();
          await press("Forecast");
          await page.getByText("Stockout forecast",{exact:true}).waitFor();
          await page.getByText("Projected stockouts",{exact:true}).waitFor();
          await page.getByRole("button",{name:"Export evaluation CSV"}).waitFor();
          await page.getByText("Sales history & promotions").click();
          const daily=["platform,store,sku,date,units,season_pct,promotion_pct"];
          for(let i=1;i<=21;i++)daily.push("Blinkit,DL1,OATS,"+new Date(Date.now()+19800000-i*86400000).toISOString().slice(0,10)+",14,0,0");
          await page.getByLabel("Demand CSV",{exact:true}).fill(daily.join("\n"));
          await page.getByLabel("Demand source").fill("QA store export");
          await press("Import demand");
          await page.getByText(/21 demand rows saved/).waitFor();
          await page.getByText(/Weekday pattern · High confidence/).first().waitFor();
          await page.getByText("Demand & calculation ⌄").first().click();
          await page.getByText(/Net need 98 units/).first().waitFor();
          await page.setViewportSize({width:390,height:844});
          assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"Forecast overflow");
          await press("Manage tasks →");
          await press("Check all tasks");
          await page.getByText("OATS · 98 units",{exact:true}).first().waitFor();
          await page.getByPlaceholder("Owner name or action note").first().fill("QA Delhi");
          await press("Update task");
          await page.getByText(/QA Delhi · Due/).first().waitFor();
          const update=async(action,note)=>{
            await page.getByLabel("Task action").first().selectOption(action);
            await page.getByPlaceholder("Owner name or action note").first().fill(note);
            await press("Update task");
          };
          await update("REPLENISHMENT_ORDERED","PO 47 confirmed");
          await page.getByText(/immediate oos · replenishment ordered/).first().waitFor();
          const feed=async(...rows)=>{
            const response=await post("connectors/marketplace",{kind:"csv",platform:"Blinkit",csv:[header,...rows].join("\n")},founder);
            assert.equal(response.updates,rows.length,JSON.stringify(response));
          };
          const reading=(pin,store,units,when)=>["LIST1","","1kg","Classic","Oats",pin,store,units?"IN_STOCK":"OOS",units,20,40,50,when,"","","",""].join(",");
          await feed(reading("122001","DL1",160,new Date().toISOString()));
          await press("Check all tasks");
          await page.getByText(/Verified .* · Closed/).first().waitFor();
          assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"Tasks overflow");
          await page.setViewportSize({width:1440,height:960});
          await press("Map");
          await page.setViewportSize({ width: 390, height: 840 });
          await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth + 1);
          assert(
            await page
              .locator("canvas")
              .first()
              .evaluate((el) => el.getBoundingClientRect().right <= innerWidth + 1),
          );
          await press("Directory");
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
          // Two PINs sharing an inventory pool were both out for three hours.
          const pins=["110001","110002"];
          const created=await post("operations/pins",{kind:"bulk",csv:["pin,city,platform,sku,store,daily_units,safety_days",...pins.map(pin=>pin+",Delhi,Blinkit,OATS,NCR47,12,4")].join("\n")},founder);
          assert.match(created.message,/2 monitors added/);
          const fixed=Date.now();
          for(const [units,ago] of [[0,4],[100,1]])
            await feed(...pins.map(pin=>reading(pin,"NCR47",units,new Date(fixed-ago*3600000).toISOString())));
          await page.reload();
          await page.getByLabel("Find PIN or SKU").fill("NCR47");
          await press("Compare");
          await page.getByText("₹60 est. lost sales",{exact:true}).first().waitFor();
          await page.getByRole("button",{name:"Delhi Blinkit 100.0%"}).click();
          await page.getByText("Priority PINs").first().waitFor();
          console.log(
            "PIN heatmap, shared outage costs, demand upload, forecast, mobile assignment, order and verified restock passed.",
          );
        }
        if (process.argv.includes("--stores")) {
          await page.setViewportSize({ width: 1440, height: 960 });
          await page.goto(base + "/dark-stores", { waitUntil: "domcontentloaded" });
          const press = (name) => page.getByRole("button", { name, exact: true }).last().click();
          const download = async (name) => {
            const [file] = await Promise.all([page.waitForEvent("download"), press(name)]);
            return fs.readFileSync(await file.path(), "utf8").trim();
          };
          await page.getByText("Inferred", { exact: true }).filter({ visible: true }).first().waitFor();
          for (const code of ["AA", "BB"]) {
            await press("+ Add store");
            await page.getByLabel("Store code").fill(code);
            await page.getByLabel("City", { exact: true }).fill("Gurugram");
            await page.getByLabel("Capacity in units").fill("500");
            await page.getByLabel("Service PINs").fill("122001,122002");
            await page.getByLabel("Evidence reference").fill("Store contract " + code);
            await page.getByRole("checkbox", { name: /I verified/ }).check();
            await press("Save store");
            await page.getByText("Store saved.", { exact: true }).waitFor();
            await page
              .getByLabel("Choose store")
              .locator('option[value="Blinkit/' + code + '"]:checked')
              .waitFor({ state: "attached" });
            assert.equal(await page.getByLabel("Choose store").inputValue(), "Blinkit/" + code);
          }
          await press("Import");
          const stockHeader = await download("Download template");
          assert.equal(stockHeader.split(",").length, 13);
          const now = new Date().toISOString();
          await page
            .getByLabel("Stock report CSV")
            .fill(
              [
                stockHeader,
                "Blinkit,AA,OATS," + now + ",130,10,10,0,70,7,100,80,2099-12-31",
                "Blinkit,BB,OATS," + now + ",0,0,0,0,70,7,100,80,2099-12-31",
              ].join("\n"),
            );
          await page.getByPlaceholder("Source report reference").fill("Inventory report");
          await press("Record balances");
          await page.getByText("2 SKU balances recorded.").waitFor();
          await press("PIN Coverage");
          await page.getByPlaceholder("Search PIN, area, district or store").fill("122002");
          await page
            .getByText(/122002/)
            .first()
            .waitFor();
          await press("Performance");
          await press(/Imbalances & Transfers/);
          await page.getByText(/Source 30 units/).waitFor();
          const exported = await download("Export Plan CSV");
          assert(exported.includes("Blinkit/AA") && exported.includes("Blinkit/BB"));
          await page.getByText(/Transfer 40 units from Blinkit/).click();
          await page.locator("summary").filter({ hasText: "OATS" }).click();
          assert.equal(await page.getByLabel("Choose store").inputValue(), "Blinkit/AA");
          await page.setViewportSize({ width: 390, height: 840 });
          for (const tab of [
            "Store detail",
            "Network",
            "Performance",
            "PIN Coverage",
            /Imbalances & Transfers/,
            "Import",
          ]) {
            await press(tab);
            if (tab === "Network") await page.getByLabel("Find dark store").fill("122002");
            assert(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
              "Mobile overflow on " + tab,
            );
          }
          await press("Store detail");
          for (const state of ["closed", "open"]) {
            await press("Edit store");
            await page.getByLabel("Operating status").selectOption(state);
            await page.getByLabel("Evidence reference").fill("Status report " + state);
            await press("Save store");
            await page.getByText("Store saved.", { exact: true }).waitFor();
            await page.locator("button[aria-label='Refresh stores']:enabled").waitFor();
            if (state === "closed") {
              assert.match(
                await page.getByLabel("Choose store").locator("option:checked").innerText(),
                /Closed/,
              );
            } else {
              await page.locator("summary").filter({ hasText: "Stale" }).first().waitFor();
            }
          }
          console.log(
            "Dark-store profiles, PINs, reports, allocation, exports, lifecycle and mobile views passed.",
          );
        }
        if (process.argv.includes("--alerts")) {
          await page.setViewportSize({ width: 1440, height: 960 });
          await page.goto(base + "/alerts", { waitUntil: "domcontentloaded" });
          const press = (name) => page.getByRole("button", { name, exact: true }).first().click();
          await page.getByLabel("Search alerts").fill("122001");
          await page.locator("article").filter({ hasText: "DL1" }).first().waitFor();
          await press("Rules & SLA");
          await page.getByLabel("Check interval").selectOption("30");
          await press("Save rules");
          await page.getByText(/regional ownership saved/).waitFor();
          await press(/Live alerts/);
          await press("Run Alert Evaluation");
          await page.getByText(/Evaluation complete/).waitFor();
          await press("Open incident");
          await page.getByPlaceholder("Progress note / PO ref...").fill("Checking PO receipt");
          await press("Update stage");
          await page.getByText("Incident stage updated.").waitFor();
          await press(/In-app inbox/);
          await press("Mark all read");
          await page.getByText(/All notifications marked read/).waitFor();
          await press(/Delivery log/);
          await page.getByText("SENT_IN_APP", { exact: true }).first().waitFor();
          const [file] = await Promise.all([page.waitForEvent("download"), press("Incidents CSV")]);
          assert(fs.readFileSync(await file.path(), "utf8").includes("OATS"));
          await page.setViewportSize({ width: 390, height: 840 });
          for (const name of [
            /Live alerts/,
            /^Incidents \(/,
            /^Channels \(/,
            "Rules & SLA",
            /In-app inbox/,
            /Delivery log/,
          ]) {
            await press(name);
            assert(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
              "Mobile overflow " + name,
            );
          }
          console.log(
            "Alert search, scheduling, incident progress, inbox, CSV, delivery history and six mobile tabs passed.",
          );
        }
        if(process.argv.includes("--oms")){
          await page.setViewportSize({width:1440,height:960});
          await page.goto(base+"/oms",{waitUntil:"domcontentloaded"});
          const press=name=>page.getByRole("button",{name,exact:true}).first().click();
          const fill=(name,text)=>page.getByPlaceholder(name,{exact:true}).first().fill(text);
          const wait=t=>page.getByText(t,{exact:true}).first().waitFor();
          await page.getByLabel("Search orders").fill("PO-TEST-37");
          await page.locator("tr").filter({hasText:"PO-TEST-37"}).first().waitFor();
          await fill("PO Number (e.g. BL-PO-9012)","OMS-4101");
          await fill("Internal SKU","OATS");
          await fill("Qty","35");
          await fill("Unit price ₹","99.90");
          await press("Create PO (duplicate-safe)");
          await wait("Purchase order created.");
          await page.locator("tr").filter({hasText:"OMS-4101"}).first().click();
          await page.getByLabel("Decision reference").fill("Supplier email 41");
          await press("Accept order");
          await wait("Order and stock records updated.");
          await page.getByLabel("Reserve units").waitFor();
          await page.getByLabel("Reason",{exact:true}).fill("Priority review");
          await press("Update priority");
          await wait("Priority updated.");
          await fill("Short units","5");
          await press("Log short supply");
          await wait("Short supply & backorder logged.");
          await press(/Backorders & substitutions/);
          await fill("Backorder update note","Awaiting replenishment");
          await press("Save backorder");
          await wait("Backorder updated.");
          await press("Marketplace rules");
          await press("Save Blinkit rules");
          await wait("Marketplace rules updated.");
          const [file]=await Promise.all([page.waitForEvent("download"),press("Orders CSV")]);
          assert(fs.readFileSync(await file.path(),"utf8").includes("OMS-4101"));
          await page.setViewportSize({width:390,height:840});
          for(const tab of [/^Order inbox/,"14-stage lifecycle",/Backorders & substitutions/,/^Returns & SOR/,"Marketplace rules","Order intelligence"]){
            await press(tab);
            const overflow=await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1?[]:[...document.querySelectorAll("main *")].filter(el=>el.getBoundingClientRect().right>innerWidth+1).slice(0,8).map(el=>[el.tagName,el.getAttribute("class"),el.getBoundingClientRect().right]));
            assert.deepEqual(overflow,[],"Mobile overflow "+tab+" "+JSON.stringify(overflow));
          }
          await press(/^Order inbox/);
          await page.locator("tr").filter({hasText:"OMS-4101"}).first().click();
          await page.getByRole("link",{name:"Invoices & settlement"}).click();
          await page.getByLabel("Filter records").waitFor();
          await page.waitForFunction(() => document.querySelector('[aria-label="Filter records"]')?.value === "OMS-4101");
          console.log("OMS settlement link, marketplace inbox, manual order, acceptance, priority, backorder, rules, CSV and six mobile tabs passed.");
        }
        assert.deepEqual(errors, []);
        console.log(
          "Marketplace template, upload, review, mapping, replay, PO, discount, history and mobile passed.",
        );
      } catch (e) {
        console.log(errors, (await page.locator("body").innerText()).slice(-800));
        throw e;
      } finally {
        if (process.argv.includes("--collection")) require("node:test").mock.restoreAll();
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
