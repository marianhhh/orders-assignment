# AI-assisted development

I used **Claude Code** (Anthropic, Claude Opus) as a pair programmer throughout. A second, independent Claude Code session acted as a **reviewer**. I kept the decisions, and every suggestion was checked against the code and the tests before it was accepted.

## How AI was used at each stage

| Stage | What the AI did | What I did |
|---|---|---|
| **Requirements analysis and planning** | Read the assessment PDF and produced a detailed plan: gaps in the requirements, assumptions to make, state machine, data model, API, test scenarios, risks. | Chose between the options it laid out (Fastify + BullMQ rather than NestJS or pg-boss; self-authored seed data, since none was attached), and decided which business assumptions to take. |
| **Research and solution design** | Compared approaches: outbox vs enqueue-after-commit, delayed job vs sweeper, where to reserve stock, idempotency-key semantics, BullMQ v5 specifics (`upsertJobScheduler`, `UnrecoverableError`, job-id restrictions). | Kept the simple options and rejected unnecessary ones (e.g. an invented "max 3 unpaid orders" rule and an SMTP container were removed after review). |
| **Implementation** | Wrote the code in small steps: schema → pure domain + unit tests → services → HTTP → worker → integration tests → UI → docs. | Reviewed each step, ran it, and asked for changes. |
| **Review and validation** | The reviewer session reviewed every file as it appeared and independently re-ran the test suite (6 consecutive green runs on a separate database). | Triaged findings: accepted most, pushed back on some (below). |
| **Finding and fixing issues** | Tests exposed real bugs; the reviewer found several more (below). | Decided on each fix and added a regression test where it made sense. |

## Representative interactions

**1. Planning prompt** (translated):
> "Make an implementation plan for this assignment. Don't write code, just the most detailed implementation plan possible."

The result listed ~30 open questions (e.g. *what if a product has no price in the customer's currency?*, *does a failed payment release stock?*, *is a coupon single-use?*) with a proposed answer for each. These became `DECISIONS.md`.

**2. Choosing the stack.** The plan recommended Fastify + BullMQ and named pg-boss / NestJS as alternatives. I chose the first option. Because a Redis enqueue can't join a Postgres transaction, the plan kept a transactional outbox, and the reviewer's checklist insisted on it from the start: a shared decision, not an afterthought.

**3. Issues found by the AI reviewer that changed the code**
- *Deadlock between two lock groups.* Order creation first expired the customer's lapsed orders (locking their products, sorted) and then locked the new order's products (also sorted). That is two sorted groups, not one global order. **Fix:** lock the union of products in a single `ORDER BY id FOR UPDATE`, plus automatic retry on `40P01`.
- *BullMQ forbids `:` in custom job ids.* The `email:<orderId>` format had been suggested by the reviewer itself in its first review; it later caught its own mistake by checking the BullMQ source ("Custom Id cannot contain :"). A good example of why AI output must be validated, even an AI reviewer's. **Fix:** `email-<id>`, verified by an end-to-end test against real Redis.
- *A re-requested refund would be silently de-duplicated*, both by the outbox unique key and by the provider's idempotency key, after a failure. **Fix:** `refund-<id>-<requestNumber>` for the job and `<refundId>-<requestNumber>` for the provider. A late job from an old request is a no-op.
- *Poison outbox row.* The relay stopped at the first publish error, so one bad row would block all emails and expiries. **Fix:** per-row exponential backoff (`next_attempt_at`), with a test.
- *Permanent email failures would retry 5 times and then stay `pending`.* **Fix:** `UnrecoverableError` plus a dead-letter write on it.
- *`pnpm setup` is a built-in pnpm command*, so the README's setup script would have edited the reviewer's shell profile instead of starting the app. **Fix:** renamed to `pnpm bootstrap`.
- *Re-running the seed overwrote stock and counters under live reservations*, so the next expiry would have added stock on top. **Fix:** the seed only inserts missing rows; `db:reset` is the way to start over.
- *UI:* clearing the quantity field removed the item; the countdown's `onElapsed` effect could loop; "Place order" could submit a newer cart than the quote on screen; one idempotency key was shared between "pay success" and "pay failure" intents. All fixed.

**4. Issues found while testing**
- Reviewing the pay-vs-expire race test, the reviewer pointed out that when the expiry commits first, the payment returns `ORDER_NOT_PAYABLE` instead of the clearer `ORDER_EXPIRED` (the test only asserted 409). Fixed, and the test now asserts the code.
- Integration test files ran in parallel and truncated each other's data (Vitest's `fileParallelism` only works at the root config level). Fixed.
- Later the reviewer's independent test runs failed twice: my run and its run were truncating the same test database at the same moment. That cross-session collision is why the test run now takes an advisory lock, so two concurrent runs fail fast instead of flaking.

**5. Where AI suggestions were adjusted or rejected**
- The reviewer asked for an explicit decision on returning stock on expiry, failed payment and refund. I chose: release on expiry only. A failed payment keeps the reservation because the customer can retry within the window, and a refund doesn't restock (a refund is not a return). Documented in `DECISIONS.md`.
- The reviewer suggested a health check that also pings Redis for the API. I rejected it: thanks to the outbox, the API doesn't depend on Redis and should stay ready when Redis is down (documented in `ARCHITECTURE.md`).
- The plan initially proposed a Postgres-only job queue. That was dropped in favour of the stack I chose (BullMQ), with an outbox to keep the transactional guarantee.

## Takeaways
AI was most valuable for breadth (listing edge cases, alternatives and failure modes quickly) and as a tireless reviewer. Correctness came from the combination of an explicit design (lock order, DB clock, conditional updates), tests that hammer races in loops, and a human deciding which trade-offs fit this product.
