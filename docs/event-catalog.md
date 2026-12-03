# Event Catalog (v1)

The machine-readable source of truth is `contracts/events/v1/index.json` (producers and consumers), together with
one JSON Schema per payload in `contracts/events/v1/<EventType>.schema.json`. Contract tests fail when:

- a producer emits an event whose envelope or payload does not validate,
- a service subscribes to an event type that the catalog does not list it as consuming, or
- a catalog-declared consumer has no handler for that event (consumer drift).

## Envelope

| Field              | Type      | Notes                                                                                   |
| ------------------ | --------- | --------------------------------------------------------------------------------------- |
| `eventId`          | uuid      | Unique. Consumers deduplicate on `(consumer, eventId)`.                                 |
| `eventType`        | string    | PascalCase, for example `PolicyApproved`. This is also the broker routing key.          |
| `schemaVersion`    | int       | Payload schema major version (currently `1`).                                           |
| `aggregateType`    | enum      | `User`, `Customer`, `Product`, `Quote`, `Policy`, `Claim`, `Invoice`, `Payment`, `Refund`, `Notification`, `Document` |
| `aggregateId`      | uuid      | ID of the aggregate that changed.                                                       |
| `aggregateVersion` | int ≥ 1   | Monotonic per aggregate. It is used to discard stale or out-of-order updates.           |
| `occurredAt`       | date-time | UTC.                                                                                    |
| `producer`         | enum      | Name of the producing service.                                                          |
| `actor`            | object    | `{ id, role }`, where `role` is `client`, `agent`, `admin` or `system`.                 |
| `correlationId`    | string    | Propagated from the originating request.                                                |
| `causationId`      | string?   | The `operationId` or `eventId` that caused this event.                                  |
| `payload`          | object    | Validated against `<eventType>.schema.json`.                                            |

## Events

| Event                    | Producer              | Aggregate    | Consumers                                                                       | Purpose |
| ------------------------ | --------------------- | ------------ | ------------------------------------------------------------------------------- | ------- |
| `IdentityChanged`        | identity-access       | User         | customer-product, quote-policy, claims, payments-billing, notification-document | Full user snapshot (role, status, assignedAgentId), used for ownership projections and inactive-account blocking |
| `CustomerUpdated`        | customer-product      | Customer     | notification-document, claims                                                   | Name and contact details for messaging. Optional `dateOfBirth` and `city`: claims keeps name, date of birth and city only, to check claim documents (AC-AI-09) |
| `ProductUpdated`         | customer-product      | Product      | quote-policy, claims                                                            | Full product snapshot, including pricing and policy wording (`clauses`, optional) at `version`. Claims indexes the wording for the assistant |
| `QuoteCreated`           | quote-policy          | Quote        | notification-document                                                           | Tell the client that a quote is ready |
| `QuoteConverted`         | quote-policy          | Quote        | notification-document                                                           | A policy draft was created from the quote |
| `PolicySubmitted`        | quote-policy          | Policy       | notification-document                                                           | The policy entered underwriting review |
| `PolicyApproved`         | quote-policy          | Policy       | payments-billing, notification-document                                         | Payments issues the first invoice |
| `PolicyRejected`         | quote-policy          | Policy       | notification-document                                                           | Underwriting declined the application |
| `PolicyActivated`        | quote-policy          | Policy       | claims, notification-document                                                   | Claims can now be filed, and the policy document is generated |
| `PolicyCancelled`        | quote-policy          | Policy       | claims, payments-billing, notification-document                                 | Payments voids open invoices, and claims blocks new claims |
| `PolicyExpired`          | quote-policy          | Policy       | claims, notification-document                                                   | The policy period ended |
| `PolicyActivationFailed` | quote-policy          | Policy       | payments-billing, notification-document                                         | **Compensation**: payment captured for a non-activatable policy, so payments refunds it |
| `ClaimSubmitted`         | claims                | Claim        | notification-document                                                           | |
| `ClaimStatusChanged`     | claims                | Claim        | notification-document                                                           | |
| `ClaimPaid`              | claims                | Claim        | notification-document                                                           | |
| `PaymentSucceeded`       | payments-billing      | Payment      | quote-policy, notification-document                                             | Activates the policy |
| `PaymentFailed`          | payments-billing      | Payment      | notification-document                                                           | |
| `RefundCompleted`        | payments-billing      | Refund       | notification-document                                                           | |
| `DocumentAnalyzed`       | notification-document | Document     | claims                                                                          | AC-AI-08: the outcome of reading one uploaded file: `analysed` (structured `analysis`: type, summary, facts, concerns, person name and date of birth, dates, total in paise), `unreadable`, or `not_analysed` (`no_consent`, `no_model`, `failed`). Claims stores it and re-runs automatic triage for claims that attach the file. `aggregateVersion` is the attempt count |
| `NotificationSent`       | notification-document | Notification | none (observability)                                                            | |
| `NotificationFailed`     | notification-document | Notification | none (observability and alerting)                                               | |

## Delivery semantics

- **Transport**: a RabbitMQ topic exchange `insurance.events`, with the routing key equal to `eventType`. Each consumer
  service owns a durable queue `q.<service>` bound to the event types it consumes. The in-memory bus used in tests
  has identical semantics.
- **Producer side (transactional outbox)**: the service writes the state change and an `outbox` row in one database
  transaction. A relay publishes unpublished rows in insertion order (an outbox `seq` sequence) with publisher confirms, then sets
  `published_at`. Delivery is therefore *at least once*.
- **Consumer side (idempotent inbox)**: in one transaction, the handler inserts `(consumer, eventId)` into
  `processed_events`. If the row already exists, the event is acknowledged and skipped. Projections also compare
  `aggregateVersion` and ignore stale versions.
- **Retries**: a handler failure is retried with exponential backoff `500 ms × 2^(attempt-1)`, up to 5 attempts, by
  republishing through `q.<service>.retry`, which has a per-message TTL and dead-letters back to `q.<service>`.
- **Dead letters**: after the last attempt, the message goes to `q.<service>.dlq` with headers
  `x-death-reason` and `x-attempts`. Monitor DLQ depth in the RabbitMQ management UI or with alerts; `docs/runbook.md` explains how to replay dead letters.
- **Ordering**: no global ordering is guaranteed. Consumers rely on `aggregateVersion` and on state-machine guards
  (for example, a `PaymentSucceeded` for a cancelled policy triggers compensation rather than activation).

## Versioning rules

- Adding optional payload fields is non-breaking. Removing, renaming or narrowing a field requires `schemaVersion` 2,
  a new `contracts/events/v2/` schema, and dual publishing until all consumers migrate.
- Every change to `contracts/` requires review from the owners of both the producing and the consuming services.
