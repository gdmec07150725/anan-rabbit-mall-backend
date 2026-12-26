BEGIN;
CREATE TABLE IF NOT EXISTS product (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  published boolean NOT NULL DEFAULT false,
  frozen boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS sku (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id integer REFERENCES product(id) NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  UNIQUE(product_id, name)
);
COMMIT;
