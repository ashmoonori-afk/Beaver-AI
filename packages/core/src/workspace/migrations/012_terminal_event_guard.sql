-- beaver:migration-transaction: runner
-- A v1 run has at most one terminal fact, and that fact closes the event
-- stream permanently. Validate pre-existing history before installing the
-- write-time guards so an invalid upgrade fails atomically and visibly.

CREATE TEMP TABLE beaver_terminal_event_guard_validation (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO beaver_terminal_event_guard_validation (valid)
SELECT CASE WHEN EXISTS (
  SELECT 1
  FROM events AS terminal
  WHERE terminal.spec_version = 'beaver.event/v1'
    AND terminal.type = 'run.terminal'
    AND (
      EXISTS (
        SELECT 1
        FROM events AS duplicate
        WHERE duplicate.run_id = terminal.run_id
          AND duplicate.spec_version = 'beaver.event/v1'
          AND duplicate.type = 'run.terminal'
          AND duplicate.id <> terminal.id
      )
      OR EXISTS (
        SELECT 1
        FROM events AS later
        WHERE later.run_id = terminal.run_id
          AND later.id > terminal.id
      )
    )
) THEN 0 ELSE 1 END;

DROP TABLE beaver_terminal_event_guard_validation;

CREATE UNIQUE INDEX events_v1_one_terminal_per_run_idx
  ON events(run_id)
  WHERE spec_version = 'beaver.event/v1' AND type = 'run.terminal';

CREATE TRIGGER events_after_v1_terminal_forbidden
BEFORE INSERT ON events
WHEN EXISTS (
  SELECT 1
  FROM events AS terminal
  WHERE terminal.run_id = NEW.run_id
    AND terminal.spec_version = 'beaver.event/v1'
    AND terminal.type = 'run.terminal'
)
BEGIN
  SELECT RAISE(ABORT, 'run.terminal permanently closes the event stream');
END;
