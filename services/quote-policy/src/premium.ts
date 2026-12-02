import { sha256, stableStringify, type FieldError } from "@insurance/platform";

/** Product snapshot as carried by ProductUpdated (contracts/events/v1/ProductUpdated.schema.json). */
export interface ProductSnapshot {
  productId: string;
  name: string;
  status: string;
  version: number;
  currency: string;
  bounds: { minSumInsured: number; maxSumInsured: number; minAge: number; maxAge: number; allowedTermMonths: number[] };
  coverages: { id: string; code: string; name: string; required: boolean; premium: number }[];
  pricing: {
    baseRatePerThousand: number;
    ageBands: { minAge: number; maxAge: number; factor: number }[];
    termFactors: Record<string, number>;
    riskFactors: Record<string, Record<string, number>>;
  };
}

export interface QuoteInputs {
  coverageCodes: string[];
  sumInsured: number;
  termMonths: number;
  age: number;
  risk: Record<string, string>;
}

export interface Calculation {
  breakdown: { item: string; value: number }[];
  annualPremium: number;
  totalPremium: number;
  calculationHash: string;
}

/** Banker's rounding to whole minor units, so results are unbiased and reproducible. */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (Math.abs(diff - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

/** AC-QUO-02: everything that makes a quote request invalid for this product. */
export function quoteProblems(p: ProductSnapshot, i: QuoteInputs): FieldError[] {
  const e: FieldError[] = [];
  if (p.status !== "active") e.push({ path: "/productId", message: "product is not active" });
  const codes = new Set(p.coverages.map((c) => c.code));
  for (const c of i.coverageCodes) if (!codes.has(c)) e.push({ path: "/coverageCodes", message: `unknown coverage ${c}` });
  for (const c of p.coverages) if (c.required && !i.coverageCodes.includes(c.code)) e.push({ path: "/coverageCodes", message: `coverage ${c.code} is required` });
  if (i.sumInsured < p.bounds.minSumInsured || i.sumInsured > p.bounds.maxSumInsured)
    e.push({ path: "/sumInsured", message: `must be between ${p.bounds.minSumInsured} and ${p.bounds.maxSumInsured}` });
  if (!p.bounds.allowedTermMonths.includes(i.termMonths)) e.push({ path: "/termMonths", message: `allowed: ${p.bounds.allowedTermMonths.join(", ")}` });
  if (i.age < p.bounds.minAge || i.age > p.bounds.maxAge) e.push({ path: "/age", message: `must be between ${p.bounds.minAge} and ${p.bounds.maxAge}` });
  for (const [k, v] of Object.entries(i.risk)) {
    if (!p.pricing.riskFactors[k]?.[v]) e.push({ path: `/risk/${k}`, message: `unknown value '${v}'` });
  }
  for (const k of Object.keys(p.pricing.riskFactors)) if (!(k in i.risk)) e.push({ path: `/risk/${k}`, message: "is required" });
  return e;
}

/** Pure, deterministic premium calculation (docs/domain-model.md). Call quoteProblems first. */
export function calculatePremium(p: ProductSnapshot, i: QuoteInputs): Calculation {
  const pr = p.pricing;
  const base = (pr.baseRatePerThousand * i.sumInsured) / 1000;
  const ageFactor = pr.ageBands.find((b) => i.age >= b.minAge && i.age <= b.maxAge)?.factor ?? 1;
  const termFactor = pr.termFactors[String(i.termMonths)] ?? 1;
  const riskKeys = Object.keys(i.risk).sort();
  const riskFactor = riskKeys.reduce((acc, k) => acc * (pr.riskFactors[k]?.[i.risk[k]!] ?? 1), 1);
  const selected = p.coverages.filter((c) => i.coverageCodes.includes(c.code)).sort((a, b) => a.code.localeCompare(b.code));
  const coverageAdd = selected.reduce((s, c) => s + c.premium, 0);
  const annualPremium = roundHalfEven(base * ageFactor * riskFactor) + coverageAdd;
  const totalPremium = roundHalfEven((annualPremium * termFactor * i.termMonths) / 12);
  const breakdown = [
    { item: "base", value: roundHalfEven(base) },
    { item: "ageFactor", value: ageFactor },
    ...riskKeys.map((k) => ({ item: `risk:${k}=${i.risk[k]}`, value: pr.riskFactors[k]?.[i.risk[k]!] ?? 1 })),
    ...selected.map((c) => ({ item: `coverage:${c.code}`, value: c.premium })),
    { item: "annualPremium", value: annualPremium },
    { item: "termFactor", value: termFactor },
    { item: "totalPremium", value: totalPremium },
  ];
  const calculationHash = sha256(stableStringify({ productId: p.productId, pricingVersion: p.version, inputs: i, breakdown, totalPremium }));
  return { breakdown, annualPremium, totalPremium, calculationHash };
}
