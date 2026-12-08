# Production readiness

What would be needed before running this for real, in rough priority order.

**Security and identity**
- Authentication (e.g. OIDC / session cookies) and an ownership check on every order endpoint; remove email-based lookup and listing.
- Rate limiting on the API (`@fastify/rate-limit` with a Redis store), especially customer lookup and order listing; WAF in front of the load balancer.
- Secrets in a secrets manager; TLS everywhere; least-privilege database users (the API does not need DDL).

**Payments, refunds, email**
- Real payment provider integration: hosted payment page / Payment Intents, with **signed webhooks** as the source of truth for payment results (handled idempotently by event id). The expiry check must then also cover "payment authorised just before expiry". Typically you cancel the provider intent when expiring an order and accept late webhooks by refunding.
- Refunds through the provider API with an idempotency key (already modelled), reconciled by webhooks.
- Real email provider (SES/SendGrid), SPF/DKIM/DMARC, bounce and complaint webhooks, a templating system, and a way to re-send failed notifications from an admin tool.

**Infrastructure**
- Containerise `api` and `worker` (same image, different command) and deploy separately. Autoscale API instances on CPU/latency and workers on queue depth.
- Managed PostgreSQL with backups and point-in-time recovery, connection pooling (PgBouncer), a read replica for order listing.
- Managed Redis with persistence and replication. Redis is not the source of truth (outbox plus sweeper), but losing it delays emails and refunds.
- Database migrations as a separate deploy step, written expand/contract so that old and new versions run side by side.
- CI: lint, typecheck, unit and integration tests (Postgres + Redis service containers), build, then deploy.

**Operations and observability**
- Structured logs are already JSON (pino) with a request id; ship them centrally and propagate the id into jobs.
- Metrics and alerts: queue depth and age, failed (dead-letter) jobs, outbox backlog / oldest unpublished row, email and refund failure rates, expired-order rate, API latency and error rate.
- Tracing (OpenTelemetry) across API → outbox → worker.
- Health checks: the API has `/health/live` and `/health/ready` (Postgres). Add a worker liveness signal (heartbeat key or small HTTP port) and a check of relay lag.
- Runbooks: re-driving dead-letter jobs, replaying stuck outbox rows, manual refunds.

**Data and product**
- Data retention and GDPR (PII in orders, emails and logs); archive old outbox and event rows (published outbox rows and idempotency keys are already pruned).
- Limit concurrent unpaid orders per customer so stock cannot be locked up; consider shorter reservations for scarce items.
- VAT rules engine (effective dates, reduced rates, B2B), invoices with sequential numbering, currency handling at scale.
- Load tests for hot products (many buyers for one SKU contend on one row; consider stock sharding or a queue if needed).
