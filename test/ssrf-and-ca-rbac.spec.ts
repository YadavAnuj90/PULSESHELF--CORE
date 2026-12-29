import * as dns from "node:dns";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulseshelf-ssrf-rbac-"));
process.env.DB_DRIVER = "json";
process.env.MONGODB_URI = "";
process.env.QUEUE_DRIVER = "memory";
process.env.REDIS_URL = "";
process.env.DATA_FILE = path.join(testTmpRoot, "db.json");
process.env.LOCAL_STORAGE_DIR = path.join(testTmpRoot, "storage");
process.env.RATE_LIMIT_AUTH_MAX = "200";
process.env.RATE_LIMIT_GLOBAL_MAX = "1000";
process.env.CLAIM_SCHEDULER = "off";

import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { endpoint } from "../src/modules/connectors/providers";
import { pinnedHttpsRequest, safeFetch } from "../src/common/utils/ssrf-guard.util";
import { validateWebhookUrl } from "../src/modules/simulator/stockout-automation";
import { SimulatorService } from "../src/modules/simulator/simulator.service";
import type { ErpConnectionRecord, User } from "../src/database/database.types";

describe("SSRF Protection (Direct, DNS Rebinding, Redirects, Tally Localhost)", () => {
  let app: INestApplication;
  let founderToken = "";
  let founderUser: User;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, {
      authRateLimitMax: 200,
      globalRateLimitMax: 1000,
    });
    await app.init();

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "SSRF Test Founder",
        email: "founder-ssrf@ssrf-audit.in",
        password: "Password@123",
        role: "brand",
        brandName: "SSRF Audit Foods",
      })
      .expect(201);

    founderToken = signup.body.token;
    founderUser = signup.body.user as User;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.PINCODE_TELEMETRY_API_URL;
    delete process.env.CONNECTOR_ENDPOINTS;
  });

  afterAll(async () => {
    await app?.close();
    fs.rmSync(testTmpRoot, { recursive: true, force: true });
  });

  it("blocks direct localhost, private, CGNAT/Alibaba metadata, 0.0.0.0/8, and GCP metadata URLs", () => {
    const blockedUrls = [
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://[::1]/hook",
      "https://10.0.0.1/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.1/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.100.100.200/latest/meta-data/",
      "https://0.1.2.3/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
    ];

    const unblocked: string[] = [];
    for (const url of blockedUrls) {
      try {
        validateWebhookUrl(url);
        unblocked.push(url);
      } catch {
        // expected
      }
    }
    expect(unblocked).toEqual([]);
  });

  it("blocks DNS names resolving to loopback, metadata, private, or IPv4-mapped IPv6 addresses at save time without calling fetch", async () => {
    const dnsMap: Record<string, string> = {
      "rebind-loopback.attacker.test": "127.0.0.1",
      "rebind-meta.attacker.test": "169.254.169.254",
      "rebind-private.attacker.test": "10.0.0.5",
      "rebind-v6.attacker.test": "::ffff:169.254.169.254",
    };

    jest.spyOn(dns.promises, "lookup").mockImplementation((async (hostname: string) => {
      const ip = dnsMap[hostname];
      if (!ip) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      return [{ address: ip, family: ip.includes(":") ? 6 : 4 }];
    }) as unknown as typeof dns.promises.lookup);

    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));

    for (const host of Object.keys(dnsMap)) {
      const res = await request(app.getHttpServer())
        .post("/api/operations/stockout-alerts/channels")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({
          type: "WEBHOOK",
          label: `Rebind ${host}`,
          enabled: true,
          target: `https://${host}/hook`,
        });
      expect(res.status).toBe(400);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks TallyPrime localhost and 127.0.0.1 bypass in connectors endpoint()", () => {
    process.env.CONNECTOR_ENDPOINTS = "http://localhost:9000,http://127.0.0.1:9000";
    const baseConn: ErpConnectionRecord = {
      id: "conn_tally_ssrf",
      organizationId: founderUser.activeOrganizationId,
      provider: "TALLY_PRIME",
      label: "Local Tally",
      endpointUrl: "http://localhost:9000",
      encryptedConfig: "",
      maskedSecret: "****",
      status: "CONNECTED",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    expect(() => endpoint(baseConn)).toThrow();
    expect(() => endpoint({ ...baseConn, endpointUrl: "http://127.0.0.1:9000" })).toThrow();
  });

  it("blocks localhost/private PINCODE_TELEMETRY_API_URL and never follows redirects to another local target", async () => {
    const metadataProbeHits: string[] = [];
    const targetServer = http.createServer((req, res) => {
      metadataProbeHits.push(req.url ?? "/");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ secret: "leaked" }));
    });
    const redirectServer = http.createServer((_req, res) => {
      const addr = targetServer.address() as { port: number };
      res.writeHead(302, { Location: `http://127.0.0.1:${addr.port}/latest/meta-data/` });
      res.end();
    });

    await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));

    try {
      const redirectPort = (redirectServer.address() as { port: number }).port;
      const sim = app.get(SimulatorService);

      // Seed one monitor so liveProbe actually attempts the outbound request
      await request(app.getHttpServer())
        .post("/api/simulator/pincode-monitors")
        .set("Authorization", `Bearer ${founderToken}`)
        .send({
          platform: "Blinkit",
          city: "New Delhi",
          pinCode: "110001",
          darkStoreCode: "DS-SSRF-01",
          internalSku: "SKU-SSRF-1",
        })
        .expect(201);

      process.env.PINCODE_TELEMETRY_API_URL = `http://127.0.0.1:${redirectPort}/redirect`;

      await expect(
        sim.pollPinCodeMonitors(founderUser, { liveProbe: true }),
      ).rejects.toThrow();

      expect(metadataProbeHits).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
      await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    }
  });

  it("safeFetch enforces redirect: 'error' even when a public host returns a 302 redirect to metadata IP", async () => {
    jest.spyOn(dns.promises, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
    ] as unknown as Awaited<ReturnType<typeof dns.promises.lookup>>);

    let capturedRedirect: RequestRedirect | undefined;
    jest.spyOn(global, "fetch").mockImplementation(async (_input, init) => {
      capturedRedirect = init?.redirect;
      if (init?.redirect === "error") {
        throw new TypeError("fetch failed: redirect mode is set to error");
      }
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      });
    });

    await expect(
      safeFetch("https://public-redirect.example.org/hook"),
    ).rejects.toThrow(/redirect/i);
    expect(capturedRedirect).toBe("error");
  });

  it("pins safeFetch connection to the validated IP (prevents DNS rebinding TOCTOU)", async () => {
    let trapHits = 0;
    const trapServer = net.createServer((sock) => {
      trapHits += 1;
      sock.destroy();
    });
    await new Promise<void>((resolve) => trapServer.listen(0, "127.0.0.1", resolve));
    const trapPort = (trapServer.address() as { port: number }).port;

    let secondLookupCalls = 0;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodeDns = require("node:dns") as typeof dns;
    const origDnsLookup = nodeDns.lookup.bind(nodeDns);

    try {
      // Step 1: initial validation lookup returns a public IP
      jest.spyOn(nodeDns.promises, "lookup").mockResolvedValue([
        { address: "93.184.216.34", family: 4 },
      ] as unknown as Awaited<ReturnType<typeof dns.promises.lookup>>);

      // Step 2: if safeFetch calls global fetch() unpinned, Node calls dns.lookup again -> rebinds to 127.0.0.1!
      jest.spyOn(nodeDns, "lookup").mockImplementation(((
        hostname: string,
        options: unknown,
        callback?: unknown,
      ) => {
        const cb = (typeof options === "function" ? options : callback) as (
          err: NodeJS.ErrnoException | null,
          address: unknown,
          family?: number,
        ) => void;
        const opts = typeof options === "function" ? {} : (options as { all?: boolean });
        if (hostname === "rebind-toctou.attacker.test") {
          secondLookupCalls += 1;
          if (opts?.all) {
            return cb(null, [{ address: "127.0.0.1", family: 4 }]);
          }
          return cb(null, "127.0.0.1", 4);
        }
        return (origDnsLookup as (...args: unknown[]) => unknown)(
          hostname,
          options,
          ...(callback !== undefined ? [callback] : []),
        );
      }) as unknown as typeof dns.lookup);

      await expect(
        safeFetch(`https://rebind-toctou.attacker.test:${trapPort}/secret`, {
          signal: AbortSignal.timeout(1500),
        }),
      ).rejects.toThrow();

      expect(secondLookupCalls).toBe(0);
      expect(trapHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => trapServer.close(() => resolve()));
    }
  });

  it("pinnedHttpsRequest preserves TLS SNI + rejectUnauthorized: true and blocks 302 redirects", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const httpsMod = require("node:https") as typeof import("node:https");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EventEmitter } = require("node:events") as typeof import("node:events");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Readable } = require("node:stream") as typeof import("node:stream");

    let capturedOpts: Record<string, unknown> | undefined;
    let capturedLookupResult: unknown;
    let reqDestroyed = false;

    jest.spyOn(httpsMod, "request").mockImplementation(((
      options: Record<string, unknown>,
      cb?: (res: unknown) => void,
    ) => {
      capturedOpts = options;
      const lookupFn = options.lookup as (
        host: string,
        opts: { all?: boolean },
        done: (err: null, res: unknown) => void,
      ) => void;
      lookupFn("rebound-or-untrusted.example.org", { all: true }, (_err, res) => {
        capturedLookupResult = res;
      });
      const fakeReq = Object.assign(new EventEmitter(), {
        write: () => {},
        destroy: () => {
          reqDestroyed = true;
        },
        end: () => {
          const fakeRes = Object.assign(Readable.from([]), {
            statusCode: 302,
            statusMessage: "Found",
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
          });
          cb?.(fakeRes);
        },
      });
      return fakeReq;
    }) as unknown as typeof httpsMod.request);

    await expect(
      pinnedHttpsRequest(
        {
          url: new URL("https://api.partner.example.org:8443/hook?a=1"),
          address: "93.184.216.34",
          family: 4,
        },
        { method: "POST", body: "{}" },
      ),
    ).rejects.toThrow(/redirect/i);

    expect(capturedOpts?.hostname).toBe("api.partner.example.org");
    expect(capturedOpts?.servername).toBe("api.partner.example.org");
    expect(capturedOpts?.rejectUnauthorized).toBe(true);
    expect(capturedOpts?.port).toBe(8443);
    expect(capturedOpts?.path).toBe("/hook?a=1");
    expect(capturedOpts?.agent).toBe(false);
    expect(capturedLookupResult).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(reqDestroyed).toBe(true);
  });
});

