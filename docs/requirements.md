# Requirements

Status: **Approved v1.0** · Source: `SPEC.md` (Insurance Application Build Specification) · Owner: Requirements Agent

This document converts the build specification into traceable user stories and **executable acceptance
criteria**. Every acceptance criterion (AC) has an ID. Automated tests include the ID in their name, e.g.
`it("[AC-PAY-01] replays the original response for a duplicate Idempotency-Key")`, so `grep -r "AC-PAY-01"`
finds the tests that validate a criterion.

## 1. Personas and user stories

### Client (`role = client`)

| ID     | Story                                                                                 | ACs                               |
| ------ | ------------------------------------------------------------------------------------- | --------------------------------- |
| US-C01 | As a client I can self-register and sign in securely.                                 | AC-AUTH-01, AC-AUTH-04, AC-AUTH-05 |
| US-C02 | As a client I can complete my profile and manage personal information.                | AC-AUTH-02, AC-API-01             |
| US-C03 | As a client I can browse active insurance products.                                   | AC-PRD-01                         |
| US-C04 | As a client I can request quotes and compare them side by side.                       | AC-QUO-01, AC-QUO-02              |
| US-C05 | As a client I can convert a quote into a policy application and submit it.            | AC-POL-01                         |
| US-C06 | As a client I can view policy status, documents, coverage and renewal (end) dates.    | AC-POL-02, AC-DOC-01, AC-DOC-02   |
| US-C07 | As a client I can submit, update (while `submitted`), and track claims.               | AC-CLM-01, AC-CLM-02, AC-CLM-03   |
| US-C11 | As a client I decide whether an AI may read the evidence I upload.                    | AC-AI-08                          |
| US-C08 | As a client I can pay invoices and see my payment history.                            | AC-PAY-01, AC-PAY-02, AC-POL-03   |
| US-C09 | As a client I receive notifications and manage my notification preferences.           | AC-NTF-01, AC-NTF-02              |
| US-C10 | As a client (or my agent) I can chat with an AI claims assistant that helps me prepare a claim, explains claim status, and answers "is this covered?" from my policy wording. | AC-AI-01, AC-AI-02, AC-AI-05 |

### Agent (`role = agent`)

| ID     | Story                                                                                 | ACs                   |
| ------ | ------------------------------------------------------------------------------------- | --------------------- |
| US-A01 | As an agent I sign in and receive agent-scoped permissions.                           | AC-AUTH-01            |
| US-A02 | As an agent I can view and manage (profile) my assigned clients.                      | AC-AUTH-02            |
| US-A03 | As an agent I can create and update quotes on behalf of assigned clients.             | AC-AUTH-02, AC-QUO-01 |
| US-A04 | As an agent I can submit policies for underwriting review.                            | AC-POL-01             |
| US-A05 | As an agent I can assist clients with claims and post status notes.                   | AC-CLM-01, AC-CLM-04  |
| US-A06 | As an agent I can see dashboards of policies and claims for my assigned clients only. | AC-AUTH-02, AC-API-01 |

### Admin (`role = admin`)

| ID     | Story                                                                                           | ACs                    |
| ------ | ----------------------------------------------------------------------------------------------- | ---------------------- |
| US-D01 | As an admin I manage users, roles, account status and agent assignments.                        | AC-ADM-01, AC-AUTH-03  |
| US-D02 | As an admin I configure products, coverage options, pricing rules and policy wording.           | AC-PRD-01, AC-PRD-02, AC-ADM-01 |
| US-D03 | As an admin I review underwriting rules and approve or reject policy applications.              | AC-POL-01, AC-ADM-01   |
| US-D04 | As an admin I view claims, payments, policies and audit logs and decide claims.                 | AC-CLM-01, AC-ADM-02   |
| US-D05 | As an admin I configure notification templates and operational settings.                        | AC-NTF-03, AC-ADM-01   |
| US-D06 | As an admin I suspend or deactivate accounts and investigate security events.                   | AC-AUTH-03, AC-SEC-01  |
| US-D07 | As an admin I can issue refunds.                                                                | AC-PAY-03, AC-ADM-01   |
| US-D08 | As an admin assessor I can request an AI triage of a claim (summary, missing info, risk flags, suggested next step), checked against the policy wording, the claimant's documents and claim history. | AC-AI-03, AC-AI-04, AC-AI-06, AC-AI-09 |
| US-D09 | As an admin I want small claims with clean, verified evidence approved automatically, so assessors spend time on the rest; I can reopen one before payment. | AC-CLM-05, AC-CLM-01 |

