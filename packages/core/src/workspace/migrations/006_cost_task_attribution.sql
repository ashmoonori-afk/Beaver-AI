-- Attribute every metered invocation to its task even when it is not backed by
-- a long-lived agent session. Existing agent-linked rows are backfilled so the
-- append-only ledger remains the source of truth for task spend.

ALTER TABLE costs ADD COLUMN task_id TEXT REFERENCES tasks(id);

UPDATE costs
SET task_id = (
  SELECT agents.task_id
  FROM agents
  WHERE agents.id = costs.agent_id
)
WHERE agent_id IS NOT NULL;

CREATE INDEX costs_task_idx ON costs(task_id);
