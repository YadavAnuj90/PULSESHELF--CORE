import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ENV } from "../../config/env.config";
import {
  encryptSecret,
  decryptSecret,
  randomToken,
  sha256Hex,
} from "../../common/utils/crypto.util";
import type { DatabaseService } from "../../database/database.service";
import type { User, ErpConnectionRecord as Connection } from "../../database/database.types";

export type Inbox = "GMAIL_INBOX" | "OUTLOOK_INBOX";
export const isInbox = (provider: string): provider is Inbox =>
  provider === "GMAIL_INBOX" || provider === "OUTLOOK_INBOX";
export const markets = {
  BLINKIT: "Blinkit",
  ZEPTO: "Zepto",
  INSTAMART: "Instamart",
  MINUTES: "Minutes",
  BIGBASKET: "BigBasket",
} as const;
export const catalogProviders = ["SHOPIFY", "UNICOMMERCE", "EASYECOM", "ERPNEXT", "ODOO", "SAP"];
export const domains = {
  "blinkit.com": "Blinkit",
  "zeptonow.com": "Zepto",
  "zepto.co.in": "Zepto",
  "swiggy.in": "Instamart",
  "swiggy.com": "Instamart",
  "flipkart.com": "Minutes",
  "bigbasket.com": "BigBasket",
} as const;
export class ProviderError extends Error {}
export function endpoint(c: Connection) {
  const raw = c.endpointUrl || "";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ProviderError("Configure a connector endpoint");
  }
  const allowed = (process.env.CONNECTOR_ENDPOINTS || "").split(",").map((x) => x.trim());
  const shop =
    c.provider === "SHOPIFY" && /^[a-z0-9-]+\.myshopify\.com$/.test(u.hostname) && !u.port;
  const tally =
    c.provider === "TALLY_PRIME" &&
    u.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(u.hostname);
  if (
    (c.provider === "SHOPIFY" && !shop) ||
    u.username ||
    u.password ||
    u.hash ||
    u.search ||
    (!shop && !allowed.includes(raw)) ||
    (u.protocol !== "https:" && !tally)
  )
    throw new ProviderError("Endpoint must be an approved connector URL");
  return u;
}
export async function providerJson(
  url: string,
  opts: RequestInit = {},
  retry = true,
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        ...opts,
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 401 || response.status === 403)
        throw new ProviderError("Authorization expired or insufficient. Reconnect this source.");
      if (response.status === 429 || response.status >= 500) throw new Error("Temporary");
      if (!response.ok)
        throw new ProviderError("Provider rejected the request (HTTP " + response.status + ")");
      const max = 24 * 1024 * 1024;
      if (Number(response.headers.get("content-length")) > max)
        throw new ProviderError("Provider response exceeds 24 MB");
      const reader = response.body?.getReader();
      if (!reader) throw new ProviderError("Empty provider response");
      let size = 0;
      const chunks: Buffer[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          await reader.cancel();
          throw new ProviderError("Provider response exceeds 24 MB");
        }
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      if (!retry || attempt >= 2)
        throw new ProviderError("Provider unavailable or invalid response");
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
    }
  }
}
function settings(provider: Inbox) {
  const google = provider === "GMAIL_INBOX",
    prefix = google ? "GOOGLE" : "MICROSOFT";
  return {
    google,
    client_id: process.env[prefix + "_OAUTH_CLIENT_ID"] || "",
    client_secret: process.env[prefix + "_OAUTH_CLIENT_SECRET"] || "",
    redirect_uri: ENV.appPublicUrl.replace(/\/$/, "") + "/imports",
    authorize: google
      ? "https://accounts.google.com/o/oauth2/v2/auth"
      : "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    token: google
      ? "https://oauth2.googleapis.com/token"
      : "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scope: google ? "https://www.googleapis.com/auth/gmail.readonly" : "offline_access Mail.Read",
  };
}
export async function consent(db: DatabaseService, user: User, provider: Inbox) {
  const cfg = settings(provider),
    verifier = randomToken(32);
  const state = encryptSecret(
    JSON.stringify({
      provider,
      verifier,
      org: user.activeOrganizationId,
      uid: user.id,
      expires: Date.now() + 600000,
    }),
  );
  const configured = !!(cfg.client_id && cfg.client_secret);
  if (configured)
    await db.updateOne(
      "users",
      { id: user.id, activeOrganizationId: user.activeOrganizationId },
      { oauthChallenge: sha256Hex(state) },
    );
  const query = new URLSearchParams({
    client_id: cfg.client_id,
    redirect_uri: cfg.redirect_uri,
    response_type: "code",
    scope: cfg.scope,
    prompt: "consent",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  if (cfg.google) query.set("access_type", "offline");
  return {
    ok: true,
    configured,
    provider,
    oauthUrl: cfg.authorize + "?" + query,
    redirectUri: cfg.redirect_uri,
    defaultSenderFilters: Object.keys(domains),
  };
}
export type Credentials = { secretToken: string; refreshToken?: string; expires?: number };
export async function tokens(provider: Inbox, grant: Record<string, string>): Promise<Credentials> {
  const { token, client_id, client_secret, redirect_uri } = settings(provider);
  if (!client_id || !client_secret) throw new ProviderError("OAuth client is not configured");
  const result = z
    .object({
      access_token: z.string().min(4),
      refresh_token: z.string().optional(),
      expires_in: z.number().positive(),
    })
    .parse(
      await providerJson(
        token,
        {
          method: "POST",
          body: new URLSearchParams({ client_id, client_secret, redirect_uri, ...grant }),
        },
        false,
      ),
    );
  return {
    secretToken: result.access_token,
    refreshToken: result.refresh_token || grant.refresh_token,
    expires: Date.now() + result.expires_in * 1000,
  };
}
export async function exchange(db: DatabaseService, user: User, state: string, code: string) {
  const claimed = await db.updateOne(
    "users",
    {
      id: user.id,
      activeOrganizationId: user.activeOrganizationId,
      oauthChallenge: sha256Hex(state),
    },
    { oauthChallenge: "" },
  );
  if (!claimed) throw new BadRequestException("Invalid, replaced or already used OAuth request");
  const data = JSON.parse(decryptSecret(state));
  if (
    !isInbox(data.provider) ||
    data.org !== user.activeOrganizationId ||
    data.uid !== user.id ||
    data.expires < Date.now()
  )
    throw new BadRequestException("OAuth request expired or workspace changed");
  try {
    const credentials = await tokens(data.provider, {
      grant_type: "authorization_code",
      code,
      code_verifier: data.verifier,
    });
    if (!credentials.refreshToken) throw new ProviderError("Missing offline access");
    return { provider: data.provider as Inbox, credentials };
  } catch {
    throw new ServiceUnavailableException(
      "Authorization failed. Grant read and offline access and retry.",
    );
  }
}
