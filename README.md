# Fena Orders module

The Orders module for an e-commerce shop (GB and IE): browse products, create orders with quantities and an optional coupon, VAT by delivery country, simulated payments with a 10-minute payment window that expires in the background, confirmation emails through a retrying queue, and full refunds.

**Stack:** Node.js 22 + TypeScript (Fastify, Zod, `pg`), PostgreSQL 16, Redis 7 + BullMQ, React 19 + Vite + TanStack Query, Vitest.

| Document | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Production architecture diagram, components, data flows; what is implemented, simulated or production-only |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Technical decisions, business assumptions, known limitations |
| [docs/PRODUCTION.md](docs/PRODUCTION.md) | What production would additionally need |
| [docs/AI_USAGE.md](docs/AI_USAGE.md) | How AI tools were used, with examples |

## Quick start

Requirements: **Node.js ≥ 22**, **pnpm 10** (`corepack enable`), **Docker** (for Postgres and Redis).

```bash
pnpm install
pnpm bootstrap   # docker compose up (Postgres + Redis) → migrate → seed
pnpm dev         # API :3000, worker, web :5173
```

Open **http://localhost:5173**.

- `pnpm bootstrap` is `docker compose up -d --wait && pnpm db:migrate && pnpm db:seed` (don't use `pnpm setup`: that is a built-in pnpm command).
- `pnpm db:reset` drops and recreates the database and clears the queues. `docker compose down -v` removes all data.
- Configuration lives in [`server/.env.example`](server/.env.example). Every value has a default matching docker-compose, so a `.env` file is only needed to override (copy it to `server/.env`).
- "Sent" emails are written as HTML files to **`server/tmp/emails/`**.

### Processes

| Process | Command | Role |
|---|---|---|
| API | `pnpm --filter server dev:api` | HTTP API, stateless |
| Worker | `pnpm --filter server dev:worker` | Outbox relay, BullMQ consumers (expiry, email, refunds), expiry sweeper |
| Web | `pnpm --filter web dev` | React SPA; proxies `/api` to the API |

Production builds: `pnpm build`, then `node server/dist/api.js`, `node server/dist/worker.js` and serve `web/dist`.

## Demo walkthrough

Seed data (`server/seed/*.json`) uses the existing customer and product structures. **No seed data came with the assignment, so it was written for this project** to cover the edge cases.

| Customer | Country / currency | Notes |
|---|---|---|
| `alice@example.com` | GB / GBP | coupons `WELCOME10` (10% all), `FURNITURE20` (20% furniture), `SUMMER50` (expired) |
| `bob@example.ie` | IE / EUR | coupons `TECH15` (15% electronics), `SAVE12.5` (12.5% all) |
| `ciara@example.ie` | IE / GBP | Irish VAT, prices in GBP |
| `daniel@example.co.uk` | GB / EUR | UK VAT, prices in EUR |
| `emma+fail@example.com` | GB / GBP | every email delivery fails → retries → marked failed (payment unaffected) |
| `finn+refundfail@example.ie` | IE / EUR | the first refund request fails after retries → "Retry full refund" succeeds |

Products include: the last unit in stock (Walnut Bookshelf), a made-to-order item (Sofa, back-order allowed), a sold-out item (Keyboard), GBP-only (USB-C Hub) and EUR-only (Wool Rug) products, and products without a category.

Suggested path:
1. Pick **alice@example.com** under "Demo customers". Add the Oak Writing Desk and two mugs; at checkout apply `FURNITURE20`. Only the desk is discounted, and VAT is 20% on the discounted amount.
2. Place the order. Simulate a **failed payment**, then a **successful** one. The confirmation email appears as *queued* → *sent*; open it in `server/tmp/emails/`.
3. **Request a full refund**: *Refund in progress* → *Refunded* (about 1.5s simulated provider latency), plus a refund email.
4. Place another order and don't pay. To see expiry without waiting 10 minutes, start with `ORDER_TTL_SECONDS=60 pnpm dev`. The order becomes *Expired / Cancelled* even with the browser closed, and its stock and coupon are released.
5. Try **emma+fail@** (email retries, then failed) and **finn+refundfail@** (refund fails, then a retry succeeds).

## API

| Method | Path | |
|---|---|---|
| GET | `/api/products?currency=GBP\|EUR` | Catalogue with prices in a currency and availability |
| GET | `/api/customers/lookup?email=` | Customer profile and coupons (demo identification) |
| POST | `/api/orders/quote` | Price an order without reserving anything |
| POST | `/api/orders` | Create order (`Idempotency-Key` supported) → 201 |
| GET | `/api/orders?email=&limit=&offset=` | Customer's orders |
| GET | `/api/orders/:id` | Order details, statuses, `availableActions`, payments, refund, emails, timeline |
| POST | `/api/orders/:id/payments` | `{ "outcome": "success" \| "failure", "failureReason"? }` (`Idempotency-Key` supported) |
| POST | `/api/orders/:id/refund` | Request a full refund → 202 (`Idempotency-Key` supported) |
| GET | `/health/live`, `/health/ready` | Liveness / readiness |

Errors are `application/problem+json` with a stable `code` (e.g. `CUSTOMER_NOT_FOUND`, `INSUFFICIENT_STOCK`, `COUPON_EXPIRED`, `ORDER_EXPIRED`, `REFUND_NOT_ALLOWED`).

## Tests

```bash
pnpm bootstrap                          # tests need Postgres and Redis
pnpm --filter server test               # all server tests
pnpm --filter server test:unit          # pure domain, no infrastructure
pnpm --filter server test:integration   # real Postgres (TEST_DATABASE_URL) + Redis
pnpm --filter web test                  # UI component tests
```

Integration tests use a dedicated database (`fena_orders_test`, which must end in `_test`), rebuild its schema per run and re-seed before every test. Time is controlled through data (`expires_at` in the past), never by sleeping. Two runs on the same test database are prevented by an advisory lock.

**What is tested, and why these scenarios.** Most of the risk in this module is money and concurrency, not CRUD:
- **Pricing** (unit): GB/IE VAT, half-up rounding, discount before VAT, category vs whole-order coupons, fractional percentages, 100% coupon, line-level rounding.
- **State machine**: the full transition matrix, derived order status, available actions, effective status after expiry.
- **Order creation**: unknown email, case-insensitive email, input validation, currency without a price, stock limits and back-orders, all-or-nothing reservation, coupon ownership, expiry, applicability and single use, price snapshot, idempotent replay (including 4 concurrent duplicates) and key reuse.
- **Concurrency** (looped): customers racing for the last unit (exactly one wins), opposite lock order across 6 customers (no deadlocks), payment vs expiry after and before the deadline (always consistent, released exactly once), two concurrent payments (charged once).
- **Expiry**: delayed job scheduled at `expires_at`; the sweeper expires only overdue `pending`/`failed` orders and releases stock and coupon; idempotent; lapsed reservations are reusable at once.
- **Email**: temporary failure → retry → sent; retries exhausted → failed while the order stays paid; permanent failure → no retries; duplicate job → sent once.
- **Refunds**: only from paid; async completion; failure → `refund_failed` → re-request succeeds with a new job and provider key; stale job ignored; provider de-duplication.
- **Outbox / queue**: delays computed from the DB clock; a poison row doesn't block others; **end-to-end through real BullMQ**, where a re-published job runs once.

## Project structure

```
server/
  migrations/        SQL schema (constraints encode money invariants)
  seed/              initial customers and products (existing data structures)
  src/domain/        pure logic: money, pricing, coupons, state machine, failure simulation
  src/orders/        order service (create, pay, expire, refund), read models, events
  src/notifications/ email templates, simulated provider, notification service
  src/outbox/        outbox writer and relay
  src/jobs/          BullMQ queues and job handlers
  src/http/          Fastify app, routes, schemas, idempotency
  src/api.ts         API entry point
  src/worker.ts      worker entry point
  test/              unit and integration tests
web/src/             React app: pages, components, API client, cart and customer state
docs/                architecture, decisions, production readiness, AI usage
```
