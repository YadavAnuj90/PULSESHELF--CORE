import { SaxesParser } from "saxes";
import { z } from "zod";
import { safeFetch } from "../../common/utils/ssrf-guard.util";
import { sha256Hex } from "../../common/utils/crypto.util";
import type {
  ErpConnectionRecord as Connection,
  ErpSyncLogRecord,
} from "../../database/database.types";
import { endpoint, providerJson, ProviderError } from "./providers";

export const bridges = ["BUSY", "ERP_NEXT_JOURNAL", "SAP_JOURNAL"];
export const accounting = ["TALLY_PRIME", "ZOHO_BOOKS", ...bridges];
export type Proof = NonNullable<ErpSyncLogRecord["verification"]>;
const line = z.object({ account: z.string().trim().min(1), paisa: z.number().int().safe() });
type Line = z.infer<typeof line>;
export function signature(lines: Line[]) {
  const checked = z.array(line).min(2).parse(lines);
  if (
    !checked.some((l) => l.paisa !== 0) ||
    checked.reduce((sum, l) => sum + BigInt(l.paisa), 0n) !== 0n
  )
    throw new ProviderError("Cannot verify an empty or unbalanced voucher");
  return sha256Hex(JSON.stringify(checked.map((l) => JSON.stringify([l.account, l.paisa])).sort()));
}
export function destination(c: Connection) {
  return sha256Hex(JSON.stringify([c.provider, c.externalOrgId || "", c.endpointUrl || ""]));
}
function amount(value: string) {
  if (!/^-?\d+(\.\d{1,2})?$/.test(value)) throw new ProviderError("Invalid amount");
  return Math.round(Number(value) * 100);
}
export function tallyVouchers(xml: string) {
  const vouchers: {
    day: string;
    reference: string;
    lines: Line[];
    cancelled: boolean;
    kind: string;
  }[] = [];
  let voucher: (typeof vouchers)[number] | undefined;
  let item: Partial<Line> | undefined,
    value = "";
  const parser = new SaxesParser();
  parser.on("doctype", () => {
    throw new ProviderError("Unsupported XML");
  });
  parser.on("opentag", (tag) => {
    value = "";
    if (tag.name === "VOUCHER")
      voucher = { day: "", reference: "", lines: [], cancelled: false, kind: "" };
    if (voucher && /^(ALL)?LEDGERENTRIES\.LIST$/.test(tag.name)) item = {};
  });
  parser.on("text", (t) => (value += t));
  parser.on("closetag", (tag) => {
    if (!voucher) return;
    const key = tag.name,
      raw = value.trim();
    if (item) {
      if (key === "LEDGERNAME") item.account = raw;
      if (key === "AMOUNT") item.paisa = amount(raw);
      if (/^(ALL)?LEDGERENTRIES\.LIST$/.test(key)) {
        voucher.lines.push(line.parse(item));
        item = undefined;
      }
    } else if (key === "DATE") voucher.day = raw;
    else if (key === "VOUCHERTYPENAME") voucher.kind = raw;
    else if (key === "REFERENCE") voucher.reference = raw;
    else if (["ISCANCELLED", "ISOPTIONAL"].includes(key) && raw.toLowerCase() === "yes")
      voucher.cancelled = true;
    else if (key === "VOUCHER") {
      vouchers.push(voucher);
      voucher = undefined;
    }
    value = "";
  });
  parser.write(xml).close();
  return vouchers;
}
export function validTallyReceipt(xml: string) {
  const parser = new SaxesParser();
  let text = "",
    created = 0,
    failed = false;
  parser.on("doctype", () => {
    throw new ProviderError("Unsupported XML");
  });
  parser.on("opentag", () => {
    text = "";
  });
  parser.on("text", (t) => (text += t));
  parser.on("closetag", ({ name }) => {
    if (name === "CREATED") created += Number(text.trim());
    if (
      ["LINEERROR", "ERROR"].includes(name) ||
      (["ALTERED", "DELETED", "IGNORED", "ERRORS", "CANCELLED", "EXCEPTIONS"].includes(name) &&
        Number(text.trim()) !== 0)
    )
      failed = true;
  });
  parser.write(xml).close();
  return created === 1 && !failed;
}
const zoho = z.object({
  code: z.literal(0),
  journal: z.object({
    journal_id: z.string(),
    reference_number: z.string(),
    journal_date: z.string(),
    currency_code: z.literal("INR"),
    status: z.string(),
    line_items: z.array(
      z.object({
        account_id: z.string(),
        debit_or_credit: z.enum(["debit", "credit"]),
        amount: z.number().nonnegative(),
      }),
    ),
  }),
});
export const bridgeReceipt = z.object({
  id: z.string().trim().min(1).max(160),
  company: z.string(),
  reference: z.string(),
  status: z.literal("posted"),
});
export const zohoBase = "https://www.zohoapis.in/books/v3/journals";
export async function readJournal(c: Connection, token: string, p: Proof, ref: string) {
  const headers = { Authorization: "Bearer " + token };
  if (c.provider === "ZOHO_BOOKS") {
    if (!/^\d+$/.test(ref) || !/^\d+$/.test(c.externalOrgId || ""))
      throw new ProviderError("Invalid journal receipt");
    const { journal: j } = zoho.parse(
      await providerJson(zohoBase + "/" + ref + "?organization_id=" + c.externalOrgId, {
        headers: { Authorization: "Zoho-oauthtoken " + token },
      }),
    );
    return (
      j.journal_id === ref &&
      j.reference_number === p.reference &&
      j.journal_date === p.day &&
      j.status === "published" &&
      signature(
        j.line_items.map((l) => ({
          account: l.account_id,
          paisa: amount(String(l.amount)) * (l.debit_or_credit === "debit" ? -1 : 1),
        })),
      ) === p.digest
    );
  }
  const url = endpoint(c);
  if (bridges.includes(c.provider)) {
    url.searchParams.set("id", ref);
    url.searchParams.set("company", c.externalOrgId!);
    const j = bridgeReceipt
      .extend({ currency: z.literal("INR"), date: z.string(), lines: z.array(line) })
      .parse(await providerJson(url.href, { headers }));
    return (
      j.id === ref &&
      j.company === c.externalOrgId &&
      j.reference === p.reference &&
      j.date === p.day &&
      signature(j.lines) === p.digest
    );
  }
  if (c.provider !== "TALLY_PRIME" || !c.externalOrgId)
    throw new ProviderError("Configure the Tally company");
  const company = c.externalOrgId
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const date = p.day.replaceAll("-", "");
  const body =
    "<ENVELOPE><HEADER><TALLYREQUEST>Export Data</TALLYREQUEST></HEADER><BODY><EXPORTDATA><REQUESTDESC><REPORTNAME>Day Book</REPORTNAME><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>" +
    company +
    "</SVCURRENTCOMPANY><SVFROMDATE>" +
    date +
    "</SVFROMDATE><SVTODATE>" +
    date +
    "</SVTODATE></STATICVARIABLES></REQUESTDESC></EXPORTDATA></BODY></ENVELOPE>";
  const response = await safeFetch(url.href, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/xml" },
    body,
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new ProviderError("Tally export unavailable");
  const xml = await limitedXml(response);
  const matches = tallyVouchers(xml).filter((x) => x.reference === p.reference);
  return (
    matches.length === 1 &&
    matches[0].kind === "Journal" &&
    !matches[0].cancelled &&
    matches[0].day === date &&
    signature(matches[0].lines) === p.digest
  );
}
export async function limitedXml(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderError("Missing XML");
  let size = 0;
  const parts: Buffer[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.length;
    if (size > 12 * 1024 * 1024) {
      await reader.cancel();
      throw new ProviderError("XML response too large");
    }
    parts.push(Buffer.from(chunk.value));
  }
  return Buffer.concat(parts).toString("utf8");
}
