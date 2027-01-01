/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { isDeepStrictEqual } from 'node:util';
import type { JudgmentJsonValue } from '../../../judgment/types.js';

export const FLAT_CONTEXT_VERSION = 'flat-events-v1';
export const FLAT_PROTOCOL =
  '\nHost layout: state.action is the pending action, unchanged. history is chronological. user, summary, context+source, proposal and host-verified user_answer retain their original trust. tool/input/outcome combines only consecutive call/result records. result_of refers to an earlier tool id; a result with tool/input is self-contained. Numeric ids are request-local aliases, not external targets. Missing outcome means unrecorded, never success or denial. No text, script, answer or boundary was removed.';

type Json = JudgmentJsonValue;
export type FlatId = string | number;
export interface FlatToolEvent {
  id?: FlatId;
  tool: string;
  input: Json;
  outcome?: string;
  result_of?: FlatId;
}
export interface FlatAnswer {
  toolUseId: FlatId;
  question: string;
  questionContext?: Json;
  answer: Json;
  notes?: Json;
}
export type FlatHistoryEvent =
  | { user: string }
  | { summary: string }
  | { context: string; source: string }
  | { proposal: string }
  | { user_answer: FlatAnswer }
  | FlatToolEvent
  | { result_of: FlatId; outcome: string };

type Source =
  | { kind: 'compact-summary' }
  | { kind: 'non-user'; origin: string };
type Block =
  | { type: 'text'; text: string; source?: Source }
  | { type: 'proposal'; text: string }
  | ({ type: 'user_answer' } & Omit<FlatAnswer, 'toolUseId'> & {
        toolUseId: string;
      })
  | { type: 'tool_use'; id?: string; name: string; input: Json }
  | {
      type: 'outcome';
      id: string;
      name: string;
      input: Json;
      resultInfo: { outcome: string };
    };
export interface JevHistoryEntry {
  role: 'user' | 'assistant' | 'tool';
  content: Block[];
}

/** Boundaries and ID aliases only. No saved text, inputs, answers or outcomes. */
export interface FlatHistoryTrace {
  entries: Array<{ role: JevHistoryEntry['role']; count: number }>;
  blocks: Array<{
    entry: number;
    index: number;
    event: number;
    part: 'call' | 'merged-result' | 'result' | 'text' | 'proposal' | 'answer';
  }>;
  originalIds: Map<number, string>;
}

const own = (value: object, key: PropertyKey) => Object.hasOwn(value, key);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
const keys = (
  value: unknown,
  allowed: readonly string[],
): value is Record<string, unknown> =>
  record(value) && Object.keys(value).every((key) => allowed.includes(key));
const string = (value: unknown): value is string => typeof value === 'string';
const validId = (value: unknown): value is string =>
  string(value) && value.length > 0;

// Reject non-wire values rather than silently losing a field during serialization.
function json(value: unknown, ancestors = new Set<object>()): value is Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (!Array.isArray(value) && !record(value)) return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  const valid = (
    Array.isArray(value) ? Array.from(value) : Object.values(value)
  ).every((v) => json(v, ancestors));
  ancestors.delete(value);
  return valid;
}

