import { SEED_PRODUCTS, type Db } from "@insurance/platform";
import { insertProduct, publishProductUpdated, type Clause, type ProductInput } from "./domain.ts";

const bands = [
  { minAge: 18, maxAge: 29, factor: 1.2 },
  { minAge: 30, maxAge: 49, factor: 1.0 },
  { minAge: 50, maxAge: 64, factor: 1.3 },
  { minAge: 65, maxAge: 85, factor: 1.8 },
];

/** Clauses shared by every product: they restate rules the claims service enforces (AC-CLM-02). */
const GENERAL: Clause[] = [
  { ref: "G1", kind: "condition", coverageCode: null, title: "Policy period and sum insured", text: "We only pay for incidents that happen during the policy period while the policy is active. The total we pay for a claim is never more than the sum insured shown on your schedule." },
  { ref: "G2", kind: "condition", coverageCode: null, title: "Telling us about a claim", text: "Tell us as soon as you reasonably can after an incident and give us the date, what happened and how much you are claiming. Send supporting evidence such as photos, receipts, invoices, repair estimates, police reports or medical records." },
  { ref: "G3", kind: "condition", coverageCode: null, title: "Honesty and disclosure", text: "If you make a claim you know to be false or exaggerated, or did not disclose something you were asked about when you applied, we may refuse the claim and cancel the policy." },
  { ref: "G4", kind: "condition", coverageCode: null, title: "Assessment", text: "A claims assessor reviews every claim against this wording and may ask for more information before deciding. A small claim whose evidence has been read and checked may be approved automatically; an assessor can reopen it before payment, and only an assessor can reject a claim." },
];

