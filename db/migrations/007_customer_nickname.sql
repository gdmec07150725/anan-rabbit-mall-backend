BEGIN;

ALTER TABLE customer ADD COLUMN nickname_set boolean NOT NULL DEFAULT false;

COMMIT;
