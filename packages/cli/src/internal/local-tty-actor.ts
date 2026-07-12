import os from 'node:os';

import { canonicalJson, sha256Id, type TrustedCheckpointActor } from '@beaver-ai/core';

export interface LocalHostIdentity {
  readonly platform: NodeJS.Platform;
  readonly hostname: string;
  readonly userId: string;
}

export interface LocalTtyActorHost {
  isTty(): boolean;
  identity(): LocalHostIdentity;
}

export function createNativeLocalTtyActorHost(): LocalTtyActorHost {
  return Object.freeze({
    isTty: () => process.stdin.isTTY === true,
    identity: () => {
      const user = os.userInfo();
      return Object.freeze({
        platform: process.platform,
        hostname: os.hostname(),
        userId:
          Number.isSafeInteger(user.uid) && user.uid >= 0
            ? `uid:${user.uid}`
            : `user:${user.username}`,
      });
    },
  });
}

/**
 * Build a stable local principal without persisting hostname or OS username.
 * Callers must check `host.isTty()` before claiming `local-tty` authentication.
 */
export function deriveLocalTtyActor(host: LocalTtyActorHost): TrustedCheckpointActor {
  const identity = host.identity();
  const canonicalIdentity = canonicalJson({
    schemaVersion: 'beaver.local-cli-principal/v1',
    platform: identity.platform,
    hostname: requireIdentityPart(identity.hostname, 'hostname'),
    userId: requireIdentityPart(identity.userId, 'userId'),
  });
  const digest = sha256Id(`beaver.local-cli-principal/v1\0${canonicalIdentity}`);
  return Object.freeze({
    principalId: `local:${digest.slice('sha256:'.length)}`,
    authenticationMethod: 'local-tty',
  });
}

function requireIdentityPart(value: string, field: string): string {
  if (value.length === 0 || value.length > 1_024 || value.includes('\0')) {
    throw new Error(`local actor ${field} is invalid`);
  }
  return value;
}