export const SEED_PRODUCT_DEFS: Record<keyof typeof SEED_PRODUCTS, ProductInput> = {
  home: {
    code: "HOME_STD",
    name: "Home Standard",
    description: "Buildings and contents cover for owner-occupied homes.",
    status: "active",
    // ₹10 lakh – ₹5 crore rebuild value
    bounds: { minSumInsured: 100_000_000, maxSumInsured: 5_000_000_000, minAge: 18, maxAge: 85, allowedTermMonths: [12, 24] },
    coverages: [
      { code: "BUILDINGS", name: "Buildings", description: "Structure of the home", required: true, premium: 150_000 },
      { code: "CONTENTS", name: "Contents", description: "Household belongings", required: false, premium: 120_000 },
      { code: "FLOOD", name: "Flood", description: "Flood and storm water", required: false, premium: 180_000 },
    ],
    clauses: [
      { ref: "C1", kind: "coverage", coverageCode: "BUILDINGS", title: "Buildings", text: "Sudden and accidental damage to the structure of your home: walls, roof, floors, ceilings and permanent fixtures such as fitted kitchens and bathrooms. This includes damage caused by fire, lightning, explosion, storm wind, theft or attempted theft, and escape of water from a burst or leaking pipe, tank or appliance." },
      { ref: "C2", kind: "coverage", coverageCode: "CONTENTS", title: "Contents", text: "Sudden and accidental loss of or damage to your household belongings, such as furniture, electronics, appliances, clothes and jewellery, while they are in your home. This includes theft after a forced or violent break-in, fire, and escape of water from a burst or leaking pipe." },
      { ref: "C3", kind: "coverage", coverageCode: "FLOOD", title: "Flood", text: "Damage to your buildings, and to your contents if you have Contents cover, caused by flood, storm surge, heavy rain or rising water entering your home from outside." },
      { ref: "E1", kind: "exclusion", coverageCode: null, title: "Wear and tear", text: "We do not pay for wear and tear, gradual deterioration, rust, rot, damp, mould, or damage from water that has leaked or seeped slowly over time." },
      { ref: "E2", kind: "exclusion", coverageCode: null, title: "Flood without Flood cover", text: "Unless your policy includes Flood cover, we do not pay for damage caused by flood, storm surge, heavy rain or rising water entering your home from outside." },
      { ref: "E3", kind: "exclusion", coverageCode: null, title: "Deliberate damage", text: "We do not pay for damage caused deliberately by you, your family or anyone living in your home." },
      { ref: "E4", kind: "exclusion", coverageCode: null, title: "Pests and vermin", text: "We do not pay for damage caused by insects, termites, rats, mice or other pests and vermin." },
      { ref: "E5", kind: "exclusion", coverageCode: "CONTENTS", title: "Theft without forced entry", text: "We do not pay for theft from your home unless there was forced or violent entry, or the theft was by someone who entered by deception." },
      ...GENERAL,
    ],
    pricing: { baseRatePerThousand: 0.4, ageBands: bands, termFactors: { "12": 1, "24": 0.95 }, riskFactors: { construction: { brick: 1, timber: 1.25 }, floodZone: { no: 1, yes: 1.6 } } },
  },
  auto: {
    code: "AUTO_STD",
    name: "Auto Comprehensive",
    description: "Comprehensive cover for private cars.",
    status: "active",
    // Insured declared value (IDV) ₹1 lakh – ₹50 lakh
    bounds: { minSumInsured: 10_000_000, maxSumInsured: 500_000_000, minAge: 18, maxAge: 85, allowedTermMonths: [6, 12] },
    coverages: [
      { code: "LIABILITY", name: "Third-party liability", description: null, required: true, premium: 250_000 },
      { code: "COLLISION", name: "Own damage (collision)", description: null, required: false, premium: 300_000 },
      { code: "ROADSIDE", name: "Roadside assistance", description: null, required: false, premium: 60_000 },
    ],
    clauses: [
      { ref: "C1", kind: "coverage", coverageCode: "LIABILITY", title: "Third-party liability", text: "Your legal liability for death or injury to other people and for damage to their property caused by an accident involving your car, as required by the Motor Vehicles Act." },
      { ref: "C2", kind: "coverage", coverageCode: "COLLISION", title: "Own damage", text: "Accidental damage to your own car from a collision, accident, fire, explosion, theft or attempted theft, flood, storm or riot, up to the insured declared value (IDV)." },
      { ref: "C3", kind: "coverage", coverageCode: "ROADSIDE", title: "Roadside assistance", text: "Help at the roadside or a tow to the nearest garage if your car cannot be driven because of a breakdown, flat battery, flat tyre, lost keys or lockout." },
      { ref: "E1", kind: "exclusion", coverageCode: null, title: "Unlicensed or impaired driving", text: "We do not pay any claim when the car was driven by someone without a valid driving licence, or under the influence of alcohol or drugs." },
      { ref: "E2", kind: "exclusion", coverageCode: null, title: "Racing", text: "We do not pay for loss or damage while the car is used for racing, speed tests, rallies or track days." },
      { ref: "E3", kind: "exclusion", coverageCode: "COLLISION", title: "Mechanical breakdown", text: "Own damage cover does not pay for mechanical or electrical breakdown, failure or wear and tear. Roadside assistance gets you moving but does not pay for repairs." },
      { ref: "E4", kind: "exclusion", coverageCode: null, title: "Personal belongings", text: "We do not pay for personal belongings, cash or luggage left in or stolen from the car." },
      ...GENERAL,
    ],
    pricing: { baseRatePerThousand: 18, ageBands: bands, termFactors: { "6": 1.05, "12": 1 }, riskFactors: { usage: { personal: 1, business: 1.3 } } },
  },
  life: {
    code: "LIFE_TERM",
    name: "Term Life",
    description: "Level term life insurance.",
    status: "active",
    // ₹25 lakh – ₹10 crore sum assured
    bounds: { minSumInsured: 250_000_000, maxSumInsured: 10_000_000_000, minAge: 18, maxAge: 65, allowedTermMonths: [120, 240] },
    coverages: [
      { code: "DEATH", name: "Death benefit", description: null, required: true, premium: 0 },
      { code: "CRITICAL", name: "Critical illness", description: null, required: false, premium: 500_000 },
    ],
    clauses: [
      { ref: "C1", kind: "coverage", coverageCode: "DEATH", title: "Death benefit", text: "If the life insured dies during the policy term, we pay the sum assured as a lump sum to the beneficiaries." },
      { ref: "C2", kind: "coverage", coverageCode: "CRITICAL", title: "Critical illness", text: "If the life insured is diagnosed during the policy term with a covered critical illness, such as cancer, heart attack, stroke or kidney failure, we pay the critical illness benefit." },
      { ref: "E1", kind: "exclusion", coverageCode: "DEATH", title: "Suicide in the first year", text: "We do not pay the death benefit if death is caused by suicide or a self-inflicted injury within twelve months of the policy start date." },
      { ref: "E2", kind: "exclusion", coverageCode: null, title: "Undisclosed conditions", text: "We do not pay a claim arising from a medical condition that you knew about and did not disclose when you applied." },
      { ref: "E3", kind: "exclusion", coverageCode: null, title: "After the term", text: "There is no cover for death or illness after the policy term ends." },
      ...GENERAL,
    ],
    pricing: {
      baseRatePerThousand: 0.9,
      ageBands: [
        { minAge: 18, maxAge: 34, factor: 0.8 },
        { minAge: 35, maxAge: 49, factor: 1.2 },
        { minAge: 50, maxAge: 65, factor: 2.5 },
      ],
      termFactors: { "120": 1, "240": 1.1 },
      riskFactors: { smoker: { no: 1, yes: 1.9 } },
    },
  },
};

/**
 * Idempotent: inserts missing seed products and publishes ProductUpdated so quote-policy and claims get the catalog.
 * Seed products created before policy wording existed get the seed wording once (version bump + ProductUpdated).
 */
export async function seedProducts(db: Db): Promise<number> {
  let created = 0;
  for (const [key, def] of Object.entries(SEED_PRODUCT_DEFS)) {
    const id = SEED_PRODUCTS[key as keyof typeof SEED_PRODUCTS];
    await db.tx(async (q) => {
      const existing = (await q.query("SELECT clauses FROM products WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (existing) {
        const clauses = typeof existing.clauses === "string" ? JSON.parse(existing.clauses) : existing.clauses;
        if (clauses.length || !def.clauses?.length) return;
        const { rows } = await q.query("UPDATE products SET clauses = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING *", [id, JSON.stringify(def.clauses)]);
        await publishProductUpdated(q, rows[0]!, { actor: { id: "system", role: "system" }, correlationId: "seed" });
        return;
      }
      const row = await insertProduct(q, id, def);
      await publishProductUpdated(q, row, { actor: { id: "system", role: "system" }, correlationId: "seed" });
      created++;
    });
  }
  return created;
}
