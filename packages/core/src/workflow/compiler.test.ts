import { describe, expect, it } from 'vitest';

import { compileWorkflowDraftV1, compileWorkflowV1 } from './compiler.js';
import { WorkflowCompileError } from './errors.js';
import {
  WORKFLOW_CAPABILITIES,
  WORKFLOW_DATA_CLASSES,
  WORKFLOW_NODE_KINDS,
  type WorkflowCapabilitySnapshotV1,
  type WorkflowCompilePolicySnapshotV1,
  type WorkflowDraftV1Input,
  type WorkflowNodeDraftInput,
  type WorkflowSourceV1Input,
} from './schema.js';

const HASH = `sha256:${'a'.repeat(64)}`;

function policy(
  overrides: Partial<WorkflowCompilePolicySnapshotV1> = {},
): WorkflowCompilePolicySnapshotV1 {
  return {
    snapshotId: 'policy-v1',
    maxParallel: 8,
    maxAttemptsPerNode: 5,
    maxTimeoutMs: 600_000,
    maxMapItems: 100,
    maxMapConcurrency: 8,
    allowedNodeKinds: [...WORKFLOW_NODE_KINDS],
    allowedDataClasses: [...WORKFLOW_DATA_CLASSES],
    minimumApproval: 'medium-risk-and-above',
    modelPolicyIds: ['default-model'],
    commandPolicyIds: ['project-verify', 'test'],
    pathPolicyIds: ['workspace-path'],
    subworkflowPins: [
      { definitionId: 'child-workflow', versionId: 'child-version-1', irHash: HASH },
    ],
    ...overrides,
  };
}

function capabilities(
  overrides: Partial<WorkflowCapabilitySnapshotV1> = {},
): WorkflowCapabilitySnapshotV1 {
  return {
    snapshotId: 'capabilities-v1',
    availableCapabilities: [...WORKFLOW_CAPABILITIES],
    availableCredentialRefs: ['github-token'],
    ...overrides,
  };
}

function sourceSnapshot(bodyUtf8 = '{"fixture":1}') {
  return {
    artifactId: 'workflow-source-v1',
    kind: 'workflow' as const,
    format: 'json' as const,
    bodyUtf8,
  };
}

function source(): WorkflowSourceV1Input {
  return {
    apiVersion: 'beaver.ai/v1',
    kind: 'Workflow',
    metadata: { name: 'verified-change' },
    spec: {
      inputs: { goal: { type: 'string', required: true } },
      policy: {
        maxParallel: 2,
        dataClass: 'source-code',
        approval: 'medium-risk-and-above',
      },
      nodes: {
        verify: {
          kind: 'command',
          commandPolicyId: 'project-verify',
          needs: ['code'],
          inputs: {
            artifact: {
              type: 'artifact',
              binding: { kind: 'node-output', nodeKey: 'code', output: 'artifact' },
            },
          },
        },
        plan: {
          kind: 'llm',
          role: 'planner',
          prompt: 'Produce a plan.',
          inputs: {
            goal: { type: 'string', binding: { kind: 'workflow-input', input: 'goal' } },
          },
          outputs: { plan: { type: 'plan', required: true } },
        },
        code: {
          kind: 'agent',
          role: 'coder',
          prompt: 'Implement the plan.',
          needs: ['plan'],
          inputs: {
            plan: {
              type: 'plan',
              binding: { kind: 'node-output', nodeKey: 'plan', output: 'plan' },
            },
          },
          outputs: { artifact: { type: 'artifact', required: true } },
          requirements: {
            capabilities: ['sandbox', 'file-edit'],
            credentialRefs: ['github-token'],
          },
          retry: {
            maxAttempts: 3,
            retryOn: ['review.retry', 'provider.failed'],
            backoff: { kind: 'none' },
          },
          obligations: [
            {
              kind: 'evaluator',
              obligationId: 'acceptance',
              statement: 'The requested behavior is implemented.',
              evaluatorRole: 'reviewer',
            },
          ],
        },
      },
    },
  };
}

