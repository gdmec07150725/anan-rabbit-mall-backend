BEGIN;
ALTER TABLE product
  ADD COLUMN IF NOT EXISTS description_blocks jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(description_blocks) = 'array');
COMMIT;
