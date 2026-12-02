# API Guidelines

These rules apply to every HTTP API in the platform. The shared kernel `libs/platform` implements them, so services
follow the conventions by construction rather than by copying code.

## Versioning

- The URI carries the major version: `/v1/...`. Breaking changes require `/v2` and a deprecation window of at least
  one release, during which both versions run.
- Additive changes, such as new optional fields or new endpoints, are allowed within a major version. Clients must
  ignore unknown fields.
- Each service generates its OpenAPI document from its route schemas and serves it at `GET /openapi.json`.

## Resources and methods

| Purpose              | Method & path                                   | Success |
| -------------------- | ----------------------------------------------- | ------- |
| List                 | `GET /v1/<resources>`                           | 200     |
| Read                 | `GET /v1/<resources>/{id}`                      | 200     |
| Create               | `POST /v1/<resources>`                          | 201     |
| Replace / update     | `PUT` / `PATCH /v1/<resources>/{id}`            | 200     |
| State transition     | `POST /v1/<resources>/{id}/<verb>` or `/transitions` | 200 |

Paths use plural kebab-case nouns, and JSON bodies use camelCase.

## Pagination, filtering and sorting

```http
GET /v1/policies?limit=20&offset=40&sort=createdAt:desc&status=active&clientId=...
```

- `limit`: 1–100, default 20. `offset`: at least 0, default 0.
- `sort`: `<field>:<asc|desc>`. Fields are validated against a per-endpoint allowlist, and an invalid field returns
  `400 VALIDATION_FAILED`. A unique tiebreaker (`id`) is always appended so pages are stable.
- Filters are explicit query parameters documented in OpenAPI, and unknown parameters are rejected.
- Response:

```json
{ "items": [ ... ], "page": { "limit": 20, "offset": 40, "total": 132 } }
```

## Errors

All errors use `application/problem+json`:

```json
{
  "type": "https://errors.insurance.local/INVALID_TRANSITION",
  "title": "Invalid state transition",
  "status": 409,
  "code": "INVALID_TRANSITION",
  "detail": "Policy cannot move from 'draft' to 'active'",
  "correlationId": "5a0c...",
  "errors": [{ "path": "/sumInsured", "message": "must be >= 1000000" }]
}
```

Error codes are stable, and clients branch on `code`, never on `title` or `detail`:

| Code                       | Status | Meaning                                                            |
| -------------------------- | ------ | ------------------------------------------------------------------ |
| `VALIDATION_FAILED`        | 400/422 | Malformed input (400) or a domain validation failure (422)        |
| `UNAUTHENTICATED`          | 401    | Missing, invalid or expired token                                  |
| `ACCOUNT_INACTIVE`         | 401    | The account is suspended or deactivated                            |
| `FORBIDDEN`                | 403    | The role is not allowed to perform the operation                   |
| `NOT_FOUND`                | 404    | The resource does not exist, **or the caller may not see it**      |
| `CONFLICT`                 | 409    | Uniqueness conflict, for example a duplicate email                 |
| `INVALID_STATE` / `INVALID_TRANSITION` | 409 | A state machine rule was violated                      |
| `QUOTE_EXPIRED`            | 409    | The quote is past its `expiresAt`                                  |
| `INVOICE_NOT_OPEN`         | 409    | The invoice has already been paid or voided                        |
| `IDEMPOTENCY_KEY_REUSED`   | 422    | The same key was sent with a different request body                |
| `IDEMPOTENCY_KEY_REQUIRED` | 400    | The header is missing on an endpoint that requires it              |
| `PAYLOAD_TOO_LARGE`        | 413    | The upload exceeds the size limit                                  |
| `UNSUPPORTED_MEDIA_TYPE`   | 415    | The upload type is not allowed                                     |
| `RATE_LIMITED`             | 429    | Too many requests                                                  |
| `DOCUMENT_STORE_UNAVAILABLE` | 503  | Blob storage could not be reached (or is not configured); retry later |
| `DOCUMENT_INTEGRITY_FAILED` | 500   | The stored bytes no longer match the checksum taken at upload      |
| `INTERNAL`                 | 500    | Unexpected error. No internals are leaked.                         |

## Idempotency

- Endpoints that move money (`POST /v1/payments`, `POST /v1/refunds`) **require** the `Idempotency-Key` header
  (8–128 characters).
- The server stores `(key, actorId) → (requestHash, status, responseBody)`:
  - The same key and body return the stored response with header `Idempotent-Replayed: true`.
  - The same key with a different body returns `422 IDEMPOTENCY_KEY_REUSED`.
  - The same key while the first request is still in flight returns `409 CONFLICT`. The client retries.
- Keys are kept for 24 hours.

## Correlation and operation IDs

- Clients may send `x-correlation-id` (a UUID). Otherwise the gateway generates one. The ID is propagated to every
  downstream call and event (`correlationId`), and returned on every response.
- The gateway propagates W3C `traceparent`.
- Every successful mutation response body includes `operationId` (a UUID). The ID is recorded in the audit log and
  is the `causationId` of the events emitted by that operation.

## Security

- Every `/v1` endpoint requires `Authorization: Bearer <access token>` except those explicitly marked public.
  Services verify tokens themselves, using JWKS from identity-access, even behind the gateway.
- Request bodies are validated with JSON Schema, with `additionalProperties: false` and strings that have
  `maxLength`.
- Responses never include password hashes, secrets or tokens, and never include internal stack traces.
