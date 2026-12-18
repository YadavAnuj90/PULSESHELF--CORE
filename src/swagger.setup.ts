import type { INestApplication } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from "@nestjs/swagger";
import { ENV } from "./config/env.config";

export function buildSwaggerDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle("PulseShelf FinOps API")
    .setDescription(
      [
        "Institutional Quick-Commerce Financial Operating System for Indian D2C brands, CFOs, CAs, and Agencies.",
        "",
        "### Authentication",
        "- **HTTP-Only Cookie**: Automatically set on `/api/auth/login`, `/api/auth/signup`, `/api/team/accept`, and `/api/workspace/switch` (`ps_session`).",
        "- **Bearer JWT**: Supported on all protected routes via `Authorization: Bearer <token>`.",
        "",
        "### Financial & Governance Guarantees",
        "- Integer-paisa arithmetic across reconciliation allocations, GST/TCS/TDS tie-outs, and TallyPrime XML exports (`Dr == Cr`).",
        "- Server-side COGS masking for `ops` and `agency_buyer` roles.",
        "- Live DB role + `tokenVersion` verification on every authenticated request.",
      ].join("\n"),
    )
    .setVersion("1.1.0")
    .addServer(`http://localhost:${ENV.port}`, "Local API Server")
    .addBearerAuth(
      {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "JWT token returned by `/api/auth/login` or `/api/auth/signup`.",
      },
      "bearer",
    )
    .addCookieAuth(
      ENV.cookieName,
      {
        type: "apiKey",
        in: "cookie",
        name: ENV.cookieName,
        description: `HTTP-only session cookie (${ENV.cookieName}).`,
      },
      "cookieAuth",
    )
    .addTag("Health", "Service readiness, driver health, and protected Prometheus/JSON metrics")
    .addTag("Auth", "Signup, login, SSO finish, logout revocation, password reset, and active session profile")
    .addTag("Workspace", "Multi-brand workspaces (1-to-20), Portfolio HQ, settings, sandbox mode, and DPDP export/purge")
    .addTag("Team", "Workspace member invitations, role assignment, and instant access revocation")
    .addTag("Enterprise", "Department access profiles, financial control report, retention, and support tickets")
    .addTag("Imports", "Multipart portal file preview/upload (CSV/XLSX/PDF), SHA-256 vault downloads, diagnostics, and re-parse jobs")
    .addTag("Webhooks", "HMAC-signed inbound email (@ingest) and Razorpay billing webhooks")
    .addTag("Jobs", "Async ingestion and parsing job queue status")
    .addTag("SKUs", "SKU Master CRUD, CSV bulk import, and quarantined unmapped SKU resolution")
    .addTag("Rate Cards", "Effective-dated marketplace commercial agreements and rate-card drift audit")
    .addTag("Reconciliation", "3-Way PO/GRN/Payout matching, append-only ledger allocations, Proof ZIPs, .EML claims, Bank UTR matching & Tally XML")
    .addTag("Claims", "Versioned claim workflow, Maker-Checker sign-offs, proof zip downloads, and signed claim webhook events")
    .addTag("Actions", "FinOps Action Centre rules, AI/deterministic Q&A, document OCR analysis, and task execution")
    .addTag("AI Intelligence", "PLAN 13 — AI Finance Copilot, Predictive Models, Agreement Intelligence, Human-Controlled Automation & Accuracy Evaluation")
    .addTag("Investigations", "Commercial agreement PDF extraction, investigation draft versioning, and line-level dispute matching")
    .addTag("Tax & Statutory", "GSTR-2B (18% ITC), GSTR-8 (Sec 52 TCS), Form 26AS (194-O TDS), period locking, and 5-sheet CA Excel workbook")
    .addTag("Finance Desk", "Append-only live accounting event ledger and statutory return period reporting")
    .addTag("Profitability", "True SKU P&L waterfall, what-if simulator, promo co-op ROI, and ad-waste guardrails")
    .addTag("Margins", "Reproducible monthly management contribution P&L, scenario modeling, and CFO board PDF")
    .addTag("Market Intelligence", "Dark-store market observations, competitor tracking, and signed market-feed webhooks")
    .addTag("Supply & Simulator", "FEFO batch registry, shelf-life gate allocation, Dock QC, 14-day DRR pick-lists, and pin-code monitors")
    .addTag("Connectors", "Zoho Books, TallyPrime, Gmail/Outlook OAuth, and OMS catalog sync connectors")
    .addTag("Notifications", "Executive weekly brief previews and scheduled WhatsApp/Email dispatch")
    .addTag("Billing", "INR Razorpay checkout, payment verification, subscription status, and GST tax invoice PDFs")
    .addTag("Leads", "Public pilot audit requests and contact inquiries")
    .addTag("Scanner", "Public unauthenticated settlement CSV leakage scanner")
    .addTag("Audit Logs", "Append-only hash-chained audit trail queries and formula-safe CSV export")
    .addTag("Platform Auth", "Isolated L0 platform operator identity, mandatory MFA, sessions, and re-authentication")
    .addTag("Platform Admin", "Isolated L0 platform operator dashboard — aggregate metrics, tenant governance, staff, billing, support, system & audit")
    .build();

  return SwaggerModule.createDocument(app, config, {
    operationIdFactory: (controllerKey: string, methodKey: string) =>
      `${controllerKey.replace(/Controller$/, "")}_${methodKey}`,
  });
}

export function setupSwagger(app: INestApplication): OpenAPIObject {
  const document = buildSwaggerDocument(app);

  SwaggerModule.setup("api/docs", app, document, {
    jsonDocumentUrl: "api/docs-json",
    yamlDocumentUrl: "api/docs-yaml",
    swaggerOptions: {
      persistAuthorization: true,
      docExpansion: "list",
      filter: true,
      displayRequestDuration: true,
      tryItOutEnabled: true,
    },
    customSiteTitle: "PulseShelf FinOps API · Swagger UI",
  });

  return document;
}
