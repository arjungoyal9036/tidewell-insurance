# Runbook

## Start and stop
| Goal | Command |
| --- | --- |
| Local, no Docker (embedded Postgres in `./.data`, in-memory bus) | `npm install && npm run dev` → http://localhost:5173 |
| Full stack in Docker | `cp .env.example .env` (fill in secrets), then `npm run up` → http://localhost:8080 |
| Stop Docker and delete its data | `npm run down` |
| Reset local dev data | Delete `./.data` |
| All tests | `npm test` |

## Configuration
Everything comes from environment variables; see `.env.example` and `docker-compose.yml`. Each service needs
`DATABASE_URL`, `AMQP_URL` (production), `JWT_ISSUER` and `JWKS_URL`. Identity also needs `KEY_ENCRYPTION_KEY`
and `OIDC_CLIENT_SECRET`, and the gateway needs `SESSION_KEY` and `OIDC_CLIENT_SECRET`.

### Document storage (Azure Blob Storage)
- `DOCUMENT_STORE=db` keeps bytes in Postgres (the `npm run dev` default). `DOCUMENT_STORE=azure-blob` uses the
  container `AZURE_STORAGE_CONTAINER` (default `documents`); Docker defaults to this, against the Azurite container.
- Authentication: `AZURE_STORAGE_ACCOUNT_URL` (for example `https://<account>.blob.core.windows.net`) uses
  `DefaultAzureCredential`: a managed identity in Azure, or `az login` locally. Grant *Storage Blob Data Contributor*
  on the container. Otherwise `AZURE_STORAGE_CONNECTION_STRING` (Access keys in the portal, or Azurite) is used.
- Moving existing documents: start once with `DOCUMENT_STORE_MIGRATE=true`. Rows still stored in Postgres are copied to
  the container in batches and their `content` is cleared; it is safe to re-run, and a row whose checksum fails stays
  in Postgres (logged). Check progress with `SELECT storage, count(*) FROM documents GROUP BY storage`.
- Recommended on the storage account: blob soft delete and versioning, Microsoft Defender for Storage (malware
  scanning on upload), a private endpoint, and no public access.

## Health and observability
- Each service exposes `GET /health/live`, `GET /health/ready` (database and broker) and `GET /metrics` (Prometheus).
- Gateway `GET /health/ready` aggregates all six services.
- Logs are JSON. Follow one request across services by its `correlationId`, which is also returned as the
  `x-correlation-id` header.
- Key metrics: `http_request_duration_seconds` (latency and error rate), `outbox_pending_events` (publishing lag), and
  `events_consumed_total{outcome="error"}` (consumer failures).

## Troubleshooting
| Symptom | Check |
| --- | --- |
| Sign-in loops back to the login page | `OIDC_CLIENT_SECRET` must match in identity-access and the gateway; `OIDC_REDIRECT_URIS` must equal `PUBLIC_URL/auth/callback` |
| A change in one service does not show up in another (for example, no invoice after approval) | `outbox_pending_events` on the producer; queue depth for `q.<consumer>` and `q.<consumer>.dlq` in the RabbitMQ UI (http://localhost:15672) |
| Document downloads fail with `503 DOCUMENT_STORE_UNAVAILABLE` | Blob settings and credentials (`DOCUMENT_STORE`, `AZURE_STORAGE_*`), the container exists, the identity has *Storage Blob Data Contributor*, and the network path (private endpoint / firewall). A blob document read while the service runs with `DOCUMENT_STORE=db` also returns 503. |
| `500 DOCUMENT_INTEGRITY_FAILED` | The blob was changed or corrupted after upload. Restore an earlier version (blob versioning / soft delete) and investigate access logs. |
| Messages in a `.dlq` queue | Read the `x-last-error` header, fix the cause, then shovel the messages back to `q.<service>`. Consumers are idempotent, so replaying is safe. |
| 401 `ACCOUNT_INACTIVE` | The user is suspended or deactivated (see `GET /api/identity/v1/security-events`) |

## Backup and restore
- Back up each database separately: `pg_dump -Fc -d <db> > <db>.dump` (`identity`, `customer`, `policy`, `claims`, `payments`, `notification`).
- Restore with `pg_restore -c -d <db> <db>.dump`, then restart the service. Migrations run automatically on start.
- After a restore, consumers re-sync from events. Replayed events are deduplicated by the inbox.
- Targets: RPO 15 minutes (point-in-time recovery on managed Postgres) and RTO 1 hour. Test a restore quarterly.

## Incident recovery
1. Identify the failing service from gateway readiness, error-rate metrics and logs, using the correlation ID.
2. Roll back by redeploying the previous image tag. Services are independent and migrations are additive.
3. Suspected credential compromise: suspend the account (Admin → Users), rotate the signing key
   (`POST /api/identity/v1/signing-keys/rotate`), and rotate `SESSION_KEY` and `OIDC_CLIENT_SECRET`.
4. Review `GET /api/admin/audit-logs?outcome=denied` and the security events.

## Data retention
Audit logs are kept for 7 years and are read-only to admins. Notifications are kept for 1 year. Claim evidence is
kept for the life of the policy plus 7 years. Deleting a customer requires anonymizing their profile in
customer-product and removing their documents; financial and audit records are retained as required by law.
