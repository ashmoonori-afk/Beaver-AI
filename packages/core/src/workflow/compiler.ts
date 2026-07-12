import type { z } from 'zod';
import { parseDocument } from 'yaml';

import { canonicalJson, deepFreeze, sha256Id } from './canonical-json.js';
import {
  WorkflowCompileError,
  type WorkflowCompileIssue,
  type WorkflowCompileIssueCode,
} from './errors.js';
import {
  CompiledWorkflowIRV1Schema,
  SHA256_ID_PATTERN,
  WORKFLOW_API_VERSION,
  WORKFLOW_COMPILER_VERSION,
  WORKFLOW_IR_VERSION,
  WorkflowCapabilitySnapshotV1Schema,
  WorkflowAdapterIdentityV1Schema,
  WorkflowCompilePolicySnapshotV1Schema,
  WorkflowDraftV1Schema,
  WorkflowNodeDraftSchema,
  WorkflowSourceSnapshotInputV1Schema,
  WorkflowSourceV1Schema,
  type CompiledWorkflowIRV1,
  type WorkflowCapabilitySnapshotV1,
  type WorkflowAdapterIdentityV1,
  type WorkflowCompilePolicySnapshotV1,
  type WorkflowDraftV1,
  type WorkflowInputBinding,
  type WorkflowNodeDraft,
  type WorkflowPort,
  type WorkflowSourceSnapshotInputV1,
  type WorkflowSourceV1,
  type WorkflowValueType,
} from './schema.js';

export interface CompileWorkflowV1Input {
  /** Parsed JSON/YAML document. The source loader owns text parsing. */
  readonly sourceDocument: unknown;
  /** Exact UTF-8 text that was parsed; it is hashed without normalization. */
  readonly sourceSnapshot: unknown;
  readonly policySnapshot: unknown;
  readonly capabilitySnapshot: unknown;
}

export interface CompileWorkflowDraftV1Input {
  /** Adapter-normalized workflow draft (for Plan/PRD adapters). */
  readonly draft: unknown;
  /** Parsed source document before the trusted adapter transforms it. */
  readonly sourceDocument: unknown;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly sourceSnapshot: unknown;
  readonly policySnapshot: unknown;
  readonly capabilitySnapshot: unknown;
}

export interface CompiledSourceSnapshotV1 extends WorkflowSourceSnapshotInputV1 {
  readonly sourceHash: `sha256:${string}`;
}

export interface CompiledWorkflowBundleV1 {
  readonly source: CompiledSourceSnapshotV1;
  /** Hash of both compile limits and the capability/credential availability snapshot. */
  readonly policySnapshotHash: `sha256:${string}`;
  readonly compilerVersion: typeof WORKFLOW_COMPILER_VERSION;
  readonly adapter: WorkflowAdapterIdentityV1;
  readonly ir: CompiledWorkflowIRV1;
  readonly canonicalIrJson: string;
  /** Hash of compiler version, policy snapshot hash, and semantic IR. */
  readonly irHash: `sha256:${string}`;
}

export function compileWorkflowV1(input: CompileWorkflowV1Input): CompiledWorkflowBundleV1 {
  const parsed = parseCompileInputs({
    definition: input.sourceDocument,
    definitionSchema: WorkflowSourceV1Schema,
    definitionPath: '/sourceDocument',
    sourceSnapshot: input.sourceSnapshot,
    policySnapshot: input.policySnapshot,
    capabilitySnapshot: input.capabilitySnapshot,
  });
  assertSourceSnapshotBinding(input.sourceDocument, parsed.source);
  assertSourceKindFormat(parsed.source, 'workflow');
  const draft = sourceToDraft(parsed.definition);
  return compileParsedDraft(draft, parsed.source, parsed.policy, parsed.capabilities, {
    id: 'beaver.workflow-source',
    version: WORKFLOW_API_VERSION,
  });
}

export function compileWorkflowDraftV1(
  input: CompileWorkflowDraftV1Input,
): CompiledWorkflowBundleV1 {
  const parsed = parseCompileInputs({
    definition: input.draft,
    definitionSchema: WorkflowDraftV1Schema,
    definitionPath: '/draft',
    sourceSnapshot: input.sourceSnapshot,
    policySnapshot: input.policySnapshot,
    capabilitySnapshot: input.capabilitySnapshot,
  });
  assertSourceSnapshotBinding(input.sourceDocument, parsed.source);
  assertSourceKindFormat(parsed.source);
  return compileParsedDraft(parsed.definition, parsed.source, parsed.policy, parsed.capabilities, {
    id: input.adapterId,
    version: input.adapterVersion,
  });
}

