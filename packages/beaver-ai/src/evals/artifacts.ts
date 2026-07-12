import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { z, type ZodType } from 'zod';

import { canonicalJson, sha256Digest } from './canonical.js';
import { ProcessTerminationV1Schema, TargetFailureCodeSchema } from './runner.js';
import {
  ArtifactRefV1Schema,
  ReferenceSchema,
  Sha256Schema,
  TimestampSchema,
  type ArtifactRefV1,
} from './schema.js';

export const SAFE_ARTIFACT_SPEC_VERSION = 'beaver.eval.safe-artifact/v1' as const;
export const DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION =
  'beaver.eval.deterministic-outcome-artifact/v1' as const;
export const EXECUTION_REPORT_ARTIFACT_SPEC_VERSION =
  'beaver.eval.execution-report-artifact/v1' as const;
export const SafeArtifactTypeSchema = z.enum([
  'deterministic-target-outcome',
  'eval-execution-report',
]);

const RunnerOutcomeArtifactContentV1Schema = z.strictObject({
  specVersion: z.literal(DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION),
  outcome: z.enum([
    'completed',
    'process-failed',
    'timeout',
    'output-limit',
    'aborted',
    'malformed-output',
    'tampered-output',
    'spawn-failed',
  ]),
  targetInputDigest: Sha256Schema,
  evaluatorCaseDigest: Sha256Schema,
  stdoutDigest: Sha256Schema,
  stderrDigest: Sha256Schema,
  stdoutBytes: z.number().int().nonnegative().safe(),
  stderrBytes: z.number().int().nonnegative().safe(),
  exitCode: z.number().int().nullable(),
  signal: z
    .string()
    .regex(/^SIG[A-Z0-9]+$/)
    .max(32)
    .nullable(),
  termination: ProcessTerminationV1Schema,
  failureCode: TargetFailureCodeSchema.nullable(),
  receipt: z
    .strictObject({
      inputDigest: Sha256Schema,
      observationDigest: Sha256Schema,
      receiptDigest: Sha256Schema,
    })
    .nullable(),
});

const UnsupportedOutcomeArtifactContentV1Schema = z.strictObject({
  specVersion: z.literal(DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION),
  outcome: z.literal('unsupported'),
  caseIdDigest: Sha256Schema,
  reason: z.literal('POSIX_PROCESS_GROUP_REQUIRED'),
});

export const DeterministicOutcomeArtifactContentV1Schema = z.discriminatedUnion('outcome', [
  RunnerOutcomeArtifactContentV1Schema,
  UnsupportedOutcomeArtifactContentV1Schema,
]);
export type DeterministicOutcomeArtifactContentV1 = z.infer<
  typeof DeterministicOutcomeArtifactContentV1Schema
>;

export function calculateDeterministicOutcomeSemanticDigest(
  content: DeterministicOutcomeArtifactContentV1,
): `sha256:${string}` {
  return sha256Digest(DeterministicOutcomeArtifactContentV1Schema.parse(content));
}

export const DeterministicOutcomeArtifactPayloadV1Schema = z
  .intersection(
    DeterministicOutcomeArtifactContentV1Schema,
    z.strictObject({ semanticOutcomeDigest: Sha256Schema }).passthrough(),
  )
  .superRefine((payload, context) => {
    const { semanticOutcomeDigest, ...content } = payload;
    if (
      semanticOutcomeDigest !==
      calculateDeterministicOutcomeSemanticDigest(
        DeterministicOutcomeArtifactContentV1Schema.parse(content),
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['semanticOutcomeDigest'],
        message: 'semantic outcome digest does not match the stable artifact content',
      });
    }
    if (payload.outcome !== 'unsupported') {
      const completed = payload.outcome === 'completed';
      if (
        completed !== (payload.receipt !== null) ||
        completed !== (payload.failureCode === null)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['outcome'],
          message: 'completed requires a receipt and no failure code; failures require the inverse',
        });
      }
    }
  });
