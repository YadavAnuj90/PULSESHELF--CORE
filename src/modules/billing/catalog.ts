import type { Organization } from "../../database/database.types";
export const PLAN_CATALOG: Record<
  Organization["plan"],
  {
    monthly: number;
    annual: number;
    label: string;
    maxBrands: number;
    maxSkus: number;
  }
> = {
  pilot: {
    monthly: 0,
    annual: 0,
    label: "14-Day Pilot",
    maxBrands: 2,
    maxSkus: 150,
  },
  growth: {
    monthly: 14999,
    annual: 11999,
    label: "Growth Brand",
    maxBrands: 1,
    maxSkus: 100,
  },
  scale: {
    monthly: 24999,
    annual: 19999,
    label: "Scale Command",
    maxBrands: 1,
    maxSkus: 500,
  },
  partner: {
    monthly: 39999,
    annual: 31999,
    label: "Agency & CA Partner",
    maxBrands: 20,
    maxSkus: 2500,
  },
};
