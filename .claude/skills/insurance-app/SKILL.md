---
name: insurance-app
description: How to run, test and extend the insurance application (Client/Agent/Admin, six microservices, gateway, React frontend). Use for any requirement, contract, service, frontend, test, or security change in this repo, or when asked to run the app.
---

# Insurance App

A monorepo with **exactly six microservices** (identity-access, customer-product, quote-policy, claims,
payments-billing, notification-document), a gateway (BFF) and a React frontend. Everything is TypeScript on Node 24,
and services run `.ts` directly (use `.ts` import extensions, and no enums, namespaces or constructor parameter
properties).

## Architecture
```text
browser (React, :5173 dev / nginx :8080 docker)
   │  session cookie + x-csrf-token (no tokens in the browser)
gateway (BFF): OIDC code+PKCE login, encrypted session, CSRF, rate limit, /api/<prefix>/v1/* proxy
   ├─ identity-access       (3001) users, roles, agent assignments, OIDC provider (RS256 JWKS)   → IdentityChanged
   ├─ customer-product      (3002) client profiles, products, pricing                         → CustomerUpdated, ProductUpdated
   ├─ quote-policy          (3003) quotes, premium calc, underwriting, policy lifecycle       → Quote*/Policy* events
   ├─ claims                (3004) claims lifecycle + AI claims agent (advisory)              → ClaimSubmitted/StatusChanged/Paid
   ├─ payments-billing      (3005) invoices, idempotent payments, refunds                     → PaymentSucceeded/Failed, RefundCompleted
   └─ notification-document (3006) notifications, templates, policy docs, uploads (Azure Blob) → NotificationSent/Failed
each service: own Postgres DB (PGlite in dev/tests) · outbox → RabbitMQ (in-memory bus in dev) → idempotent inbox
```
- Services verify JWTs themselves and authorize ownership from a local `principals` projection; they never call
  each other over HTTP.
- Key flow: quote → convert → submit → admin approve (PolicyApproved → invoice) → pay (PaymentSucceeded → policy
  active → PolicyActivated → policy document + claimable) → claim → admin decision → ClaimPaid. A payment for a
  cancelled policy triggers PolicyActivationFailed → automatic refund.
- Full detail: `docs/architecture.md`, `docs/event-catalog.md`, `docs/domain-model.md`.

## Run it
| Goal | Command |
| --- | --- |
| Whole app, no Docker | `npm install`, then `SEED_PASSWORD=<pw> npm run dev` → http://localhost:5173 (gateway on :8080) |
| Docker stack | `cp .env.example .env` (fill in secrets), then `npm run up` → http://localhost:8080. `npm run down` stops it and deletes data. |
| Reset local data | Stop the app and delete `./.data`. The seed password only applies to a fresh `.data`. |

Seed accounts (`libs/platform/src/seed-data.ts`) all share `SEED_PASSWORD`. If it is unset, `npm run dev` generates a
password and prints it.
- admin: `admin@insurance.local`
- agents: `alex.agent@insurance.local` (assigned Casey and Chris) and `avery.agent@insurance.local` (assigned Cameron)
- clients: `casey.client@insurance.local`, `chris.client@insurance.local`, `cameron.client@insurance.local`

Five wrong passwords lock an account for 15 minutes. "Invalid email or password" is usually browser autofill; check
`GET /api/identity/v1/security-events` as the admin to see what was actually typed.

## Where things live
```
services/<name>/src/app.ts   build<Name>Service(): routes + event handlers (claims and payments-billing are the
                             simplest templates; identity-access is split into routes/ and domain/)
services/<name>/src/server.ts  process entry (env config via runService)
services/<name>/migrations/  NNN_*.sql, applied automatically on start
services/<name>/test/        integration tests (PGlite + MemoryBus)
gateway/src/app.ts           OIDC login, encrypted session cookie, CSRF, rate limit, /api/<prefix>/v1/* proxy
frontend/src/                api.ts (gateway client), ui.tsx (state components), pages/*.tsx (signed-in app),
                             public/Site.tsx (public website + estimator), content.ts (site copy), icons.tsx, App.tsx (routes + guards)
libs/platform/src/           shared kernel; use it instead of re-implementing
contracts/events/v1/         event JSON Schemas + index.json (producers and consumers); vocabulary.json (state machines)
tests/e2e/system.ts          whole system in one process (used by e2e tests and `npm run dev`)
docs/                        requirements (AC IDs), architecture, domain model, API guidelines, events, security, runbook
```
Gateway prefixes: `identity`, `customers`, `policies`, `claims`, `payments` and `notifications` map to the six services.

