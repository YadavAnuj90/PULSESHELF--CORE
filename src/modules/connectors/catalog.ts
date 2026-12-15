import { z } from "zod";
import { decryptSecret } from "../../common/utils/crypto.util";
import type { ErpConnectionRecord } from "../../database/database.types";
import { endpoint, ProviderError, providerJson } from "./providers";
const item = z.object({
  internalSku: z
    .string()
    .trim()
    .min(2)
    .max(128)
    .transform((s) => s.toUpperCase()),
  title: z.string().trim().min(2).max(512),
  mrp: z.coerce
    .number()
    .positive()
    .max(1e9)
    .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 0.00001),
});
const shopPage = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    shop: z.object({ currencyCode: z.literal("INR") }),
    productVariants: z.object({
      nodes: z.array(
        z.object({ sku: z.string(), displayName: z.string(), compareAtPrice: z.string() }),
      ),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
    }),
  }),
});
export async function readCatalog(c: ErpConnectionRecord) {
  const url = endpoint(c),
    token = JSON.parse(decryptSecret(c.encryptedConfig)).secretToken;
  const items: z.infer<typeof item>[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    if (c.provider === "SHOPIFY") {
      const api = process.env.SHOPIFY_API_VERSION || "2026-10";
      const result = shopPage.safeParse(
        await providerJson(url.origin + "/admin/api/" + api + "/graphql.json", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
          body: JSON.stringify({
            query:
              "query Catalog($after:String){ shop { currencyCode } productVariants(first:100, after:$after){nodes{sku displayName compareAtPrice} pageInfo{hasNextPage endCursor}}}",
            variables: { after: cursor },
          }),
        }),
      );
      if (!result.success)
        throw new ProviderError(
          "Verify Shopify access, INR currency, variants and compare-at prices.",
        );
      const { nodes, pageInfo } = result.data.data.productVariants;
      items.push(
        ...nodes.map((n) =>
          item.parse({ internalSku: n.sku, title: n.displayName, mrp: n.compareAtPrice }),
        ),
      );
      if (pageInfo.hasNextPage && !pageInfo.endCursor)
        throw new ProviderError("Missing Shopify cursor");
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor! : null;
    } else {
      if (cursor) url.searchParams.set("cursor", cursor);
      const data = z
        .object({ rows: z.array(item).max(5000), nextCursor: z.string().nullish() })
        .parse(await providerJson(url.href, { headers: { Authorization: "Bearer " + token } }));
      items.push(...data.rows);
      cursor = data.nextCursor || null;
    }
    if (items.length > 5000) throw new ProviderError("Catalog exceeds 5000 variants");
    if (!cursor) {
      if (!items.length || new Set(items.map((i) => i.internalSku)).size !== items.length)
        throw new ProviderError("Empty catalog or duplicate SKU");
      return items;
    }
  }
  throw new ProviderError("Catalog pagination exceeded 50 pages");
}