function compile(document: unknown = source(), body = JSON.stringify(document)) {
  return compileWorkflowV1({
    sourceDocument: document,
    sourceSnapshot: sourceSnapshot(body),
    policySnapshot: policy(),
    capabilitySnapshot: capabilities(),
  });
}

function issuesFrom(run: () => unknown) {
  try {
    run();
    throw new Error('expected WorkflowCompileError');
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowCompileError);
    return (error as WorkflowCompileError).issues;
  }
}

describe('compileWorkflowV1', () => {
  it('compiles a typed DAG with lexical topology, exact source hash, and immutable IR', () => {
    const document = source();
    const result = compile(document);

    expect(result.ir.topologicalOrder).toEqual(['plan', 'code', 'verify']);
    expect(result.ir.nodes.map((node) => node.nodeKey)).toEqual(['code', 'plan', 'verify']);
    expect(result.source.sourceHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.policySnapshotHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.irHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.parse(result.canonicalIrJson)).toEqual(result.ir);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.ir)).toBe(true);
    expect(Object.isFrozen(result.ir.nodes)).toBe(true);
    expect(Object.isFrozen(result.ir.nodes[0]?.requirements.capabilities)).toBe(true);

    (document.spec.nodes.code as { prompt: string }).prompt = 'mutated after compile';
    expect(result.ir.nodes.find((node) => node.nodeKey === 'code')).toMatchObject({
      prompt: 'Implement the plan.',
    });
  });

  it('binds the parsed document to the exact JSON source snapshot', () => {
    const document = source();
    const different = source();
    (different.spec.nodes.code as { prompt: string }).prompt = 'Different source bytes.';
    const issues = issuesFrom(() => compile(document, JSON.stringify(different)));
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'SOURCE_SNAPSHOT_MISMATCH',
        path: '/sourceSnapshot/bodyUtf8',
      }),
    ]);
  });

  it('parses and binds a YAML source snapshot before compilation', () => {
    const document = {
      apiVersion: 'beaver.ai/v1',
      kind: 'Workflow',
      metadata: { name: 'yaml-workflow' },
      spec: {
        nodes: {
          plan: { kind: 'llm', role: 'planner', prompt: 'Plan the change.' },
        },
      },
    };
    const result = compileWorkflowV1({
      sourceDocument: document,
      sourceSnapshot: {
        artifactId: 'yaml-source-v1',
        kind: 'workflow',
        format: 'yaml',
        bodyUtf8: [
          'apiVersion: beaver.ai/v1',
          'kind: Workflow',
          'metadata:',
          '  name: yaml-workflow',
          'spec:',
          '  nodes:',
          '    plan:',
          '      kind: llm',
          '      role: planner',
          '      prompt: Plan the change.',
          '',
        ].join('\n'),
      },
      policySnapshot: policy(),
      capabilitySnapshot: capabilities(),
    });
    expect(result.ir.topologicalOrder).toEqual(['plan']);
  });

  it('rejects duplicate source keys instead of accepting parser ambiguity', () => {
    const document = source();
    const duplicateJson = JSON.stringify(document).replace(
      '"metadata":',
      '"apiVersion":"beaver.ai/v1","metadata":',
    );
    expect(issuesFrom(() => compile(document, duplicateJson)).map((issue) => issue.code)).toEqual([
      'SOURCE_SNAPSHOT_INVALID',
    ]);
  });

  it('rejects inherited-property workflow input and output references', () => {
    const inputDocument = source();
    inputDocument.spec.nodes.plan!.inputs!.goal = {
      type: 'json',
      binding: { kind: 'workflow-input', input: 'constructor' },
    };
    expect(issuesFrom(() => compile(inputDocument)).map((issue) => issue.code)).toContain(
      'UNKNOWN_WORKFLOW_INPUT',
    );

    const outputDocument = source();
    outputDocument.spec.nodes.code!.inputs!.plan = {
      type: 'json',
      binding: { kind: 'node-output', nodeKey: 'plan', output: 'toString' },
    };
    expect(issuesFrom(() => compile(outputDocument)).map((issue) => issue.code)).toContain(
      'UNKNOWN_NODE_OUTPUT',
    );
  });

  it('rejects optional producers bound to required node inputs', () => {
    const workflowInput = source();
    workflowInput.spec.inputs!.goal!.required = false;
    expect(issuesFrom(() => compile(workflowInput)).map((issue) => issue.code)).toContain(
      'OPTIONAL_BINDING_REQUIRED',
    );

    const nodeOutput = source();
    nodeOutput.spec.nodes.plan!.outputs!.plan!.required = false;
    expect(issuesFrom(() => compile(nodeOutput)).map((issue) => issue.code)).toContain(
      'OPTIONAL_BINDING_REQUIRED',
    );
  });

  it('makes semantically set-like ordering independent of source object and array order', () => {
    const first = source();
    const second = source();
    second.spec.nodes = {
      code: {
        ...second.spec.nodes.code!,
        needs: ['plan'],
        requirements: {
          capabilities: ['file-edit', 'sandbox'],
          credentialRefs: ['github-token'],
        },
        retry: {
          maxAttempts: 3,
          retryOn: ['provider.failed', 'review.retry'],
          backoff: { kind: 'none' },
        },
      },
      plan: second.spec.nodes.plan!,
      verify: second.spec.nodes.verify!,
    };

    const a = compile(first, JSON.stringify(first));
    const b = compile(second, `\n${JSON.stringify(second, null, 2)}\n`);
    expect(a.irHash).toBe(b.irHash);
    expect(a.canonicalIrJson).toBe(b.canonicalIrJson);
    expect(a.source.sourceHash).not.toBe(b.source.sourceHash);
  });

  it('includes the effective policy and capability snapshot in the IR hash', () => {
    const input = source();
    const common = {
      sourceDocument: input,
      sourceSnapshot: sourceSnapshot(JSON.stringify(input)),
      capabilitySnapshot: capabilities(),
    };
    const first = compileWorkflowV1({ ...common, policySnapshot: policy() });
    const second = compileWorkflowV1({
      ...common,
      policySnapshot: policy({ snapshotId: 'policy-v2' }),
    });
    expect(first.source.sourceHash).toBe(second.source.sourceHash);
    expect(first.ir).toEqual(second.ir);
    expect(first.policySnapshotHash).not.toBe(second.policySnapshotHash);
    expect(first.irHash).not.toBe(second.irHash);
  });

  it('returns stable, sorted schema issues and still reports the source hash', () => {
    const bad = {
      apiVersion: 'beaver.ai/v0',
      kind: 'Workflow',
      metadata: { name: 'Bad_Name', unknown: true },
      spec: { nodes: {} },
    };
    const issues = issuesFrom(() => compile(bad, 'exact bad source'));
    expect(issues.map((entry) => entry.path)).toEqual(
      [...issues.map((entry) => entry.path)].sort(),
    );
    expect(issues.every((entry) => entry.code === 'SCHEMA_INVALID')).toBe(true);
    try {
      compile(bad, 'exact bad source');
    } catch (error) {
      expect((error as WorkflowCompileError).sourceHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    }
  });

  it('rejects a source kind/format that is not a public workflow document', () => {
    const document = source();
    const issues = issuesFrom(() =>
      compileWorkflowV1({
        sourceDocument: document,
        sourceSnapshot: {
          ...sourceSnapshot(JSON.stringify(document)),
          kind: 'plan',
          format: 'plan-json',
        },
        policySnapshot: policy(),
        capabilitySnapshot: capabilities(),
      }),
    );
    expect(issues.map((entry) => entry.code)).toEqual(['SOURCE_KIND_FORMAT_MISMATCH']);
  });
});

