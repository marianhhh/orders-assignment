# Technical decisions, assumptions and limitations

## Key technical decisions

| Decision | Why | Trade-off / alternative |
|---|---|---|
| **Fastify + Zod, plain SQL with `pg`** | Small, fast, explicit. The correctness of this module lives in SQL (row locks, conditional updates, `SKIP LOCKED`); hand-written SQL keeps that visible and reviewable. | An ORM (Prisma/Drizzle) would add type-safe queries but hide the locking. NestJS would add structure we don't need at this size. |
| **PostgreSQL** as the source of truth | Transactions, row-level locking, CHECK constraints for money invariants (`total = subtotal − discount + VAT`). | — |
| **BullMQ + Redis** for background work | Delayed jobs (exact expiry), retries with exponential backoff, failed set as dead letter, stalled-job recovery, a cluster-wide job scheduler. Workers scale independently of the API. | `pg-boss` (queue in Postgres) would remove Redis and allow enqueueing in the same transaction. We chose BullMQ and solve the dual-write problem with an outbox. |
| **Transactional outbox** | Redis can't take part in a Postgres transaction. Jobs are written as outbox rows **in the same transaction** as the state change, and a relay publishes them. A committed payment therefore always gets its email, and a rolled-back one never does. | One more moving part (the relay), plus up to ~0.5s latency. |
| **Deterministic job ids** (`expire-<orderId>`, `email-<notificationId>`, `refund-<refundId>-<requestNumber>`) | If the relay crashes after publishing but before marking the row, the re-publish is ignored by BullMQ. A re-requested refund is a new job. | Handlers are idempotent anyway (at-least-once delivery). |
| **Time comes only from the database** (`now()`) | `expires_at`, sweeper, payment check and relay delays all use one clock, so skew between instances cannot break the 10-minute rule. | — |
| **Global lock order** customer → order → products (by id) → coupon | Prevents deadlocks between concurrent orders, payments and expiries. All products a transaction touches are locked in one id-ordered statement. Postgres deadlock/serialization errors are retried automatically (`withTx`). | Locking the customer row serialises one customer's operations (harmless here). |
| **Reserve stock at order creation**, release on expiry | Prevents overselling the last unit between "order" and "pay". The 10-minute window bounds how long stock is held. | Stock is held for unpaid orders. A per-customer cap on unpaid orders would limit abuse (see Production). |
| **Payment status drives the order status** | The order status is derived (`orderStatusFor`), so the two can never disagree. All transitions are in one table (`stateMachine.ts`) and covered by a test of the full transition matrix. | — |
| **Effective status for reads** | Between `expires_at` and the moment the expiry job commits (usually < 1s, at most one sweep), the API already reports an unpaid order as `expired` and offers no "pay" action. | The DB row is briefly behind the API view; the payment endpoint enforces it anyway. |
| **`Idempotency-Key`** on create, pay and refund | The key row is inserted first, inside the business transaction. Concurrent duplicates block on the primary key and then replay the stored response. The same key with a different request (body or target order) gives 422. Failed requests (4xx thrown) roll back, key included, so the client can retry. | Unlike Stripe we don't cache error responses, except `ORDER_EXPIRED`, which commits an expiry. Keys are pruned after 24h. |
| **Integer minor units, half-up rounding per line** | No floats anywhere. VAT and discount are rounded per line and totals are sums of lines, so every number on an invoice reconciles. | Line-level rounding can differ by a few pence from rounding the order total once (allowed by HMRC/Revenue; covered by a unit test). |
| **Postgres is the source of truth for job outcomes** | On the final failed attempt the handler writes `notifications.status = failed` / `refund_failed`. The BullMQ failed set is only an operational dead letter. | — |
| **React + TanStack Query, polling** | Polling only while a background process is running (refund pending, email queued) is simple and works with any number of API instances. | SSE/WebSockets with Redis pub/sub would push updates instantly; not worth it here. |
| **No price arithmetic in the UI** | Checkout totals come from `POST /orders/quote`, and the order is placed with exactly the quoted request. | One extra request while editing the cart (debounced). |

