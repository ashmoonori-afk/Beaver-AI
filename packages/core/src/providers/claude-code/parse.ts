// Translate Claude Code's structured stream events into Beaver's
// canonical AgentEvent shape.
//
// The translation is a `switch` on the discriminated union (per P1.S2
// spaghetti rule: no string-typing of event kinds). Lines that do not
// parse as a known ClaudeStreamEvent — including the mock CLI's
// {"kind":"final",...} terminator — are returned as `null` so the
// caller can decide what to do with them.
//
// In production (`claude --print --output-format stream-json --verbose`)
// the real CLI emits events like {type:'system',subtype:'init',...},
// {type:'assistant',message:{content:[{type:'text',text:'...'}],usage:
// {input_tokens,output_tokens}}}, and {type:'result',subtype:'success',
// total_cost_usd, result, usage}. `parseLine` lifts the relevant fields
// from those shapes into our internal mock-style stream events
// (message_delta + usage + stop) so downstream code does not need to
// know the wire difference.

import type { AgentEvent } from '../../types/event.js';

import { ClaudeStreamEventSchema, type ClaudeStreamEvent } from './protocol.js';

/** Parse every canonical event represented by one JSONL row. Real Claude
 * rows may contain text, tool calls, and usage together. */
export function parseLineEvents(line: string): ClaudeStreamEvent[] {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return [];
  }
  // First: our internal/mock-cli protocol.
  const internal = ClaudeStreamEventSchema.safeParse(raw);
  if (internal.success) return [internal.data];

  // Second: real Claude Code stream-json output. Lift the bits we use.
  if (raw !== null && typeof raw === 'object') {
    return liftRealClaudeEvents(raw as Record<string, unknown>);
  }
  return [];
}

/** Backward-compatible single-event view used by narrow parser callers. */
export function parseLine(line: string): ClaudeStreamEvent | null {
  return parseLineEvents(line)[0] ?? null;
}

interface ClaudeRealAssistantContent {
  type?: string;
  text?: string;
  /** Tool-use block fields — `id`/`name`/`input`. Anthropic emits these
   *  alongside or instead of `text` blocks. */
  id?: string;
  name?: string;
  input?: unknown;
}
interface ClaudeRealUsage {
  input_tokens?: number;
  output_tokens?: number;
  /** Anthropic prompt-cache hit count (Phase 8). Optional — older
   *  CLI versions don't emit it. */
  cache_read_input_tokens?: number;
}
interface ClaudeRealAssistantMessage {
  content?: ClaudeRealAssistantContent[];
  model?: string;
  usage?: ClaudeRealUsage;
}

function liftRealClaudeEvents(raw: Record<string, unknown>): ClaudeStreamEvent[] {
  const events: ClaudeStreamEvent[] = [];
  const t = raw.type;
  if (t === 'assistant' && typeof raw.message === 'object' && raw.message !== null) {
    const msg = raw.message as ClaudeRealAssistantMessage;
    const text = (msg.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text as string)
      .join('');
    if (text.length > 0) events.push({ type: 'message_delta', text });
    for (const tool of (msg.content ?? []).filter(
      (content) => content.type === 'tool_use' && typeof content.name === 'string',
    )) {
      events.push({
        type: 'tool_use',
        name: tool.name as string,
        ...(tool.input !== undefined ? { input: tool.input } : {}),
      });
    }
    if (
      typeof msg.usage?.input_tokens === 'number' &&
      typeof msg.usage.output_tokens === 'number'
    ) {
      events.push({
        type: 'usage',
        tokensIn: msg.usage.input_tokens,
        tokensOut: msg.usage.output_tokens,
        ...(typeof msg.usage.cache_read_input_tokens === 'number'
          ? { cachedInputTokens: msg.usage.cache_read_input_tokens }
          : {}),
        model: msg.model ?? 'claude',
      });
    }
    return events;
  }

  // Result is authoritative for final text, total usage, and exact USD.
  if (t === 'result') {
    const isError =
      raw.is_error === true || (typeof raw.subtype === 'string' && raw.subtype.startsWith('error'));
    if (isError) {
      const reason =
        typeof raw.result === 'string'
          ? raw.result
          : typeof raw.subtype === 'string'
            ? raw.subtype
            : 'unknown error';
      events.push({ type: 'message_delta', text: `[claude error] ${reason}`, final: true });
    } else if (typeof raw.result === 'string') {
      events.push({ type: 'message_delta', text: raw.result, final: true });
    }
    const u = raw.usage as ClaudeRealUsage | undefined;
    if (u && typeof u.input_tokens === 'number' && typeof u.output_tokens === 'number') {
      const modelUsage =
        typeof raw.modelUsage === 'object' && raw.modelUsage !== null
          ? Object.keys(raw.modelUsage as Record<string, unknown>)
          : [];
      const cached =
        typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : undefined;
      events.push({
        type: 'usage',
        tokensIn: u.input_tokens,
        tokensOut: u.output_tokens,
        ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
        ...(typeof raw.total_cost_usd === 'number' ? { reportedCostUsd: raw.total_cost_usd } : {}),
        cumulative: true,
        model: modelUsage.length === 1 ? modelUsage[0]! : 'claude',
      });
    }
    events.push({ type: 'stop', reason: typeof raw.subtype === 'string' ? raw.subtype : 'result' });
    return events;
  }
  // system/init or other meta events: ignore quietly
  return events;
}

/** Map a parsed stream event to an AgentEvent ready for the event bus. */
export function toAgentEvent(e: ClaudeStreamEvent, source = 'agent'): AgentEvent {
  const ts = new Date().toISOString();
  switch (e.type) {
    case 'message_delta':
      return { ts, source, type: 'agent.message', payload: { text: e.text } };
    case 'tool_use':
      return { ts, source, type: 'agent.tool.use', payload: { name: e.name, input: e.input } };
    case 'tool_result':
      return {
        ts,
        source,
        type: 'agent.tool.result',
        payload: { name: e.name, output: e.output, isError: e.isError ?? false },
      };
    case 'usage':
      return {
        ts,
        source,
        type: 'agent.usage',
        payload: {
          tokensIn: e.tokensIn,
          tokensOut: e.tokensOut,
          ...(e.cachedInputTokens !== undefined ? { cachedInputTokens: e.cachedInputTokens } : {}),
          ...(e.reportedCostUsd !== undefined ? { reportedCostUsd: e.reportedCostUsd } : {}),
          model: e.model,
        },
      };
    case 'stop':
      return { ts, source, type: 'agent.stop', payload: { reason: e.reason ?? 'end' } };
  }
}
