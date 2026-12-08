# Architecture

## Production architecture

```mermaid
flowchart LR
  subgraph Client
    B[Browser<br/>React SPA]
  end

  CDN[CDN / static hosting<br/>web build]
  LB[Load balancer<br/>TLS, rate limiting]

  subgraph App["Application (stateless, horizontally scaled)"]
    API1[API instance 1<br/>Fastify]
    API2[API instance N]
  end

  subgraph Workers["Workers (scaled independently on queue depth)"]
    REL[Outbox relay]
    WO[orders queue consumer<br/>expire-order, expiry sweep]
    WE[emails queue consumer<br/>send-email]
    WR[refunds queue consumer<br/>process-refund]
    SCH[Job scheduler<br/>expiry sweep every 10s]
  end

  PG[(PostgreSQL<br/>primary + replica<br/>source of truth + outbox)]
  RD[(Redis<br/>BullMQ queues<br/>AOF persistence)]
  EP[Email provider<br/>SES / SendGrid]
  PP[Payment provider<br/>Stripe etc.: payments, refunds]
  OBS[Logs / metrics / traces]

  B --> CDN
  B -->|/api| LB --> API1 & API2
  API1 & API2 -->|SQL transactions<br/>state + outbox rows| PG
  REL -->|SELECT … FOR UPDATE SKIP LOCKED| PG
  REL -->|add job, deterministic jobId| RD
  SCH --> RD
  RD --> WO & WE & WR
  WO & WE & WR -->|conditional updates| PG
  WE --> EP
  WR --> PP
  PP -.->|webhooks in production| LB
  App & Workers -.-> OBS
```

### Responsibilities

| Component | Responsibility | Locally |
|---|---|---|
| **Web (React SPA)** | Catalogue, cart, checkout with server-side quote, order list/detail, simulated payment and refund actions. Polls while background work is in flight. | ✅ Implemented (Vite dev server, proxies `/api`) |
| **API (Fastify)** | Validation, pricing, order creation with stock and coupon reservation, payments, refund requests, reads. Every state change and the jobs it causes are written in **one Postgres transaction**. Depends only on Postgres. | ✅ Implemented |
| **PostgreSQL** | Source of truth: customers, products, coupons, orders, payments, refunds, notifications, audit events, idempotency keys, **transactional outbox**. Row locks and conditional updates guarantee correctness under concurrency. | ✅ Implemented (docker-compose) |
| **Outbox relay** | Publishes outbox rows to BullMQ (`SKIP LOCKED`, so many relays can run). Deterministic job ids de-duplicate re-publishing; failing rows back off without blocking others. | ✅ Implemented (in the worker process) |
| **Redis + BullMQ** | Delayed jobs (expiry at `expires_at`), retries with exponential backoff, failed set (dead letter), stalled-job recovery, cluster-wide job scheduler. | ✅ Implemented (docker-compose) |
| **orders consumer** | `expire-order`: expires one order if it is still unpaid past `expires_at`; releases stock and coupon. `sweep-expired-orders`: safety net for lost delayed jobs plus housekeeping. | ✅ Implemented |
| **emails consumer** | Renders and sends order and refund confirmations; retries temporary failures; records permanent failures. | ✅ Implemented; delivery 🟡 **simulated** (writes `.html` files) |
| **refunds consumer** | Calls the payment provider's refund API with an idempotency key, settles the refund. | ✅ Implemented; provider 🟡 **simulated** |
| **Payment provider** | Charging the customer. | 🟡 **Simulated** by "Pay (success)" / "Simulate failed payment" buttons |
| CDN, load balancer, replicas, observability, secrets, auth | See [PRODUCTION.md](PRODUCTION.md) | ⬜ Production only |

## Key flows

### Create order → pay → confirmation email

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as API
  participant P as Postgres
  participant R as Relay
  participant Q as BullMQ (Redis)
  participant W as Worker
  participant E as Email provider

  B->>A: POST /orders (Idempotency-Key)
  A->>P: BEGIN; lock customer → products (by id) → coupon<br/>insert order (expires_at = now()+10m), items<br/>reserve stock + coupon<br/>outbox: expire-{orderId} run_at = expires_at; COMMIT
  A-->>B: 201 order (pending, actions: pay)
  R->>P: claim unpublished outbox rows
  R->>Q: add expire-order (delay = run_at − now())
  B->>A: POST /orders/:id/payments {success}
  A->>P: BEGIN; lock order; check now() before expires_at<br/>paid, coupon used, completedOrders+1<br/>notification + outbox email-{id}; COMMIT
  A-->>B: 200 order (paid)  ← does not wait for email
  R->>Q: add send-email
  Q->>W: send-email
  W->>E: send (idempotency key = notification id)
  alt temporary failure
    W-->>Q: throw → retry with backoff (2s, 4s, 8s ...)
  else permanent failure or retries exhausted
    W->>P: notification failed (payment untouched)
  else delivered
    W->>P: notification sent
  end
```

### Expiry (independent of the browser)

```mermaid
sequenceDiagram
  participant Q as BullMQ
  participant W as Worker
  participant P as Postgres
  Note over Q: delayed job fires at expires_at
  Q->>W: expire-order {orderId}
  W->>P: lock customer → order<br/>UPDATE … SET expired WHERE payment_status IN (pending, failed) AND expires_at ≤ now()
  alt 1 row updated
    W->>P: release stock (products by id), release coupon, abandonedOrders+1, event
  else 0 rows (paid meanwhile, already expired)
    W-->>Q: no-op
  end
  Note over Q,W: Every 10s a scheduled sweep does the same for any overdue order<br/>(lost delayed job, Redis restored from an old snapshot…)
```

There are three independent safeguards: the delayed job, the sweeper, and the payment endpoint itself, which refuses (and expires) an order past `expires_at` even if neither has run yet. All three use the database clock and the same conditional update, so they cannot double-apply.

## Local vs production

| | Local (this repo) | Production |
|---|---|---|
| Processes | `pnpm dev` runs one API, one worker and the Vite dev server | N API replicas behind a load balancer; worker deployment autoscaled on queue depth; static web on a CDN |
| Postgres / Redis | docker-compose containers | Managed Postgres (HA, backups, PITR, replica for reads); managed Redis with persistence/replication |
| Email | Files in `server/tmp/emails/` | SES/SendGrid with SPF/DKIM, bounce webhooks |
| Payments / refunds | Buttons and a simulated provider | Real provider: hosted payment page, **webhooks** as the source of payment events, refunds API |
| Identity | Email typed by the user | Authentication + ownership checks on every order endpoint |