describe('compileWorkflowDraftV1 graph validation', () => {
  it('reports duplicate nodes/dependencies, unknown dependencies, self edges, and cycles', () => {
    const workflowDraft: WorkflowDraftV1Input = {
      definitionName: 'invalid-graph',
      inputs: {},
      policy: {
        maxParallel: 1,
        dataClass: 'source-code',
        approval: 'medium-risk-and-above',
      },
      nodes: [
        commandNode('a', ['b', 'ghost', 'ghost']),
        commandNode('b', ['a']),
        commandNode('self', ['self']),
        commandNode('a'),
      ],
    };

    const issues = issuesFrom(() => compileDraft(workflowDraft));
    const codes = issues.map((entry) => entry.code);
    expect(codes).toContain('DUPLICATE_NODE');
    expect(codes).toContain('DUPLICATE_DEPENDENCY');
    expect(codes).toContain('UNKNOWN_DEPENDENCY');
    expect(codes).toContain('SELF_DEPENDENCY');
    expect(codes).toContain('DEPENDENCY_CYCLE');
    expect(issues).toEqual(
      [...issues].sort(
        (left, right) =>
          left.path.localeCompare(right.path) ||
          left.code.localeCompare(right.code) ||
          left.message.localeCompare(right.message),
      ),
    );
  });

  it('uses lexical tie-breaking independent of draft node order', () => {
    const first = draft([commandNode('z-last'), commandNode('a-first'), commandNode('middle')]);
    const second = draft([commandNode('middle'), commandNode('z-last'), commandNode('a-first')]);
    const a = compileDraft(first);
    const b = compileDraft(second);
    expect(a.ir.topologicalOrder).toEqual(['a-first', 'middle', 'z-last']);
    expect(a.irHash).toBe(b.irHash);
  });
});

