# Insurance App

An insurance platform for **clients**, **agents** and **admins**: quotes, policies, claims, payments and
notifications. It is built from exactly **six independently deployable microservices**, a gateway (BFF) and a
React frontend.

```
frontend (React) ──► gateway (OIDC login, session cookie, CSRF, rate limit)
                        ├─► identity-access        users, roles, agent assignments, OIDC provider
                        ├─► customer-product       client profiles, products, pricing
                        ├─► quote-policy           quotes, premiums, underwriting, policy lifecycle
                        ├─► claims                 claim intake and decisions
                        ├─► payments-billing       invoices, idempotent payments, refunds
                        └─► notification-document  notifications, templates, policy docs, uploads
   each service: own Postgres database · events via outbox → RabbitMQ → idempotent inbox
```

## Quick start (no Docker)

```bash
npm install
npm run dev        # all six services + gateway + frontend → http://localhost:5173
```

The terminal prints the seed accounts and their password. Set `SEED_PASSWORD` to choose your own. The seed accounts are:

| Role | Email | Notes |
| --- | --- | --- |
| admin | admin@insurance.local | |
| agent | alex.agent@insurance.local | assigned Casey and Chris |
| agent | avery.agent@insurance.local | assigned Cameron |
| client | casey.client@insurance.local, chris.client@insurance.local, cameron.client@insurance.local | |

To try a full journey: as Casey, open **Quotes** and get a quote, then **Apply** and **Submit**. As the admin,
**Approve** the policy. As Casey, **Billing → Pay**. The policy is now active with a document, and you can file a
**Claim**. Payment tokens starting with `tok_fail` are declined.

## Website and app

Visitors who aren't signed in see the public **Tidewell** website (a fictional brand). It has:

- an instant price estimator with live prices from the real pricing engine;
- product pages for Home, Car and Life, showing what's covered and what isn't, a breakdown of what affects the price, and the policy limits;
- a step-by-step claims guide, a help centre with FAQs and a glossary, and self-registration.

Signed-in users get the app, which has:

- an overview with coverage, the next payment and open claims;
- policy cards with renewal countdowns;
- claim progress trackers;
- the claims assistant.

Choices made in the estimator are carried into the first real quote after sign-in.
Content lives in `frontend/src/content.ts`, and the public pages are in `frontend/src/public/Site.tsx`.

## AI claims agent

The claims service includes an AI agent (`services/claims/src/assistant.ts`) that uses Claude (`claude-opus-5-5`) or an Azure OpenAI model such as `gpt-oss-20b`:

- **Clients and agents**: the *Claims assistant* chat on the Claims page asks what happened, builds a claim draft
  you can drop into the form with one click, and answers "what's the status of my claim?". It also answers
  "is this covered?" from your policy wording (retrieval-augmented): the claims service keeps a full-text index of
  each product's clauses (sent by customer-product in `ProductUpdated`), retrieves the clauses for your own policies,
  and the answer cites them, e.g. *Home Standard §E2*.
- **Admins**: the *AI review* panel on each claim gives a summary, missing information, risk flags and a suggested
  next step (approve, request info, or reject) with a suggested amount. It checks the claim against the policy
  wording: it retrieves the clauses that match the claim description, flags exclusions or covers the policy doesn't
  include, and shows the clauses it relied on.

The agent is advisory: it never submits, approves or pays, and its output is validated and capped server-side.

### Choosing the model

The model can be Claude or an Azure OpenAI deployment such as `gpt-oss-20b`. Without credentials it runs a built-in
offline rule engine, and each answer is labelled *offline assistant*, *AI · Claude* or *AI · Azure OpenAI*.

Put the settings in `.env` (untracked; `npm run dev` reads the AI settings from it, and Docker passes them to claims):

```bash
# Azure OpenAI (gpt-oss-20b)
AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com
AZURE_OPENAI_API_KEY=...
AZURE_OPENAI_DEPLOYMENT=gpt-oss-20b     # your deployment name
# AZURE_OPENAI_API_VERSION=2024-10-21   # only to use the classic /deployments route instead of the v1 API

# or Claude
ANTHROPIC_API_KEY=sk-ant-...
```

`CLAIMS_AI_MODE` can be `auto` (default: Claude if its key is set, else Azure OpenAI if configured, else rules),
`claude`, `azure-openai` or `rules`. The startup output says which one is active.

## Document storage

Policy documents and claim evidence can be stored in **Azure Blob Storage** (private container; Postgres keeps the
metadata and checksum). `npm run dev` keeps them in Postgres unless you set, in `.env`:

```bash
DOCUMENT_STORE=azure-blob
AZURE_STORAGE_CONNECTION_STRING=...        # portal: Storage account → Access keys
# or AZURE_STORAGE_ACCOUNT_URL=https://<account>.blob.core.windows.net   (uses az login / managed identity)
AZURE_STORAGE_CONTAINER=documents
DOCUMENT_STORE_MIGRATE=true                 # copy documents already in Postgres into the container
```

Docker uses blob storage by default, against a local Azurite emulator (set `AZURITE_ACCOUNT_KEY` in `.env`). See
`docs/runbook.md` for production settings.

## Docker

```bash
cp .env.example .env   # fill in secrets (openssl rand -base64 32)
npm run up             # http://localhost:8080
npm run down           # stop and delete data
```

## Tests

```bash
npm test               # unit, integration, e2e and frontend (no Docker needed)
npm run verify         # typecheck + lint + tests
```

Test names carry acceptance-criteria IDs (e.g. `[AC-PAY-01]`) from `docs/requirements.md`.

## Project layout

```
services/<name>/   app.ts (routes + event handlers), server.ts, migrations/, test/, Dockerfile
gateway/           BFF: auth flow, session, proxy, admin audit aggregation
frontend/          React + Vite UI (role-based routes)
libs/platform/     shared kernel: HTTP bootstrap, auth, errors, pagination, outbox/inbox, event bus, audit
contracts/         versioned event schemas (events/v1) and shared vocabulary
tests/e2e/         full-system harness + end-to-end journeys (also powers `npm run dev`)
docs/              requirements, architecture, domain model, API guidelines, events, security, runbook
```

## Service APIs

All endpoints are reached through the gateway at `/api/<prefix>/v1/...`. Each service also serves its OpenAPI
document at `/openapi.json` on its internal port.

| Prefix | Service (port) | Main endpoints |
| --- | --- | --- |
| `identity` | identity-access (3001) | `POST /registrations`, `GET /me`, `GET,POST /users`, `PATCH /users/{id}/status`, `PUT /clients/{id}/agent`, `GET /security-events` |
| `customers` | customer-product (3002) | `GET /customers`, `GET,PUT /customers/{id}`, `GET,POST /products`, `PUT /products/{id}`, `PATCH /products/{id}/status` |
| `policies` | quote-policy (3003) | `POST,GET /quotes`, `POST /quotes/{id}/convert`, `GET /policies`, `POST /policies/{id}/submit\|approve\|reject\|cancel`, `GET,PUT /underwriting-rules` |
| `claims` | claims (3004) | `POST,GET /claims`, `PATCH /claims/{id}`, `POST /claims/{id}/notes\|assign\|transitions`, `POST /claims/assistant` (AI chat), `GET,POST /claims/{id}/ai-review` |
| `payments` | payments-billing (3005) | `GET /invoices`, `POST,GET /payments` (`Idempotency-Key` required), `POST,GET /refunds` |
| `notifications` | notification-document (3006) | `GET /notifications`, `GET,PUT /notification-preferences`, `GET,POST /documents`, `GET /documents/{id}/content`, `PUT /templates/{key}`, `PUT /settings` |

Example quote request:

```bash
curl -X POST http://localhost:5173/api/policies/v1/quotes \
  -H 'content-type: application/json' -H "x-csrf-token: $CSRF" -b cookies.txt \
  -d '{"productId":"00000000-0000-4000-9000-000000000001","coverageCodes":["BUILDINGS"],"sumInsured":500000000,"termMonths":12,"age":40,"risk":{"construction":"brick","floodZone":"no"}}'
```

All amounts are Indian Rupees in paise (₹1 = 100 paise); the example above is ₹50 lakh. Every service has `/health/live`, `/health/ready` and `/metrics`.

## Documentation

- `docs/requirements.md`: user stories and acceptance criteria
- `docs/architecture.md` and `docs/domain-model.md`: design, state machines and pricing
- `docs/api-guidelines.md` and `docs/event-catalog.md`: API and event contracts
- `docs/security-threat-model.md` and `docs/runbook.md`: security and operations
- `.claude/skills/insurance-app/SKILL.md`: how to extend the project with Claude Code

## Known limitations

- Payment and email providers are mocks (`PAYMENT_PROVIDER=mock`, `EMAIL_PROVIDER=mock`).
- There is no automatic policy renewal; the renewal date is the policy end date.
- `npm run dev` uses an in-memory event bus inside one process. Docker uses RabbitMQ.
- The Kubernetes and production manifests are not included; see `docs/architecture.md` for the target topology.