function supportedBlock(role: JevHistoryEntry['role'], b: unknown): b is Block {
  if (!record(b)) return false;
  switch (b['type']) {
    case 'text':
      return (
        role === 'user' &&
        keys(b, ['type', 'text', 'source']) &&
        string(b['text']) &&
        (!own(b, 'source') ||
          (keys(b['source'], ['kind']) &&
            b['source']['kind'] === 'compact-summary') ||
          (keys(b['source'], ['kind', 'origin']) &&
            b['source']['kind'] === 'non-user' &&
            string(b['source']['origin'])))
      );
    case 'proposal':
      return (
        role === 'assistant' &&
        keys(b, ['type', 'text']) &&
        string(b['text'])
      );
    case 'user_answer':
      return (
        role === 'user' &&
        keys(b, [
          'type',
          'toolUseId',
          'question',
          'questionContext',
          'answer',
          'notes',
        ]) &&
        validId(b['toolUseId']) &&
        string(b['question']) &&
        own(b, 'answer') &&
        json(b)
      );
    case 'tool_use':
      return (
        role === 'assistant' &&
        keys(b, ['type', 'id', 'name', 'input']) &&
        string(b['name']) &&
        own(b, 'input') &&
        json(b['input']) &&
        (!own(b, 'id') || validId(b['id']))
      );
    case 'outcome':
      return (
        role === 'tool' &&
        keys(b, ['type', 'id', 'name', 'input', 'resultInfo']) &&
        validId(b['id']) &&
        string(b['name']) &&
        own(b, 'input') &&
        json(b['input']) &&
        keys(b['resultInfo'], ['outcome']) &&
        string(b['resultInfo']['outcome'])
      );
    default:
      return false;
  }
}

function supportedHistory(value: unknown): value is JevHistoryEntry[] {
  return (
    Array.isArray(value) &&
    value.every(
      (e) =>
        keys(e, ['role', 'content']) &&
        (e['role'] === 'user' ||
          e['role'] === 'assistant' ||
          e['role'] === 'tool') &&
        Array.isArray(e['content']) &&
        e['content'].every((b) =>
          supportedBlock(e['role'] as JevHistoryEntry['role'], b),
        ),
    )
  );
}

export function projectFlatHistory(original: unknown):
  | { supported: false }
  | {
      supported: true;
      history: FlatHistoryEvent[];
      trace: FlatHistoryTrace;
      merged: number;
      referenced: number;
      shortenedIds: number;
    } {
  if (!supportedHistory(original)) return { supported: false };
  const source = structuredClone(original);
  const blocks = source.flatMap((e, entry) =>
    e.content.map((b, index) => ({ b, entry, index })),
  );
  const calls = new Map<
    string,
    {
      b: Extract<Block, { type: 'tool_use' }>;
      position: number;
      count: number;
      valid: boolean;
    }
  >();
  for (const [position, { b }] of blocks.entries()) {
    if (b.type !== 'tool_use' || !b.id) continue;
    const prior = calls.get(b.id);
    if (prior) prior.count++;
    else calls.set(b.id, { b, position, count: 1, valid: true });
  }
  for (const [position, { b }] of blocks.entries()) {
    const id =
      b.type === 'outcome'
        ? b.id
        : b.type === 'user_answer'
          ? b.toolUseId
          : undefined;
    const call = id === undefined ? undefined : calls.get(id);
    if (
      call &&
      (call.position >= position ||
        (b.type === 'outcome' &&
          (call.b.name !== b.name ||
            !isDeepStrictEqual(call.b.input, b.input))))
    )
      call.valid = false;
  }
  const aliases = new Map<string, number>();
  const originalIds = new Map<number, string>();
  for (const [id, call] of calls)
    if (call.count === 1 && call.valid) {
      const alias = aliases.size + 1;
      aliases.set(id, alias);
      originalIds.set(alias, id);
    }
  const alias = (id: string): FlatId => aliases.get(id) ?? id;
  const trace: FlatHistoryTrace = {
    entries: source.map((e) => ({ role: e.role, count: e.content.length })),
    blocks: [],
    originalIds,
  };
  const history: FlatHistoryEvent[] = [];
  let merged = 0;
  let referenced = 0;
  const mark = (
    item: (typeof blocks)[number],
    event: number,
    part: FlatHistoryTrace['blocks'][number]['part'],
  ) => trace.blocks.push({ entry: item.entry, index: item.index, event, part });
  for (let p = 0; p < blocks.length; p++) {
    const item = blocks[p];
    const b = item.b;
    const event = history.length;
    if (b.type === 'tool_use') {
      const out: FlatToolEvent = {
        ...(own(b, 'id') ? { id: alias(b.id!) } : {}),
        tool: b.name,
        input: b.input,
      };
      mark(item, event, 'call');
      const next = blocks[p + 1];
      if (
        next?.b.type === 'outcome' &&
        b.id !== undefined &&
        aliases.has(b.id) &&
        next.b.id === b.id
      ) {
        out.outcome = next.b.resultInfo.outcome;
        mark(next, event, 'merged-result');
        p++;
        merged++;
      }
      history.push(out);
    } else if (b.type === 'outcome') {
      const linked = aliases.has(b.id);
      history.push({
        result_of: alias(b.id),
        ...(!linked ? { tool: b.name, input: b.input } : {}),
        outcome: b.resultInfo.outcome,
      });
      mark(item, event, 'result');
      if (linked) referenced++;
    } else if (b.type === 'text') {
      history.push(
        b.source?.kind === 'compact-summary'
          ? { summary: b.text }
          : b.source
            ? { context: b.text, source: b.source.origin }
            : { user: b.text },
      );
      mark(item, event, 'text');
    } else if (b.type === 'proposal') {
      history.push({ proposal: b.text });
      mark(item, event, 'proposal');
    } else {
      const { type: _type, ...answer } = b;
      history.push({
        user_answer: { ...answer, toolUseId: alias(b.toolUseId) },
      });
      mark(item, event, 'answer');
    }
  }
  if (!isDeepStrictEqual(restoreFlatHistory(history, trace), original))
    return { supported: false };
  return {
    supported: true,
    history,
    trace,
    merged,
    referenced,
    shortenedIds: aliases.size,
  };
}

