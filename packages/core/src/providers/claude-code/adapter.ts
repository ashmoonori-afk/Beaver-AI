// ClaudeCodeAdapter — production adapter that satisfies the
// ProviderAdapter contract by spawning the `claude` CLI.
//
// Wiring: spawn.ts (process) + parse.ts (translation) + kill.ts (signals)
// + cost accounting (USD). This file is the only place that knows about all
// four; the underlying modules stay independently testable.

import { writeFileSync } from 'node:fs';

import { computeCost } from '../../cost/cost.js';
import type { AgentEvent } from '../../types/event.js';
import type {
  Capabilities,
  PromptDeliveryMode,
  ProviderAdapter,
  RunOptions,
  RunResult,
  RunStatus,
} from '../../types/provider.js';
import { RunResultSchema } from '../../types/provider.js';
import type { CostEstimate, Usage } from '../../types/usage.js';
import type { Db } from '../../workspace/db.js';

import { killGracefully } from '../_shared/kill.js';
import { spawnAdapterCli } from '../_shared/spawn.js';
import { allocateTranscriptPath } from '../_shared/transcript.js';

import { parseLineEvents, toAgentEvent } from './parse.js';

const SUMMARY_MAX_CHARS = 500;
const ZERO_USAGE: Usage = { tokensIn: 0, tokensOut: 0, model: '?' };

export interface ClaudeCodeAdapterOptions {
  /** Path to the `claude` executable. Tests inject `process.execPath`. */
  cliPath?: string;
  /** Default arg list; tests inject `[mockCliPath, fixturePath]`. */
  defaultArgs?: string[];
  /** SQLite connection for rate_table lookups. */
  db: Db;
  /** Provider key in rate_table. Defaults to 'claude-code'. */
  providerForRate?: string;
}

export function claudePrintArgs(extraArgs: readonly string[] = [], readOnly = false): string[] {
  if (
    readOnly &&
    extraArgs.some((arg) =>
      [
        '--permission-mode',
        '--dangerously-skip-permissions',
        '--allow-dangerously-skip-permissions',
      ].includes(arg),
    )
  ) {
    throw new Error('Claude read-only sessions cannot override permission mode');
  }
  return [
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    ...extraArgs,
    '--permission-mode',
    readOnly ? 'plan' : 'acceptEdits',
    ...(readOnly ? ['--tools', ''] : []),
  ];
}

