-- Frozen Beaver workspace fixture at schema version 7.
--
-- This file is an independently captured compatibility boundary. Do not build
-- it from the live migration directory: changes require an intentional fixture
-- version bump and a matching digest review in migrate-v7.test.ts.

PRAGMA foreign_keys = ON;

BEGIN IMMEDIATE;

CREATE TABLE _migrations (
  name        TEXT PRIMARY KEY,
  applied_at  TEXT NOT NULL
);

CREATE TABLE projects (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  root_path    TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  config_json  TEXT
);

CREATE TABLE runs (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  goal        TEXT NOT NULL,
  status      TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  spent_usd   REAL NOT NULL DEFAULT 0
);

CREATE INDEX runs_project_idx ON runs(project_id);
CREATE INDEX runs_status_idx ON runs(status);

CREATE TABLE plans (
  id              TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES runs(id),
  version         INTEGER NOT NULL,
  parent_version  INTEGER,
  modified_by     TEXT,
  content_path    TEXT NOT NULL,
  UNIQUE(run_id, version)
);

CREATE TABLE tasks (
  id               TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(id),
  parent_id        TEXT REFERENCES tasks(id),
  role             TEXT NOT NULL,
  status           TEXT NOT NULL,
  depends_on_json  TEXT NOT NULL DEFAULT '[]',
  spent_usd        REAL NOT NULL DEFAULT 0
);

CREATE INDEX tasks_run_idx ON tasks(run_id);
CREATE INDEX tasks_status_idx ON tasks(status);

CREATE TABLE agents (
  id             TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES tasks(id),
  provider       TEXT NOT NULL,
  worktree_path  TEXT NOT NULL,
  branch         TEXT NOT NULL,
  status         TEXT NOT NULL,
  spent_usd      REAL NOT NULL DEFAULT 0
);

CREATE INDEX agents_task_idx ON agents(task_id);

CREATE TABLE artifacts (
  id        TEXT PRIMARY KEY,
  task_id   TEXT NOT NULL REFERENCES tasks(id),
  kind      TEXT NOT NULL,
  path      TEXT NOT NULL,
  sha       TEXT,
  summary   TEXT
);

CREATE INDEX artifacts_task_idx ON artifacts(task_id);

CREATE TABLE events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT NOT NULL REFERENCES runs(id),
  ts            TEXT NOT NULL,
  source        TEXT NOT NULL,
  type          TEXT NOT NULL,
  payload_json  TEXT
);

CREATE INDEX events_run_idx ON events(run_id);
CREATE INDEX events_run_ts_idx ON events(run_id, ts);
CREATE INDEX events_type_idx ON events(type);

CREATE TABLE checkpoints (
  id        TEXT PRIMARY KEY,
  run_id    TEXT NOT NULL REFERENCES runs(id),
  kind      TEXT NOT NULL,
  status    TEXT NOT NULL,
  prompt    TEXT NOT NULL,
  response  TEXT
);

CREATE INDEX checkpoints_run_status_idx ON checkpoints(run_id, status);

CREATE TABLE costs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL REFERENCES runs(id),
  agent_id    TEXT REFERENCES agents(id),
  provider    TEXT NOT NULL,
  tokens_in   INTEGER NOT NULL,
  tokens_out  INTEGER NOT NULL,
  usd         REAL NOT NULL,
  model       TEXT NOT NULL,
  ts          TEXT NOT NULL,
  task_id     TEXT REFERENCES tasks(id)
);

CREATE INDEX costs_run_idx ON costs(run_id);
CREATE INDEX costs_agent_idx ON costs(agent_id);
CREATE INDEX costs_task_idx ON costs(task_id);

CREATE TABLE rate_table (
  provider             TEXT NOT NULL,
  model                TEXT NOT NULL,
  tokens_in_per_usd    REAL NOT NULL,
  tokens_out_per_usd   REAL NOT NULL,
  effective_from       TEXT NOT NULL,
  PRIMARY KEY (provider, model, effective_from)
);

CREATE TABLE prd_runs (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(id),
  frozen_at    TEXT NOT NULL,
  prd_path     TEXT NOT NULL,
  prompt_path  TEXT NOT NULL
);

CREATE INDEX prd_runs_run_idx ON prd_runs(run_id);

CREATE TABLE prd_tasks (
  id              TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES runs(id),
  prd_run_id      TEXT NOT NULL REFERENCES prd_runs(id),
  idx             INTEGER NOT NULL,
  text            TEXT NOT NULL,
  status          TEXT NOT NULL,
  attempt_count   INTEGER NOT NULL DEFAULT 0,
  started_at      TEXT,
  finished_at     TEXT
);

CREATE INDEX prd_tasks_run_idx ON prd_tasks(run_id);
CREATE INDEX prd_tasks_run_status_idx ON prd_tasks(run_id, status);
CREATE UNIQUE INDEX prd_tasks_prd_idx_idx ON prd_tasks(prd_run_id, idx);

CREATE TABLE log_lines (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id       TEXT NOT NULL REFERENCES runs(id),
  ts           TEXT NOT NULL,
  source       TEXT NOT NULL,
  stream       TEXT NOT NULL,
  text         TEXT NOT NULL
);

CREATE INDEX log_lines_run_idx ON log_lines(run_id);
CREATE INDEX log_lines_run_id_idx ON log_lines(run_id, id);