## Business assumptions

**Customers and identity**
- Customer management and authentication are out of scope. The customer **identifies by email** (required by the spec when ordering). Emails are matched case-insensitively. An unknown email gives `404 CUSTOMER_NOT_FOUND`, and no order is created.
- **Delivery country and currency come from the customer profile**; the customer does not choose them at checkout. VAT follows `deliveryCountry`, prices follow `orderCurrency`. Combinations such as IE + GBP are allowed.

**Prices, VAT, discounts**
- Prices exclude VAT (spec). Standard VAT: **GB 20%, IE 23%**, configured in code and snapshotted on every order.
- **The discount is applied before VAT** (it reduces the taxable amount).
- A product **without a price in the customer's currency cannot be ordered** (`PRODUCT_NOT_AVAILABLE_IN_CURRENCY`). There is no currency conversion.
- Orders snapshot product names, unit prices, VAT rate and coupon, so later catalogue changes never alter a placed order.
- A 100% coupon produces a zero-total order. It still goes through the (simulated) payment step for a uniform flow.

**Coupons**
- Only the customer's own coupons can be used. An unknown code and another customer's code both return `COUPON_NOT_FOUND`, so codes cannot be probed.
- Eligible means: not `expired`, not used or reserved, and at least one line it applies to. `category: null` means the whole order; otherwise only lines of that category are discounted. One coupon per order. Codes are case-insensitive.
- **Coupons are single-use** (assumed). They are reserved by an unpaid order, marked used on payment and released on expiry. A refund does not give the coupon back.
- `discountPercentage` may be fractional (e.g. 12.5) and is stored as basis points; more than two decimals is rejected.

**Stock**
- `allowSellingWhenOutOfStock = false`: quantity must not exceed `inStock`. `true`: back-order allowed, so `inStock` may go negative.
- Stock is **released on expiry**. A failed payment attempt does not release it, because the customer can retry until the window closes. **A refund does not restock** (a refund is not a return of goods).
- Quantity per product is a whole number from 1 to 100.

**Payments**
- A failed attempt is recorded, and the order stays payable (`failed`) until 10 minutes after **creation**. Then it is `expired` (order `cancelled`).
- A payment after `expires_at` is rejected with `ORDER_EXPIRED`, even before the background expiry has run.

**Counters on the customer**
- `completedOrdersCount + 1` when an order is **paid**; `abandonedOrdersCount + 1` when it **expires**.
- A refund leaves `completedOrdersCount` unchanged: the order was completed, then refunded. The refund is tracked on the order itself, and a separate counter would be a product decision.

**Refunds**
- Full refunds only, for paid orders, processed asynchronously: `paid → refund_pending → refunded`. While a refund is pending or has failed, the **order stays `confirmed`** (the customer has not been repaid).
- If the provider keeps failing, the refund ends as `refund_failed`, and the customer can request it again (a new job with a new provider idempotency key).

**Email**
- The confirmation email is sent after a successful payment (and a refund email after a refund). Temporary failures are retried 5 times with exponential backoff. Permanent failures (e.g. invalid mailbox) are not retried. In both cases the notification is marked `failed`, and the payment and order are never affected. Delivery is at-least-once, with the notification id as the provider idempotency key.

## Known limitations
- **No authentication or authorisation.** Anyone who knows a customer's email can list their orders, see their coupons and act on their orders. Order ids are unguessable UUIDs, but that is not access control.
- No currency conversion, partial refunds, returns/restocking, order cancellation by the customer, shipping costs, or multiple coupons.
- VAT rates are constants (no effective dates, no reduced rates, no VAT number / B2B reverse charge).
- Money columns are `integer` (max ≈ 21 million per order), which is ample for this shop.
- The simulated refund provider de-duplicates idempotency keys in memory, per worker process.
- Emails are rendered from the order at send time; items and totals are immutable snapshots, so only the wording could differ.
- Only the most recent orders page is polled for status changes; nothing is pushed to the browser.
- The checkout text says "10 minutes" (the spec value) even if `ORDER_TTL_SECONDS` is lowered for a demo.