export type DeterministicOutcomeArtifactPayloadV1 = z.infer<
  typeof DeterministicOutcomeArtifactPayloadV1Schema
>;

export const ExecutionReportArtifactPayloadV1Schema = z.strictObject({
  specVersion: z.literal(EXECUTION_REPORT_ARTIFACT_SPEC_VERSION),
  executionIdDigest: Sha256Schema,
  semanticResultDigest: Sha256Schema,
  registryDigest: Sha256Schema,
  lane: z.enum(['DF-0', 'DF-4']),
  supportDigest: Sha256Schema,
  cases: z.array(
    z.strictObject({
      caseIdDigest: Sha256Schema,
      passed: z.boolean(),
      semanticOutcomeDigest: Sha256Schema,
      outcomeArtifactDigest: Sha256Schema,
    }),
  ),
  summary: z.strictObject({
    scheduled: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  status: z.enum(['passed', 'failed', 'unsupported']),
  unsupportedCapabilitiesDigest: Sha256Schema,
  claimScopeDigest: Sha256Schema,
  knownLimitationsDigest: Sha256Schema,
});
export type ExecutionReportArtifactPayloadV1 = z.infer<
  typeof ExecutionReportArtifactPayloadV1Schema
>;

const SafeArtifactRedactionV1Schema = z.strictObject({
  classification: z.literal('metadata-only'),
  rawSecretsPresent: z.literal(false),
  rawCredentialsPresent: z.literal(false),
  rawPromptsPresent: z.literal(false),
  rawToolBodiesPresent: z.literal(false),
});
const SafeArtifactEnvelopeCommonShape = {
  specVersion: z.literal(SAFE_ARTIFACT_SPEC_VERSION),
  artifactId: ReferenceSchema,
  createdAt: TimestampSchema,
  redaction: SafeArtifactRedactionV1Schema,
  payloadDigest: Sha256Schema,
} as const;

export const SafeArtifactEnvelopeV1Schema = z.union([
  z.strictObject({
    ...SafeArtifactEnvelopeCommonShape,
    artifactType: z.literal('deterministic-target-outcome'),
    payload: DeterministicOutcomeArtifactPayloadV1Schema,
  }),
  z.strictObject({
    ...SafeArtifactEnvelopeCommonShape,
    artifactType: z.literal('eval-execution-report'),
    payload: ExecutionReportArtifactPayloadV1Schema,
  }),
]);
export type SafeArtifactEnvelopeV1 = z.infer<typeof SafeArtifactEnvelopeV1Schema>;

export class EvalArtifactContractError extends Error {
  override readonly name = 'EvalArtifactContractError';

  constructor(
    readonly code:
      | 'RAW_SECRET_FIELD'
      | 'SECRET_PATTERN'
      | 'DIGEST_MISMATCH'
      | 'NON_CANONICAL'
      | 'ARTIFACT_TOO_LARGE'
      | 'UNSAFE_PATH',
    readonly fieldPath?: string,
  ) {
    super(
      `eval artifact contract rejected: ${code}${fieldPath === undefined ? '' : ` at ${fieldPath}`}`,
    );
  }
}

interface WriteSafeArtifactBaseOptions {
  readonly rootDirectory: string;
  readonly createdAt: string;
}

export type WriteSafeArtifactOptions = WriteSafeArtifactBaseOptions &
  (
    | {
        readonly artifactType: 'deterministic-target-outcome';
        readonly payload: DeterministicOutcomeArtifactPayloadV1;
      }
    | {
        readonly artifactType: 'eval-execution-report';
        readonly payload: ExecutionReportArtifactPayloadV1;
      }
  );

const RAW_FIELD_PATTERN =
  /(?:authorization|password|passwd|api[_-]?key|(?:access|refresh|session)[_-]?token|credential|private[_-]?key|secret[_-]?value|raw(?:prompt|content|body|diff|artifact)?)/i;
const SAFE_DERIVED_FIELD_PATTERN = /(?:digest|hash|hmac|ref|refs|count|counts|present)$/i;
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|github_pat)_[A-Za-z0-9_]{16,}\b/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
] as const;
const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1_048_576;