describe('compileWorkflowDraftV1 binding validation', () => {
  it('validates workflow inputs, producer outputs, direct dependencies, and value types', () => {
    const invalid = draft([
      {
        ...commandNode('producer'),
        outputs: { count: { type: 'number', required: true } },
      },
      {
        ...commandNode('consumer'),
        inputs: {
          missingWorkflow: {
            type: 'string',
            binding: { kind: 'workflow-input', input: 'missing' },
          },
          missingOutput: {
            type: 'number',
            binding: { kind: 'node-output', nodeKey: 'producer', output: 'missing' },
          },
          wrongTypeAndDependency: {
            type: 'string',
            binding: { kind: 'node-output', nodeKey: 'producer', output: 'count' },
          },
          wrongLiteral: {
            type: 'boolean',
            binding: { kind: 'literal', value: 42 },
          },
        },
      },
    ]);

    const codes = issuesFrom(() => compileDraft(invalid)).map((entry) => entry.code);
    expect(codes).toContain('UNKNOWN_WORKFLOW_INPUT');
    expect(codes).toContain('UNKNOWN_NODE_OUTPUT');
    expect(codes).toContain('MISSING_INPUT_DEPENDENCY');
    expect(codes.filter((code) => code === 'TYPE_MISMATCH')).toHaveLength(2);
  });

  it('accepts an exactly typed direct producer binding', () => {
    const valid = draft([
      {
        ...commandNode('producer'),
        outputs: { result: { type: 'artifact', required: true } },
      },
      {
        ...commandNode('consumer', ['producer']),
        inputs: {
          result: {
            type: 'artifact',
            binding: { kind: 'node-output', nodeKey: 'producer', output: 'result' },
          },
        },
      },
    ]);
    expect(compileDraft(valid).ir.topologicalOrder).toEqual(['producer', 'consumer']);
  });
});

