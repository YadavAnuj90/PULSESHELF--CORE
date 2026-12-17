import { z } from "zod";
import type {
  ErpConnectionRecord as Connection,
  QCommPlatform,
} from "../../database/database.types";
import type { UploadPortalFileDto } from "../ingestion/dto/ingestion.dto";
import { domains, markets, endpoint, ProviderError, providerJson } from "./providers";
import { MAX_INGESTION_FILE_BYTES } from "../../common/utils/file-validation.util";

type Doc = UploadPortalFileDto["docType"];
export interface SourceFile {
  name: string;
  platform: QCommPlatform;
  docType: Doc;
  bytes: Buffer;
  sheetName?: string;
}
export const documentTypes = [
  "PO",
  "GRN",
  "DEBIT_NOTE",
  "CREDIT_NOTE",
  "PAYOUT",
  "BANK_UTR",
  "SOR_STOCK",
] as const;
const rules: [Doc, RegExp][] = [
  ["CREDIT_NOTE", /\b(credit note|cn)\b/],
  ["DEBIT_NOTE", /\b(debit note|dn|rtv)\b/],
  ["BANK_UTR", /\b(utr|bank statement|bank credit)\b/],
  ["GRN", /\b(grn|goods receipt|goods received)\b/],
  ["PAYOUT", /\b(payout|settlement|remittance|payment advice)\b/],
  ["SOR_STOCK", /\b(sor|stock|inventory)\b/],
  ["PO", /\b(po|purchase order)\b/],
];
export function classify(name: string, subject: string) {
  for (const text of [name, subject]) {
    const types = rules.filter(([, rx]) => rx.test(text.toLowerCase().replace(/[^a-z0-9]+/g, " ")));
    if (types.length === 1) return types[0][0];
    if (types.length > 1) break;
  }
  throw new ProviderError("Ambiguous document type. Import manually.");
}
export function senderPlatform(address: string, filters: string[] = Object.keys(domains)) {
  const email = (address.match(/<([^<>]+)>\s*$/)?.[1] || address).trim().toLowerCase();
  if (!/^[^\s<>@]+@[a-z0-9.-]+$/.test(email)) return;
  const domain = email.split("@")[1];
  const matches = (d: string) => domain === d || domain.endsWith("." + d);
  if (!filters.some((f) => matches(f.toLowerCase()) || f.toLowerCase() === email)) return;
  return Object.entries(domains).find(([d]) => matches(d))?.[1];
}
export function decode(raw: string) {
  if (
    !raw ||
    raw.length > Math.ceil(MAX_INGESTION_FILE_BYTES / 3) * 4 ||
    !/^[a-zA-Z0-9+/_-]+=*$/.test(raw)
  )
    throw new ProviderError("Invalid or oversized attachment");
  const bytes = Buffer.from(raw, "base64");
  if (bytes.length > MAX_INGESTION_FILE_BYTES || !bytes.length)
    throw new ProviderError("Invalid attachment size");
  return bytes;
}
const headers = z.array(z.object({ name: z.string(), value: z.string() }));
type Part = { filename?: string; body?: { data?: string; attachmentId?: string }; parts?: Part[] };
function* flatten(part: Part): Generator<Part> {
  if (part.filename) yield part;
  for (const child of part.parts || []) yield* flatten(child);
}
const valid = (name: string) => /\.(csv|xlsx|pdf)$/i.test(name);
type Header = z.infer<typeof headers>;
function verify(h: Header, from: string, filters?: string[]) {
  const market = senderPlatform(from, filters);
  if (!market) return;
  const auth = h.find((x) => x.name.toLowerCase() === "authentication-results")?.value || "";
  const domain = auth.match(/\bdmarc=pass\b[^;]*\bheader\.from=([\w.-]+)/i)?.[1]?.toLowerCase();
  if (
    !domain ||
    !from
      .toLowerCase()
      .replace(/>\s*$/, "")
      .endsWith("@" + domain)
  )
    throw new ProviderError("Marketplace sender authentication could not be confirmed");
  return market;
}
const header = (h: Header, k: string) => h.find((v) => v.name.toLowerCase() === k)?.value || "";
export async function* documents(
  c: Connection,
  token: string,
  from: string,
  to: string,
): AsyncGenerator<SourceFile> {
  const get = (url: string) => providerJson(url, { headers: { Authorization: "Bearer " + token } });
  if (c.provider === "GMAIL_INBOX") {
    const base = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
    const query = new URLSearchParams({
      q:
        "has:attachment after:" +
        Math.floor(Date.parse(from) / 1000) +
        " before:" +
        Math.ceil(Date.parse(to) / 1000) +
        " {" +
        Object.keys(domains)
          .map((d) => "from:" + d)
          .join(" ") +
        "}",
      maxResults: "50",
    });
    for (let page = 0; page < 20; page++) {
      const list = z
        .object({
          messages: z.array(z.object({ id: z.string() })).optional(),
          nextPageToken: z.string().optional(),
          resultSizeEstimate: z.number().optional(),
        })
        .refine((x) => x.messages || x.resultSizeEstimate === 0)
        .parse(await get(base + "?" + query));
      for (const m of list.messages || []) {
        const path = base + "/" + encodeURIComponent(m.id);
        const mail = z
          .object({ payload: z.object({ headers }).passthrough() })
          .parse(await get(path + "?format=full")).payload;
        const platform = verify(mail.headers, header(mail.headers, "from"), c.senderFilters);
        if (!platform) continue;
        for (const part of flatten(mail as Part)) {
          const name = part.filename!;
          if (!valid(name)) continue;
          const raw = part.body?.attachmentId
            ? z
                .object({ data: z.string() })
                .parse(
                  await get(path + "/attachments/" + encodeURIComponent(part.body.attachmentId)),
                ).data
            : part.body?.data;
          yield {
            platform,
            name,
            docType: classify(name, header(mail.headers, "subject")),
            bytes: decode(raw || ""),
          };
        }
      }
      if (!list.nextPageToken) return;
      query.set("pageToken", list.nextPageToken);
    }
  } else if (c.provider === "OUTLOOK_INBOX") {
    const base = "https://graph.microsoft.com/v1.0/me/messages";
    async function* pages(url: string) {
      for (let page = 0; page < 50; page++) {
        const u = new URL(url);
        if (
          u.origin !== "https://graph.microsoft.com" ||
          !u.pathname.startsWith("/v1.0/") ||
          u.username ||
          u.password
        )
          throw new ProviderError("Invalid Graph pagination");
        const response = z
          .object({ value: z.array(z.unknown()), "@odata.nextLink": z.string().optional() })
          .parse(await get(url));
        yield* response.value;
        if (!response["@odata.nextLink"]) return;
        url = response["@odata.nextLink"];
      }
      throw new ProviderError("Too many Graph pages. Use a shorter date range.");
    }
    const params = new URLSearchParams({
      $filter:
        "hasAttachments eq true and receivedDateTime ge " + from + " and receivedDateTime lt " + to,
      $select: "id,from,subject,internetMessageHeaders",
      $top: "50",
    });
    for await (const item of pages(base + "?" + params)) {
      const mail = z
        .object({
          id: z.string(),
          subject: z.string().nullish(),
          from: z.object({ emailAddress: z.object({ address: z.string() }) }).optional(),
          internetMessageHeaders: headers.optional(),
        })
        .parse(item);
      const platform = verify(
        mail.internetMessageHeaders || [],
        mail.from?.emailAddress.address || "",
        c.senderFilters,
      );
      if (!platform) continue;
      for await (const part of pages(base + "/" + encodeURIComponent(mail.id) + "/attachments")) {
        const file = z
          .object({
            name: z.string(),
            isInline: z.boolean().optional(),
            contentBytes: z.string().optional(),
          })
          .parse(part);
        if (file.isInline || !valid(file.name)) continue;
        yield {
          name: file.name,
          platform,
          docType: classify(file.name, mail.subject || ""),
          bytes: decode(file.contentBytes || ""),
        };
      }
    }
    return;
  } else {
    const platform = markets[c.provider as keyof typeof markets];
    if (!platform) throw new ProviderError("Unsupported document source");
    const url = endpoint(c);
    url.searchParams.set("from", from);
    url.searchParams.set("to", to);
    url.searchParams.set("platform", platform);
    for (let page = 0; page < 50; page++) {
      const result = z
        .object({
          files: z.array(
            z.object({
              name: z.string().min(1).max(180),
              docType: z.enum(documentTypes).optional(),
              contentBase64: z.string(),
              sheetName: z.string().optional(),
            }),
          ),
          nextCursor: z.string().nullish(),
        })
        .parse(await get(url.href));
      for (const f of result.files) {
        if (!valid(f.name)) throw new ProviderError("Unsupported document file");
        yield {
          platform,
          name: f.name,
          docType: f.docType ?? classify(f.name, ""),
          bytes: decode(f.contentBase64),
          sheetName: f.sheetName,
        };
      }
      if (!result.nextCursor) return;
      url.searchParams.set("cursor", result.nextCursor);
    }
  }
  throw new ProviderError("Pagination limit reached. Use a shorter date range.");
}
