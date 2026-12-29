import { RateLimit, platformSchema, credentialState } from "./marketplace";
import { ServiceUnavailableException } from "@nestjs/common";
import Papa from "papaparse";
import { z } from "zod";

// Server-managed read-only grant per workspace. No caller-specified URLs or spreadsheet IDs.
const grant = z.object({
  sheetId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  refreshToken: z.string().min(1),
  owner: z.string().min(1).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  platforms: z.array(platformSchema).max(5).optional(),
  minutes: z.number().int().min(5).max(1440).optional(),
});
export function sheetConfig(org: string) {
  try {
    return grant.safeParse(JSON.parse(process.env.ORDER_SHEETS_JSON || "{}")[org]).data;
  } catch {
    return undefined;
  }
}
export function authorizedSheet(org: { id: string; ownerUserId: string }) {
  const config = sheetConfig(org.id);
  if (
    !config ||
    (config.owner && config.owner !== org.ownerUserId) ||
    credentialState(config) === "Expired"
  )
    return;
  return config;
}
export function sheetWorkspaces(): string[] {
  try {
    return Object.keys(JSON.parse(process.env.ORDER_SHEETS_JSON || "{}"));
  } catch {
    return [];
  }
}
function checkResponse(response: Response) {
  if (response.status === 429) {
    const header = response.headers.get("retry-after") ?? "60";
    const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    throw new RateLimit(Date.now() + Math.max(1000, Math.min(86400000, delay || 60000)));
  }
  if (!response.ok) throw Error();
}
export async function readOrders(
  org: string,
  tab: "Orders" | import("../../database/database.types").QCommPlatform = "Orders",
) {
  const width = tab === "Orders" ? 7 : 17;
  const c = sheetConfig(org);
  if (!c || credentialState(c) === "Expired")
    throw new ServiceUnavailableException("Configure a workspace Sheets grant first");
  try {
    const auth = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({
        client_id: c.clientId,
        client_secret: c.clientSecret,
        refresh_token: c.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    checkResponse(auth);
    const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await auth.json());
    const r = await fetch(
      "https://sheets.googleapis.com/v4/spreadsheets/" +
        c.sheetId +
        "/values/" +
        tab +
        "!A1:" +
        (width === 7 ? "G" : "Q") +
        "502?valueRenderOption=" +
        (width === 7 ? "UNFORMATTED_VALUE" : "FORMATTED_VALUE"),
      {
        headers: { Authorization: "Bearer " + access_token },
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      },
    );
    checkResponse(r);
    const { values } = z
      .object({
        values: z
          .array(
            z
              .array(z.union([z.string().max(200), z.number().finite()]))
              .min(width === 7 ? 7 : 1)
              .max(width),
          )
          .min(2)
          .max(501),
      })
      .parse(await r.json());
    return Papa.unparse(values.map((row) => [...row, ...Array(width - row.length).fill("")]));
  } catch (e) {
    if (e instanceof RateLimit) throw e;
    throw new ServiceUnavailableException(
      "Check the Sheets grant and " +
        tab +
        " tab. Use 1-500 contiguous rows and all " +
        width +
        " columns.",
    );
  }
}