CREATE TABLE cost_ticks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id       TEXT NOT NULL REFERENCES runs(id),
  ts           TEXT NOT NULL,
  provider     TEXT NOT NULL,
  model        TEXT NOT NULL,
  tokens_in    INTEGER NOT NULL,
  tokens_out   INTEGER NOT NULL,
  usd          REAL NOT NULL
);

CREATE INDEX cost_ticks_run_idx ON cost_ticks(run_id);
CREATE INDEX cost_ticks_run_id_idx ON cost_ticks(run_id, id);

INSERT INTO _migrations (name, applied_at) VALUES
  ('001_initial', '2026-06-01T00:00:01.000Z'),
  ('002_prd_runs', '2026-06-01T00:00:02.000Z'),
  ('003_prd_tasks', '2026-06-01T00:00:03.000Z'),
  ('004_log_lines', '2026-06-01T00:00:04.000Z'),
  ('005_cost_ticks', '2026-06-01T00:00:05.000Z'),
  ('006_cost_task_attribution', '2026-06-01T00:00:06.000Z'),
  ('007_remove_budget_columns', '2026-06-01T00:00:07.000Z');

INSERT INTO projects (id, name, root_path, created_at, config_json) VALUES
  ('project-legacy', 'Frozen v7 project', '/srv/beaver/legacy',
   '2026-06-02T01:00:00.000Z', '{"mode":"terminal"}');

INSERT INTO runs
  (id, project_id, goal, status, started_at, ended_at, spent_usd)
VALUES
  ('run-legacy', 'project-legacy', 'Preserve a v7 workspace', 'RUNNING',
   '2026-06-02T01:01:00.000Z', NULL, 1.375);

INSERT INTO plans
  (id, run_id, version, parent_version, modified_by, content_path)
VALUES
  ('plan-legacy-v1', 'run-legacy', 1, NULL, 'operator',
   '/srv/beaver/legacy/.beaver/plans/plan-v1.json');

INSERT INTO tasks
  (id, run_id, parent_id, role, status, depends_on_json, spent_usd)
VALUES
  ('task-legacy', 'run-legacy', NULL, 'coder', 'RUNNING', '[]', 1.125);

INSERT INTO agents
  (id, task_id, provider, worktree_path, branch, status, spent_usd)
VALUES
  ('agent-legacy', 'task-legacy', 'claude',
   '/srv/beaver/legacy/.beaver/worktrees/task-legacy',
   'beaver/run-legacy/task-legacy', 'RUNNING', 0.875);

INSERT INTO artifacts (id, task_id, kind, path, sha, summary) VALUES
  ('artifact-legacy', 'task-legacy', 'patch',
   '/srv/beaver/legacy/.beaver/artifacts/task-legacy.patch',
   'sha256:legacy-artifact', 'Frozen v7 patch artifact');

INSERT INTO events (id, run_id, ts, source, type, payload_json) VALUES
  (41, 'run-legacy', '2026-06-02T01:02:00.000Z', 'orchestrator',
   'state.transition', '{"from":"PLANNING","to":"EXECUTING"}');

INSERT INTO checkpoints (id, run_id, kind, status, prompt, response) VALUES
  ('checkpoint-open', 'run-legacy', 'plan-approval', 'pending',
   'Approve the frozen plan?', NULL),
  ('checkpoint-decided', 'run-legacy', 'final-review', 'answered',
   'Accept the completed run?', 'approve');

INSERT INTO costs
  (id, run_id, agent_id, provider, tokens_in, tokens_out, usd, model, ts, task_id)
VALUES
  (17, 'run-legacy', 'agent-legacy', 'anthropic', 1200, 350, 0.875,
   'claude-sonnet-4', '2026-06-02T01:03:00.000Z', 'task-legacy');

INSERT INTO rate_table
  (provider, model, tokens_in_per_usd, tokens_out_per_usd, effective_from)
VALUES
  ('anthropic', 'claude-sonnet-4', 333333.333, 66666.667,
   '2026-06-01T00:00:00.000Z');

INSERT INTO prd_runs (id, run_id, frozen_at, prd_path, prompt_path) VALUES
  ('prd-run-legacy', 'run-legacy', '2026-06-02T01:01:30.000Z',
   '/srv/beaver/legacy/.beaver/prd.md',
   '/srv/beaver/legacy/.beaver/PROMPT.md');

INSERT INTO prd_tasks
  (id, run_id, prd_run_id, idx, text, status, attempt_count, started_at, finished_at)
VALUES
  ('prd-task-legacy', 'run-legacy', 'prd-run-legacy', 0,
   'Keep legacy data queryable after upgrade', 'running', 1,
   '2026-06-02T01:02:30.000Z', NULL);

INSERT INTO log_lines (id, run_id, ts, source, stream, text) VALUES
  (5, 'run-legacy', '2026-06-02T01:02:40.000Z', 'coder', 'stdout',
   'legacy worker is running');

INSERT INTO cost_ticks
  (id, run_id, ts, provider, model, tokens_in, tokens_out, usd)
VALUES
  (9, 'run-legacy', '2026-06-02T01:03:00.000Z', 'anthropic',
   'claude-sonnet-4', 1200, 350, 0.875);

COMMIT;
