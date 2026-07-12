import fs from 'node:fs';

import {
  HookAttestationError,
  ProviderHookPayloadValidatorRegistry,
  consumeProviderHookNonce,
} from '../hook-attestation.js';
import { closeDb, openDb } from '../../workspace/db.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

const busyTimeoutMs = Number(process.env.BEAVER_TEST_BUSY_TIMEOUT_MS ?? '5000');
const db = openDb({ path: required('BEAVER_TEST_DB'), busyTimeoutMs });
try {
  const schemaDigest = required('BEAVER_TEST_SCHEMA_DIGEST') as `sha256:${string}`;
  const registry = new ProviderHookPayloadValidatorRegistry([
    {
      schemaDigest,
      validate: (payload) => {
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
          throw new Error('expected object');
        }
      },
    },
  ]);
  fs.writeFileSync(required('BEAVER_TEST_READY'), 'ready', { encoding: 'utf8', mode: 0o600 });
  while (!fs.existsSync(required('BEAVER_TEST_GO'))) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  try {
    const call = consumeProviderHookNonce(db, {
      sessionToken: required('BEAVER_TEST_SESSION_TOKEN'),
      nonce: required('BEAVER_TEST_NONCE'),
      nativePayload: { event: 'PreToolUse', race: true },
      validatorRegistry: registry,
      now: required('BEAVER_TEST_NOW'),
      processId: Number(required('BEAVER_TEST_PROCESS_ID')),
      processStartMarker: required('BEAVER_TEST_PROCESS_START'),
      workspaceRealpath: required('BEAVER_TEST_WORKSPACE'),
    });
    process.stdout.write(JSON.stringify({ kind: 'success', callId: call.callId }));
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        kind: 'error',
        code: error instanceof HookAttestationError ? error.code : 'UNEXPECTED',
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
} finally {
  closeDb(db);
}