function assertSourceSnapshotBinding(
  sourceDocument: unknown,
  source: WorkflowSourceSnapshotInputV1,
): void {
  const sourceHash = sha256Id(source.bodyUtf8);
  let parsedBody: unknown;
  try {
    if (source.format === 'yaml') {
      const document = parseDocument(source.bodyUtf8, {
        schema: 'core',
        strict: true,
        uniqueKeys: true,
      });
      if (document.errors.length > 0) {
        throw new Error(document.errors.map((error) => error.message).join('; '));
      }
      parsedBody = document.toJS({ maxAliasCount: 0 });
    } else {
      const duplicateCheck = parseDocument(source.bodyUtf8, {
        schema: 'json',
        strict: true,
        uniqueKeys: true,
      });
      if (duplicateCheck.errors.length > 0) {
        throw new Error(duplicateCheck.errors.map((error) => error.message).join('; '));
      }
      parsedBody = JSON.parse(source.bodyUtf8) as unknown;
    }
  } catch (error) {
    throw new WorkflowCompileError(
      [
        issue(
          'SOURCE_SNAPSHOT_INVALID',
          '/sourceSnapshot/bodyUtf8',
          `source snapshot cannot be parsed as ${source.format}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      ],
      sourceHash,
    );
  }

  let parsedCanonical: string;
  let suppliedCanonical: string;
  try {
    parsedCanonical = canonicalJson(parsedBody);
    suppliedCanonical = canonicalJson(sourceDocument);
  } catch (error) {
    throw new WorkflowCompileError(
      [
        issue(
          'SOURCE_SNAPSHOT_INVALID',
          '/sourceSnapshot/bodyUtf8',
          error instanceof Error ? error.message : String(error),
        ),
      ],
      sourceHash,
    );
  }
  if (parsedCanonical !== suppliedCanonical) {
    throw new WorkflowCompileError(
      [
        issue(
          'SOURCE_SNAPSHOT_MISMATCH',
          '/sourceSnapshot/bodyUtf8',
          'parsed source document does not match the exact source snapshot',
        ),
      ],
      sourceHash,
    );
  }
}

function assertSourceKindFormat(
  source: WorkflowSourceSnapshotInputV1,
  expectedKind?: WorkflowSourceSnapshotInputV1['kind'],
): void {
  const formatMatchesKind =
    (source.kind === 'workflow' && (source.format === 'json' || source.format === 'yaml')) ||
    (source.kind === 'plan' && source.format === 'plan-json') ||
    (source.kind === 'prd' && source.format === 'prd-json');
  if (formatMatchesKind && (expectedKind === undefined || source.kind === expectedKind)) return;

  const expected = expectedKind ?? source.kind;
  throw new WorkflowCompileError(
    [
      issue(
        'SOURCE_KIND_FORMAT_MISMATCH',
        '/sourceSnapshot',
        `source kind '${source.kind}' and format '${source.format}' do not match expected '${expected}' input`,
      ),
    ],
    sha256Id(source.bodyUtf8),
  );
}

interface ParseCompileInputsInput<T> {
  definition: unknown;
  definitionSchema: z.ZodType<T>;
  definitionPath: string;
  sourceSnapshot: unknown;
  policySnapshot: unknown;
  capabilitySnapshot: unknown;
}

interface ParsedCompileInputs<T> {
  definition: T;
  source: WorkflowSourceSnapshotInputV1;
  policy: WorkflowCompilePolicySnapshotV1;
  capabilities: WorkflowCapabilitySnapshotV1;
}

function parseCompileInputs<T>(input: ParseCompileInputsInput<T>): ParsedCompileInputs<T> {
  const definition = input.definitionSchema.safeParse(input.definition);
  const source = WorkflowSourceSnapshotInputV1Schema.safeParse(input.sourceSnapshot);
  const policy = WorkflowCompilePolicySnapshotV1Schema.safeParse(input.policySnapshot);
  const capabilities = WorkflowCapabilitySnapshotV1Schema.safeParse(input.capabilitySnapshot);
  const issues: WorkflowCompileIssue[] = [];

  if (!definition.success) {
    issues.push(...zodIssues(definition.error.issues, input.definitionPath));
  }
  if (!source.success) issues.push(...zodIssues(source.error.issues, '/sourceSnapshot'));
  if (!policy.success) issues.push(...zodIssues(policy.error.issues, '/policySnapshot'));
  if (!capabilities.success) {
    issues.push(...zodIssues(capabilities.error.issues, '/capabilitySnapshot'));
  }

  const sourceHash = source.success ? sha256Id(source.data.bodyUtf8) : undefined;
  if (issues.length > 0) throw new WorkflowCompileError(issues, sourceHash);

  return {
    definition: definition.data as T,
    source: source.data as WorkflowSourceSnapshotInputV1,
    policy: policy.data as WorkflowCompilePolicySnapshotV1,
    capabilities: capabilities.data as WorkflowCapabilitySnapshotV1,
  };
}

function zodIssues(issues: readonly z.core.$ZodIssue[], prefix: string): WorkflowCompileIssue[] {
  return issues.map((issue) => ({
    code: 'SCHEMA_INVALID',
    path: `${prefix}${jsonPointer(issue.path)}`,
    message: issue.message,
  }));
}

function jsonPointer(path: readonly PropertyKey[]): string {
  return path.length === 0
    ? ''
    : `/${path.map((part) => escapeJsonPointer(String(part))).join('/')}`;
}

function escapeJsonPointer(value: string): string {
  return value.replaceAll('~', '~0').replaceAll('/', '~1');
}

function sourceToDraft(source: WorkflowSourceV1): WorkflowDraftV1 {
  return WorkflowDraftV1Schema.parse({
    definitionName: source.metadata.name,
    inputs: source.spec.inputs,
    policy: source.spec.policy,
    nodes: Object.entries(source.spec.nodes).map(([nodeKey, node]) => ({ nodeKey, ...node })),
  });
}

function compileParsedDraft(
  draft: WorkflowDraftV1,
  source: WorkflowSourceSnapshotInputV1,
  policy: WorkflowCompilePolicySnapshotV1,
  capabilities: WorkflowCapabilitySnapshotV1,
  adapterInput: { readonly id: string; readonly version: string },
): CompiledWorkflowBundleV1 {
  const sourceHash = sha256Id(source.bodyUtf8);
  const issues = validateDraft(draft, policy, capabilities);
  if (issues.length > 0) throw new WorkflowCompileError(issues, sourceHash);

  const topologicalOrder = lexicalTopologicalOrder(draft.nodes).order;
  const normalizedPolicy = normalizeCompilePolicy(policy);
  const normalizedCapabilities = normalizeCapabilitySnapshot(capabilities);
  const policySnapshotHash = sha256Id(
    canonicalJson({ policy: normalizedPolicy, capabilities: normalizedCapabilities }),
  );
  const ir = CompiledWorkflowIRV1Schema.parse({
    irVersion: WORKFLOW_IR_VERSION,
    definitionName: draft.definitionName,
    inputs: sortRecord(draft.inputs),
    policy: draft.policy,
    nodes: draft.nodes
      .map(normalizeNode)
      .sort((left, right) => compareText(left.nodeKey, right.nodeKey)),
    topologicalOrder,
  });
  const canonicalIrJson = canonicalJson(ir);
  const adapter = adapterIdentity(adapterInput.id, adapterInput.version, {
    definitionName: ir.definitionName,
    inputs: ir.inputs,
    policy: ir.policy,
    nodes: ir.nodes,
  });
  const irHash = sha256Id(
    canonicalJson({
      compilerVersion: WORKFLOW_COMPILER_VERSION,
      policySnapshotHash,
      adapter,
      ir,
    }),
  );

  return deepFreeze({
    source: { ...source, sourceHash },
    policySnapshotHash,
    compilerVersion: WORKFLOW_COMPILER_VERSION,
    adapter,
    ir,
    canonicalIrJson,
    irHash,
  });
}

function adapterIdentity(
  id: string,
  version: string,
  normalizedDraft: unknown,
): WorkflowAdapterIdentityV1 {
  const parsed = WorkflowAdapterIdentityV1Schema.safeParse({
    id,
    version,
    normalizedDraftHash: sha256Id(canonicalJson(normalizedDraft)),
  });
  if (!parsed.success) {
    throw new WorkflowCompileError(zodIssues(parsed.error.issues, '/adapter'));
  }
  return parsed.data;
}

function validateDraft(
  draft: WorkflowDraftV1,
  policy: WorkflowCompilePolicySnapshotV1,
  capabilities: WorkflowCapabilitySnapshotV1,
): WorkflowCompileIssue[] {
  const issues: WorkflowCompileIssue[] = [];
  const nodesByKey = new Map<string, WorkflowNodeDraft>();
  const availableCapabilities = new Set(capabilities.availableCapabilities);
  const availableCredentialRefs = new Set(capabilities.availableCredentialRefs);
  const allowedNodeKinds = new Set(policy.allowedNodeKinds);
  const allowedDataClasses = new Set(policy.allowedDataClasses);

  addDuplicateIssues(
    policy.allowedNodeKinds,
    '/policySnapshot/allowedNodeKinds',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );
  addDuplicateIssues(
    policy.allowedDataClasses,
    '/policySnapshot/allowedDataClasses',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );
  addDuplicateIssues(
    policy.modelPolicyIds,
    '/policySnapshot/modelPolicyIds',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );
  addDuplicateIssues(
    policy.commandPolicyIds,
    '/policySnapshot/commandPolicyIds',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );
  addDuplicateIssues(
    policy.pathPolicyIds,
    '/policySnapshot/pathPolicyIds',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );
  addDuplicateIssues(
    policy.subworkflowPins.map(
      (pin) => `${pin.definitionId}\u0000${pin.versionId}\u0000${pin.irHash}`,
    ),
    '/policySnapshot/subworkflowPins',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );
  addDuplicateIssues(
    capabilities.availableCapabilities,
    '/capabilitySnapshot/availableCapabilities',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );
  addDuplicateIssues(
    capabilities.availableCredentialRefs,
    '/capabilitySnapshot/availableCredentialRefs',
    'DUPLICATE_POLICY_VALUE',
    issues,
  );

  if (draft.policy.maxParallel > policy.maxParallel) {
    issues.push(
      issue(
        'POLICY_LIMIT_EXCEEDED',
        '/policy/maxParallel',
        `workflow maxParallel ${draft.policy.maxParallel} exceeds policy maximum ${policy.maxParallel}`,
      ),
    );
  }
  if (!allowedDataClasses.has(draft.policy.dataClass)) {
    issues.push(
      issue(
        'DATA_CLASS_UNAVAILABLE',
        '/policy/dataClass',
        `data class '${draft.policy.dataClass}' is not allowed by the policy snapshot`,
      ),
    );
  }
  if (approvalRank(draft.policy.approval) < approvalRank(policy.minimumApproval)) {
    issues.push(
      issue(
        'APPROVAL_POLICY_DOWNGRADE',
        '/policy/approval',
        `workflow approval '${draft.policy.approval}' is below required '${policy.minimumApproval}'`,
      ),
    );
  }

  for (const node of draft.nodes) {
    if (nodesByKey.has(node.nodeKey)) {
      issues.push(
        issue('DUPLICATE_NODE', nodePath(node.nodeKey), `duplicate node key '${node.nodeKey}'`),
      );
    } else {
      nodesByKey.set(node.nodeKey, node);
    }
  }

  for (const node of draft.nodes) {
    const basePath = nodePath(node.nodeKey);
    addDuplicateIssues(node.needs, `${basePath}/needs`, 'DUPLICATE_DEPENDENCY', issues);
    addDuplicateIssues(
      node.requirements.capabilities,
      `${basePath}/requirements/capabilities`,
      'DUPLICATE_CAPABILITY',
      issues,
    );
    addDuplicateIssues(
      node.requirements.credentialRefs,
      `${basePath}/requirements/credentialRefs`,
      'DUPLICATE_CREDENTIAL',
      issues,
    );
    addDuplicateIssues(
      node.retry.retryOn,
      `${basePath}/retry/retryOn`,
      'DUPLICATE_POLICY_VALUE',
      issues,
    );
    addDuplicateIssues(
      node.obligations.map((obligation) => obligation.obligationId),
      `${basePath}/obligations`,
      'DUPLICATE_OBLIGATION',
      issues,
    );
    if (node.compensation) {
      addDuplicateIssues(
        node.compensation.on,
        `${basePath}/compensation/on`,
        'DUPLICATE_POLICY_VALUE',
        issues,
      );
    }
    if (node.kind === 'approval') {
      addDuplicateIssues(
        node.allowedResponses,
        `${basePath}/allowedResponses`,
        'DUPLICATE_POLICY_VALUE',
        issues,
      );
    }

    for (const dependency of new Set(node.needs)) {
      if (dependency === node.nodeKey) {
        issues.push(
          issue(
            'SELF_DEPENDENCY',
            `${basePath}/needs/${escapeJsonPointer(dependency)}`,
            `node '${node.nodeKey}' cannot depend on itself`,
          ),
        );
      } else if (!nodesByKey.has(dependency)) {
        issues.push(
          issue(
            'UNKNOWN_DEPENDENCY',
            `${basePath}/needs/${escapeJsonPointer(dependency)}`,
            `node '${node.nodeKey}' depends on unknown node '${dependency}'`,
          ),
        );
      } else if (
        node.activation === 'normal' &&
        nodesByKey.get(dependency)?.activation === 'compensation-only'
      ) {
        issues.push(
          issue(
            'INVALID_COMPENSATION',
            `${basePath}/needs/${escapeJsonPointer(dependency)}`,
            `normal node '${node.nodeKey}' cannot depend on compensation-only node '${dependency}'`,
          ),
        );
      }
    }

    if (node.compensation) {
      const compensationNode = nodesByKey.get(node.compensation.nodeKey);
      if (
        !compensationNode ||
        compensationNode.nodeKey === node.nodeKey ||
        compensationNode.activation !== 'compensation-only'
      ) {
        issues.push(
          issue(
            'INVALID_COMPENSATION',
            `${basePath}/compensation/nodeKey`,
            `compensation target '${node.compensation.nodeKey}' must be a distinct compensation-only node`,
          ),
        );
      }
    }

    if (!allowedNodeKinds.has(node.kind)) {
      issues.push(
        issue(
          'NODE_KIND_UNAVAILABLE',
          `${basePath}/kind`,
          `node kind '${node.kind}' is not allowed by the policy snapshot`,
        ),
      );
    }
    if (node.retry.maxAttempts > policy.maxAttemptsPerNode) {
      issues.push(
        issue(
          'POLICY_LIMIT_EXCEEDED',
          `${basePath}/retry/maxAttempts`,
          `maxAttempts ${node.retry.maxAttempts} exceeds policy maximum ${policy.maxAttemptsPerNode}`,
        ),
      );
    }
    if (node.timeoutMs > policy.maxTimeoutMs) {
      issues.push(
        issue(
          'POLICY_LIMIT_EXCEEDED',
          `${basePath}/timeoutMs`,
          `timeoutMs ${node.timeoutMs} exceeds policy maximum ${policy.maxTimeoutMs}`,
        ),
      );
    }
    if (
      node.retry.backoff.kind === 'exponential' &&
      node.retry.backoff.initialDelayMs > node.retry.backoff.maxDelayMs
    ) {
      issues.push(
        issue(
          'POLICY_LIMIT_EXCEEDED',
          `${basePath}/retry/backoff/maxDelayMs`,
          'exponential maxDelayMs must be greater than or equal to initialDelayMs',
        ),
      );
    }

    const effectiveDataClass = node.requirements.dataClass ?? draft.policy.dataClass;
    if (!allowedDataClasses.has(effectiveDataClass)) {
      issues.push(
        issue(
          'DATA_CLASS_UNAVAILABLE',
          `${basePath}/requirements/dataClass`,
          `data class '${effectiveDataClass}' is not allowed by the policy snapshot`,
        ),
      );
    }
    for (const capability of new Set(node.requirements.capabilities)) {
      if (!availableCapabilities.has(capability)) {
        issues.push(
          issue(
            'CAPABILITY_UNAVAILABLE',
            `${basePath}/requirements/capabilities/${escapeJsonPointer(capability)}`,
            `capability '${capability}' is not available`,
          ),
        );
      }
    }
    for (const credentialRef of new Set(node.requirements.credentialRefs)) {
      if (!availableCredentialRefs.has(credentialRef)) {
        issues.push(
          issue(
            'CREDENTIAL_UNAVAILABLE',
            `${basePath}/requirements/credentialRefs/${escapeJsonPointer(credentialRef)}`,
            `credential reference '${credentialRef}' is not available`,
          ),
        );
      }
    }
    if (
      (node.kind === 'llm' || node.kind === 'agent' || node.kind === 'evaluator') &&
      node.modelPolicy !== undefined &&
      !policy.modelPolicyIds.includes(node.modelPolicy)
    ) {
      issues.push(
        issue(
          'POLICY_REFERENCE_UNKNOWN',
          `${basePath}/modelPolicy`,
          `unknown model policy '${node.modelPolicy}'`,
        ),
      );
    }
    if (node.kind === 'command' && !policy.commandPolicyIds.includes(node.commandPolicyId)) {
      issues.push(
        issue(
          'POLICY_REFERENCE_UNKNOWN',
          `${basePath}/commandPolicyId`,
          `unknown command policy '${node.commandPolicyId}'`,
        ),
      );
    }
    for (const [obligationIndex, obligation] of node.obligations.entries()) {
      if (
        obligation.kind === 'command' &&
        !policy.commandPolicyIds.includes(obligation.commandPolicyId)
      ) {
        issues.push(
          issue(
            'POLICY_REFERENCE_UNKNOWN',
            `${basePath}/obligations/${obligationIndex}/commandPolicyId`,
            `unknown command policy '${obligation.commandPolicyId}'`,
          ),
        );
      }
      if (
        obligation.kind === 'artifact' &&
        !policy.pathPolicyIds.includes(obligation.pathPolicyId)
      ) {
        issues.push(
          issue(
            'POLICY_REFERENCE_UNKNOWN',
            `${basePath}/obligations/${obligationIndex}/pathPolicyId`,
            `unknown path policy '${obligation.pathPolicyId}'`,
          ),
        );
      }
    }

    for (const [inputName, input] of Object.entries(node.inputs)) {
      validateBinding(
        input.binding,
        input.type,
        `${basePath}/inputs/${escapeJsonPointer(inputName)}/binding`,
        node,
        draft.inputs,
        nodesByKey,
        issues,
      );
    }

    if (node.kind === 'condition') {
      if (node.predicate.kind === 'equals') {
        validateBinding(
          node.predicate.binding,
          node.predicate.type,
          `${basePath}/predicate/binding`,
          node,
          draft.inputs,
          nodesByKey,
          issues,
        );
        addTypeMismatch(
          inferLiteralType(node.predicate.value),
          node.predicate.type,
          `${basePath}/predicate/value`,
          issues,
        );
      }
      for (const [field, targetKey] of [
        ['thenNode', node.thenNode],
        ['elseNode', node.elseNode],
      ] as const) {
        if (targetKey === undefined) continue;
        const target = nodesByKey.get(targetKey);
        if (!target || targetKey === node.nodeKey || !target.needs.includes(node.nodeKey)) {
          issues.push(
            issue(
              'INVALID_CONTROL_EDGE',
              `${basePath}/${field}`,
              `condition target '${targetKey}' must exist, be distinct, and depend on '${node.nodeKey}'`,
            ),
          );
        }
      }
    }

    if (node.kind === 'map-agent') {
      if (node.maxItems > policy.maxMapItems) {
        issues.push(
          issue(
            'POLICY_LIMIT_EXCEEDED',
            `${basePath}/maxItems`,
            `maxItems ${node.maxItems} exceeds policy maximum ${policy.maxMapItems}`,
          ),
        );
      }
      if (node.maxConcurrency > policy.maxMapConcurrency) {
        issues.push(
          issue(
            'POLICY_LIMIT_EXCEEDED',
            `${basePath}/maxConcurrency`,
            `maxConcurrency ${node.maxConcurrency} exceeds policy maximum ${policy.maxMapConcurrency}`,
          ),
        );
      }
      if (node.maxConcurrency > node.maxItems) {
        issues.push(
          issue(
            'MAP_CONCURRENCY_EXCEEDS_ITEMS',
            `${basePath}/maxConcurrency`,
            `maxConcurrency ${node.maxConcurrency} exceeds maxItems ${node.maxItems}`,
          ),
        );
      }
      validateBinding(
        node.over,
        'json-array',
        `${basePath}/over`,
        node,
        draft.inputs,
        nodesByKey,
        issues,
      );
    }

    if (node.kind === 'subworkflow' && !hasExactSubworkflowPin(policy, node)) {
      issues.push(
        issue(
          'SUBWORKFLOW_UNPINNED',
          basePath,
          'subworkflow requires an exact versionId and sha256 IR pin',
        ),
      );
    }
  }

  const topology = lexicalTopologicalOrder([...nodesByKey.values()]);
  if (topology.remaining.length > 0) {
    issues.push(
      issue(
        'DEPENDENCY_CYCLE',
        '/nodes',
        `dependency cycle contains: ${topology.remaining.join(', ')}`,
      ),
    );
  }
  return issues;
}

function validateBinding(
  binding: WorkflowInputBinding,
  expectedType: WorkflowValueType,
  path: string,
  consumer: WorkflowNodeDraft,
  workflowInputs: Readonly<Record<string, WorkflowPort>>,
  nodesByKey: ReadonlyMap<string, WorkflowNodeDraft>,
  issues: WorkflowCompileIssue[],
): void {
  if (binding.kind === 'workflow-input') {
    if (!hasOwn(workflowInputs, binding.input)) {
      issues.push(
        issue(
          'UNKNOWN_WORKFLOW_INPUT',
          path,
          `binding references unknown workflow input '${binding.input}'`,
        ),
      );
      return;
    }
    const source = workflowInputs[binding.input]!;
    if (!source.required) {
      issues.push(
        issue(
          'OPTIONAL_BINDING_REQUIRED',
          path,
          `optional workflow input '${binding.input}' cannot satisfy a required node input`,
        ),
      );
    }
    addTypeMismatch(source.type, expectedType, path, issues);
    return;
  }

  if (binding.kind === 'node-output') {
    const producer = nodesByKey.get(binding.nodeKey);
    if (!producer) {
      issues.push(
        issue(
          'UNKNOWN_NODE_OUTPUT',
          path,
          `binding references output on unknown node '${binding.nodeKey}'`,
        ),
      );
      return;
    }
    if (!hasOwn(producer.outputs, binding.output)) {
      issues.push(
        issue(
          'UNKNOWN_NODE_OUTPUT',
          path,
          `binding references unknown output '${binding.output}' on node '${binding.nodeKey}'`,
        ),
      );
      return;
    }
    const output = producer.outputs[binding.output]!;
    if (!output.required) {
      issues.push(
        issue(
          'OPTIONAL_BINDING_REQUIRED',
          path,
          `optional output '${binding.output}' on node '${binding.nodeKey}' cannot satisfy a required node input`,
        ),
      );
    }
    if (!consumer.needs.includes(binding.nodeKey)) {
      issues.push(
        issue(
          'MISSING_INPUT_DEPENDENCY',
          path,
          `node '${consumer.nodeKey}' must directly depend on output producer '${binding.nodeKey}'`,
        ),
      );
    }
    addTypeMismatch(output.type, expectedType, path, issues);
    return;
  }

  const literalType = inferLiteralType(binding.value);
  addTypeMismatch(literalType, expectedType, path, issues);
}

function hasOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function inferLiteralType(value: unknown): WorkflowValueType {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (Array.isArray(value)) return 'json-array';
  return 'json';
}

function addTypeMismatch(
  actual: WorkflowValueType,
  expected: WorkflowValueType,
  path: string,
  issues: WorkflowCompileIssue[],
): void {
  if (actual === expected || expected === 'json') return;
  issues.push(
    issue(
      'TYPE_MISMATCH',
      path,
      `binding type '${actual}' is not assignable to expected type '${expected}'`,
    ),
  );
}

function addDuplicateIssues(
  values: readonly string[],
  path: string,
  code: WorkflowCompileIssueCode,
  issues: WorkflowCompileIssue[],
): void {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  for (const [value, count] of [...counts].sort(([left], [right]) => compareText(left, right))) {
    if (count < 2) continue;
    issues.push(
      issue(code, `${path}/${escapeJsonPointer(value)}`, `value '${value}' appears ${count} times`),
    );
  }
}

function lexicalTopologicalOrder(nodes: readonly WorkflowNodeDraft[]): {
  order: string[];
  remaining: string[];
} {
  const unique = new Map<string, WorkflowNodeDraft>();
  for (const node of nodes) if (!unique.has(node.nodeKey)) unique.set(node.nodeKey, node);

  const indegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();
  for (const key of unique.keys()) {
    indegree.set(key, 0);
    dependents.set(key, new Set());
  }
  for (const node of unique.values()) {
    const knownDependencies = new Set(
      node.needs.filter((dependency) => dependency !== node.nodeKey && unique.has(dependency)),
    );
    indegree.set(node.nodeKey, knownDependencies.size);
    for (const dependency of knownDependencies) dependents.get(dependency)!.add(node.nodeKey);
  }

  const ready = [...indegree]
    .filter(([, degree]) => degree === 0)
    .map(([key]) => key)
    .sort(compareText);
  const order: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    order.push(current);
    for (const dependent of [...(dependents.get(current) ?? [])].sort(compareText)) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) insertLexically(ready, dependent);
    }
  }
  const emitted = new Set(order);
  const remaining = [...unique.keys()].filter((key) => !emitted.has(key)).sort(compareText);
  return { order, remaining };
}

function insertLexically(values: string[], value: string): void {
  let index = 0;
  while (index < values.length && compareText(values[index]!, value) < 0) index += 1;
  values.splice(index, 0, value);
}

function normalizeNode(node: WorkflowNodeDraft): WorkflowNodeDraft {
  const normalized = {
    ...node,
    needs: [...node.needs].sort(compareText),
    inputs: sortRecord(node.inputs),
    outputs: sortRecord(node.outputs),
    requirements: {
      ...node.requirements,
      capabilities: [...node.requirements.capabilities].sort(compareText),
      credentialRefs: [...node.requirements.credentialRefs].sort(compareText),
    },
    retry: {
      ...node.retry,
      retryOn: [...node.retry.retryOn].sort(compareText),
    },
    obligations: [...node.obligations].sort(
      (left, right) =>
        compareText(left.obligationId, right.obligationId) || compareText(left.kind, right.kind),
    ),
    ...(node.compensation
      ? {
          compensation: {
            ...node.compensation,
            on: [...node.compensation.on].sort(compareText),
          },
        }
      : {}),
    ...(node.kind === 'approval'
      ? { allowedResponses: [...node.allowedResponses].sort(compareText) }
      : {}),
  };
  return WorkflowNodeDraftSchema.parse(normalized);
}

function normalizeCompilePolicy(
  policy: WorkflowCompilePolicySnapshotV1,
): WorkflowCompilePolicySnapshotV1 {
  return {
    ...policy,
    allowedNodeKinds: [...policy.allowedNodeKinds].sort(compareText),
    allowedDataClasses: [...policy.allowedDataClasses].sort(compareText),
    modelPolicyIds: [...policy.modelPolicyIds].sort(compareText),
    commandPolicyIds: [...policy.commandPolicyIds].sort(compareText),
    pathPolicyIds: [...policy.pathPolicyIds].sort(compareText),
    subworkflowPins: [...policy.subworkflowPins].sort(
      (left, right) =>
        compareText(left.definitionId, right.definitionId) ||
        compareText(left.versionId, right.versionId) ||
        compareText(left.irHash, right.irHash),
    ),
  };
}

function approvalRank(value: WorkflowDraftV1['policy']['approval']): number {
  if (value === 'none') return 0;
  if (value === 'medium-risk-and-above') return 1;
  return 2;
}

function hasExactSubworkflowPin(
  policy: WorkflowCompilePolicySnapshotV1,
  node: Extract<WorkflowNodeDraft, { kind: 'subworkflow' }>,
): boolean {
  if (!SHA256_ID_PATTERN.test(node.irHash)) return false;
  return policy.subworkflowPins.some(
    (pin) =>
      pin.definitionId === node.definitionId &&
      pin.versionId === node.versionId &&
      pin.irHash === node.irHash,
  );
}

function normalizeCapabilitySnapshot(
  snapshot: WorkflowCapabilitySnapshotV1,
): WorkflowCapabilitySnapshotV1 {
  return {
    ...snapshot,
    availableCapabilities: [...snapshot.availableCapabilities].sort(compareText),
    availableCredentialRefs: [...snapshot.availableCredentialRefs].sort(compareText),
  };
}

function sortRecord<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => compareText(left, right)),
  );
}

function nodePath(nodeKey: string): string {
  return `/nodes/${escapeJsonPointer(nodeKey)}`;
}

function issue(
  code: WorkflowCompileIssueCode,
  path: string,
  message: string,
): WorkflowCompileIssue {
  return { code, path, message };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
