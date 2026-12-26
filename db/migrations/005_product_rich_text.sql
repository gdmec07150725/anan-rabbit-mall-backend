BEGIN;
ALTER TABLE product ADD COLUMN IF NOT EXISTS description_html text;
COMMIT;
