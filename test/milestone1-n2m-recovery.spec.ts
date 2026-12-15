import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-m1-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";

function extractTallyXmlPaisaAmounts(xml: string): number[] {
  const matches = [...xml.matchAll(/<AMOUNT>(-?\d+\.\d{2})<\/AMOUNT>/g)];
  return matches.map((m) => Math.round(Number(m[1]) * 100));
}

describe("PulseShelf Deep Milestone 1 — N-to-M Partial GRNs, Credit Note Netting, Tolerances, Bank UTR, Escalation & Recovery XML", () => {
  let app: INestApplication;
  let db: DatabaseService;
  let founderToken = "";
  let caToken = "";
  let opsToken = "";
  let orgId = "";

  let doubleRtvItemId = "";
  let utrItemId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, { authRateLimitMax: 200, globalRateLimitMax: 1000 });
    await app.init();

    db = app.get(DatabaseService);

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Milestone1 Founder",
        email: "m1founder@nutripulse.in",
        password: "Password123!",
        role: "brand",
        brandName: "Milestone1 D2C Co",
      })
      .expect(201);

    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    // Invite CA & Ops users cleanly via /api/team/invite + /api/team/accept
    const caInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m1ca@nutripulse.in", role: "ca" })
      .expect(201);
    const caAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: caInv.body.invite.token,
        name: "Milestone1 CA",
        password: "Password123!",
      })
      .expect(201);
    caToken = caAccept.body.token;

    const opsInv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "m1ops@nutripulse.in", role: "ops" })
      .expect(201);
    const opsAccept = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: opsInv.body.invite.token,
        name: "Milestone1 Ops",
        password: "Password123!",
      })
      .expect(201);
    opsToken = opsAccept.body.token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("1. Saves configurable Materiality Tolerance Rules in workspace settings", async () => {
    const res = await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        toleranceRules: {
          minClaimInr: 200,
          roundingTolerancePct: 0.5,
          autoWriteOffWithinTolerance: true,
        },
      })
      .expect(200);

    expect(res.body.activeOrganization.toleranceRules).toEqual({
      minClaimInr: 200,
      roundingTolerancePct: 0.5,
      autoWriteOffWithinTolerance: true,
    });
  });

  it("2. Ingests Partial GRNs, 2x RTV Debit Notes + Credit Note reversal, and Bank UTR short-settlement, then runs N-to-M 3-way match", async () => {
    // Upload 3 POs:
    // - PO-N2M-01: 100 units @ ₹1,000/unit = ₹100,000 (will get 2 partial GRNs: 60 + 25 = 85 accepted, 15 short)
    // - PO-RTV-02: 50 units @ ₹1,000/unit = ₹50,000 (will get 2x RTV DNs totaling ₹20,000 - ₹6,000 CN = ₹14,000)
    // - PO-TOL-03: 10 units @ ₹1,000/unit = ₹10,000 (will get small ₹120 payout variance -> AUTO_WRITTEN_OFF)
    const poCsv = [
      "poNumber,internalSku,skuTitle,poQty,expectedPayoutInr,varianceInr,supplyModel",
      "PO-N2M-01,NP-WHEY-1KG,NutriPulse Whey 1kg,100,100000,0,OUTRIGHT",
      "PO-RTV-02,NP-BAR-12,NutriPulse Protein Bar 12s,50,50000,0,OUTRIGHT",
      "PO-TOL-03,NP-CHIA-500,NutriPulse Chia Seeds 500g,10,10000,0,OUTRIGHT",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "PO")
      .attach("file", Buffer.from(poCsv, "utf8"), {
        filename: "blinkit-pos.csv",
        contentType: "text/csv",
      })
      .expect(201);

    // Partial GRN #1 for PO-N2M-01 (60 invoiced, 60 accepted)
    const grn1Csv = [
      "poNumber,internalSku,skuTitle,poQty,invoicedQty,grnAcceptedQty,varianceInr",
      "PO-N2M-01,NP-WHEY-1KG,NutriPulse Whey 1kg,100,60,60,0",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(grn1Csv, "utf8"), {
        filename: "blinkit-grn-1.csv",
        contentType: "text/csv",
      })
      .expect(201);

    // Partial GRN #2 for PO-N2M-01 (40 invoiced, 25 accepted => total 100 invoiced, 85 accepted, 15 short @ ₹1,000 = ₹15,000)
    const grn2Csv = [
      "poNumber,internalSku,skuTitle,poQty,invoicedQty,grnAcceptedQty,varianceInr",
      "PO-N2M-01,NP-WHEY-1KG,NutriPulse Whey 1kg,100,40,25,15000",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "GRN")
      .attach("file", Buffer.from(grn2Csv, "utf8"), {
        filename: "blinkit-grn-2.csv",
        contentType: "text/csv",
      })
      .expect(201);

    // Two RTV Debit Notes on PO-RTV-02 totaling ₹20,000
    const dnCsv = [
      "poNumber,internalSku,skuTitle,debitNoteNumber,poQty,grnAcceptedQty,varianceInr,reasonCode",
      "PO-RTV-02,NP-BAR-12,NutriPulse Protein Bar 12s,DN-RTV-101,50,40,10000,RTV",
      "PO-RTV-02,NP-BAR-12,NutriPulse Protein Bar 12s,DN-RTV-102,50,40,10000,RTV",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "DEBIT_NOTE")
      .attach("file", Buffer.from(dnCsv, "utf8"), {
        filename: "blinkit-dn.csv",
        contentType: "text/csv",
      })
      .expect(201);

    // Credit Note reversing ₹6,000 against PO-RTV-02
    const cnCsv = [
      "poNumber,internalSku,skuTitle,debitNoteNumber,varianceInr",
      "PO-RTV-02,NP-BAR-12,NutriPulse Protein Bar 12s,CN-REV-501,6000",
    ].join("\n");

    const cnRes = await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "CREDIT_NOTE")
      .attach("file", Buffer.from(cnCsv, "utf8"), {
        filename: "blinkit-cn.csv",
        contentType: "text/csv",
      })
      .expect(201);

    expect(cnRes.body.batch.docType).toBe("CREDIT_NOTE");
    const cns = await db.findMany("creditNotes", { organizationId: orgId });
    expect(cns.length).toBe(1);
    expect(cns[0].creditNoteNumber).toBe("CN-REV-501");

    // Small ₹120 payout variance on PO-TOL-03 (below minClaimInr=200 tolerance)
    const payoutCsv = [
      "poNumber,internalSku,skuTitle,expectedPayoutInr,actualPayoutInr,varianceInr",
      "PO-TOL-03,NP-CHIA-500,NutriPulse Chia Seeds 500g,10000,9880,120",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Blinkit")
      .field("docType", "PAYOUT")
      .attach("file", Buffer.from(payoutCsv, "utf8"), {
        filename: "blinkit-payout-tol.csv",
        contentType: "text/csv",
      })
      .expect(201);

    // Bank UTR CSV with ₹3,800 short settlement on Zepto
    const utrCsv = [
      "poNumber,internalSku,skuTitle,debitNoteNumber,expectedPayoutInr,actualPayoutInr,varianceInr",
      "ZP-PO-889,NP-WHEY-1KG,Zepto UTR Batch #9,HDFCR520261209001,50000,46200,3800",
    ].join("\n");

    await request(app.getHttpServer())
      .post("/api/imports/upload")
      .set("Authorization", `Bearer ${founderToken}`)
      .field("platform", "Zepto")
      .field("docType", "BANK_UTR")
      .attach("file", Buffer.from(utrCsv, "utf8"), {
        filename: "zepto-bank-utr.csv",
        contentType: "text/csv",
      })
      .expect(201);

    const runRes = await request(app.getHttpServer())
      .post("/api/reconciliation/run")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(201);

    expect(runRes.body.ok).toBe(true);
    expect(runRes.body.matchedExceptions).toBeGreaterThanOrEqual(4);
    expect(runRes.body.creditNotesNetted).toBe(1);
    expect(runRes.body.utrBatchesChecked).toBe(1);

    const listRes = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    const items = listRes.body.items as Array<{
      id: string;
      poNumber: string;
      issueType: string;
      amountInr: number;
      invoicedQty: number;
      grnAcceptedQty: number;
      status: string;
      creditNoteNumbers?: string[];
      debitNoteNumber?: string;
    }>;

    // Assert Partial GRNs combined cleanly into 1 row: 100 invoiced, 85 accepted, ₹15,000 short
    const partialGrnItem = items.find((i) => i.poNumber === "PO-N2M-01");
    expect(partialGrnItem).toBeDefined();
    expect(partialGrnItem!.invoicedQty).toBe(100);
    expect(partialGrnItem!.grnAcceptedQty).toBe(85);
    expect(partialGrnItem!.amountInr).toBe(15000);
    expect(partialGrnItem!.issueType).toContain("across 2 GRNs");

    // Assert Credit Note netted Double-Counted RTV DNs from ₹20,000 down to ₹14,000
    const rtvItem = items.find((i) => i.poNumber === "PO-RTV-02");
    expect(rtvItem).toBeDefined();
    expect(rtvItem!.amountInr).toBe(14000);
    expect(rtvItem!.creditNoteNumbers).toEqual(["CN-REV-501"]);
    expect(rtvItem!.issueType).toContain("netted");
    doubleRtvItemId = rtvItem!.id;

    // Assert Materiality Tolerance auto-wrote off ₹120 payout shortfall
    const tolItem = items.find((i) => i.poNumber === "PO-TOL-03");
    expect(tolItem).toBeDefined();
    expect(tolItem!.status).toBe("AUTO_WRITTEN_OFF");
    expect(tolItem!.amountInr).toBe(120);

    // Assert Bank UTR Short-Credit item detected for ₹3,800
    const utrItem = items.find((i) => i.debitNoteNumber === "HDFCR520261209001");
    expect(utrItem).toBeDefined();
    expect(utrItem!.amountInr).toBe(3800);
    expect(utrItem!.issueType).toContain("Bank UTR Settlement Short-Credit");
    utrItemId = utrItem!.id;

    // Total open recoverable excludes ₹120 AUTO_WRITTEN_OFF: 15,000 + 14,000 + 3,800 = 32,800
    expect(listRes.body.summary.totalRecoverableInr).toBe(32800);
    expect(listRes.body.agingBuckets["0-7d"]).toEqual({ count: 3, amountInr: 32800 });
    expect(Object.keys(listRes.body.agingBuckets)).toHaveLength(4);
    expect(listRes.body.recoveryStats.autoWrittenOffCount).toBe(1);
    expect(listRes.body.recoveryStats.writeOffInr).toBe(120);
  });

  it("3. Handles Partial Recovery + UTR closure, KAM Escalation, Aging & Recovery Rate, and balanced Claims Suspense Reversal XML", async () => {
    // Ops escalates Double-Counted RTV item to Blinkit KAM
    const escRes = await request(app.getHttpServer())
      .post(`/api/reconciliation/${doubleRtvItemId}/escalate`)
      .set("Authorization", `Bearer ${opsToken || founderToken}`)
      .send({
        kamEmail: "kam-north@blinkit.com",
        portalTicketId: "BL-TKT-9012",
        customNote: "Escalating netted ₹14,000 RTV double deduction with signed POD.",
      })
      .expect(200);

    expect(escRes.body.ok).toBe(true);
    expect(escRes.body.item.status).toBe("DISPUTE_SUBMITTED");
    expect(escRes.body.item.portalTicketId).toBe("BL-TKT-9012");
    expect(escRes.body.draftText).toContain("PO-RTV-02");

    // Partial recovery of ₹10,000 against ₹14,000 RTV claim with UTR
    const partRes = await request(app.getHttpServer())
      .patch(`/api/reconciliation/${doubleRtvItemId}/status`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        status: "PARTIAL_RECOVERED",
        recoveredAmountInr: 10000,
        recoveryUtrNumber: "UTIBR202612098877",
        note: "Blinkit reversed ₹10,000 in weekly cycle; ₹4,000 balance pending.",
      })
      .expect(200);

    expect(partRes.body.item.status).toBe("PARTIAL_RECOVERED");
    expect(partRes.body.item.recoveredAmountInr).toBe(10000);
    expect(partRes.body.item.recoveryUtrNumber).toBe("UTIBR202612098877");

    // Mark UTR short-credit ₹3,800 as fully RECOVERED
    await request(app.getHttpServer())
      .patch(`/api/reconciliation/${utrItemId}/status`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        status: "RECOVERED",
        recoveredAmountInr: 3800,
        recoveryUtrNumber: "HDFCR202612099900",
      })
      .expect(200);

    const listAfter = await request(app.getHttpServer())
      .get("/api/reconciliation")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    // Open claims now = 15,000 (PO-N2M-01) + 4,000 remaining (PO-RTV-02) = 19,000
    expect(listAfter.body.summary.totalRecoverableInr).toBe(19000);
    expect(listAfter.body.recoveryStats.totalRecoveredInr).toBe(13800);
    expect(listAfter.body.recoveryStats.writeOffInr).toBe(120);
    const byPlat = listAfter.body.recoveryStats.byPlatform as Array<{
      platform: string;
      openInr: number;
      recoveredInr: number;
      winRatePct: number;
    }>;
    expect(byPlat.find((p) => p.platform === "Blinkit")?.recoveredInr).toBe(10000);
    expect(byPlat.find((p) => p.platform === "Zepto")?.recoveredInr).toBe(3800);

    // Ops role must be blocked from financial Recovery Reversal XML export
    if (opsToken) {
      await request(app.getHttpServer())
        .get("/api/reconciliation/export/recovery-xml")
        .set("Authorization", `Bearer ${opsToken}`)
        .expect(403);
    }

    // CA / Founder can export balanced Claims Suspense Reversal XML
    const xmlRes = await request(app.getHttpServer())
      .get("/api/reconciliation/export/recovery-xml")
      .set("Authorization", `Bearer ${caToken || founderToken}`)
      .expect(200);

    const xmlText = xmlRes.text;
    expect(xmlText).toContain("Claims Suspense Reversal");
    expect(xmlText).toContain("Q-Comm Claims Write-Off");
    const amounts = extractTallyXmlPaisaAmounts(xmlText);
    expect(amounts.length).toBeGreaterThanOrEqual(3);
    const sumPaisa = amounts.reduce((s, a) => s + a, 0);
    expect(sumPaisa).toBe(0);
    // Total suspense cleared = ₹10,000 (partial) + ₹3,800 (recovered) + ₹120 (auto-writeoff) = ₹13,920 (1,392,000 paisa)
    const creditPaisa = amounts.filter((a) => a > 0).reduce((s, a) => s + a, 0);
    expect(creditPaisa).toBe(1392000);
  });
});