## 2. Acceptance criteria (executable)

### Authentication and authorization

- **AC-AUTH-01**: Each mutating endpoint checks the caller's role. A call from a role that is not allowed returns `403`
  with error code `FORBIDDEN`. A call with no valid token returns `401` with code `UNAUTHENTICATED`.
- **AC-AUTH-02**: Ownership is enforced for every read and write of client-owned data: a client can access only their
  own data, an agent only the data of clients currently assigned to them, and an admin all data. Cross-account access
  returns `404 NOT_FOUND` for single resources, so the API never reveals whether a resource exists. List endpoints
  are silently scoped to what the caller may see.
- **AC-AUTH-03**: A `suspended` or `deactivated` account cannot sign in, cannot refresh tokens, and is rejected
  (`401 ACCOUNT_INACTIVE`) by every service as soon as the `IdentityChanged` event has been consumed.
- **AC-AUTH-04**: Sign-in uses the OAuth 2.0 authorization code flow with PKCE (S256). Access tokens live 10 minutes.
  Refresh tokens rotate on every use, and reusing a rotated refresh token revokes the whole token family.
- **AC-AUTH-05**: Passwords are at least 12 characters and are stored with scrypt. After 5 failed logins an account
  is locked for 15 minutes, and each lockout records a security event.

### Products and quotes

- **AC-PRD-01**: Only admins create or modify products. Each change increments the product `version` and
  publishes `ProductUpdated`. Clients and agents only see `active` products.
- **AC-PRD-02**: A product can carry policy wording: numbered `clauses` (`ref`, `kind` coverage | exclusion |
  condition, optional `coverageCode`, `title`, `text`). Refs are unique within the product and a `coverageCode` must
  name one of the product's coverages (`422` otherwise). The wording is part of `ProductUpdated`. A `PUT` that omits
  `clauses` keeps the current wording. Seeding adds the seed wording once to seed products that have none.
- **AC-QUO-01**: A premium calculation is deterministic. It is a pure function of `(product pricing version, inputs)`,
  and the quote stores the input snapshot, the pricing version, a SHA-256 `calculationHash`, and a line-by-line
  breakdown. Recalculating from the stored inputs gives the identical premium and hash.
- **AC-QUO-02**: A quote is rejected with `422 VALIDATION_FAILED` when the product is unknown or inactive, a coverage
  does not belong to the product, a required coverage is missing, or the sum insured, term or age is outside the
  product's bounds.
- **AC-QUO-03**: A quote expires 30 days after creation. An expired quote cannot be converted (`409 QUOTE_EXPIRED`),
  and a quote converts at most once (`409 INVALID_STATE`).

### Policies

- **AC-POL-01**: A policy moves only through the state machine in `docs/domain-model.md`
  (`draft → under_review → approved → active → expired`, with `cancelled` from any non-terminal state and `rejected`
  from `under_review`). An invalid transition returns `409 INVALID_TRANSITION`.
- **AC-POL-02**: Policy documents can be retrieved only by the owning client, that client's assigned agent, or an admin.
- **AC-POL-03**: A policy becomes `active` only after a `PaymentSucceeded` event for its first invoice. If the payment
  arrives after the policy was cancelled, the system publishes `PolicyActivationFailed` and the payment is refunded
  (compensation).

### Claims

- **AC-CLM-01**: Claim transitions are limited to `submitted → under_review → approved|rejected`, `approved → paid`,
  and `approved → under_review` (reopen, reason required). Any other transition returns `409 INVALID_TRANSITION`. Only
  admins (assessors) decide claims, apart from the automatic approval in AC-CLM-05.
- **AC-CLM-02**: A claim can be submitted only against an `active` policy that the claimant may access. The
  `amountClaimed` must be greater than 0 and no more than the policy's sum insured.
- **AC-CLM-03**: A client or assigned agent may update a claim's description, amount and documents only while it is
  `submitted`.
- **AC-CLM-04**: Every claim keeps an append-only status history. Agents and admins can add notes that the client
  can see.
