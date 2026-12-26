BEGIN;
CREATE TABLE IF NOT EXISTS shop_order (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customer(id),
  order_number text UNIQUE NOT NULL,
  request_id text NOT NULL,
  request_fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','shipped','cancelled')),
  address jsonb NOT NULL,
  coupon_id integer REFERENCES customer_coupon(id),
  subtotal_cents integer NOT NULL CHECK(subtotal_cents >= 0),
  discount_cents integer NOT NULL CHECK(discount_cents >= 0 AND discount_cents <= subtotal_cents),
  shipping_cents integer NOT NULL CHECK(shipping_cents >= 0),
  total_cents integer NOT NULL CHECK(total_cents = subtotal_cents - discount_cents + shipping_cents),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id,request_id)
);
CREATE INDEX IF NOT EXISTS shop_order_created_idx ON shop_order (created_at DESC);
CREATE INDEX IF NOT EXISTS shop_order_customer_idx ON shop_order (customer_id,created_at DESC);
CREATE TABLE IF NOT EXISTS order_item (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id integer NOT NULL REFERENCES shop_order(id) ON DELETE CASCADE,
  sku_id integer NOT NULL REFERENCES sku(id),
  product_name text NOT NULL,
  sku_name text NOT NULL,
  price_cents integer NOT NULL CHECK(price_cents >= 0),
  quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 999),
  UNIQUE (order_id,sku_id)
);
CREATE TABLE IF NOT EXISTS shipment (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id integer NOT NULL REFERENCES shop_order(id) ON DELETE CASCADE,
  carrier text NOT NULL,
  tracking_number text NOT NULL,
  shipped_at timestamptz NOT NULL,
  UNIQUE (order_id,tracking_number)
);
CREATE TABLE IF NOT EXISTS order_audit (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id integer NOT NULL REFERENCES shop_order(id) ON DELETE CASCADE,
  actor text NOT NULL DEFAULT '管理员',
  action text NOT NULL,
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
