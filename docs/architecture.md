# Architecture

## System context

```mermaid
flowchart LR
  browser[React SPA] -->|HTTPS, session cookie + CSRF| gw[Gateway / BFF]
  gw -->|/oidc/* proxy| ida
  gw -->|Bearer JWT| ida[identity-access]
  gw --> cp[customer-product]
  gw --> qp[quote-policy]
  gw --> cl[claims]
  gw --> pb[payments-billing]
  gw --> nd[notification-document]
  ida & cp & qp & cl & pb & nd -->|outbox relay| mq[(RabbitMQ<br/>insurance.events)]
  mq -->|q.service queues| cp & qp & cl & pb & nd
  ida --- db1[(identity db)]
  cp --- db2[(customer db)]
  qp --- db3[(policy db)]
  cl --- db4[(claims db)]
  pb --- db5[(payments db)]
  nd --- db6[(notification db)]
  pb -.-> payprov[Payment provider<br/>mock locally]
  nd -.-> mail[Email provider<br/>mock locally]
  nd -->|document bytes| blob[(Azure Blob Storage<br/>private container<br/>Azurite locally)]
  cl -.->|chat, review, auto-triage<br/>CLAIMS_AI_MODE| ai[AI model<br/>Azure OpenAI or Claude<br/>rules engine fallback]
  nd -.->|reads consented evidence<br/>DOCUMENT_AI_MODE| ai
```

- **Exactly six microservices**: `identity-access`, `customer-product`, `quote-policy`, `claims`,
  `payments-billing` and `notification-document`. The gateway and the broker are infrastructure and do not count.
- **One database per service**, each with its own credentials. In docker-compose the six databases are on one
  Postgres container but are separate databases with separate roles. In production each is its own managed
  instance. No service holds another service's credentials.
- **Shared kernel**: `libs/platform` is a versioned library, not a runtime dependency on another service. It
  provides the HTTP bootstrap, auth verification, errors, pagination, the outbox and inbox, the event bus adapters,
  audit, logging and metrics.
- **No circular synchronous dependencies**: services never call each other synchronously. The only synchronous
  fan-out is in the gateway (for example, aggregated audit logs for admins). Services learn about each other only
  through events and local projections.
- **Document bytes in Azure Blob Storage** (`DOCUMENT_STORE=azure-blob`): notification-document stores uploads and
  policy documents in a private container (Azurite locally) and keeps their metadata and checksum in its database.
  Downloads stream through the service so authorization stays in one place. In Azure, the service authenticates with
  a managed identity (`AZURE_STORAGE_ACCOUNT_URL`) holding *Storage Blob Data Contributor* on that container only.
- **AI model for the claims agent** (`CLAIMS_AI_MODE=auto|claude|azure-openai|rules`): the claims service calls
  Azure OpenAI (chat completions, e.g. `gpt-5-nano`, via `AZURE_OPENAI_ENDPOINT` + `AZURE_OPENAI_API_KEY` +
  `AZURE_OPENAI_DEPLOYMENT`) or Claude (`ANTHROPIC_API_KEY`); `auto` prefers Claude, then Azure OpenAI. The model is
  advisory only: it has no tools, its output is re-validated in claims, and any failure falls back to the
  deterministic rules engine. It is an external API, not a seventh service.
- **Reading claim evidence** (`DOCUMENT_AI_MODE`, AC-AI-08): a background worker in notification-document sends each
  upload the client consented to (PNG/JPEG as images, PDFs as extracted text or a native PDF block for Claude) to the
  same model and publishes the validated result as `DocumentAnalyzed`. Claims keeps those results and a minimal
  profile (name, date of birth, city from `CustomerUpdated`), compares names and dates itself, and sends the model only
  name, age, city and yes/no checks (AC-AI-09).
- **Automatic approval** (`CLAIMS_AUTO_APPROVE_MAX`, AC-CLM-05): a background worker in claims approves a claim on its
  own only when it is under the limit, the model and the deterministic rules both recommend approval, and every
  document is read and verified. Payment always needs an admin, and an admin can reopen an approved claim.

## Identity and session flow (OIDC authorization code + PKCE, BFF pattern)

```mermaid
sequenceDiagram
  participant B as Browser
  participant G as Gateway (BFF)
  participant I as identity-access (OIDC provider)
  B->>G: GET /auth/login
  G->>B: 302 /oidc/oauth/authorize?code_challenge=S256…&state (state+verifier in encrypted cookie)
  B->>I: GET /oidc/oauth/authorize (via gateway proxy) → login form
  B->>I: POST credentials (+form CSRF token)
  I->>B: 302 /auth/callback?code&state
  B->>G: GET /auth/callback
  G->>I: POST /oauth/token (code + code_verifier, client secret)
  I->>G: access token (RS256, 10 min) + rotating refresh token
  G->>B: Set-Cookie __Host-session (AES-256-GCM encrypted, HttpOnly, Secure, SameSite=Lax) + csrf cookie
  B->>G: /api/** with cookie + x-csrf-token
  G->>G: refresh access token when near expiry
```

The browser never sees an access or refresh token. Services verify the JWT signature with the JWKS from
`identity-access`. They also check the issuer, the audience, the expiry and the local `principals` projection, which
blocks inactive accounts.

## Service API surface (v1)