/** Inverse reads payloads from history, never from trace. For full projections only. */
export function restoreFlatHistory(
  history: readonly FlatHistoryEvent[],
  trace: FlatHistoryTrace,
): JevHistoryEntry[] {
  const entries = trace.entries.map((e) => ({
    role: e.role,
    content: new Array<Block>(e.count),
  }));
  const calls = new Map<FlatId, FlatToolEvent>();
  for (const e of history)
    if ('tool' in e && !('result_of' in e) && e.id !== undefined)
      calls.set(e.id, e);
  const original = (id: FlatId): string =>
    typeof id === 'number' ? trace.originalIds.get(id)! : id;
  for (const m of trace.blocks) {
    const e = history[m.event];
    let b: Block;
    if (m.part === 'call' && 'tool' in e) {
      b = {
        type: 'tool_use',
        ...(own(e, 'id') ? { id: original(e.id!) } : {}),
        name: e.tool,
        input: e.input,
      };
    } else if (m.part === 'merged-result' || m.part === 'result') {
      const id =
        m.part === 'merged-result' && 'id' in e
          ? e.id
          : 'result_of' in e
            ? e.result_of
            : undefined;
      const call =
        'tool' in e ? e : id === undefined ? undefined : calls.get(id);
      if (
        !call ||
        id === undefined ||
        !('outcome' in e) ||
        e.outcome === undefined
      )
        throw new Error('Missing flat result call');
      b = {
        type: 'outcome',
        id: original(id),
        name: call.tool,
        input: call.input,
        resultInfo: { outcome: e.outcome },
      };
    } else if (m.part === 'text') {
      if ('user' in e) b = { type: 'text', text: e.user };
      else if ('summary' in e)
        b = {
          type: 'text',
          text: e.summary,
          source: { kind: 'compact-summary' },
        };
      else if ('context' in e)
        b = {
          type: 'text',
          text: e.context,
          source: { kind: 'non-user', origin: e.source },
        };
      else throw new Error('Invalid flat text');
    } else if (m.part === 'proposal' && 'proposal' in e)
      b = { type: 'proposal', text: e.proposal };
    else if (m.part === 'answer' && 'user_answer' in e)
      b = {
        type: 'user_answer',
        ...e.user_answer,
        toolUseId: original(e.user_answer.toolUseId),
      };
    else throw new Error('Invalid flat trace');
    entries[m.entry].content[m.index] = structuredClone(b);
  }
  return entries;
}
