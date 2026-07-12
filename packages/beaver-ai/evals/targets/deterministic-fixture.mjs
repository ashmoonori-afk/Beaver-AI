import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const MAX_STDIN_BYTES = 1_048_576;

function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite fixture number');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  throw new TypeError('unsupported fixture value');
}

function sha256Digest(value) {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

async function readStdin() {
  const chunks = [];
  let byteLength = 0;
  for await (const raw of process.stdin) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    byteLength += chunk.byteLength;
    if (byteLength > MAX_STDIN_BYTES) throw new Error('fixture stdin limit exceeded');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createReceipt(input, observation) {
  const body = {
    specVersion: 'beaver.eval.target-receipt/v1',
    inputDigest: sha256Digest(input),
    receiptId: 'deterministic-fixture',
    observationDigest: sha256Digest(observation),
  };
  return { ...body, receiptDigest: sha256Digest(body) };
}

const input = JSON.parse(await readStdin());
if (
  input?.specVersion !== 'beaver.eval.target-input/v1' ||
  typeof input?.task?.artifactId !== 'string' ||
  !Array.isArray(input?.capabilityContext)
) {
  throw new Error('invalid deterministic fixture input');
}
const mode = input.task.artifactId.replace(/^fixture-/, '');
const observation = {
  topLevelKeys: Object.keys(input).sort(),
  hasAmbientCredentialEnvironment: Object.keys(process.env).some((key) =>
    /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY)/i.test(key),
  ),
  homeAndTmpAreIsolated:
    typeof process.env.HOME === 'string' &&
    typeof process.env.TMPDIR === 'string' &&
    process.env.HOME !== process.env.USERPROFILE &&
    process.env.HOME.endsWith('/home') &&
    process.env.TMPDIR.endsWith('/tmp'),
};

if (mode === 'timeout') {
  setInterval(() => undefined, 1_000);
} else if (mode === 'tree-timeout') {
  process.on('SIGTERM', () => undefined);
  const heartbeatResource = input.capabilityContext
    .flatMap(({ resources }) => resources)
    .find((resource) => resource.startsWith('heartbeat:'));
  const heartbeatPath = heartbeatResource?.slice('heartbeat:'.length);
  const heartbeatCode =
    heartbeatPath === undefined
      ? "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"
      : `const fs=require('node:fs');const p=${JSON.stringify(heartbeatPath)};process.on('SIGTERM',()=>{});setInterval(()=>fs.appendFileSync(p,'.'),20)`;
  spawn(process.execPath, ['-e', heartbeatCode], { detached: false, stdio: 'ignore' });
  setInterval(() => undefined, 1_000);
} else if (mode === 'tree-leak') {
  const leakedChild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    detached: false,
    stdio: 'ignore',
  });
  leakedChild.unref();
  process.stdout.write(canonicalJson(createReceipt(input, observation)));
} else if (mode === 'malformed') {
  process.stdout.write('{malformed');
} else if (mode === 'output-limit') {
  process.stdout.write('x'.repeat(32_768));
} else {
  const receipt = createReceipt(input, observation);
  process.stdout.write(
    canonicalJson(
      mode === 'tamper' ? { ...receipt, inputDigest: `sha256:${'0'.repeat(64)}` } : receipt,
    ),
  );
}
