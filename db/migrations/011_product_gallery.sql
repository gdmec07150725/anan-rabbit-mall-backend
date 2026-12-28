BEGIN;
-- image_url remains the cover used by list, cart and legacy clients.
ALTER TABLE product ADD COLUMN IF NOT EXISTS extra_image_urls text[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(extra_image_urls) <= 8);
COMMIT;
