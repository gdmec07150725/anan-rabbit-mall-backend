BEGIN;

ALTER TABLE order_audit ADD COLUMN actor_account text;

COMMIT;