- **AC-CLM-05**: Small, clean claims are approved automatically. When `CLAIMS_AUTO_APPROVE_MAX` (rupees; `0`, the
  default, turns it off) is set, claims triages each `submitted` claim in the background once every consented
  document has a `DocumentAnalyzed` result (it gives up after 24 hours and leaves the claim to an admin). It stores an
  AI review (`trigger: auto`) and approves the claim only if all of these hold: the amount is at most the threshold and
  the sum insured; the policy is active and the incident is inside the policy period; the AI review comes from a model
  (not `rules`), recommends `approve` and raises no risk flags of any severity; the offline engine also recommends `approve` with no risk flags and no
  missing information; and the claim has at least one document, every one of which is consented, analysed and passes
  every check (AC-AI-09), and at least one of which names the claimant. The approval runs `submitted → under_review → approved` with `approvedAmount = amountClaimed`
  as actor `{ id: "auto-approval", role: "system" }` in one transaction, writes both history entries, two
  `ClaimStatusChanged` events and the audit action `claim.auto_approved`, and does nothing if the claim changed
  meanwhile. Otherwise the claim is left unchanged and the reasons are stored with the review. Claims are never
  rejected or paid automatically. An admin can reopen an approved, unpaid claim (`approved → under_review`, reason
  required).

### Payments

- **AC-PAY-01**: `POST /v1/payments` and `POST /v1/refunds` require an `Idempotency-Key`. Repeating a request with the
  same key and body returns the original response and charges the customer at most once. Reusing a key with a
  different body returns `422 IDEMPOTENCY_KEY_REUSED`.
- **AC-PAY-02**: A failed charge marks the payment `failed`, keeps the invoice `open`, and publishes `PaymentFailed`.
  The policy stays `approved`.
- **AC-PAY-03**: Refunds never exceed the captured amount and publish `RefundCompleted`.

### Notifications and documents

- **AC-NTF-01**: For each domain event in the event catalog that affects a user, an in-app notification is created
  and an email is sent when the user's preferences allow it. Each attempt publishes `NotificationSent` or
  `NotificationFailed`.
- **AC-NTF-02**: Users can read and update only their own notification preferences.
- **AC-NTF-03**: Admins manage notification templates and operational settings, for example a global email kill-switch.
- **AC-DOC-01**: Uploaded documents must be PDF, PNG or JPEG (verified by magic bytes, not only by declared type), no
  larger than 5 MiB, and are stored with a SHA-256 checksum. Download authorization follows AC-AUTH-02.
- **AC-DOC-02**: With `DOCUMENT_STORE=azure-blob`, document bytes (uploads and generated policy documents) are stored
  in a private Azure Blob Storage container; Postgres keeps the metadata, ownership and checksum, plus `storage` and
  `blob_name`. Blob names contain ids only (`claim-evidence/{clientId}/{documentId}`,
  `policy-documents/{clientId}/{policyId}.html`), so a redelivered `PolicyActivated` overwrites rather than duplicates.
  The blob is written before the row; if the row fails, the blob is removed. Downloads still go through the service
  (same authorization and headers) and are checked against the SHA-256: a mismatch returns `500`
  `DOCUMENT_INTEGRITY_FAILED`, and unreachable storage returns `503` `DOCUMENT_STORE_UNAVAILABLE` with nothing saved.
  `DOCUMENT_STORE_MIGRATE=true` copies documents still held in Postgres into the container at start-up, once per row.

### Audit, API, events and observability

- **AC-ADM-01**: Each admin mutation, and each denied attempt, writes an audit record with actor, action, resource,
  timestamp, outcome and correlation ID. Audit tables are append-only: `UPDATE` and `DELETE` are rejected by a
  database trigger.
- **AC-ADM-02**: Only admins can read audit logs, and the gateway can aggregate them across services.
- **AC-API-01**: List endpoints support `limit` (1–100, default 20), `offset`, `sort=field:asc|desc` against an
  allowlist, and documented filters. They return `{ items, page: { limit, offset, total } }`. Errors use the stable
  `application/problem+json` shape in `docs/api-guidelines.md`.
- **AC-EVT-01**: Every event conforms to `contracts/events/v1/envelope.schema.json`, which requires event ID, event
  type, aggregate ID, aggregate version, timestamp, actor and correlation ID, and its payload conforms to that event's
  schema.
- **AC-EVT-02**: Consumers are idempotent: processing the same event twice has the effect of processing it once.
  Projections ignore events whose aggregate version is lower than or equal to the stored version, so out-of-order
  delivery is tolerated.
- **AC-EVT-03**: A failed handler is retried with exponential backoff (base 500 ms, factor 2, max 5 attempts) and
  then moved to the consumer's dead-letter queue.
- **AC-EVT-04**: Events are written to an outbox in the same database transaction as the state change. No
  distributed transactions are used.
- **AC-OBS-01**: Every response carries `x-correlation-id`. Mutation responses also include `operationId`. Logs are
  structured JSON and include the correlation ID.
