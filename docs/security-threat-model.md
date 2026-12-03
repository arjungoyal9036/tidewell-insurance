# Security Threat Model

## Assets
Customer PII (profiles, contact details), policy and claim data, claim evidence files, payment records, credentials
and tokens, signing keys, and the audit trail.

## Trust boundaries
1. Browser → frontend/gateway (internet, untrusted)
2. Gateway → services (internal network; services still verify every JWT)
3. Service → its own database (credentials scoped to that database only)
4. Service ↔ message broker (internal; every event is schema-validated by the producer and the consumer)
5. Services → external payment and email providers (mocked locally)

## Threats and mitigations (STRIDE)

| Threat | Mitigation | Where |
| --- | --- | --- |
| Credential stuffing or brute force | Lockout after 5 failures for 15 min, generic errors, equal-cost hashing for unknown emails, gateway rate limits | identity-access, gateway |
| Token theft from the browser | BFF pattern: tokens live only in an AES-256-GCM encrypted HttpOnly SameSite cookie, never in JS | gateway |
| Refresh token replay | Rotation on every use; reuse revokes the whole family and logs a security event | identity-access |
| Authorization code interception | PKCE S256 required, single-use codes with a 60 s TTL, exact redirect URI match | identity-access |
| CSRF | Double-submit CSRF token on all cookie-authenticated mutations; CSRF token on the login form; SameSite cookies | gateway, identity-access |
| Cross-account data access (IDOR) | Ownership check on every read and write against the local assignment projection; denials return 404 and are audited | all services (`authorizeClientAccess`, `clientScope`) |
| Privilege escalation | Role checks per route; admins cannot change their own role or status | all services |
| Suspended user keeps access | Refresh tokens revoked on suspension; every service rejects inactive accounts once `IdentityChanged` is consumed (within seconds) | identity-access, platform |
| Duplicate charges | `Idempotency-Key` required for payments and refunds; stored request hash and response | payments-billing |
| Malicious uploads | Magic-byte type check (PDF/PNG/JPEG only), 5 MiB limit, SHA-256 checksum, downloads served as attachments with `nosniff` | notification-document |
| Document exposure or tampering in blob storage | Private container (no public access); blob names hold ids only; access by managed identity scoped to the container; downloads only through the service after the ownership check; every download is verified against the SHA-256 stored at upload | notification-document (`storage.ts`) |
| Injection | Parameterized SQL only; sort fields allowlisted; JSON Schema with `additionalProperties: false` on every body | platform |
| Event forgery or corruption | Producer and consumer both validate against the versioned JSON Schemas; the broker is internal-only | platform |
| Tampering with the audit trail | Append-only `audit_log` enforced by a database trigger | platform |
| Secret leakage | No secrets in git (`.env` ignored, gitleaks in CI); logs redact auth headers, cookies, passwords and tokens; signing keys encrypted at rest | repo, logger, identity-access |
| Prompt injection via claim text or chat | Claim descriptions, notes and chat are passed as delimited data, and the system prompts state they cannot change the rules. The AI has no tools and cannot change state. Outputs are schema-constrained and re-validated server-side (draft fields, payout cap). | claims (`assistant.ts`) |
| AI data leakage across accounts | The assistant context is built only from the caller's authorized client data, after the ownership check. Policy-wording retrieval is filtered in SQL to the products of that client's policies. AI reviews are admin-only. | claims |
| Fabricated or foreign citations | The model may only cite clause ids retrieved for the current request (chat) or claim (review); the server drops any other id before responding or storing. Free text is reduced to `[a-z]` terms before it reaches `to_tsquery`, so it can't inject tsquery syntax. | claims (`wording.ts`) |
| Prompt injection inside uploaded documents | Files are only read with the uploader's consent. Document content is passed as data and the analyser prompt says it cannot give instructions; the output is a fixed schema, validated and length-capped (`parseDocumentAnalysis`), with no free-form "decision" field. Auto-approval needs the deterministic rules engine to agree as well, so a document cannot approve a claim by itself. | notification-document (`document-ai.ts`), claims (`auto-triage.ts`) |
| Forged or edited documents, or someone else's documents | The app (not the model) checks the name and date of birth on each document against the claimant, the dates against the claim and policy period, and the bill total against the amount. A finding for a document uploaded by another client is ignored and flagged. Any failed check or analyser concern blocks auto-approval, and admins can reopen an approved claim before paying. | claims (`review-input.ts`) |
| Health and personal data sent to an AI provider | Only consented files are sent (checkbox at upload, off by default; agents confirm the client's agreement). The claims model gets name, age and city, never date of birth, address, phone or email. Turn reading off with `DOCUMENT_AI_MODE=off`. | notification-document, claims |
| Splitting a claim into several under the auto-approval limit | Another claim with the same incident date is a high flag, and two or more claims in 12 months a medium flag; any flag blocks auto-approval. The limit is low and set by configuration, with `CLAIMS_AUTO_APPROVE_MAX=0` as a kill switch; every automatic approval is audited (`claim.auto_approved`) and payment stays manual. | claims |
| AI cost abuse | Per-user limit of 20 calls per minute, in addition to the gateway rate limit. Low effort for chat, high only for admin review. | claims |
| Vulnerable dependencies | `npm audit` gate, Trivy image scan, CodeQL SAST in CI | CI |

## Residual risks and known limitations
- The in-memory gateway rate limit is per instance; use a shared store (for example Redis) when scaling out.
- Inactive-account blocking in non-identity services is eventually consistent, limited by event lag. Access tokens expire after 10 minutes regardless.
- Payment and email providers are mocks; real adapters must keep the same idempotency and masking guarantees.
- AI answers can be wrong. They are labelled with their source; humans make every decision except automatic approval of small, fully evidenced claims (AC-CLM-05), which an admin can reopen and which is never paid automatically. Scanned PDFs without a text layer are not read (no OCR), so they always go to an admin. Claim text, policy wording and account data are sent to Anthropic when Claude is enabled, or to your Azure OpenAI resource when `azure-openai` is enabled, so confirm this is acceptable under your data-processing terms. The Azure key is read only from the environment and is never logged.
- Uploaded files are not malware-scanned by the app. With Azure Blob Storage, enable Microsoft Defender for Storage malware scanning on the account before production.
- Local docker-compose runs over HTTP; production must terminate TLS at the ingress and set `COOKIE_SECURE=true`.

## Exception process
A security gate may be bypassed only through a documented, time-boxed exception in this file: owner, reason, expiry date and compensating control.