| Gateway prefix          | Service               | Key endpoints |
| ----------------------- | --------------------- | ------------- |
| `/oidc/*` (public)      | identity-access       | `/.well-known/openid-configuration`, `/.well-known/jwks.json`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke` |
| `/api/identity`         | identity-access       | `POST /v1/registrations` (public), `GET /v1/me`, `GET,POST /v1/users`, `GET /v1/users/{id}`, `PATCH /v1/users/{id}/status`, `PATCH /v1/users/{id}/role`, `PUT /v1/clients/{clientId}/agent`, `GET /v1/agents/{agentId}/clients`, `GET /v1/security-events`, `GET /v1/audit-logs` |
| `/api/customers`        | customer-product      | `GET /v1/customers`, `GET,PUT /v1/customers/{id}`, `GET,POST /v1/products`, `GET,PUT /v1/products/{id}`, `PATCH /v1/products/{id}/status`, `GET /v1/audit-logs` |
| `/api/policies`         | quote-policy          | `GET,POST /v1/quotes`, `GET /v1/quotes/{id}`, `POST /v1/quotes/{id}/convert`, `GET /v1/policies`, `GET /v1/policies/{id}`, `POST /v1/policies/{id}/submit`, `…/approve`, `…/reject`, `…/cancel`, `GET,PUT /v1/underwriting-rules`, `GET /v1/audit-logs` |
| `/api/claims`           | claims                | `GET,POST /v1/claims`, `GET,PATCH /v1/claims/{id}`, `POST /v1/claims/{id}/notes`, `POST /v1/claims/{id}/assign`, `POST /v1/claims/{id}/transitions`, `POST /v1/claims/assistant` (AI chat), `GET,POST /v1/claims/{id}/ai-review` (AI triage), `GET /v1/audit-logs` |
| `/api/payments`         | payments-billing      | `GET /v1/invoices`, `GET /v1/invoices/{id}`, `GET,POST /v1/payments`, `GET /v1/payments/{id}`, `GET,POST /v1/refunds`, `GET /v1/audit-logs` |
| `/api/notifications`    | notification-document | `GET /v1/notifications`, `POST /v1/notifications/{id}/read`, `GET,PUT /v1/notification-preferences`, `GET /v1/templates`, `PUT /v1/templates/{key}`, `GET,PUT /v1/settings`, `GET /v1/deliveries`, `GET,POST /v1/documents`, `GET /v1/documents/{id}`, `GET /v1/documents/{id}/content`, `GET /v1/audit-logs` |
| `/api/admin/audit-logs` | gateway aggregation   | Fan-out to every service's `/v1/audit-logs`, merged and sorted by time |
| `/auth/*`               | gateway               | `login`, `callback`, `session`, `logout` |

Each service serves its generated OpenAPI document at `GET /openapi.json` (internal; not routed by the gateway).

## Key end-to-end flows

```mermaid
sequenceDiagram
  participant C as Client
  participant QP as quote-policy
  participant PB as payments-billing
  participant ND as notification-document
  participant CL as claims
  C->>QP: POST /v1/quotes (premium calculated from ProductUpdated projection)
  C->>QP: POST /v1/quotes/{id}/convert → policy draft
  C->>QP: POST /v1/policies/{id}/submit → under_review (+underwriting recommendation)
  Note over QP: Admin POST /approve → PolicyApproved
  QP-->>PB: PolicyApproved → invoice (open)
  C->>PB: POST /v1/payments (Idempotency-Key)
  PB-->>QP: PaymentSucceeded → policy active → PolicyActivated
  QP-->>ND: PolicyActivated → policy document + notification
  QP-->>CL: PolicyActivated → claimable policy projection
  C->>CL: POST /v1/claims → ClaimSubmitted → ND notifies
```

## Deployment topology (production target)

This repo ships Dockerfiles and docker-compose. The production rollout below is the target design; its
manifests are not part of this repo.

- Each service has its own image and deployment, so it scales and deploys independently, with canary or
  blue-green releases gated on error rate and latency.
- Replicas are spread across at least three availability zones with topology spread constraints. Managed Postgres
  runs Multi-AZ with point-in-time recovery, and RabbitMQ runs as a 3-node quorum-queue cluster.
- Secrets come from an external secret store (External Secrets Operator → AWS Secrets Manager / Vault) and are
  never baked into images.

## Technology choices (ADR summary)

| Decision | Choice | Rationale |
| -------- | ------ | --------- |
| ADR-001 Language | TypeScript on Node 24 (native type stripping) | One language across frontend and backend, and no build step for services |
| ADR-002 HTTP | Fastify 5 + JSON Schema | Schema-first validation, with OpenAPI generated from the same schemas |
| ADR-003 Database | PostgreSQL 17 per service; PGlite (WASM Postgres) for tests | Real Postgres SQL in tests without Docker |
| ADR-004 Messaging | RabbitMQ topic exchange + outbox/inbox | Retries, DLQs and per-consumer queues |
| ADR-005 Identity | identity-access acts as the OIDC provider (RS256, JWKS, PKCE, rotating refresh tokens) | A self-contained service and one of the six |
| ADR-006 Session | BFF with an encrypted cookie session (stateless, so it scales horizontally) | Tokens never reach the browser |
| ADR-007 Frontend | React 19 + Vite + a small in-repo design system | |
| ADR-008 Document storage | Azure Blob Storage (Azurite locally), metadata + SHA-256 in Postgres | Keeps large bytes out of the database; downloads still go through the service for authorization |
| ADR-009 Claims AI | Azure OpenAI or Claude behind `ResilientClaimsAI`, rules-engine fallback | Provider chosen by configuration; advisory output re-validated server-side; works offline |
| ADR-010 Evidence analysis and automatic approval | notification-document reads consented files (`DocumentAnalyzed`); claims projects the results and auto-approves only small claims that both the model and the deterministic rules pass | Bytes stay in the service that owns them; no service-to-service HTTP; minimal personal data to the model; a kill switch (`CLAIMS_AUTO_APPROVE_MAX=0`) and human reopen and payment |