export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly name = 'claude-code';
  readonly capabilities: Capabilities = ['file-edit', 'web', 'sandbox', 'streaming'];
  readonly promptDeliveryMode: PromptDeliveryMode;

  constructor(private readonly opts: ClaudeCodeAdapterOptions) {
    this.promptDeliveryMode = opts.defaultArgs === undefined ? 'system-append' : 'user-prefix';
  }

  cost(usage: Usage): CostEstimate {
    return computeCost(this.opts.db, usage, {
      provider: this.opts.providerForRate ?? this.name,
    });
  }

  async run(opts: RunOptions): Promise<RunResult> {
    const cliPath = this.opts.cliPath ?? 'claude';
    // Real `claude` CLI needs --print to run headlessly + --output-format
    // stream-json --verbose to emit one JSONL event per line. Tests inject
    // `cliPath = process.execPath` + `defaultArgs = [mockCliPath, fixturePath]`
    // and the explicit defaultArgs override these production defaults.
    // v0.2.2 — BEAVER_CLAUDE_EXTRA_ARGS escape hatch mirrors the
    // codex adapter's. Useful when a fresh workspace needs
    // `--add-dir <path>` or version-specific flags without a code
    // change.
    const extraEnvArgs = (process.env['BEAVER_CLAUDE_EXTRA_ARGS'] ?? '')
      .split(/\s+/)
      .filter((s) => s.length > 0);
    const args =
      this.opts.defaultArgs !== undefined
        ? [...this.opts.defaultArgs]
        : claudePrintArgs(opts.readOnly === true ? [] : extraEnvArgs, opts.readOnly === true);
    if (this.opts.defaultArgs === undefined && opts.model !== undefined) {
      args.push('--model', opts.model);
    }
    if (this.opts.defaultArgs === undefined && opts.systemPrompt !== undefined) {
      args.push('--append-system-prompt', opts.systemPrompt);
    }
    // Production path: pass the prompt as the last positional arg
    // (Claude `claude --print "<prompt>"` accepts it). Test path: defaultArgs
    // already includes the fixture path; the prompt is unused by mock-cli.
    if (this.opts.defaultArgs === undefined) {
      args.push(opts.prompt);
    }
    const transcriptPath = allocateTranscriptPath(opts.workdir, this.name);

    const transcript: AgentEvent[] = [];
    const textChunks: string[] = [];
    let finalText: string | undefined;
    let totalUsage: Usage = { ...ZERO_USAGE };
    let timedOut = false;

    // Production path passes the prompt as a CLI arg above; only feed stdin
    // when the test fixture explicitly relies on it (mock-cli ignores stdin
    // unless `expectStdinContains` is set in the fixture).
    const stdin =
      this.opts.defaultArgs !== undefined
        ? (opts.systemPrompt ? opts.systemPrompt + '\n\n' : '') + opts.prompt
        : undefined;
    const spawned = spawnAdapterCli({
      cliPath,
      args,
      cwd: opts.workdir,
      ...(stdin !== undefined && { stdin }),
      ...(opts.signal !== undefined && { signal: opts.signal }),
    });

    let timeoutId: NodeJS.Timeout | null = null;
    if (opts.timeoutMs !== undefined) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        void killGracefully(spawned.child);
      }, opts.timeoutMs);
    }

    const abortListener = (): void => {
      void killGracefully(spawned.child);
    };
    opts.signal?.addEventListener('abort', abortListener);

    try {
      for await (const line of spawned.lines) {
        for (const stream of parseLineEvents(line)) {
          const event = toAgentEvent(stream);
          transcript.push(event);
          opts.onEvent?.(event);

          if (stream.type === 'usage') {
            const model = stream.model === 'claude' && opts.model ? opts.model : stream.model;
            totalUsage = stream.cumulative
              ? {
                  tokensIn: stream.tokensIn,
                  tokensOut: stream.tokensOut,
                  ...(stream.cachedInputTokens !== undefined
                    ? { cachedInputTokens: stream.cachedInputTokens }
                    : {}),
                  ...(stream.reportedCostUsd !== undefined
                    ? { reportedCostUsd: stream.reportedCostUsd }
                    : {}),
                  model,
                }
              : {
                  tokensIn: totalUsage.tokensIn + stream.tokensIn,
                  tokensOut: totalUsage.tokensOut + stream.tokensOut,
                  ...((totalUsage.cachedInputTokens ?? 0) + (stream.cachedInputTokens ?? 0) > 0
                    ? {
                        cachedInputTokens:
                          (totalUsage.cachedInputTokens ?? 0) + (stream.cachedInputTokens ?? 0),
                      }
                    : {}),
                  ...((totalUsage.reportedCostUsd ?? 0) + (stream.reportedCostUsd ?? 0) > 0
                    ? {
                        reportedCostUsd:
                          (totalUsage.reportedCostUsd ?? 0) + (stream.reportedCostUsd ?? 0),
                      }
                    : {}),
                  model,
                };
          } else if (stream.type === 'message_delta') {
            if (stream.final) finalText = stream.text;
            else textChunks.push(stream.text);
          }
        }
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      opts.signal?.removeEventListener('abort', abortListener);
    }

    const exitCode = await spawned.exit;

    const status: RunStatus = timedOut
      ? 'timeout'
      : opts.signal?.aborted
        ? 'aborted'
        : exitCode === 0
          ? 'ok'
          : 'failed';

    writeFileSync(
      transcriptPath,
      transcript.map((e) => JSON.stringify(e)).join('\n') + (transcript.length ? '\n' : ''),
      'utf8',
    );

    const stderr = spawned.stderr();
    const fullText = finalText ?? textChunks.join('');
    const summary =
      fullText.slice(0, SUMMARY_MAX_CHARS) ||
      (stderr.length > 0 ? stderr.slice(0, SUMMARY_MAX_CHARS) : `status=${status}`);
    // W.12 — surface the full assistant text so the refiner (which needs
    // the entire JSON document, not the 500-char display summary) can
    // read it. Optional in RunResult; skipped when empty so we don't
    // emit "" for adapter runs that produced no text.
    const finalAssistantMessage = fullText.length > 0 ? fullText : undefined;
    const usage: Usage = totalUsage.model === '?' ? totalUsage : totalUsage;

    return RunResultSchema.parse({
      status,
      summary,
      artifacts: [],
      usage,
      ...(finalAssistantMessage !== undefined ? { finalAssistantMessage } : {}),
      rawTranscriptPath: transcriptPath,
    });
  }
}
