BEGIN;
ALTER TABLE shop_order ADD COLUMN wechat_shipping_synced_at timestamptz;

CREATE TABLE order_refund (
  order_id integer PRIMARY KEY REFERENCES shop_order(id),
  number text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('requesting','processing','success','closed','abnormal')),
  requested_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
