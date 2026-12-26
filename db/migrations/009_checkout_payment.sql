BEGIN;
ALTER TABLE shop_order ADD COLUMN paid_at timestamptz;
ALTER TABLE shop_order ADD COLUMN wechat_transaction_id text UNIQUE;

CREATE TABLE checkout_payment (
  number text PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customer(id),
  request_id text NOT NULL,
  fingerprint text NOT NULL,
  openid text NOT NULL,
  appid text NOT NULL,
  mchid text NOT NULL,
  coupon_id integer REFERENCES customer_coupon(id),
  snapshot jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  prepay_id text,
  closed_at timestamptz,
  order_id integer UNIQUE REFERENCES shop_order(id),
  CHECK (order_id IS NULL OR closed_at IS NULL)
);
CREATE UNIQUE INDEX checkout_payment_one_open
  ON checkout_payment(customer_id) WHERE closed_at IS NULL AND order_id IS NULL;
COMMIT;