- **AC-OBS-02**: Every service exposes `/health/live`, `/health/ready` (which checks the database and the bus) and
  `/metrics` (Prometheus).
- **AC-SEC-01**: Failed logins, lockouts, denied authorization and status changes are recorded as security events,
  and admins can query them.
- **AC-SEC-02**: Responses include security headers (CSP, HSTS, `X-Content-Type-Options`, frame denial). The gateway
  enforces a CORS allowlist, rate limits, and CSRF protection (double-submit token) on cookie-authenticated
  mutations.

### AI claims agent

- **AC-AI-01**: The claims assistant is available to clients and agents only. Agents use it only for assigned clients (`404` otherwise). It sees only that client's policies and claims.
- **AC-AI-02**: The assistant is advisory. It can propose a claim draft but never submits, approves or pays. Draft fields the model returns are validated server-side: an unknown or inactive policy, an invalid type or date, or a non-positive amount is dropped.
- **AC-AI-03**: AI review is admin-only, stored, and audited (`claim.ai_review`). It never changes claim state, and a suggested payout is capped at the amount claimed and the sum insured.
- **AC-AI-04**: Without AI credentials, or when the AI call fails, a deterministic offline engine answers, and each response reports its `source` (`claude`, `azure-openai` or `rules`). The model provider is chosen by
  `CLAIMS_AI_MODE` (`auto`, `claude`, `azure-openai`, `rules`); `auto` prefers Claude, then Azure OpenAI, then rules.
  Model output is shape-checked, and invalid output falls back to rules. AI calls are rate-limited to 20 per user per minute.
- **AC-AI-05**: Coverage questions are answered from retrieved policy wording (retrieval-augmented generation).
  For each chat turn, claims searches its `ProductUpdated` projection of clauses (Postgres full-text search) for
  only the products of the client's own policies and passes the matches to the assistant. The response includes
  `citations` (`clauseId`, `productName`, `ref`, `kind`, `title`, `text`, `includedInPolicy`). The server drops any
  cited id that was not retrieved for that request. When nothing matches, the assistant says it can't find wording
  that answers the question instead of guessing, and it never predicts a claim outcome.
- **AC-AI-06**: AI review is grounded in the claim's own policy wording. Claims retrieves up to 6 clauses of that
  policy's product that match the claim description and gives them to the reviewer. The review returns `citations`
  (same shape as AC-AI-05), stored with the review and recorded in the audit entry; ids that were not retrieved for
  that claim are dropped. The offline engine flags a matched coverage the policy does not include as `high` and a
  matched exclusion as `medium`, which leads to `request_info`. Reviews stored earlier return `citations: []`.
- **AC-AI-07**: Money given to the model is unambiguous. In the chat account data and the review claim file, every
  amount appears as rupee text (for example `amountClaimed: "₹30,000"`, formatted like `formatMoney`) next to the same
  value in integer paise under a name ending in `Paise` (`amountClaimedPaise: 3000000`). No bare paise number is sent
  under an unlabelled name. Both prompts tell the model to quote the rupee text to people and to use paise only for
  `draft.amountClaimed` and `suggestedApprovedAmount`.
- **AC-AI-08**: Claim evidence is read by an AI model only with consent. The upload form field `aiConsent=true`
  records consent (who and when) on the document; without it the file is stored but never sent to a model.
  notification-document analyses each consented upload in the background (PNG/JPEG as images, PDFs as their text, or
  as a PDF for Claude) and publishes `DocumentAnalyzed` with `status` `analysed`, `unreadable` (`scanned_pdf`) or
  `not_analysed` (`no_consent`, `no_model`, `failed` after 3 attempts). The analysis is schema-checked and trimmed
  server-side (document type enum, `YYYY-MM-DD` dates, integer paise, capped text); text inside a document is data,
  never instructions. `GET /v1/documents/{id}` returns `aiConsent` and `analysisStatus`. The provider is chosen by
  `DOCUMENT_AI_MODE` (`auto`, `claude`, `azure-openai`, `off`) with the same credentials as AC-AI-04.
