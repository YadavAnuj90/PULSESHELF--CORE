import { ServiceUnavailableException } from "@nestjs/common";
import Papa from "papaparse";
import { z } from "zod";

// Server-managed read-only grant per workspace. No caller-specified URLs or spreadsheet IDs.
const grant = z.object({
  sheetId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  refreshToken: z.string().min(1),
});
export function sheetConfig(org: string) {
  try {
    return grant.safeParse(JSON.parse(process.env.ORDER_SHEETS_JSON || "{}")[org]).data;
  } catch {
    return undefined;
  }
}
export async function readOrders(org: string) {
  const c = sheetConfig(org);
  if (!c) throw new ServiceUnavailableException("Configure a workspace Sheets grant first");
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
    if (!auth.ok) throw Error();
    const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await auth.json());
    const r = await fetch(
      "https://sheets.googleapis.com/v4/spreadsheets/" +
        c.sheetId +
        "/values/Orders!A1:G502?valueRenderOption=UNFORMATTED_VALUE",
      {
        headers: { Authorization: "Bearer " + access_token },
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!r.ok) throw Error();
    const { values } = z
      .object({
        values: z
          .array(z.array(z.union([z.string().max(200), z.number().finite()])).length(7))
          .min(2)
          .max(501),
      })
      .parse(await r.json());
    return Papa.unparse(values);
  } catch {
    throw new ServiceUnavailableException(
      "Check the Sheets grant and Orders tab. Use 1–500 contiguous rows and all seven columns.",
    );
  }
}
