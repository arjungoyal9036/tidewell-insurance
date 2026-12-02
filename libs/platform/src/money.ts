/** The platform trades in Indian Rupees only. Amounts are integer paise (1 ₹ = 100 paise). */
export const CURRENCY = "INR" as const;

const whole = new Intl.NumberFormat("en-IN", { style: "currency", currency: CURRENCY, maximumFractionDigits: 0 });
const exact = new Intl.NumberFormat("en-IN", { style: "currency", currency: CURRENCY, minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Formats paise as rupees with Indian digit grouping, e.g. 1250000000 → "₹1,25,00,000". */
export function formatMoney(paise: number): string {
  return (paise % 100 === 0 ? whole : exact).format(paise / 100);
}
