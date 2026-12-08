-- ─────────────────────────────────────────────────────────────────────────────
-- Existing domain (owned by the customer / product modules, seeded from JSON)
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE customers (
  id                      text PRIMARY KEY,
  name                    text NOT NULL,
  email                   text NOT NULL,
  delivery_country        text NOT NULL CHECK (delivery_country IN ('GB', 'IE')),
  order_currency          text NOT NULL CHECK (order_currency IN ('GBP', 'EUR')),
  completed_orders_count  integer NOT NULL DEFAULT 0 CHECK (completed_orders_count >= 0),
  abandoned_orders_count  integer NOT NULL DEFAULT 0 CHECK (abandoned_orders_count >= 0),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
-- Emails are matched case-insensitively.
CREATE UNIQUE INDEX customers_email_uq ON customers (lower(email));

-- Normalised from Customer.discountCoupons[]. Codes are unique per customer only.
-- `status` / `reserved_order_id` / `used_at` extend the original structure to make coupons single-use.
CREATE TABLE coupons (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id        text NOT NULL REFERENCES customers (id),
  code               text NOT NULL,
  expired            boolean NOT NULL DEFAULT false,
  discount_bps       integer NOT NULL CHECK (discount_bps > 0 AND discount_bps <= 10000), -- 12.5% = 1250
  category           text NULL CHECK (category IN ('furniture', 'electronics')),
  status             text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'used')),
  reserved_order_id  uuid NULL,
  used_at            timestamptz NULL,
  CHECK ((status = 'available') = (reserved_order_id IS NULL))
);
CREATE UNIQUE INDEX coupons_customer_code_uq ON coupons (customer_id, lower(code));

CREATE TABLE products (
  id                               text PRIMARY KEY,
  name                             text NOT NULL,
  short_description                text NOT NULL,
  in_stock                         integer NOT NULL, -- may go negative for back-orderable products
  allow_selling_when_out_of_stock  boolean NOT NULL DEFAULT false,
  category                         text NULL CHECK (category IN ('furniture', 'electronics')),
  price_gbp_minor                  integer NULL CHECK (price_gbp_minor >= 0), -- excl. VAT
  price_eur_minor                  integer NULL CHECK (price_eur_minor >= 0), -- excl. VAT
  created_at                       timestamptz NOT NULL DEFAULT now(),
  updated_at                       timestamptz NOT NULL DEFAULT now(),
  CHECK (allow_selling_when_out_of_stock OR in_stock >= 0)
);

-- ─────────────────────────────────────────────────────────────────────────────
-- Orders module
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number       bigint GENERATED ALWAYS AS IDENTITY UNIQUE, -- human friendly, shown as FO-000123
  customer_id        text NOT NULL REFERENCES customers (id),
  -- snapshot of everything that determined the price, so later changes never alter a placed order
  customer_email     text NOT NULL,
  customer_name      text NOT NULL,
  delivery_country   text NOT NULL CHECK (delivery_country IN ('GB', 'IE')),
  currency           text NOT NULL CHECK (currency IN ('GBP', 'EUR')),
  vat_rate_bps       integer NOT NULL CHECK (vat_rate_bps >= 0),
  coupon_id          uuid NULL REFERENCES coupons (id),
  coupon_code        text NULL,
  coupon_bps         integer NULL,
  coupon_category    text NULL,
  subtotal_minor     integer NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor     integer NOT NULL CHECK (discount_minor >= 0),
  vat_minor          integer NOT NULL CHECK (vat_minor >= 0),
  total_minor        integer NOT NULL CHECK (total_minor >= 0),
  order_status       text NOT NULL CHECK (order_status IN ('awaiting_payment', 'confirmed', 'cancelled', 'refunded')),
  payment_status     text NOT NULL CHECK (payment_status IN
                       ('pending', 'failed', 'paid', 'expired', 'refund_pending', 'refunded', 'refund_failed')),
  expires_at         timestamptz NOT NULL,
  paid_at            timestamptz NULL,
  cancelled_at       timestamptz NULL,
  refunded_at        timestamptz NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (discount_minor <= subtotal_minor),
  CHECK (total_minor = subtotal_minor - discount_minor + vat_minor)
);
ALTER TABLE coupons ADD FOREIGN KEY (reserved_order_id) REFERENCES orders (id);
CREATE INDEX orders_customer_created_idx ON orders (customer_id, created_at DESC);
-- Used by the expiry sweeper: only unpaid orders are indexed.
CREATE INDEX orders_unpaid_expiry_idx ON orders (expires_at) WHERE payment_status IN ('pending', 'failed');

CREATE TABLE order_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  position          integer NOT NULL,
  product_id        text NOT NULL REFERENCES products (id),
  product_name      text NOT NULL,
  product_category  text NULL,
  unit_price_minor  integer NOT NULL CHECK (unit_price_minor >= 0),
  quantity          integer NOT NULL CHECK (quantity BETWEEN 1 AND 100),
  net_minor         integer NOT NULL CHECK (net_minor >= 0),
  discount_minor    integer NOT NULL CHECK (discount_minor >= 0),
  vat_minor         integer NOT NULL CHECK (vat_minor >= 0),
  total_minor       integer NOT NULL CHECK (total_minor >= 0),
  CHECK (discount_minor <= net_minor),
  CHECK (total_minor = net_minor - discount_minor + vat_minor),
  UNIQUE (order_id, product_id)
);

CREATE TABLE payment_attempts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  outcome         text NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  failure_reason  text NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_attempts_order_idx ON payment_attempts (order_id, created_at);

CREATE TABLE refunds (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id       uuid NOT NULL UNIQUE REFERENCES orders (id) ON DELETE CASCADE, -- full refunds only: one per order
  amount_minor   integer NOT NULL CHECK (amount_minor >= 0),
  currency       text NOT NULL,
  status         text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  request_count  integer NOT NULL DEFAULT 1, -- bumped when a failed refund is requested again
  attempts       integer NOT NULL DEFAULT 0,
  last_error     text NULL,
  provider_ref   text NULL,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz NULL
);

CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('order_confirmation', 'refund_confirmation')),
  recipient   text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts    integer NOT NULL DEFAULT 0,
  last_error  text NULL,
  sent_at     timestamptz NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, type) -- at most one notification of each kind per order
);

-- Audit trail; rendered as the order timeline in the UI.
CREATE TABLE order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  type        text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

-- ─────────────────────────────────────────────────────────────────────────────
-- Infrastructure
-- ─────────────────────────────────────────────────────────────────────────────

-- Transactional outbox: written in the same transaction as the state change, published to BullMQ by the relay.
CREATE TABLE outbox (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue         text NOT NULL,
  job_name      text NOT NULL,
  job_id        text NOT NULL UNIQUE, -- deterministic, so a re-publish is de-duplicated by BullMQ and by this constraint
  payload       jsonb NOT NULL,
  run_at        timestamptz NULL,      -- for delayed jobs
  published_at  timestamptz NULL,
  next_attempt_at timestamptz NOT NULL DEFAULT now(), -- backoff after a failed publish, so one bad row never blocks the rest
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_unpublished_idx ON outbox (next_attempt_at, id) WHERE published_at IS NULL;

CREATE TABLE idempotency_keys (
  scope          text NOT NULL, -- endpoint, e.g. "POST /orders"
  key            text NOT NULL,
  request_hash   text NOT NULL,
  status_code    integer NULL,
  response_body  jsonb NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

-- Keep updated_at honest without relying on every UPDATE statement to remember it.
CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER customers_touch BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER products_touch BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER orders_touch BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER notifications_touch BEFORE UPDATE ON notifications FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
