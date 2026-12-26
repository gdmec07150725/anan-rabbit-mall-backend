BEGIN;
CREATE TABLE IF NOT EXISTS category (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  sort_order integer NOT NULL DEFAULT 0
);

ALTER TABLE product
  ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS image_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS category_id integer REFERENCES category(id),
  ADD COLUMN IF NOT EXISTS home_order integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS category_order integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS recommended boolean NOT NULL DEFAULT false;

ALTER TABLE sku
  ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true,
  DROP CONSTRAINT IF EXISTS sku_product_id_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS sku_product_active_name_idx ON sku(product_id, name) WHERE active;
CREATE INDEX IF NOT EXISTS product_category_idx ON product(category_id);

CREATE TABLE IF NOT EXISTS customer_group (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (length(trim(name)) > 0)
);

CREATE TABLE IF NOT EXISTS customer (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  openid text NOT NULL UNIQUE,
  name text NOT NULL,
  phone text,
  group_id integer REFERENCES customer_group(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_group_idx ON customer(group_id);
CREATE INDEX IF NOT EXISTS customer_phone_idx ON customer(phone) WHERE phone IS NOT NULL;

CREATE TABLE IF NOT EXISTS customer_session (
  token_hash bytea PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customer(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS customer_session_expires_idx ON customer_session(expires_at);

CREATE TABLE IF NOT EXISTS address (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customer(id) ON DELETE CASCADE,
  name text NOT NULL,
  phone text NOT NULL,
  province text NOT NULL,
  city text NOT NULL,
  district text NOT NULL,
  detail text NOT NULL,
  is_default boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS address_customer_idx ON address(customer_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS address_customer_default_idx ON address(customer_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS coupon (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id integer NOT NULL REFERENCES customer_group(id),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  value_cents integer NOT NULL CHECK (value_cents > 0),
  min_spend_cents integer NOT NULL CHECK (min_spend_cents >= 0),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
  quantity integer NOT NULL CHECK (quantity >= 0),
  active boolean NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS coupon_group_idx ON coupon(group_id);

CREATE TABLE IF NOT EXISTS customer_coupon (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  coupon_id integer NOT NULL REFERENCES coupon(id),
  customer_id integer NOT NULL REFERENCES customer(id),
  claimed_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  UNIQUE(coupon_id, customer_id)
);
CREATE INDEX IF NOT EXISTS customer_coupon_customer_idx ON customer_coupon(customer_id);

CREATE TABLE IF NOT EXISTS shop_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  shipping_fee_cents integer NOT NULL CHECK (shipping_fee_cents >= 0),
  free_shipping_threshold_cents integer NOT NULL CHECK (free_shipping_threshold_cents >= 0)
);
INSERT INTO shop_settings(id, shipping_fee_cents, free_shipping_threshold_cents)
VALUES (1, 800, 9900) ON CONFLICT (id) DO NOTHING;
COMMIT;