## AI claims agent
- Lives in the claims service (`services/claims/src/assistant.ts`), not a 7th service. Endpoints: `POST /v1/claims/assistant`
  (client or agent chat, returns `{reply, draft, source}`) and `GET,POST /v1/claims/{id}/ai-review` (admin triage, stored and audited).
- Providers: `ClaudeClaimsAI` (model `claude-opus-5-5`, structured JSON output, `fallbacks: "default"`) and
  `AzureOpenAIClaimsAI` (chat completions via `fetch`, e.g. `gpt-oss-20b`; strict `json_schema`, retrying once in JSON
  mode). Both share the prompts and `parseChatOutput`/`parseReviewOutput`, and are wrapped by `ResilientClaimsAI`, which
  falls back to the deterministic `RulesClaimsAI`. `CLAIMS_AI_MODE=auto|claude|azure-openai|rules`; auto prefers
  Claude (`ANTHROPIC_API_KEY`), then Azure (`AZURE_OPENAI_ENDPOINT` + `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_DEPLOYMENT`).
- Policy wording RAG (AC-AI-05): product `clauses` (customer-product, AC-PRD-02) flow via `ProductUpdated` into
  claims' `product_clauses` (full-text indexed). `services/claims/src/wording.ts` retrieves only for the client's own
  products, and the route drops any citation that was not retrieved. The admin AI review (AC-AI-06) does the same for
  the claim's own policy, using the claim description as the query, and stores the cited clauses with the review.
- The AI is advisory: it has no tools and never changes state. Always re-validate model output server-side, and keep
  user text as delimited data in prompts. Tests inject a `ClaimsAI` (rules, or a hostile fake); never call the real API in tests.
- Frontend: `frontend/src/pages/claims-ai.tsx` (`ClaimsAssistant` on the Claims page, `AIReviewPanel` on the claim detail page for admins).
- Evidence reading (AC-AI-08): notification-document `document-ai.ts` + `analysis-worker.ts` read only consented
  uploads (`aiConsent` multipart field, sent before the file) and publish `DocumentAnalyzed`. Shared model transport:
  `@insurance/platform/ai` (`JsonModelClient`). `DOCUMENT_AI_MODE=auto|claude|azure-openai|off`.
- Review inputs (AC-AI-09): claims `review-input.ts` builds the claimant (name, age, city only: never DOB, address,
  phone, email), document checks, history; `assessEvidence` in `assistant.ts` turns them into rules flags.
- Auto-approval (AC-CLM-05): claims `auto-triage.ts` worker, `CLAIMS_AUTO_APPROVE_MAX` (rupees, 0 = off), actor
  `auto-approval`/`system`; admins can reopen `approved → under_review`. Background jobs use `rt.addWorker`, and e2e
  `sys.settle()` runs them.

## Documents (Azure Blob Storage)
- `services/notification-document/src/storage.ts`: `DocumentStore` (`DbDocumentStore` | `BlobDocumentStore` over a
  `BlobContainer`: `AzureBlobContainer` in `storage-azure.ts`, `InMemoryBlobContainer` in tests). Rows carry `storage`
  and `blob_name`; read bytes with `readDocument()` (checks the SHA-256). Write the blob before the row and remove it if
  the row fails. Blob names are ids only (`blobNames`). Tests never call real Azure.
