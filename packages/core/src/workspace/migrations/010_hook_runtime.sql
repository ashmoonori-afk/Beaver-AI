-- beaver:migration-transaction: runner
-- Provider-native hook attestation runtime.
--
-- Bearer tokens, one-time nonces, and native hook payloads are deliberately
-- absent from this schema. Only domain-separated SHA-256 digests cross the
-- durable boundary. A hook identity is derived from the token-backed session;
-- native stdin never supplies run, node, attempt, invocation, or effect IDs.

ALTER TABLE provider_invocations
  ADD COLUMN provider_session_expires_at TEXT;

CREATE TRIGGER provider_invocations_session_deadline_insert
BEFORE INSERT ON provider_invocations
WHEN NEW.provider_session_expires_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'provider session deadline is established only at durable start');
END;

CREATE TRIGGER provider_invocations_session_deadline_transition
BEFORE UPDATE OF provider_session_expires_at ON provider_invocations
WHEN NEW.provider_session_expires_at IS NOT NULL AND (
  OLD.status <> 'PREPARED' OR NEW.status <> 'RUNNING' OR
  OLD.provider_session_expires_at IS NOT NULL OR
  NEW.provider_session_id IS NULL OR NEW.provider_process_id IS NULL OR
  NEW.provider_process_ref IS NULL OR NEW.started_at IS NULL OR
  julianday(NEW.provider_session_expires_at) IS NULL OR
  julianday(NEW.provider_session_expires_at) <= julianday(NEW.started_at) OR
  NOT EXISTS (
    SELECT 1
    FROM node_attempts AS attempt
    WHERE attempt.id = NEW.attempt_id
      AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
      AND attempt.lease_expires_at IS NOT NULL
      AND julianday(NEW.provider_session_expires_at) <= julianday(attempt.lease_expires_at)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid provider session deadline authority');
END;

CREATE TRIGGER provider_invocations_session_deadline_immutable
BEFORE UPDATE OF provider_session_expires_at ON provider_invocations
WHEN OLD.provider_session_expires_at IS NOT NULL AND
     NEW.provider_session_expires_at IS NOT OLD.provider_session_expires_at
BEGIN
  SELECT RAISE(ABORT, 'provider session deadline is immutable');
END;

CREATE TABLE hook_manifests (
  id                            TEXT PRIMARY KEY,
  schema_version                TEXT NOT NULL CHECK (schema_version = 'beaver.hook-manifest/v1'),
  manifest_id                   TEXT NOT NULL,
  manifest_version              TEXT NOT NULL,
  provider                      TEXT NOT NULL,
  hook_name                     TEXT NOT NULL,
  delivery_mode                 TEXT NOT NULL CHECK (
    delivery_mode IN ('nonce-capable', 'static-session')
  ),
  identity_scope                TEXT NOT NULL CHECK (
    identity_scope IN ('invocation', 'effect')
  ),
  native_payload_schema_digest  TEXT NOT NULL,
  canonical_json                TEXT NOT NULL CHECK (json_valid(canonical_json) = 1),
  manifest_digest               TEXT NOT NULL UNIQUE,
  created_at                    TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL),
  UNIQUE(manifest_id, manifest_version)
);

CREATE TRIGGER hook_manifests_contract_insert
BEFORE INSERT ON hook_manifests
WHEN
  length(NEW.manifest_digest) <> 71 OR
  substr(NEW.manifest_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.manifest_digest, 8) GLOB '*[^0-9a-f]*' OR
  length(NEW.native_payload_schema_digest) <> 71 OR
  substr(NEW.native_payload_schema_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.native_payload_schema_digest, 8) GLOB '*[^0-9a-f]*' OR
  json_extract(NEW.canonical_json, '$.schemaVersion') IS NOT NEW.schema_version OR
  json_extract(NEW.canonical_json, '$.manifestId') IS NOT NEW.manifest_id OR
  json_extract(NEW.canonical_json, '$.manifestVersion') IS NOT NEW.manifest_version OR
  json_extract(NEW.canonical_json, '$.provider') IS NOT NEW.provider OR
  json_extract(NEW.canonical_json, '$.hookName') IS NOT NEW.hook_name OR
  json_extract(NEW.canonical_json, '$.deliveryMode') IS NOT NEW.delivery_mode OR
  json_extract(NEW.canonical_json, '$.identityScope') IS NOT NEW.identity_scope OR
  json_extract(NEW.canonical_json, '$.nativePayloadSchemaDigest')
    IS NOT NEW.native_payload_schema_digest
BEGIN
  SELECT RAISE(ABORT, 'invalid hook manifest contract');
END;

CREATE TRIGGER hook_manifests_immutable_update
BEFORE UPDATE ON hook_manifests
BEGIN
  SELECT RAISE(ABORT, 'hook manifests are immutable');
END;

CREATE TRIGGER hook_manifests_immutable_delete
BEFORE DELETE ON hook_manifests
BEGIN
  SELECT RAISE(ABORT, 'hook manifests are immutable');
END;

CREATE TABLE provider_hook_sessions (
  id                              TEXT PRIMARY KEY,
  token_digest                    TEXT NOT NULL UNIQUE,
  run_id                          TEXT NOT NULL REFERENCES runs(id),
  node_run_id                     TEXT NOT NULL REFERENCES node_runs(id),
  attempt_id                      TEXT NOT NULL REFERENCES node_attempts(id),
  invocation_id                   TEXT NOT NULL REFERENCES provider_invocations(id),
  provider_session_id             TEXT NOT NULL,
  child_process_id                INTEGER NOT NULL CHECK (child_process_id > 0),
  child_process_start_marker      TEXT NOT NULL,
  workspace_id                    TEXT NOT NULL REFERENCES attempt_workspaces(id),
  workspace_realpath              TEXT NOT NULL,
  attempt_lease_owner             TEXT NOT NULL,
  attempt_lease_epoch             INTEGER NOT NULL CHECK (attempt_lease_epoch >= 1),
  attempt_lease_expires_at_issue  TEXT NOT NULL,
  invocation_session_expires_at   TEXT NOT NULL,
  hook_manifest_id                TEXT NOT NULL REFERENCES hook_manifests(id),
  hook_manifest_digest            TEXT NOT NULL,
  status                          TEXT NOT NULL CHECK (
    status IN ('ACTIVE', 'REVOKED', 'EXPIRED')
  ),
  issued_at                       TEXT NOT NULL,
  expires_at                      TEXT NOT NULL,
  terminal_at                     TEXT,
  terminal_authority              TEXT CHECK (
    terminal_authority IN (
      'LIVE_ATTEMPT_FENCE', 'RECOVERY_SUPERSESSION', 'CLOCK_EXPIRY'
    )
  ),
  terminal_reason                 TEXT,
  UNIQUE(invocation_id, id)
);

CREATE UNIQUE INDEX provider_hook_sessions_one_active_manifest_idx
  ON provider_hook_sessions(invocation_id, hook_manifest_id)
  WHERE status = 'ACTIVE';
CREATE INDEX provider_hook_sessions_attempt_idx
  ON provider_hook_sessions(attempt_id, status, expires_at);
CREATE INDEX provider_hook_sessions_token_idx
  ON provider_hook_sessions(token_digest, status);

CREATE TRIGGER provider_hook_sessions_contract_insert
BEFORE INSERT ON provider_hook_sessions
WHEN
  NEW.status <> 'ACTIVE' OR
  NEW.terminal_at IS NOT NULL OR
  NEW.terminal_authority IS NOT NULL OR
  NEW.terminal_reason IS NOT NULL OR
  length(NEW.token_digest) <> 71 OR
  substr(NEW.token_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.token_digest, 8) GLOB '*[^0-9a-f]*' OR
  julianday(NEW.issued_at) IS NULL OR
  julianday(NEW.expires_at) IS NULL OR
  julianday(NEW.attempt_lease_expires_at_issue) IS NULL OR
  julianday(NEW.invocation_session_expires_at) IS NULL OR
  julianday(NEW.expires_at) <= julianday(NEW.issued_at) OR
  julianday(NEW.expires_at) > julianday(NEW.attempt_lease_expires_at_issue) OR
  julianday(NEW.expires_at) > julianday(NEW.invocation_session_expires_at) OR
  NOT EXISTS (
    SELECT 1
    FROM provider_invocations AS invocation
    JOIN node_attempts AS attempt ON attempt.id = invocation.attempt_id
    JOIN node_runs AS node ON node.id = attempt.node_run_id
    JOIN attempt_workspaces AS workspace ON workspace.attempt_id = attempt.id
    JOIN hook_manifests AS manifest ON manifest.id = NEW.hook_manifest_id
    JOIN invocation_snapshots AS snapshot ON snapshot.invocation_id = invocation.id
    WHERE invocation.id = NEW.invocation_id
      AND invocation.run_id = NEW.run_id
      AND invocation.node_run_id = NEW.node_run_id
      AND invocation.attempt_id = NEW.attempt_id
      AND invocation.status = 'RUNNING'
      AND invocation.started_at IS NOT NULL
      AND julianday(NEW.issued_at) >= julianday(invocation.started_at)
      AND invocation.provider_session_id = NEW.provider_session_id
      AND invocation.provider_process_id = NEW.child_process_id
      AND invocation.provider_process_ref = NEW.child_process_start_marker
      AND invocation.provider_session_expires_at = NEW.invocation_session_expires_at
      AND invocation.requested_provider = manifest.provider
      AND node.id = NEW.node_run_id
      AND node.run_id = NEW.run_id
      AND attempt.id = NEW.attempt_id
      AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
      AND attempt.lease_owner = NEW.attempt_lease_owner
      AND attempt.lease_epoch = NEW.attempt_lease_epoch
      AND attempt.lease_expires_at = NEW.attempt_lease_expires_at_issue
      AND julianday(attempt.lease_expires_at) > julianday(NEW.issued_at)
      AND workspace.id = NEW.workspace_id
      AND workspace.worktree_realpath = NEW.workspace_realpath
      AND workspace.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED')
      AND manifest.manifest_digest = NEW.hook_manifest_digest
      AND EXISTS (
        SELECT 1
        FROM json_each(snapshot.harness_manifest_json, '$.hookManifestDigests') AS pinned_hook
        WHERE pinned_hook.value = manifest.manifest_digest
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid provider hook session contract');
END;

CREATE TRIGGER provider_hook_sessions_identity_immutable
BEFORE UPDATE ON provider_hook_sessions
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.token_digest IS NOT OLD.token_digest OR
  NEW.run_id IS NOT OLD.run_id OR
  NEW.node_run_id IS NOT OLD.node_run_id OR
  NEW.attempt_id IS NOT OLD.attempt_id OR
  NEW.invocation_id IS NOT OLD.invocation_id OR
  NEW.provider_session_id IS NOT OLD.provider_session_id OR
  NEW.child_process_id IS NOT OLD.child_process_id OR
  NEW.child_process_start_marker IS NOT OLD.child_process_start_marker OR
  NEW.workspace_id IS NOT OLD.workspace_id OR
  NEW.workspace_realpath IS NOT OLD.workspace_realpath OR
  NEW.attempt_lease_owner IS NOT OLD.attempt_lease_owner OR
  NEW.attempt_lease_epoch IS NOT OLD.attempt_lease_epoch OR
  NEW.attempt_lease_expires_at_issue IS NOT OLD.attempt_lease_expires_at_issue OR
  NEW.invocation_session_expires_at IS NOT OLD.invocation_session_expires_at OR
  NEW.hook_manifest_id IS NOT OLD.hook_manifest_id OR
  NEW.hook_manifest_digest IS NOT OLD.hook_manifest_digest OR
  NEW.issued_at IS NOT OLD.issued_at OR
  NEW.expires_at IS NOT OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'provider hook session identity is immutable');
END;

CREATE TRIGGER provider_hook_sessions_terminal_transition
BEFORE UPDATE ON provider_hook_sessions
WHEN NOT (
  OLD.status = 'ACTIVE' AND
  NEW.status IN ('REVOKED', 'EXPIRED') AND
  NEW.terminal_at IS NOT NULL AND
  julianday(NEW.terminal_at) IS NOT NULL AND
  julianday(NEW.terminal_at) >= julianday(OLD.issued_at) AND
  NEW.terminal_reason IS NOT NULL AND
  length(NEW.terminal_reason) BETWEEN 1 AND 255 AND
  (
    (
      NEW.status = 'EXPIRED' AND
      NEW.terminal_authority = 'CLOCK_EXPIRY' AND
      julianday(NEW.terminal_at) >= julianday(OLD.expires_at)
    ) OR (
      NEW.status = 'REVOKED' AND
      NEW.terminal_authority = 'LIVE_ATTEMPT_FENCE' AND
      EXISTS (
        SELECT 1 FROM node_attempts AS attempt
        WHERE attempt.id = OLD.attempt_id
          AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
          AND attempt.lease_owner = OLD.attempt_lease_owner
          AND attempt.lease_epoch = OLD.attempt_lease_epoch
          AND julianday(attempt.lease_expires_at) > julianday(NEW.terminal_at)
      )
    ) OR (
      NEW.status = 'REVOKED' AND
      NEW.terminal_authority = 'RECOVERY_SUPERSESSION' AND
      (
        EXISTS (
          SELECT 1 FROM node_attempts AS attempt
          WHERE attempt.id = OLD.attempt_id
            AND (
              attempt.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN') OR
              attempt.lease_epoch > OLD.attempt_lease_epoch
            )
        ) OR EXISTS (
          SELECT 1 FROM provider_invocations AS invocation
          WHERE invocation.id = OLD.invocation_id
            AND invocation.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN')
        )
      )
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid provider hook session terminal transition');
END;

CREATE TRIGGER provider_hook_sessions_immutable_delete
BEFORE DELETE ON provider_hook_sessions
BEGIN
  SELECT RAISE(ABORT, 'provider hook sessions are append-only');
END;

CREATE TABLE provider_hook_nonces (
  id                       TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES provider_hook_sessions(id),
  nonce_digest             TEXT NOT NULL UNIQUE,
  effect_receipt_id        TEXT REFERENCES effect_receipts(id),
  issued_at                TEXT NOT NULL,
  expires_at               TEXT NOT NULL,
  consumed_at              TEXT,
  consumer_call_id         TEXT REFERENCES provider_hook_calls(id)
                           DEFERRABLE INITIALLY DEFERRED,
  consumed_payload_digest  TEXT,
  UNIQUE(session_id, id)
);

CREATE INDEX provider_hook_nonces_session_idx
  ON provider_hook_nonces(session_id, expires_at, consumed_at);

CREATE TRIGGER provider_hook_nonces_contract_insert
BEFORE INSERT ON provider_hook_nonces
WHEN
  NEW.consumed_at IS NOT NULL OR
  NEW.consumer_call_id IS NOT NULL OR
  NEW.consumed_payload_digest IS NOT NULL OR
  length(NEW.nonce_digest) <> 71 OR
  substr(NEW.nonce_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.nonce_digest, 8) GLOB '*[^0-9a-f]*' OR
  julianday(NEW.issued_at) IS NULL OR
  julianday(NEW.expires_at) IS NULL OR
  julianday(NEW.expires_at) <= julianday(NEW.issued_at) OR
  NOT EXISTS (
    SELECT 1
    FROM provider_hook_sessions AS session
    JOIN hook_manifests AS manifest ON manifest.id = session.hook_manifest_id
    JOIN provider_invocations AS invocation ON invocation.id = session.invocation_id
    JOIN node_attempts AS attempt ON attempt.id = session.attempt_id
    JOIN attempt_workspaces AS workspace ON workspace.id = session.workspace_id
    WHERE session.id = NEW.session_id
      AND session.status = 'ACTIVE'
      AND manifest.delivery_mode = 'nonce-capable'
      AND invocation.status = 'RUNNING'
      AND invocation.provider_session_id = session.provider_session_id
      AND invocation.provider_process_id = session.child_process_id
      AND invocation.provider_process_ref = session.child_process_start_marker
      AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
      AND attempt.lease_owner = session.attempt_lease_owner
      AND attempt.lease_epoch = session.attempt_lease_epoch
      AND julianday(attempt.lease_expires_at) >= julianday(session.expires_at)
      AND workspace.worktree_realpath = session.workspace_realpath
      AND workspace.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED')
      AND julianday(NEW.issued_at) >= julianday(session.issued_at)
      AND julianday(NEW.expires_at) <= julianday(session.expires_at)
      AND (
        (manifest.identity_scope = 'invocation' AND NEW.effect_receipt_id IS NULL) OR
        (manifest.identity_scope = 'effect' AND EXISTS (
          SELECT 1 FROM effect_receipts AS effect
          WHERE effect.id = NEW.effect_receipt_id
            AND effect.run_id = session.run_id
            AND effect.node_run_id = session.node_run_id
            AND effect.attempt_id = session.attempt_id
            AND effect.invocation_id = session.invocation_id
            AND effect.status = 'PREPARED'
            AND julianday(effect.prepared_at) <= julianday(NEW.issued_at)
        ))
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid provider hook nonce contract');
END;

CREATE TRIGGER provider_hook_nonces_consume_once
BEFORE UPDATE ON provider_hook_nonces
WHEN NOT (
  NEW.id IS OLD.id AND
  NEW.session_id IS OLD.session_id AND
  NEW.nonce_digest IS OLD.nonce_digest AND
  NEW.effect_receipt_id IS OLD.effect_receipt_id AND
  NEW.issued_at IS OLD.issued_at AND
  NEW.expires_at IS OLD.expires_at AND
  OLD.consumed_at IS NULL AND
  OLD.consumer_call_id IS NULL AND
  OLD.consumed_payload_digest IS NULL AND
  NEW.consumed_at IS NOT NULL AND
  julianday(NEW.consumed_at) IS NOT NULL AND
  julianday(NEW.consumed_at) >= julianday(OLD.issued_at) AND
  julianday(NEW.consumed_at) < julianday(OLD.expires_at) AND
  NEW.consumer_call_id IS NOT NULL AND
  length(NEW.consumer_call_id) BETWEEN 1 AND 255 AND
  length(NEW.consumed_payload_digest) = 71 AND
  substr(NEW.consumed_payload_digest, 1, 7) = 'sha256:' AND
  substr(NEW.consumed_payload_digest, 8) NOT GLOB '*[^0-9a-f]*' AND
  EXISTS (
    SELECT 1 FROM provider_hook_sessions AS session
    WHERE session.id = OLD.session_id
      AND session.status = 'ACTIVE'
      AND julianday(NEW.consumed_at) < julianday(session.expires_at)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'provider hook nonce is immutable or already consumed');
END;

CREATE TRIGGER provider_hook_nonces_immutable_delete
BEFORE DELETE ON provider_hook_nonces
BEGIN
  SELECT RAISE(ABORT, 'provider hook nonces are append-only');
END;

-- Static-session hooks cannot prove a one-time call. For effect-scoped hooks,
-- the live runner therefore binds one canonical native payload digest to an
-- already guard-generated effect receipt before the provider can call back.
CREATE TABLE provider_hook_static_effect_bindings (
  id                     TEXT PRIMARY KEY,
  session_id             TEXT NOT NULL REFERENCES provider_hook_sessions(id),
  effect_receipt_id      TEXT NOT NULL REFERENCES effect_receipts(id),
  native_payload_digest  TEXT NOT NULL,
  bound_at               TEXT NOT NULL,
  UNIQUE(session_id, native_payload_digest)
);

CREATE TRIGGER provider_hook_static_effect_bindings_contract_insert
BEFORE INSERT ON provider_hook_static_effect_bindings
WHEN
  length(NEW.native_payload_digest) <> 71 OR
  substr(NEW.native_payload_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.native_payload_digest, 8) GLOB '*[^0-9a-f]*' OR
  julianday(NEW.bound_at) IS NULL OR
  NOT EXISTS (
    SELECT 1
    FROM provider_hook_sessions AS session
    JOIN hook_manifests AS manifest ON manifest.id = session.hook_manifest_id
    JOIN provider_invocations AS invocation ON invocation.id = session.invocation_id
    JOIN node_attempts AS attempt ON attempt.id = session.attempt_id
    JOIN attempt_workspaces AS workspace ON workspace.id = session.workspace_id
    JOIN effect_receipts AS effect ON effect.id = NEW.effect_receipt_id
    WHERE session.id = NEW.session_id
      AND session.status = 'ACTIVE'
      AND manifest.delivery_mode = 'static-session'
      AND manifest.identity_scope = 'effect'
      AND invocation.status = 'RUNNING'
      AND invocation.provider_session_id = session.provider_session_id
      AND invocation.provider_process_id = session.child_process_id
      AND invocation.provider_process_ref = session.child_process_start_marker
      AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
      AND attempt.lease_owner = session.attempt_lease_owner
      AND attempt.lease_epoch = session.attempt_lease_epoch
      AND julianday(attempt.lease_expires_at) >= julianday(session.expires_at)
      AND workspace.worktree_realpath = session.workspace_realpath
      AND workspace.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED')
      AND julianday(NEW.bound_at) >= julianday(session.issued_at)
      AND julianday(NEW.bound_at) < julianday(session.expires_at)
      AND effect.run_id = session.run_id
      AND effect.node_run_id = session.node_run_id
      AND effect.attempt_id = session.attempt_id
      AND effect.invocation_id = session.invocation_id
      AND effect.status = 'PREPARED'
      AND julianday(effect.prepared_at) <= julianday(NEW.bound_at)
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid static hook effect binding');
END;

CREATE TRIGGER provider_hook_static_effect_bindings_immutable_update
BEFORE UPDATE ON provider_hook_static_effect_bindings
BEGIN
  SELECT RAISE(ABORT, 'static hook effect bindings are immutable');
END;

CREATE TRIGGER provider_hook_static_effect_bindings_immutable_delete
BEFORE DELETE ON provider_hook_static_effect_bindings
BEGIN
  SELECT RAISE(ABORT, 'static hook effect bindings are immutable');
END;

CREATE TABLE provider_hook_calls (
  id                       TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES provider_hook_sessions(id),
  nonce_id                 TEXT REFERENCES provider_hook_nonces(id),
  run_id                   TEXT NOT NULL REFERENCES runs(id),
  node_run_id              TEXT NOT NULL REFERENCES node_runs(id),
  attempt_id               TEXT NOT NULL REFERENCES node_attempts(id),
  invocation_id            TEXT NOT NULL REFERENCES provider_invocations(id),
  effect_receipt_id        TEXT REFERENCES effect_receipts(id),
  attestation_scope        TEXT NOT NULL CHECK (
    attestation_scope IN ('one-time-nonce', 'session')
  ),
  native_payload_digest    TEXT NOT NULL,
  called_at                TEXT NOT NULL,
  UNIQUE(nonce_id)
);

CREATE INDEX provider_hook_calls_session_idx
  ON provider_hook_calls(session_id, called_at, id);
CREATE INDEX provider_hook_calls_invocation_idx
  ON provider_hook_calls(invocation_id, called_at, id);
CREATE INDEX provider_hook_calls_effect_idx
  ON provider_hook_calls(effect_receipt_id, called_at, id)
  WHERE effect_receipt_id IS NOT NULL;

CREATE TRIGGER provider_hook_calls_contract_insert
BEFORE INSERT ON provider_hook_calls
WHEN
  length(NEW.native_payload_digest) <> 71 OR
  substr(NEW.native_payload_digest, 1, 7) <> 'sha256:' OR
  substr(NEW.native_payload_digest, 8) GLOB '*[^0-9a-f]*' OR
  julianday(NEW.called_at) IS NULL OR
  NOT EXISTS (
    SELECT 1
    FROM provider_hook_sessions AS session
    JOIN hook_manifests AS manifest ON manifest.id = session.hook_manifest_id
    JOIN provider_invocations AS invocation ON invocation.id = session.invocation_id
    JOIN node_attempts AS attempt ON attempt.id = session.attempt_id
    JOIN attempt_workspaces AS workspace ON workspace.id = session.workspace_id
    WHERE session.id = NEW.session_id
      AND session.status = 'ACTIVE'
      AND session.run_id = NEW.run_id
      AND session.node_run_id = NEW.node_run_id
      AND session.attempt_id = NEW.attempt_id
      AND session.invocation_id = NEW.invocation_id
      AND invocation.status = 'RUNNING'
      AND invocation.provider_session_id = session.provider_session_id
      AND invocation.provider_process_id = session.child_process_id
      AND invocation.provider_process_ref = session.child_process_start_marker
      AND attempt.status IN ('LEASED', 'RUNNING', 'WAITING')
      AND attempt.lease_owner = session.attempt_lease_owner
      AND attempt.lease_epoch = session.attempt_lease_epoch
      AND julianday(attempt.lease_expires_at) >= julianday(session.expires_at)
      AND workspace.worktree_realpath = session.workspace_realpath
      AND workspace.status IN ('ALLOCATED', 'DIRTY', 'COMMITTED')
      AND julianday(NEW.called_at) >= julianday(session.issued_at)
      AND julianday(NEW.called_at) < julianday(session.expires_at)
      AND (
        (manifest.identity_scope = 'invocation' AND NEW.effect_receipt_id IS NULL) OR
        (manifest.identity_scope = 'effect' AND EXISTS (
          SELECT 1 FROM effect_receipts AS current_effect
          WHERE current_effect.id = NEW.effect_receipt_id
            AND current_effect.run_id = session.run_id
            AND current_effect.node_run_id = session.node_run_id
            AND current_effect.attempt_id = session.attempt_id
            AND current_effect.invocation_id = session.invocation_id
            AND current_effect.status = 'PREPARED'
            AND julianday(current_effect.prepared_at) <= julianday(NEW.called_at)
        ))
      )
      AND (
        (
          NEW.attestation_scope = 'one-time-nonce' AND
          manifest.delivery_mode = 'nonce-capable' AND
          EXISTS (
            SELECT 1 FROM provider_hook_nonces AS nonce
            WHERE nonce.id = NEW.nonce_id
              AND nonce.session_id = session.id
              AND nonce.effect_receipt_id IS NEW.effect_receipt_id
              AND julianday(NEW.called_at) >= julianday(nonce.issued_at)
              AND nonce.consumed_at = NEW.called_at
              AND nonce.consumer_call_id = NEW.id
              AND nonce.consumed_payload_digest = NEW.native_payload_digest
          )
        ) OR (
          NEW.attestation_scope = 'session' AND
          manifest.delivery_mode = 'static-session' AND
          NEW.nonce_id IS NULL AND
          (
            (manifest.identity_scope = 'invocation' AND NEW.effect_receipt_id IS NULL) OR
            (manifest.identity_scope = 'effect' AND EXISTS (
              SELECT 1 FROM provider_hook_static_effect_bindings AS binding
              WHERE binding.session_id = session.id
                AND binding.effect_receipt_id = NEW.effect_receipt_id
                AND binding.native_payload_digest = NEW.native_payload_digest
                AND julianday(NEW.called_at) >= julianday(binding.bound_at)
            ))
          )
        )
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid provider hook call attestation');
END;

CREATE TRIGGER provider_hook_calls_immutable_update
BEFORE UPDATE ON provider_hook_calls
BEGIN
  SELECT RAISE(ABORT, 'provider hook calls are immutable');
END;

CREATE TRIGGER provider_hook_calls_immutable_delete
BEFORE DELETE ON provider_hook_calls
BEGIN
  SELECT RAISE(ABORT, 'provider hook calls are append-only');
END;
