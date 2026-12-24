import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from "@nestjs/common";
import { type Observable, map } from "rxjs";
import type { AuthenticatedRequest } from "../guards/jwt-auth.guard";

export const RESTRICTED_COGS_KEYS = new Set<string>([
  "cogs",
  "baseCogs",
  "unitCogs",
  "cogsInr",
  "cogsPaisa",
  "cogsPaise",
  "factoryCost",
  "landedCost",
  "landedCostInr",
  "grossMargin",
  "grossMarginInr",
  "grossMarginPct",
  "netMargin",
  "netMarginInr",
  "netMarginPct",
  "totalNetMarginInr",
  "netContribution",
  "netContributionInr",
  "breakevenAcos",
  "breakevenAcosPct",
  "minRoas",
  "minTargetRoas",
  "grossProfit",
  "grossProfitInr",
  "projectedNetMarginInr",
  "projectedMarginInr",
  "netProfitPerUnitInr",
  "netMarginPaise",
  "netIncrementalMarginPaise",
  "estimatedCogsPaise",
]);

export function maskRestrictedCogsFields<T>(
  input: T,
  mode: "nullify" | "omit" = "nullify"
): T {
  if (input === null || input === undefined) return input;
  if (typeof input !== "object") return input;
  if (Buffer.isBuffer(input) || input instanceof Date) return input;

  if (Array.isArray(input)) {
    return input.map((item) =>
      maskRestrictedCogsFields(item, mode)
    ) as unknown as T;
  }

  // Unwrap Mongoose documents so schema getters/virtuals cannot leak masked fields
  const maybeDoc = input as unknown as { toObject?: () => Record<string, unknown> };
  const plainObj: Record<string, unknown> =
    typeof maybeDoc.toObject === "function"
      ? maybeDoc.toObject()
      : (input as Record<string, unknown>);

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(plainObj)) {
    if (RESTRICTED_COGS_KEYS.has(key)) {
      if (mode === "nullify") {
        out[key] = null;
      }
      continue;
    }
    out[key] = maskRestrictedCogsFields(val, mode);
  }
  return out as T;
}

@Injectable()
export class CogsMaskingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const normalizedUserRole = String(req?.user?.role ?? "")
      .trim()
      .toLowerCase();
    const normalizedEffectiveRole = String(req?.effectiveRole ?? "")
      .trim()
      .toLowerCase();

    const isRestrictedRole =
      normalizedEffectiveRole === "ops" ||
      normalizedEffectiveRole === "agency" ||
      normalizedUserRole === "ops" ||
      normalizedUserRole === "agency_buyer";

    const shouldMask =
      req?.canViewCogs === false ||
      (isRestrictedRole && req?.canViewCogs !== true);

    if (!shouldMask) {
      return next.handle();
    }

    return next.handle().pipe(
      map((body) => {
        if (!body || typeof body !== "object" || Buffer.isBuffer(body)) {
          return body;
        }
        return maskRestrictedCogsFields(body, "nullify");
      })
    );
  }
}
