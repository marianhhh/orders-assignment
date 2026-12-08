# AI-assisted development

## Setup

I built this assessment with **Claude Code** (Anthropic, Claude Opus) in two separate sessions with different jobs:

- **Builder session:** analysed the assignment, wrote the plan, then implemented the code, tests and documentation step by step.
- **Reviewer session:** an independent Claude Code session I started only to review the builder's work. It watched the repository, reviewed every file as it appeared, ran the test suite on its own database, did an end-to-end walkthrough in the browser, and sent its findings straight to the builder session.

My role was to set the direction and make the product and technology decisions (below), to keep the two sessions working against each other rather than agreeing by default, and to accept the result. The builder had to answer every reviewer finding: fix it, or push back with a reason.

## How AI was used at each stage

| Stage | How AI was used |
|---|---|
| **Requirements analysis and planning** | The builder read the PDF and wrote a detailed plan *without code*: gaps in the requirements with a proposed assumption for each, state machine, data model, API, background processes, test scenarios, priorities. |
| **Research and exploring solutions** | Trade-offs were compared explicitly: BullMQ vs a Postgres-backed queue, transactional outbox vs enqueue-after-commit, delayed job vs periodic sweep, reserving stock at creation vs at payment, idempotency-key semantics, BullMQ v5 specifics. |
| **Implementation** | Small, testable steps: schema and seed → pure domain logic with unit tests → services → HTTP → worker → integration tests → UI → docs. Each step was typechecked and tested before moving on. |
| **Review and validation** | The reviewer session checked each file against the requirements, recalculated expected amounts in the tests by hand, re-ran the suite independently (six consecutive green runs) and walked through every flow in the browser. |
| **Finding and fixing issues** | Each finding was fixed, with a regression test where it made sense, or rejected with the reason written down (examples below). |

## My decisions

- **Plan first, code later.** My first request was a plan only, so the assumptions could be settled before any code existed.
- **Stack.** The plan offered Fastify + BullMQ/Redis, with NestJS and pg-boss as alternatives. I chose **Fastify + BullMQ**. The builder had meanwhile drafted a simpler Postgres-only job queue; that was dropped, and a transactional outbox was kept so jobs are still written atomically with the state change.
- **Seed data.** No initial data came with the assignment, so I asked for seed data that follows the given structures and deliberately covers the edge cases (IE/EUR and mixed customers, single-currency products, back-orders, expired and category coupons, fractional discounts).
- **Language and delivery.** Everything in English; work committed in small steps to this repository.

## Representative interactions

**Prompts to the builder** (translated):
> "Here is the assignment PDF: make an implementation plan. Don't write code, only the most detailed implementation plan possible."

> "Do everything in English, then create the plan and carry it out yourself."

> "Go with the first stack option, and create the seed data yourself."

**What the plan surfaced.** About 30 open questions, each with a proposed answer, for example: *a product has no price in the customer's currency?* → it cannot be ordered; *does a failed payment release stock?* → no, the customer can retry until expiry; *is a coupon single-use?* → assumed yes; *when do the customer's order counters change?* → paid → completed, expired → abandoned. These became [DECISIONS.md](DECISIONS.md).

**Reviewer findings that changed the code**
- *Deadlock across two lock groups.* Order creation first expired the customer's lapsed orders (locking their products in id order), then locked the new order's products (also in id order). That is two sorted groups, not one global order. **Fix:** lock the union of products in a single id-ordered statement, plus automatic retry on Postgres deadlock errors.
- *A re-requested refund would be silently swallowed.* After a failed refund, the second request reused the same job id and the same provider idempotency key, so it was de-duplicated away. **Fix:** both now include the request number; a late job from the old request is a no-op.
- *One "poison" outbox row could stop everything.* The relay stopped at the first publish error, so a single bad row would have blocked every email and expiry behind it. **Fix:** per-row exponential backoff, with a test.
- *Permanent email failures* would have been retried five times and then left as `pending`. **Fix:** BullMQ's `UnrecoverableError` for permanent failures, plus a dead-letter record in Postgres.
- *`pnpm setup` is a built-in pnpm command,* so the documented setup script would have edited the reader's shell profile instead of starting the app. **Fix:** renamed to `pnpm bootstrap`.
- *Re-running the seed overwrote stock under live reservations,* so the next expiry would have added stock on top. **Fix:** the seed only inserts missing rows; `db:reset` is the clean slate.
- *UI bugs:*
  - clearing the quantity field removed the item from the cart;
  - the countdown's "time's up" callback could trigger a request loop;
  - "Place order" could submit a newer cart than the totals on screen;
  - "pay successfully" and "simulate failure" shared one idempotency key.

  All fixed.
- *Unclear error in a race.* When the expiry job commits just before a payment, the payment returned `ORDER_NOT_PAYABLE` instead of `ORDER_EXPIRED` (the test only asserted the 409). **Fix:** clearer code, and the looped race test now asserts it.

**AI output that had to be corrected, the reviewer's included**
- The reviewer's first checklist proposed job ids like `email:<orderId>`. It later caught its own mistake by reading the BullMQ source: custom job ids may not contain `:`. The ids were changed, and an end-to-end test against real Redis now proves publishing works. Even AI review output has to be verified.
- The builder's first draft contained an invented business rule ("at most 3 unpaid orders per customer") and an extra SMTP container. The reviewer flagged both as complexity the assignment doesn't ask for. Both were removed, and the rule is mentioned only as a production suggestion.
- The reviewer's independent test runs failed twice. The cause wasn't the code: both sessions were truncating the same test database at the same moment. The fix was an advisory lock, so concurrent test runs now fail fast with a clear message instead of flaking.

**Suggestions that were not adopted, with reasons**
- *Readiness check should also ping Redis.* Rejected for the API: because of the outbox, the API doesn't depend on Redis and should keep accepting orders and payments while Redis is down (see [ARCHITECTURE.md](ARCHITECTURE.md)).
- *Return stock on failed payments too?* The reviewer asked for an explicit decision. The choice was to release stock on expiry only (a failed payment can be retried within the window) and not to restock on refund (a refund is not a return).
- *Show prices including VAT in the catalogue.* Kept as "excl. VAT", because that's how prices are defined in the data and the checkout shows the full VAT breakdown.

## Takeaways

- AI was most useful for **breadth**: quickly listing edge cases, alternatives and failure modes that a short spec leaves open.
- An **independent AI reviewer** paid off. It found concurrency, idempotency and UX bugs the builder had not, and it was itself wrong at least once, which the process caught.
- What made the result trustworthy was not who wrote it but how it was checked: an explicit design (fixed lock order, database clock only, conditional updates), tests that run races in loops, and decisions written down with their reasons.
