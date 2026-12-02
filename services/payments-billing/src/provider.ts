import { createHash } from "node:crypto";

export interface ChargeResult {
  status: "succeeded" | "failed";
  reference?: string;
  failureCode?: string;
  failureMessage?: string;
}

/** Integration point for a real payment provider (Stripe, Adyen, ...). Only the mock ships in this repo. */
export interface PaymentProvider {
  charge(req: { amount: number; currency: string; token: string; idempotencyKey: string }): Promise<ChargeResult>;
  refund(req: { reference: string; amount: number }): Promise<{ reference: string }>;
}

/** Local/test provider: tokens starting with `tok_fail` are declined, any other `tok_` token succeeds. */
export class MockPaymentProvider implements PaymentProvider {
  readonly charges: { amount: number; idempotencyKey: string }[] = [];

  async charge(req: { amount: number; currency: string; token: string; idempotencyKey: string }): Promise<ChargeResult> {
    this.charges.push({ amount: req.amount, idempotencyKey: req.idempotencyKey });
    if (req.token.startsWith("tok_fail")) return { status: "failed", failureCode: "card_declined", failureMessage: "The card was declined" };
    return { status: "succeeded", reference: "mock_ch_" + createHash("sha256").update(req.idempotencyKey).digest("hex").slice(0, 16) };
  }

  async refund(req: { reference: string; amount: number }) {
    return { reference: `mock_re_${req.reference.slice(-8)}_${req.amount}` };
  }
}

export function providerFromEnv(name = process.env.PAYMENT_PROVIDER ?? "mock"): PaymentProvider {
  if (name === "mock") return new MockPaymentProvider();
  throw new Error(`PAYMENT_PROVIDER '${name}' is not implemented; only 'mock' is available`);
}

/** Never store raw payment tokens. */
export const maskToken = (t: string) => `tok_…${t.slice(-4)}`;
