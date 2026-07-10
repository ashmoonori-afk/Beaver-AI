-- Cost accounting remains, but execution no longer has spend-limit fields.
-- Keep 001_initial.sql immutable for existing migration histories; fresh
-- databases apply 001 and then converge on this final schema.

BEGIN IMMEDIATE;

ALTER TABLE runs DROP COLUMN budget_usd;
ALTER TABLE tasks DROP COLUMN budget_usd;
ALTER TABLE agents DROP COLUMN budget_usd;

COMMIT;