function assertMetadataOnly(value: unknown, fieldPath = '$'): void {
  if (typeof value === 'string') {
    if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
      throw new EvalArtifactContractError('SECRET_PATTERN', fieldPath);
    }
    return;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertMetadataOnly(entry, `${fieldPath}/${index}`));
    return;
  }
  if (typeof value !== 'object') return;

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = `${fieldPath}/${key}`;
    if (
      RAW_FIELD_PATTERN.test(key) &&
      !SAFE_DERIVED_FIELD_PATTERN.test(key) &&
      entry !== false &&
      entry !== null &&
      entry !== 0
    ) {
      throw new EvalArtifactContractError('RAW_SECRET_FIELD', nextPath);
    }
    assertMetadataOnly(entry, nextPath);
  }
}

function artifactPath(rootDirectory: string, digest: string): string {
  const hex = Sha256Schema.parse(digest).slice('sha256:'.length);
  return path.join(rootDirectory, 'sha256', `${hex}.json`);
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

async function assertRegularNoFollow(targetPath: string): Promise<void> {
  const stat = await fs.lstat(targetPath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new EvalArtifactContractError('UNSAFE_PATH');
}

async function readNoFollow(targetPath: string): Promise<string> {
  await assertRegularNoFollow(targetPath);
  const handle = await fs.open(targetPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function prepareArtifactDirectory(rootDirectory: string): Promise<string> {
  await fs.mkdir(rootDirectory, { recursive: true, mode: 0o700 });
  const rootStat = await fs.lstat(rootDirectory);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new EvalArtifactContractError('UNSAFE_PATH');
  }
  const realRoot = await fs.realpath(rootDirectory);
  const directory = path.join(realRoot, 'sha256');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = await fs.lstat(directory);
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new EvalArtifactContractError('UNSAFE_PATH');
  }
  const realDirectory = await fs.realpath(directory);
  if (!isContained(realRoot, realDirectory)) throw new EvalArtifactContractError('UNSAFE_PATH');
  return realDirectory;
}

async function assertStableDirectory(directory: string): Promise<void> {
  const stat = await fs.lstat(directory);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (await fs.realpath(directory)) !== directory
  ) {
    throw new EvalArtifactContractError('UNSAFE_PATH');
  }
}

async function verifyExisting(targetPath: string, bytes: string, digest: string): Promise<boolean> {
  try {
    const existing = await readNoFollow(targetPath);
    if (
      sha256Digest(JSON.parse(existing) as unknown) !== digest ||
      canonicalJson(JSON.parse(existing)) !== existing
    ) {
      throw new EvalArtifactContractError('DIGEST_MISMATCH');
    }
    if (existing !== bytes) throw new EvalArtifactContractError('DIGEST_MISMATCH');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function writeSafeArtifact(options: WriteSafeArtifactOptions): Promise<ArtifactRefV1> {
  let parsedPayload: DeterministicOutcomeArtifactPayloadV1 | ExecutionReportArtifactPayloadV1;
  let semanticDigest: string;
  if (options.artifactType === 'deterministic-target-outcome') {
    parsedPayload = DeterministicOutcomeArtifactPayloadV1Schema.parse(options.payload);
    semanticDigest = parsedPayload.semanticOutcomeDigest;
  } else {
    parsedPayload = ExecutionReportArtifactPayloadV1Schema.parse(options.payload);
    semanticDigest = parsedPayload.semanticResultDigest;
  }
  assertMetadataOnly(parsedPayload);
  const payload = parsedPayload;
  const artifactId = `${options.artifactType === 'deterministic-target-outcome' ? 'outcome' : 'report'}-${semanticDigest.slice('sha256:'.length, 'sha256:'.length + 32)}`;
  const envelope = SafeArtifactEnvelopeV1Schema.parse({
    specVersion: SAFE_ARTIFACT_SPEC_VERSION,
    artifactId,
    artifactType: options.artifactType,
    createdAt: options.createdAt,
    redaction: {
      classification: 'metadata-only',
      rawSecretsPresent: false,
      rawCredentialsPresent: false,
      rawPromptsPresent: false,
      rawToolBodiesPresent: false,
    },
    payloadDigest: sha256Digest(payload),
    payload,
  });
  const bytes = canonicalJson(envelope);
  const byteLength = Buffer.byteLength(bytes, 'utf8');
  if (byteLength > DEFAULT_MAX_ARTIFACT_BYTES) {
    throw new EvalArtifactContractError('ARTIFACT_TOO_LARGE');
  }
  const digest = sha256Digest(envelope);
  const directory = await prepareArtifactDirectory(options.rootDirectory);
  const targetPath = path.join(directory, `${digest.slice('sha256:'.length)}.json`);

  if (!(await verifyExisting(targetPath, bytes, digest))) {
    await assertStableDirectory(directory);
    const temporaryPath = path.join(
      directory,
      `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    const handle = await fs.open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(bytes, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertRegularNoFollow(temporaryPath);
    try {
      await assertStableDirectory(directory);
      await fs.rename(temporaryPath, targetPath);
      await assertRegularNoFollow(targetPath);
      if (!isContained(directory, await fs.realpath(targetPath))) {
        throw new EvalArtifactContractError('UNSAFE_PATH');
      }
      const directoryHandle = await fs.open(directory, 'r');
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } catch (error) {
      await fs.rm(temporaryPath, { force: true });
      throw error;
    }
  }

  // Re-read after publication so a racing replacement or partial external write
  // cannot be acknowledged as a successfully stored content-addressed artifact.
  if (!(await verifyExisting(targetPath, bytes, digest))) {
    throw new EvalArtifactContractError('DIGEST_MISMATCH');
  }

  return ArtifactRefV1Schema.parse({
    artifactId,
    digest,
    byteLength,
    mediaType: 'application/vnd.beaver.eval.safe-artifact+json',
    encrypted: false,
  });
}

export async function readSafeArtifact<T>(
  rootDirectory: string,
  reference: ArtifactRefV1,
  payloadSchema: ZodType<T>,
): Promise<{ readonly envelope: SafeArtifactEnvelopeV1; readonly payload: T }> {
  const parsedReference = ArtifactRefV1Schema.parse(reference);
  if (parsedReference.byteLength > DEFAULT_MAX_ARTIFACT_BYTES) {
    throw new EvalArtifactContractError('ARTIFACT_TOO_LARGE');
  }
  const targetPath = artifactPath(rootDirectory, parsedReference.digest);
  const directory = await prepareArtifactDirectory(rootDirectory);
  await assertStableDirectory(directory);
  const safeTargetPath = path.join(directory, path.basename(targetPath));
  const bytes = await readNoFollow(safeTargetPath);
  if (Buffer.byteLength(bytes, 'utf8') !== parsedReference.byteLength) {
    throw new EvalArtifactContractError('DIGEST_MISMATCH');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes) as unknown;
  } catch {
    throw new EvalArtifactContractError('NON_CANONICAL');
  }
  if (canonicalJson(raw) !== bytes) throw new EvalArtifactContractError('NON_CANONICAL');
  const envelope = SafeArtifactEnvelopeV1Schema.parse(raw);
  if (
    sha256Digest(envelope) !== parsedReference.digest ||
    sha256Digest(envelope.payload) !== envelope.payloadDigest
  ) {
    throw new EvalArtifactContractError('DIGEST_MISMATCH');
  }
  if (
    parsedReference.mediaType !== 'application/vnd.beaver.eval.safe-artifact+json' ||
    parsedReference.encrypted !== false ||
    parsedReference.artifactId !== envelope.artifactId
  ) {
    throw new EvalArtifactContractError('DIGEST_MISMATCH');
  }
  assertMetadataOnly(envelope.payload);
  return { envelope, payload: payloadSchema.parse(envelope.payload) };
}