describe('compileWorkflowDraftV1 policy feasibility', () => {
  it('fails unavailable capability, credential, data class, node kind, retry, and timeout', () => {
    const constrainedPolicy = policy({
      maxParallel: 1,
      maxAttemptsPerNode: 2,
      maxTimeoutMs: 100,
      allowedNodeKinds: ['command'],
      allowedDataClasses: ['public'],
    });
    const invalid = draft(
      [
        {
          nodeKey: 'code',
          kind: 'agent',
          role: 'coder',
          prompt: 'Code.',
          timeoutMs: 200,
          retry: {
            maxAttempts: 3,
            retryOn: ['provider.failed'],
            backoff: { kind: 'none' },
          },
          requirements: {
            capabilities: ['file-edit'],
            credentialRefs: ['github-token'],
            dataClass: 'restricted',
          },
        },
      ],
      { maxParallel: 2, dataClass: 'public', approval: 'none' },
    );

    const issueCodes = issuesFrom(() =>
      compileDraft(invalid, {
        policySnapshot: constrainedPolicy,
        capabilitySnapshot: capabilities({
          availableCapabilities: [],
          availableCredentialRefs: [],
        }),
      }),
    ).map((entry) => entry.code);
    expect(issueCodes).toContain('NODE_KIND_UNAVAILABLE');
    expect(issueCodes).toContain('CAPABILITY_UNAVAILABLE');
    expect(issueCodes).toContain('CREDENTIAL_UNAVAILABLE');
    expect(issueCodes).toContain('DATA_CLASS_UNAVAILABLE');
    expect(
      issueCodes.filter((code) => code === 'POLICY_LIMIT_EXCEEDED').length,
    ).toBeGreaterThanOrEqual(3);
  });

  it('enforces bounded map controls and validates the map input binding', () => {
    const invalid = draft([
      {
        nodeKey: 'fan-out',
        kind: 'map-agent',
        role: 'coder',
        prompt: 'Process item.',
        over: { kind: 'workflow-input', input: 'missing-items' },
        itemType: 'json',
        maxItems: 5,
        maxConcurrency: 6,
      },
    ]);
    const issues = issuesFrom(() =>
      compileDraft(invalid, {
        policySnapshot: policy({ maxMapItems: 4, maxMapConcurrency: 4 }),
      }),
    );
    expect(issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        'MAP_CONCURRENCY_EXCEEDS_ITEMS',
        'POLICY_LIMIT_EXCEEDED',
        'UNKNOWN_WORKFLOW_INPUT',
      ]),
    );
  });

  it('rejects a scalar map source before runtime fan-out', () => {
    const invalid = draft([
      {
        nodeKey: 'fan-out',
        kind: 'map-agent',
        role: 'coder',
        prompt: 'Process item.',
        over: { kind: 'literal', value: 'not-a-collection' },
        itemType: 'json',
        maxItems: 5,
        maxConcurrency: 2,
      },
    ]);
    expect(issuesFrom(() => compileDraft(invalid)).map((entry) => entry.code)).toContain(
      'TYPE_MISMATCH',
    );
  });

  it('rejects approval downgrades and unknown policy references', () => {
    const invalid = draft(
      [
        {
          nodeKey: 'code',
          kind: 'agent',
          role: 'coder',
          prompt: 'Code.',
          modelPolicy: 'unknown-model-policy',
          obligations: [
            {
              kind: 'artifact',
              obligationId: 'diff',
              artifactKind: 'git-diff',
              pathPolicyId: 'unknown-path-policy',
            },
          ],
        },
      ],
      { maxParallel: 1, dataClass: 'source-code', approval: 'none' },
    );
    const codes = issuesFrom(() => compileDraft(invalid)).map((entry) => entry.code);
    expect(codes).toContain('APPROVAL_POLICY_DOWNGRADE');
    expect(codes.filter((code) => code === 'POLICY_REFERENCE_UNKNOWN')).toHaveLength(2);
  });

  it('requires an exact subworkflow version instead of latest', () => {
    const invalid = draft([
      {
        nodeKey: 'child',
        kind: 'subworkflow',
        definitionId: 'child-workflow',
        versionId: 'latest',
        irHash: HASH,
      },
    ]);
    expect(issuesFrom(() => compileDraft(invalid)).map((entry) => entry.code)).toContain(
      'SUBWORKFLOW_UNPINNED',
    );
  });

  it('accepts only a subworkflow version and IR hash present in the policy snapshot', () => {
    const valid = draft([
      {
        nodeKey: 'child',
        kind: 'subworkflow',
        definitionId: 'child-workflow',
        versionId: 'child-version-1',
        irHash: HASH,
      },
    ]);
    expect(compileDraft(valid).ir.topologicalOrder).toEqual(['child']);
    const wrongHash = draft([
      {
        nodeKey: 'child',
        kind: 'subworkflow',
        definitionId: 'child-workflow',
        versionId: 'child-version-1',
        irHash: `sha256:${'b'.repeat(64)}`,
      },
    ]);
    expect(issuesFrom(() => compileDraft(wrongHash)).map((entry) => entry.code)).toContain(
      'SUBWORKFLOW_UNPINNED',
    );
  });

  it('rejects duplicate obligation ids and duplicate snapshot values', () => {
    const invalid = draft([
      {
        ...commandNode('verify'),
        obligations: [
          {
            kind: 'command',
            obligationId: 'tests',
            commandPolicyId: 'test',
            expectedExitCode: 0,
          },
          {
            kind: 'evaluator',
            obligationId: 'tests',
            statement: 'Review tests.',
            evaluatorRole: 'reviewer',
          },
        ],
      },
    ]);
    const issues = issuesFrom(() =>
      compileDraft(invalid, {
        policySnapshot: policy({ allowedNodeKinds: ['command', 'command'] }),
      }),
    );
    expect(issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining(['DUPLICATE_OBLIGATION', 'DUPLICATE_POLICY_VALUE']),
    );
  });
});