- `DOCUMENT_STORE=db|azure-blob`, `AZURE_STORAGE_ACCOUNT_URL` (managed identity, wins) or `AZURE_STORAGE_CONNECTION_STRING`,
  `AZURE_STORAGE_CONTAINER`, `DOCUMENT_STORE_MIGRATE=true` to move Postgres-held bytes. Docker runs Azurite.

## Order of work
1. **Requirement**: add or adjust the user story and an AC in `docs/requirements.md` with a testable outcome (status,
   error `code`, state or event). Flag unclear ownership or authorization instead of guessing.
2. **Contract**: update the docs and `contracts/` before writing code. New events need a schema file and an
   `index.json` entry. Breaking event changes need a `v2` schema.
3. **Code**: one service at a time, against its contract. A new frontend page goes in `pages/`, with a route plus a
   role `Guard` in `App.tsx` and a `NAV` entry.
4. **Tests**: put AC IDs in test names, e.g. `it("[AC-PAY-01] …")`. Add an e2e step in
   `tests/e2e/journeys.e2e.test.ts` for any new cross-service journey.
5. **Security check**: run the checklist below.

Stop at the first unresolved contract or security ambiguity and ask.

## Hard rules
- Six services only. One database per service. No service-to-service HTTP calls. Services learn about each other
  through events and local projections. Only the gateway fans out, and only for reads.
- Every mutation is **one `db.tx`**: state change + `enqueueEvent` (outbox) + `writeAudit` (for admin actions). The
  response includes `operationId`.
- Inside a `db.tx` callback or an event handler (`rt.on(type, (e, q) => …)`), use the `q` you were given. **Never
  call `db.query` or `db.tx` there.** PGlite has a single connection, so it deadlocks.
- Authorization: `requireRole(req, …)` checks the role. `authorizeClientAccess`, `canAccessClient` and `clientScope`
  check ownership: a client sees their own data, an agent only assigned clients, an admin everything.
  Cross-account access returns **404** (`ownershipDenied`).
- Consumers are idempotent (the inbox dedupes) and order-tolerant (compare `aggregateVersion` or use state guards).
  Every service that stores client data handles `IdentityChanged` with `applyIdentityChanged`.
- Routes have JSON schemas (`additionalProperties: false`). Lists use `listQuerySchema` + `parseList` + `Where` +
  `pageQuery`. Errors are problem+json with stable `code` values.
- Money is Indian Rupees only: integer paise (₹1 = 100 paise), `currency` always `INR` (enforced by event schemas and the
  products table). Format with `formatMoney` (backend) or `money()` (frontend), which use Indian digit grouping. Payments and refunds require an `Idempotency-Key` (`withIdempotency`).
- Frontend: there are no tokens in the browser. Use `api()` and `upload()` from `api.ts` (cookie session plus the
  `x-csrf-token` header). Wrap every data view in `DataView` (loading, empty, error, permission-denied) and show
  form errors with `FormError`.
- Never commit secrets. Secrets and seed passwords come from environment variables or the untracked `.env`.

## Testing
- `npm test` runs everything (unit, integration, e2e, frontend; no Docker needed). `npm run verify` adds
  typecheck and lint.
- `npx vitest run services/<name>`: build one runtime per test file in `beforeAll` with `testInfra()`,
  `createTestKeys()` and `identityChanged()` from `@insurance/platform/testing`.
- Drive events with `rt.bus.publish(...)` + `bus.drain()`, flush outgoing events with `rt.relay.flush()`, then check
  them with `validateEvent`. In e2e tests, use `sys.settle()`.
- Each feature tests the happy path, a wrong role (403), a cross-account attempt (404), validation, and the emitted
  event.

## Security checklist (never weaken a control to make a test pass)
- Auth: OIDC code + PKCE, short-lived RS256 tokens, refresh rotation, lockout, inactive accounts blocked.
- Authz: role and ownership checks on every route, and denials audited.
- Input and uploads: schema-validated. Uploads are checked by magic bytes, limited to 5 MiB, and checksummed.
- Events: validated by the producer and the consumer. Audit log is append-only.
- No secrets in code or logs. Dependency and secret scanning must pass in CI.
