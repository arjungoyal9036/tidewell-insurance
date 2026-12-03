# Domain Model

Vocabulary version: **v1** (`contracts/vocabulary.json` is the machine-readable source). A service can redefine
these terms only by changing the vocabulary, the event catalog and their contract tests in one versioned change.

## Shared vocabulary

| Term         | Definition                                                                                                     | Owner service          |
| ------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------- |
| User         | An authenticated identity with exactly one role (`client`, `agent`, `admin`) and a status (`active`, `suspended`, `deactivated`). | identity-access |
| Client       | A user with role `client`, who buys insurance. `clientId` equals the `userId`.                                | identity-access        |
| Agent        | A user with role `agent`, who acts for the clients assigned to them.                                           | identity-access        |
| Admin        | A user with role `admin`, who operates the platform. Admins also act as claim assessors.                       | identity-access        |
| Assignment   | The relation client → agent (0..1 agent per client).                                                           | identity-access        |
| Customer     | The profile of a client: name, date of birth, contact and address.                                            | customer-product       |
| Product      | A sellable insurance product with coverages, bounds and a versioned pricing rule set.                          | customer-product       |
| Coverage     | An option within a product, which can be required or optional and has a premium add-on.                        | customer-product       |
| Quote        | An immutable, priced offer for a client against a specific product pricing version. It expires after 30 days. | quote-policy           |
| Policy       | An insurance contract created from a quote, with a lifecycle.                                                  | quote-policy           |
| Underwriting | Rule evaluation at submission time that produces a recommendation (`auto_approve` or `refer`).                | quote-policy           |
| Claim        | A request for compensation under an active policy, with a lifecycle.                                           | claims                 |
| Invoice      | An amount due for a policy. The first invoice is created on policy approval.                                  | payments-billing       |
| Payment      | An attempt to collect an invoice through the payment provider. Each attempt is idempotent per key.            | payments-billing       |
| Refund       | A reversal of part or all of a captured payment.                                                               | payments-billing       |
| Notification | A message to a user, sent in-app or by email, triggered by a domain event.                                     | notification-document  |
| Document     | A stored file (a generated policy document or an uploaded claim evidence file) plus its metadata.             | notification-document  |

All money values are **Indian Rupees**, stored as integer paise (₹1 = 100 paise), with `currency` always `INR`. Event schemas, the products table and the vocabulary only accept `INR`. The UI formats amounts with Indian digit grouping (₹1,25,000).
Timestamps are ISO-8601 UTC strings, and identifiers are UUID v4.

## Ownership rules

`canAccess(principal, clientId)`:

- `admin` → always.
- `client` → `principal.sub === clientId`.
- `agent` → the local assignment projection has `assigned_agent_id(clientId) === principal.sub`.

Every service that stores client-owned data keeps a local `principals` projection (from `IdentityChanged`) and uses
`libs/platform` `authorizeClientAccess()`. No service calls another service to authorize a request.

## State machines

### Policy

```mermaid
stateDiagram-v2
  [*] --> draft: QuoteConverted
  draft --> under_review: submit (client/agent)
  under_review --> approved: approve (admin)
  under_review --> rejected: reject (admin)
  approved --> active: PaymentSucceeded
  active --> expired: endDate passed (scheduler)
  draft --> cancelled
  under_review --> cancelled
  approved --> cancelled
  active --> cancelled: admin only
  rejected --> [*]
  cancelled --> [*]
  expired --> [*]
```

Invariants:

- A policy references exactly one quote, and each quote produces at most one policy.
- `premium`, `sumInsured`, `coverages` and `termMonths` are copied from the quote and never change afterwards.
- On activation, `startDate` is the activation date and `endDate` is `startDate + termMonths`.
- Each transition increments `version` and is appended to `policy_history`.

### Claim

```mermaid
stateDiagram-v2
  [*] --> submitted
  submitted --> under_review: admin
  under_review --> approved: admin (approvedAmount ≤ amountClaimed), or system auto-approval (AC-CLM-05)
  approved --> under_review: admin reopen (reason required, before payment)
  under_review --> rejected: admin (reason required)
  approved --> paid: admin (payoutReference required)
  rejected --> [*]
  paid --> [*]
```

Invariants:

- A claim can be created only for an `active` policy (a local projection fed by `PolicyActivated`, `PolicyCancelled`
  and `PolicyExpired`), with `0 < amountClaimed ≤ sumInsured` and `incidentDate` inside the policy period and not in
  the future.
- Claim content is editable only in `submitted`.

### Invoice and payment

```mermaid
stateDiagram-v2
  state Invoice {
    [*] --> open
    open --> paid: PaymentSucceeded
    open --> void: PolicyCancelled
    paid --> refunded: full refund
  }
  state Payment {
    [*] --> pending
    pending --> succeeded
    pending --> failed
    succeeded --> partially_refunded
    succeeded --> refunded
    partially_refunded --> refunded
  }
```

Invariants:

- A paid invoice cannot be paid again (`409 INVOICE_NOT_OPEN`).
- An `(idempotency_key, actor)` pair maps to exactly one stored request hash and one response.
- The sum of refunds is never more than the captured amount.

### Account status

`active ⇄ suspended`, and `active|suspended → deactivated` (terminal). Only admins change status, and an admin cannot
change their own status or role.

## Premium calculation

Each product has a `pricing` object at a specific `version`:

```text
base          = pricing.baseRatePerThousand × sumInsured / 1000
ageFactor     = factor from pricing.ageBands where minAge ≤ age ≤ maxAge
termFactor    = pricing.termFactors[termMonths]
riskFactor    = Π pricing.riskFactors[key][value] for each provided risk input
coverageAdd   = Σ coverage.premium (flat, minor units) for each selected coverage
annualPremium = round_half_even(base × ageFactor × riskFactor) + coverageAdd
totalPremium  = round_half_even(annualPremium × termFactor × termMonths / 12)
```

The calculation is a pure function in `services/quote-policy/src/domain/premium.ts`. The quote stores
`calculationHash = sha256(stable-json({ productId, pricingVersion, inputs, breakdown, totalPremium }))`.