describe('compileWorkflowDraftV1 control and compensation contracts', () => {
  it('requires typed condition targets to be explicit dependent nodes', () => {
    const valid = draft([
      {
        nodeKey: 'choose',
        kind: 'condition',
        predicate: { kind: 'boolean', value: true },
        thenNode: 'left',
        elseNode: 'right',
      },
      commandNode('left', ['choose']),
      commandNode('right', ['choose']),
    ]);
    expect(compileDraft(valid).ir.topologicalOrder).toEqual(['choose', 'left', 'right']);

    const invalid = draft([
      {
        nodeKey: 'choose',
        kind: 'condition',
        predicate: { kind: 'boolean', value: true },
        thenNode: 'left',
      },
      commandNode('left'),
    ]);
    expect(issuesFrom(() => compileDraft(invalid)).map((entry) => entry.code)).toContain(
      'INVALID_CONTROL_EDGE',
    );
  });

  it('pins compensation to a distinct compensation-only node', () => {
    const valid = draft([
      {
        ...commandNode('apply'),
        compensation: { nodeKey: 'undo', on: ['failed', 'uncertain'] },
      },
      { ...commandNode('undo'), activation: 'compensation-only' },
    ]);
    expect(compileDraft(valid).ir.nodes.find((node) => node.nodeKey === 'undo')).toMatchObject({
      activation: 'compensation-only',
    });

    const invalid = draft([
      {
        ...commandNode('apply'),
        compensation: { nodeKey: 'undo', on: ['failed'] },
      },
      commandNode('undo'),
    ]);
    expect(issuesFrom(() => compileDraft(invalid)).map((entry) => entry.code)).toContain(
      'INVALID_COMPENSATION',
    );
  });
});

function commandNode(nodeKey: string, needs: string[] = []): WorkflowNodeDraftInput {
  return {
    nodeKey,
    kind: 'command',
    commandPolicyId: 'project-verify',
    needs,
    inputs: {},
    outputs: {},
    requirements: { capabilities: [], credentialRefs: [] },
    retry: { maxAttempts: 3, retryOn: [], backoff: { kind: 'none' } },
    timeoutMs: 300_000,
    obligations: [],
  };
}

function draft(
  nodes: WorkflowNodeDraftInput[],
  workflowPolicy: NonNullable<WorkflowDraftV1Input['policy']> = {
    maxParallel: 1,
    dataClass: 'source-code',
    approval: 'medium-risk-and-above',
  },
): WorkflowDraftV1Input {
  return { definitionName: 'draft', inputs: {}, policy: workflowPolicy, nodes };
}

function compileDraft(
  workflowDraft: unknown,
  overrides: {
    policySnapshot?: WorkflowCompilePolicySnapshotV1;
    capabilitySnapshot?: WorkflowCapabilitySnapshotV1;
  } = {},
) {
  return compileWorkflowDraftV1({
    draft: workflowDraft,
    sourceDocument: workflowDraft,
    adapterId: 'beaver.test-draft-adapter',
    adapterVersion: '1',
    sourceSnapshot: sourceSnapshot(JSON.stringify(workflowDraft)),
    policySnapshot: overrides.policySnapshot ?? policy(),
    capabilitySnapshot: overrides.capabilitySnapshot ?? capabilities(),
  });
}
