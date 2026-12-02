/**
 * Editorial content for the public site. Product facts (coverages, limits, prices, rating factors) come live from
 * the API; this file holds the plain-language explanations around them. Tidewell is a fictional demo brand.
 */

export const BRAND = { name: "Tidewell", tagline: "Insurance that explains itself" };

export type ProductSlug = "home" | "auto" | "life";
export const SLUG_BY_CODE: Record<string, ProductSlug> = { HOME_STD: "home", AUTO_STD: "auto", LIFE_TERM: "life" };
export const CODE_BY_SLUG: Record<ProductSlug, string> = { home: "HOME_STD", auto: "AUTO_STD", life: "LIFE_TERM" };

export const PRODUCT_COPY: Record<ProductSlug, { headline: string; lede: string; who: string; notCovered: string[] }> = {
  home: {
    headline: "Cover for the place you come home to",
    lede: "Protect the structure of your home, the things inside it and your liability if someone is hurt on your property.",
    who: "Owner-occupied houses and apartments.",
    notCovered: ["Wear and tear or gradual deterioration", "Damage you caused on purpose", "Flood damage, unless you add Flood cover", "Pests and vermin"],
  },
  auto: {
    headline: "Motor insurance without the fine-print surprises",
    lede: "Third-party liability, mandatory under the Motor Vehicles Act, is included on every policy. Add own-damage cover and roadside assistance when you need them.",
    who: "Privately owned cars used for personal or business driving.",
    notCovered: ["Racing or track days", "Drivers without a valid licence", "Mechanical breakdown (roadside assistance helps you get moving, not repairs)", "Personal belongings left in the car"],
  },
  life: {
    headline: "A fixed amount for the people who rely on you",
    lede: "Level term life insurance pays a lump sum if you die during the term. Add critical illness cover for a payout on diagnosis.",
    who: "Adults aged 18 to 65 at the start of the policy.",
    notCovered: ["Death in the first year from self-inflicted injury", "Conditions you didn't disclose when applying", "Anything after the term ends"],
  },
};

/** Plain-language explanations keyed by coverage code. */
export const COVERAGE_EXPLAINERS: Record<string, string> = {
  BUILDINGS: "Rebuilding or repairing the structure: walls, roof, floors and permanent fixtures such as a fitted kitchen.",
  CONTENTS: "Your belongings: furniture, electronics, clothes and other things you would take with you if you moved.",
  FLOOD: "Damage from flooding, storm surge and overflowing water, which standard cover excludes.",
  LIABILITY: "Injury to other people and damage to their property that you are legally responsible for. Mandatory for every vehicle on Indian roads.",
  COLLISION: "Own-damage cover: repairs to your own car after an accident, fire or theft attempt, up to the insured declared value (IDV).",
  ROADSIDE: "Help at the roadside or a tow when your car won't go: flat battery, flat tyre, lockout or breakdown.",
  DEATH: "A lump sum paid to your beneficiaries if you die during the policy term.",
  CRITICAL: "A payout if you're diagnosed with a covered serious illness during the term.",
};

/** What each rating factor means, keyed by risk-factor name from the product pricing rules. */
export const FACTOR_EXPLAINERS: Record<string, { label: string; why: string; values?: Record<string, string> }> = {
  construction: { label: "Construction type", why: "Timber-framed buildings cost more to repair after fire or water damage.", values: { brick: "Brick or stone", timber: "Timber frame" } },
  floodZone: { label: "Flood zone", why: "Homes in a mapped flood zone are more likely to need a claim.", values: { no: "Not in a flood zone", yes: "In a flood zone" } },
  usage: { label: "Car usage", why: "Business use means more miles and more time on the road.", values: { personal: "Personal and commuting", business: "Business use" } },
  smoker: { label: "Smoker", why: "Smoking significantly increases health and mortality risk.", values: { no: "Non-smoker", yes: "Smoker" } },
};

