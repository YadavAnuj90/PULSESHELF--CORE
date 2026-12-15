import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
const root = mkdtempSync(join(tmpdir(), "ps-core-"));
Object.assign(process.env, {
  INBOUND_WEBHOOK_SECRET: "ps-test-key",
  DB_DRIVER: process.env.PS_TEST_REPLICA ? "mongodb" : "json",
  MONGODB_URI: process.env.PS_TEST_REPLICA || "",
  DATA_FILE: join(root, "db.json"),
  LOCAL_STORAGE_DIR: join(root, "files"),
  QUEUE_DRIVER: "memory",
  REDIS_URL: "",
});
import { analyze } from "../src/modules/reconciliation/action-centre.documents";
import * as providers from "../src/modules/connectors/providers";
import { initialized } from "../src/common/finance";
import { NotificationsService } from "../src/modules/notifications/notifications.service";
import { CentreService } from "../src/modules/reconciliation/action-centre.controller";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { DatabaseService } from "../src/database/database.service";
import { templates } from "../src/modules/tax/finance";
describe("Plan 09 action", () => {
  let app: INestApplication, db: DatabaseService, auth: string, org: string;
  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    configureApp(app, { authRateLimitMax: 100, globalRateLimitMax: 1000 });
    await app.init();
    db = app.get(DatabaseService);
    const res = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Finance QA",
        brandName: "Review QA",
        role: "brand",
        email: "actionqa@test.in",
        password: "Password123!",
      })
      .expect(201);
    auth = "Bearer " + res.body.token;
    org = res.body.activeOrganization.id;
    expect(db.driverInfo.activeDriver).toBe(process.env.PS_TEST_REPLICA ? "mongodb" : "json");
  }, 120000);
  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const get = (path: string) =>
    request(app.getHttpServer())
      .get("/api/" + path)
      .set("Authorization", auth);
  const post = (path: string) =>
    request(app.getHttpServer())
      .post("/api/" + path)
      .set("Authorization", auth);

  let revision = 0;
  const send = async (kind: keyof typeof templates, rows: string, status = 201) => {
    const result = await post("finance").send({
      revision,
      kind,
      csv: templates[kind] + "\n" + rows,
    });
    if (result.status !== status)
      throw Error(kind + " " + result.status + " " + JSON.stringify(result.body));
    if (status === 201) revision = result.body.revision;
  };

  const read = async () => (await get("actions").expect(200)).body;
  const act = async (command: unknown, status = 201) => {
    const res = await post("actions").send({ revision: (await read()).revision, command });
    if (res.status !== status) throw Error(JSON.stringify(res.body));
    return res.body;
  };
  it("grounds answers, isolates tenants and gates document and rule execution", async () => {
    const o = (await db.findOne("organizations", { id: org }))!,
      maker = auth,
      now = new Date().toISOString();
    let checker: string;
    const reviewer = (
      await request(app.getHttpServer())
        .post("/api/auth/signup")
        .send({
          name: "Desk Reviewer",
          brandName: "Desk Other",
          role: "ca",
          email: "action-review09@test.in",
          password: "Password123!",
        })
        .expect(201)
    ).body;
    checker = "Bearer " + reviewer.token;
    auth = checker;
    await get("actions")
      .expect(200)
      .expect((r) => expect(r.body.revision).toBe(0));
    const u = (await db.findOne("users", { email: "action-review09@test.in" }))!;
    await db.updateOne(
      "organizations",
      { id: org },
      {
        memberIds: [...o.memberIds, u.id],
        members: [
          ...(o.members || []),
          { userId: u.id, email: u.email, name: u.name, role: "ca", joinedAt: now },
        ],
      },
    );
    await db.updateOne("users", { id: u.id }, { activeOrganizationId: org });

    process.env.CLAIM_ROUTES = JSON.stringify({
      [org]: {
        Minutes: {
          email: "claims@example.org",
          ticket: "https://tickets.example.org/claim",
          required: ["POD_SCAN"],
        },
      },
    });

    await db.insertOne(
      "reconciliations",
      initialized(
        {
          id: "ps09-case",
          evidenceAttachments: [
            {
              id: "proof",
              kind: "POD_SCAN",
              label: "POD",
              uploadedByEmail: u.email,
              uploadedAt: now,
            },
          ],
          platform: "Minutes",
          organizationId: org,
          poNumber: "M1",
          internalSku: "SKU",
          sku: "Tea",
          batchId: "test",
          sourceRowNumber: 1,
          issueType: "Damaged stock",
          model: "OUTRIGHT",
          poQty: 2,
          invoicedQty: 2,
          grnAcceptedQty: 1,
          expectedPayoutInr: 200,
          actualPayoutInr: 100,
          amountInr: 100,
          deadlineHours: 72,
          createdAt: now,
          parserVersion: "QA",
          status: "OPEN",
        },
        "test",
      ),
    );

    auth = maker;
    await send("SALE", "2025-01-05,Minutes,27ABCDE1234F1Z5,INV,P1,2025-01-10,118.01,18,0,0,1234");
    const view = await read();
    expect(view.claims[0]).toMatchObject({ id: "ps09-case", probability: null, amount: 10000 });
    expect(view.cash[0]).toMatchObject({ amount: 11801, expected: "2025-01-10", delay: null });
    for (const question of [
      "Why did my margin decrease?",
      "Which marketplace owes me the most money?",
      "Which claims require immediate attention?",
      "Which products are losing money?",
      "What caused my deductions this month?",
      "Where should I replenish inventory?",
      "cash flow",
    ]) {
      const x = (await post("actions/ask").send({ question, month: view.month }).expect(201)).body;
      expect(x.formula).not.toMatch(/No calculation/);
      if (question.includes("owes")) expect(x.summary).toContain("118.01");
      if (question.includes("deductions")) expect(x.records[0].category).toBe("Damage");
    }
    const upload = {
      file: "bill.csv",
      base64: Buffer.from("Invoice No,Amount,SKU\nINV,118.01,XYZ").toString("base64"),
      ocr: false,
      platform: "Minutes",
    };
    const doc = (await post("actions/documents").send(upload).expect(201)).body.id;
    await post("actions/documents").send(upload).expect(400);
    const review = {
      kind: "review",
      id: doc,
      note: "checked",
      approved: true,
      corrections: { "lines.0.sku": "SKU" },
    };
    await act(review, 400);
    const owner = o.ownerUserId;
    const rule = {
      name: "Claims",
      trigger: "claim",
      platform: "Minutes",
      above: "99.99",
      within: 5,
      complete: true,
      action: "claim",
      owner,
      schedule: "daily",
      days: 2,
    };
    expect(
      (
        await post("actions/preview")
          .send({ ...rule, above: "100" })
          .expect(201)
      ).body,
    ).toHaveLength(0);
    expect((await post("actions/preview").send(rule).expect(201)).body).toHaveLength(1);
    await act({ kind: "save", rule });
    const svc = app.get(CentreService);
    await svc.tick();
    await svc.tick();
    const list = await read();
    expect(list.tasks).toHaveLength(1);
    expect((await act({ kind: "run", id: list.rules[0].id })).count).toBe(0);
    const approve = { kind: "decide", approve: true, note: "approved", id: list.tasks[0].id };
    await act(approve, 400);
    await db.updateOne(
      "reconciliations",
      { organizationId: org, id: "ps09-case" },
      { evidenceAttachments: [] },
    );
    auth = checker;
    await act(approve, 400);
    await db.updateOne(
      "reconciliations",
      { organizationId: org, id: "ps09-case" },
      {
        evidenceAttachments: [
          {
            id: "proof",
            kind: "POD_SCAN",
            label: "POD",
            uploadedByEmail: u.email,
            uploadedAt: now,
          },
        ],
      },
    );

    await act(review);
    await act(approve);
    expect((await read()).tasks[0].stage).toBe("Open");
    expect(
      (await db.findOne("reconciliations", { organizationId: org, id: "ps09-case" }))?.workflow,
    ).toBeDefined();
    await act(approve, 400);
    await act({ kind: "finish", id: approve.id, note: "closed" });
    expect((await read()).tasks[0].actual).toBe(0);
    auth = maker;
    const mock = jest
      .spyOn(app.get(NotificationsService), "dispatchMessage")
      .mockRejectedValue(new Error("timeout"));
    await act({
      kind: "save",
      rule: { ...rule, name: "Follow-up", action: "email", complete: false },
    });
    await act({ kind: "run", id: (await read()).rules[1].id });
    expect(mock).not.toHaveBeenCalled();
    auth = checker;
    const pending = (await read()).tasks[1];
    expect((await act({ ...approve, id: pending.id })).stage).toBe("Unknown");
    await act({ ...approve, id: pending.id }, 400);
    expect(mock).toHaveBeenCalledTimes(1);
    const rev = (await read()).revision;
    const writes = await Promise.all(
      ["A", "B"].map((name) =>
        post("actions").send({
          revision: rev,
          command: { kind: "save", rule: { ...rule, name, schedule: "manual" } },
        }),
      ),
    );
    expect(writes.map((x) => x.status).sort()).toEqual([201, 409]);
    for (const n of [1, 2, 3]) {
      const day = "2025-02-0" + (n + 4);
      await send(
        "SALE",
        "2025-02-01,Minutes,27ABCDE1234F1Z5,P" + n + ",PO" + n + ",2025-02-04,100,0,0,0,1234",
      );
      await send("BANK", day + ",HDFC,X" + n + ",100,Minutes");
      await send(
        "ADVICE",
        day + ",Minutes,27ABCDE1234F1Z5,P" + n + ",X" + n + ",R" + n + ",100,0,0,",
      );
    }
    expect((await read()).cash[0]).toMatchObject({ delay: 2, expected: "2025-01-12" });
    const input = (await db.findOne("reconciliations", { organizationId: org, id: "ps09-case" }))!;
    for (let i = 0; i < 5; i++) {
      await db.insertOne("reconciliations", {
        ...input,
        id: "ps09-old" + i,
        claimTicketId: "ps09-old" + i,
        poNumber: "ps09-old" + i,
        workflow: undefined,
        createdAt: new Date(Date.now() - 130 * 86400000).toISOString(),
        docDate: new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10),
        amountInr: 10,
      });
    }
    const reports = await read();
    expect(reports.claims.find((x: { id: string }) => x.id === "ps09-case").probability).toBe(0);
    expect(reports.deductions.find((x: { id: string }) => x.id === "ps09-case")).toMatchObject({
      threshold: 2000,
      abnormal: true,
    });
  }, 120000);
});