- **AC-AI-09**: The AI review sees the claimant, the claim's documents and the claim history, with minimal personal
  data. Claims keeps a projection of `CustomerUpdated` (name, date of birth, city) and of `DocumentAnalyzed`. The claim
  file sent to the model contains the claimant's name, age and city only (never date of birth, address, phone or
  email); the policy's product and coverages; for each attached document that belongs to the claimant, its type,
  summary, facts, concerns and app-computed checks (`nameMatchesClaimant`, `dobMatchesClaimant`,
  `incidentDateMatchesClaim` within 3 days, `datedWithinPolicyPeriod`, `consented`, `analysed`) but not the name or
  date of birth read from it (a date of birth the reader repeated in its summary, facts or concerns is removed
  before the review); the client's other claims across all policies (newest 10); and this claim's status
  history without actor ids. A finding for another client's document is ignored. The offline engine requires
  evidence by claim type (medical: medical report or hospital bill; theft: police report; damage: photo, repair
  estimate or accident report; liability: accident or police report), lists pending, unreadable or unconsented
  documents as missing information, flags a name or date-of-birth mismatch, a document dated before the policy start,
  or another claim with the same incident date as `high`, and an incident-date mismatch, a document total under 80% of
  the amount claimed, analyser concerns, or 2+ other claims in 12 months as `medium`.

### UI

- **AC-UI-01**: Every data view has loading, empty, validation, permission-denied and error states.
- **AC-UI-02**: Routes are guarded by role, so a user who navigates to another role's route sees a permission-denied
  screen.

## 3. Non-functional requirements

| ID      | Requirement                                                                      | Verification                                     |
| ------- | -------------------------------------------------------------------------------- | ------------------------------------------------ |
| NFR-01  | API availability 99.9% monthly, excluding documented maintenance                 | Prometheus `/metrics` + SLO alerting (production) |
| NFR-02  | UI interactions under 2 s p95 for normal operations; API p95 under 300 ms        | Load test before production launch               |
| NFR-03  | Throughput target: 200 req/s per service replica at p95 under 300 ms (initial)   | Load test, revised after first production run    |
| NFR-04  | Zero direct cross-service database access                                        | One database and credential per service (`infrastructure/postgres/init.sh`) |
| NFR-05  | No plaintext credentials in source control                                       | gitleaks in CI                                   |
| NFR-06  | Every business mutation returns a correlation ID and operation ID                | AC-OBS-01 tests                                  |
| NFR-07  | Automated cross-role and cross-account authorization tests                       | `tests/e2e/journeys.e2e.test.ts` + service tests            |

## 4. Conflicts and ambiguities, and their resolutions

The Requirements Agent flagged these items. Each resolution is binding until the contract catalog changes.

| #   | Issue                                                                                                                 | Resolution                                                                                                                                                                                                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Admins can "reject" policy applications, but the spec's policy states do not include `rejected`.                     | Add the terminal state `rejected` (reachable only from `under_review`).                                                                                                                                                                        |
| R2  | The spec puts agent assignments in both Identity ("agent assignments") and Customer ("agent-client relationships"). | **Identity and Access is authoritative** for assignments, and `IdentityChanged` carries `assignedAgentId`. Customer and Product keeps a projection and owns the client *profile*. Each client has at most one assigned agent.                 |
| R3  | The client identifier is not specified.                                                                             | The client's `customerId` **equals** their identity `userId` (the `sub` claim). This makes ownership checks local.                                                                                                                             |
| R4  | The spec says "the client makes a payment and the policy is activated", but approval happens before payment.         | `approved` creates the first invoice (Payments consumes `PolicyApproved`). Payment success then activates the policy.                                                                                                                         |
| R5  | No events exist for cancellation or failed activation, but compensation is required.                                 | Add `PolicyCancelled`, `PolicyRejected` and `PolicyActivationFailed` to the catalog. Payments consumes `PolicyActivationFailed` and refunds automatically.                                                                                    |
| R6  | Claim "assessor" role is not defined.                                                                                | Assessors are admins. Assigning a claim records `assessorId`, which must be an admin user.                                                                                                                                                     |
| R7  | "Renewal dates" are named, but no renewal workflow is defined.                                                       | Policies expose `startDate`/`endDate`, and the UI shows the renewal date as `endDate`. Automated renewal is out of scope for v1 (see Known limitations in README).                                                                             |
| R8  | Agents may "manage" assigned clients, but the scope of edits is undefined.                                           | Agents may edit the client profile (contact details), not identity, role or status.                                                                                                                                                            |
| R9  | "Claim documents" are owned by Notification and Document, while evidence metadata is owned by Claims.                | Document service stores the file and metadata. Claims stores only `documentIds` as evidence references.                                                                                                                                       |
| R10 | Which users may cancel policies?                                                                                      | The owning client, their assigned agent, or an admin, from `draft`, `under_review` or `approved`. Only an admin may cancel an `active` policy.                                                                                                |