describe("CA vs Founder Role Rules & Per-Field Workspace Settings", () => {
  let app: INestApplication;
  let founderToken = "";
  let caToken = "";
  let orgId = "";
  let createdConnId = "";
  let createdChannelId = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app, {
      authRateLimitMax: 200,
      globalRateLimitMax: 1000,
    });
    await app.init();

    const signup = await request(app.getHttpServer())
      .post("/api/auth/signup")
      .send({
        name: "Rules Founder",
        email: "rules-founder@rbac-rules.in",
        password: "Password@123",
        role: "brand",
        brandName: "Rules Audit Foods",
      })
      .expect(201);
    founderToken = signup.body.token;
    orgId = signup.body.activeOrganization.id;

    const inv = await request(app.getHttpServer())
      .post("/api/team/invite")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ email: "rules-ca@rbac-rules.in", role: "ca" })
      .expect(201);
    const acc = await request(app.getHttpServer())
      .post("/api/team/accept")
      .send({
        token: inv.body.invite.token,
        name: "Rules CA",
        password: "Password@123",
      })
      .expect(201);
    caToken = acc.body.token;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("PATCH /api/workspace/settings enforces Founder-only fields per field while allowing CA GSTIN & Tally ledgers", async () => {
    // CA blocked on every Founder-only field individually
    for (const payload of [
      { cogsHiddenForAgency: false },
      { whatsappNumber: "+919876543210" },
      { mondayBriefEnabled: false },
      { toleranceRules: { minClaimInr: 9999, autoWriteOffWithinTolerance: true } },
    ]) {
      await request(app.getHttpServer())
        .patch("/api/workspace/settings")
        .set("Authorization", `Bearer ${caToken}`)
        .send(payload)
        .expect(403);
    }

    // Mixed payload must reject entirely with 403 and NOT update gstin
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({ gstin: "29ABCDE1234F1Z5", cogsHiddenForAgency: false })
      .expect(403);

    const meAfterBlocked = await request(app.getHttpServer())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(meAfterBlocked.body.activeOrganization.gstin).not.toBe("29ABCDE1234F1Z5");
    expect(meAfterBlocked.body.activeOrganization.cogsHiddenForAgency).toBe(true);

    // CA allowed to update GSTIN and Tally ledger mappings
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        gstin: "27AABCN1234F1Z5",
        tallyLedgers: { bankClearingLedger: "HDFC Q-Comm Settlement" },
      })
      .expect(200);

    // Founder allowed to update all fields
    await request(app.getHttpServer())
      .patch("/api/workspace/settings")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        cogsHiddenForAgency: false,
        whatsappNumber: "+919876543210",
        mondayBriefEnabled: true,
        toleranceRules: { minClaimInr: 250, roundingTolerancePct: 0.5, autoWriteOffWithinTolerance: true },
        gstin: "27AABCN1234F1Z5",
      })
      .expect(200);
  });

  it("GET /api/workspace/export is Founder only", async () => {
    await request(app.getHttpServer())
      .get("/api/workspace/export")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/workspace/export")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
  });

  it("POST /api/operations/wms/permissions is Founder only and snapshot reports canManagePermissions", async () => {
    await request(app.getHttpServer())
      .post("/api/operations/wms/warehouses")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        code: "WH-RBAC",
        name: "RBAC Warehouse",
        city: "Mumbai",
        pincode: "400001",
        maxCapacityUnits: 5000,
        pickStrategy: "FEFO",
      })
      .expect(201);

    const caSnap = await request(app.getHttpServer())
      .get("/api/operations/wms")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);
    expect(caSnap.body.canConfigure).toBe(true);
    expect(caSnap.body.canManagePermissions).toBe(false);

    const fSnap = await request(app.getHttpServer())
      .get("/api/operations/wms")
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
    expect(fSnap.body.canManagePermissions).toBe(true);

    await request(app.getHttpServer())
      .post("/api/operations/wms/permissions")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        warehouseCode: "WH-RBAC",
        userEmail: "rules-ca@rbac-rules.in",
        canReceive: true,
        canPick: true,
        canPack: true,
        canDispatch: true,
        canAdjust: false,
        canApproveAdjustment: false,
      })
      .expect(403);

    await request(app.getHttpServer())
      .post("/api/operations/wms/permissions")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        warehouseCode: "WH-RBAC",
        userEmail: "rules-ca@rbac-rules.in",
        canReceive: true,
        canPick: true,
        canPack: true,
        canDispatch: true,
        canAdjust: false,
        canApproveAdjustment: false,
      })
      .expect(201);
  });

  it("Alert channels (create, test, delete) are Founder only and snapshot reports canManageChannels", async () => {
    const caSnap = await request(app.getHttpServer())
      .get("/api/operations/stockout-alerts")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);
    expect(caSnap.body.canConfigure).toBe(true);
    expect(caSnap.body.canManageChannels).toBe(false);

    await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/channels")
      .set("Authorization", `Bearer ${caToken}`)
      .send({ type: "IN_APP", label: "CA Channel", enabled: true, target: "" })
      .expect(403);

    const createRes = await request(app.getHttpServer())
      .post("/api/operations/stockout-alerts/channels")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ type: "IN_APP", label: "Founder Channel", enabled: true, target: "" })
      .expect(201);
    createdChannelId = createRes.body.channel.id;

    await request(app.getHttpServer())
      .post(`/api/operations/stockout-alerts/channels/${createdChannelId}/test`)
      .set("Authorization", `Bearer ${caToken}`)
      .send({})
      .expect(403);

    await request(app.getHttpServer())
      .delete(`/api/operations/stockout-alerts/channels/${createdChannelId}`)
      .set("Authorization", `Bearer ${caToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/operations/stockout-alerts/channels/${createdChannelId}/test`)
      .set("Authorization", `Bearer ${founderToken}`)
      .send({})
      .expect(201);

    await request(app.getHttpServer())
      .delete(`/api/operations/stockout-alerts/channels/${createdChannelId}`)
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);
  });

  it("Connectors create, delete, and OAuth are Founder only; push/test/sync remain accessible to CA", async () => {
    await request(app.getHttpServer())
      .get("/api/connectors/oauth/url?provider=GMAIL_INBOX")
      .set("Authorization", `Bearer ${caToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .post("/api/connectors/oauth/exchange")
      .set("Authorization", `Bearer ${caToken}`)
      .send({ state: "fake", code: "fake" })
      .expect(403);

    await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${caToken}`)
      .send({
        provider: "ZOHO_BOOKS",
        label: "CA Blocked Zoho",
        endpointUrl: "https://www.zohoapis.in/books/v3/journals",
        externalOrgId: "60012345",
        secretToken: "secret-token-1234",
      })
      .expect(403);

    const created = await request(app.getHttpServer())
      .post("/api/connectors")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({
        provider: "ZOHO_BOOKS",
        label: "Founder Zoho",
        endpointUrl: "https://www.zohoapis.in/books/v3/journals",
        externalOrgId: "60012345",
        secretToken: "secret-token-1234",
      })
      .expect(201);
    createdConnId = created.body.connection.id;

    // CA still permitted to test, push vouchers, and sync
    await request(app.getHttpServer())
      .post(`/api/connectors/${createdConnId}/test`)
      .set("Authorization", `Bearer ${caToken}`)
      .expect(200);

    const pushRes = await request(app.getHttpServer())
      .post(`/api/connectors/${createdConnId}/push-vouchers`)
      .set("Authorization", `Bearer ${caToken}`)
      .send({ voucherMode: "SETTLEMENT_JOURNAL", livePush: false });
    expect(pushRes.status).not.toBe(403);

    await request(app.getHttpServer())
      .delete(`/api/connectors/${createdConnId}`)
      .set("Authorization", `Bearer ${caToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .delete(`/api/connectors/${createdConnId}`)
      .set("Authorization", `Bearer ${founderToken}`)
      .expect(200);

    expect(orgId).toBeTruthy();
  });

  it("PUT /api/growth/ads/managed-config is Founder only", async () => {
    await request(app.getHttpServer())
      .put("/api/growth/ads/managed-config")
      .set("Authorization", `Bearer ${caToken}`)
      .send({ enabled: true, feePercentage: 7.5 })
      .expect(403);

    await request(app.getHttpServer())
      .put("/api/growth/ads/managed-config")
      .set("Authorization", `Bearer ${founderToken}`)
      .send({ enabled: true, feePercentage: 7.5 })
      .expect(200);
  });
});