it("extracts terms and deductions, avoids ambiguous matching and requires consent for OCR", async () => {
  const sku = {
    id: "a",
    organizationId: "org",
    internalSku: "TEA",
    title: "Tea",
    mrp: 100,
    baseCogs: 60,
    hsnCode: "1234",
    gstSlab: 5 as const,
    shelfLifeDays: 180,
    supplyModel: "OUTRIGHT" as const,
    platformMappings: [{ platform: "Minutes" as const, platformSkuId: "M1" }],
    createdAt: "",
    updatedAt: "",
  };
  const input = {
    platform: "Minutes" as const,
    file: "test.csv",
    ocr: false,
    base64: Buffer.from("Seller SKU,Reason,Amount\nM1,Delivery shortage,25.50").toString("base64"),
  };
  const x = await analyze(input, [sku]);
  expect(x.lines[0]).toMatchObject({ matchedSku: "TEA", deduction: "Short receipt" });
  expect((await analyze(input, [sku, { ...sku, id: "b" }])).issues.join()).toContain("Ambiguous");
  const agreement = await analyze(
    {
      ...input,
      file: "a.txt",
      base64: Buffer.from("Agreement\nCredit 30 days\nCommission 10%").toString("base64"),
    },
    [],
  );
  expect(agreement.agreement).toMatchObject({
    creditDays: 30,
    suggestions: [{ charge: "commission", value: 10 }],
  });
  const image = {
    ...input,
    file: "a.png",
    base64: Buffer.from("89504e470d0a1a0a", "hex").toString("base64"),
  };
  const old = { ...process.env };
  const mock = jest
    .spyOn(providers, "providerJson")
    .mockResolvedValue({ text: "Invoice No: Q-102\nSKU: M1\nGrand Total: INR 2,320.30" });
  try {
    process.env.OCR_ENDPOINT = "https://ocr.example.org";
    process.env.OCR_TOKEN = "test";
    await expect(analyze(image, [sku])).rejects.toThrow();
    expect(mock).not.toHaveBeenCalled();
    const bill = await analyze({ ...image, ocr: true }, [sku]);
    expect(bill.lines[0]).toMatchObject({ invoice: "Q-102", matchedSku: "TEA", amount: "2320.30" });
    expect(mock).toHaveBeenCalledTimes(1);
  } finally {
    mock.mockRestore();
    for (const k of ["OCR_ENDPOINT", "OCR_TOKEN"]) {
      if (old[k] == null) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
});