export const HOW_IT_WORKS = [
  { title: "Get a price in seconds", body: "Pick a product, adjust the cover and see your price change live. No email needed to look." },
  { title: "Apply and get reviewed", body: "Turn your quote into an application. Our underwriters review it, usually within one business day." },
  { title: "Pay and you're covered", body: "Once approved, pay your first premium. Your policy starts immediately and your documents are ready to download." },
];

export const CLAIM_STEPS = [
  { title: "Tell us what happened", body: "File online in a few minutes, or let the claims assistant ask you the right questions and fill in the form.", time: "5 minutes" },
  { title: "Add evidence", body: "Upload photos, receipts or reports (PDF, PNG or JPEG). Good evidence is the quickest way to a decision.", time: "As soon as you can" },
  { title: "An assessor reviews it", body: "A named assessor checks your claim against your policy and may ask for more information. You can follow every step online.", time: "Typically 2–5 business days" },
  { title: "Decision and payment", body: "We approve, explain any deduction, or tell you why we can't pay. Approved claims are paid to your account.", time: "Payment within 2 business days of approval" },
];

export const CLAIM_CHECKLIST = [
  "The date and place of the incident",
  "What happened, in your own words",
  "Photos of the damage or loss",
  "Receipts, invoices or repair estimates",
  "A police report number for theft, or medical records for medical claims",
];

export const FAQS: { q: string; a: string; topic: "buying" | "claims" | "billing" | "account" }[] = [
  { topic: "buying", q: "How is my price calculated?", a: "Your price starts from a base rate per ₹1,000 of cover. It is then adjusted for your age band and the rating factors shown on each product page, and the cost of any optional coverages is added. The same inputs always give the same price, and every quote records exactly how it was calculated." },
  { topic: "buying", q: "How long is a quote valid?", a: "30 days. After that, prices or product rules may have changed, so you'll need a fresh quote." },
  { topic: "buying", q: "Why does my application need a review?", a: "Every application is checked by an underwriter before cover starts. Larger sums insured, older applicants and some risk factors (such as a flood zone) are always referred for a closer look." },
  { topic: "buying", q: "Can an agent help me?", a: "Yes. If you have an assigned agent, they can prepare quotes, submit applications and help with claims on your behalf." },
  { topic: "claims", q: "What can I claim for?", a: "Anything your policy's coverages include, during the policy period, up to your sum insured. Each product page lists what's covered and what isn't." },
  { topic: "claims", q: "How do I track my claim?", a: "Sign in and open Claims. Each claim shows a live timeline, who is reviewing it and any notes from your agent or assessor. You'll also get a notification at every step." },
  { topic: "claims", q: "Can I change a claim after submitting it?", a: "Yes, while it is still in the Submitted stage. Once an assessor starts reviewing it, add information by replying to your agent instead." },
  { topic: "billing", q: "When do I pay?", a: "After your application is approved we send an invoice, due within 14 days. Your cover starts as soon as it's paid." },
  { topic: "billing", q: "What if I'm charged twice?", a: "You won't be. Each payment carries a unique key, so even if you click Pay twice or lose your connection, you're charged once." },
  { topic: "billing", q: "Can I get a refund?", a: "If you cancel before cover starts, or a payment arrives for a policy that was already cancelled, it's refunded in full automatically." },
  { topic: "account", q: "How do you protect my account?", a: "Sign-in uses industry-standard OpenID Connect. Your browser never holds access tokens, and repeated wrong passwords lock the account temporarily. Every action by our staff is recorded in an audit log." },
  { topic: "account", q: "Can I choose which notifications I get?", a: "Yes. In Notifications you can turn email and in-app messages on or off separately for quotes, policies, claims and payments." },
];

export const GLOSSARY: { term: string; def: string }[] = [
  { term: "Premium", def: "The price you pay for your policy." },
  { term: "Sum insured", def: "The most we'll pay for claims under the policy." },
  { term: "Term", def: "How long the policy lasts, for example 12 months." },
  { term: "Underwriting", def: "Our review of your application before cover starts." },
  { term: "Liability", def: "Your legal responsibility for injury to others or damage to their property." },
  { term: "Renewal date", def: "The day your policy ends and needs renewing to stay covered." },
];
