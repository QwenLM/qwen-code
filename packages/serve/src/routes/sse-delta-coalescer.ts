/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { snapshotProcessEnv } from '../env-snapshot.js';

export const QWEN_SERVE_SSE_COALESCE_MS_ENV = 'QWEN_SERVE_SSE_COALESCE_MS';
export const DEFAULT_SSE_COALESCE_WINDOW_MS = 12;
export const MAX_SSE_COALESCE_WINDOW_MS = 1_000;
export const DEFAULT_SSE_COALESCE_MAX_BYTES = 16 * 1024;

export type SseCoalescerEmitOutcome = 'settled' | 'closed';

export interface SseCoalescerEmitMeta {
  /** Earliest valid `_meta.serverTimestamp` among source events in this batch. */
  readonly earliestServerTimestamp?: number;
}

export interface SseDeltaCoalescerOptions {
  /** Coalescing window in milliseconds (clamped to `[0, MAX_SSE_COALESCE_WINDOW_MS]`). `0` disables coalescing. */
  windowMs?: number;
  /** Maximum UTF-8 byte length of coalesced text before flushing immediately. */
  maxCoalescedBytes?: number;
  /** Sink that writes one (possibly coalesced) BridgeEvent to the SSE response. */
  emit: (
    event: BridgeEvent,
    meta: SseCoalescerEmitMeta,
  ) => Promise<SseCoalescerEmitOutcome>;
  /** Optional hook invoked if a background timer-triggered flush rejects. */
  onBackgroundError?: (error: unknown) => void;
  /** Optional hook invoked if a background timer-triggered flush sees a closed stream. */
  onBackgroundClosed?: () => void;
}

export interface SseDeltaCoalescer {
  push(event: BridgeEvent): Promise<SseCoalescerEmitOutcome>;
  flush(): Promise<SseCoalescerEmitOutcome>;
  dispose(): void;
  hasPendingTimer(): boolean;
}

interface ParsedDeltaEvent {
  readonly data: Record<string, unknown>;
  readonly update: Record<string, unknown>;
  readonly content: Record<string, unknown>;
  readonly sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk';
  readonly text: string;
}

interface PendingDelta {
  readonly base: BridgeEvent;
  latest: BridgeEvent;
  maxId: number | undefined;
  readonly firstEventId: number | undefined;
  coalescedCount: number;
  earliestServerTimestamp: number | undefined;
  latestServerTimestamp: number | undefined;
  readonly texts: string[];
  bytes: number;
}

const KNOWN_TOP_LEVEL_KEYS = new Set([
  'id',
  'v',
  'type',
  'data',
  'promptId',
  'originatorClientId',
  '_meta',
]);

// Allowlist of pure attribution keys permitted on `update._meta` for coalescable
// text deltas (mirrors `stream-delta-coalescer.ts` and `compactionEngine.ts`).
// Any other key (e.g. `usage`, `timing`, `durationMs`, `apiErrors`, `apiRetries`,
// `stopHookLoop`, `goalState`, `goalStatus`, `qwenDiscreteMessage`, `source`,
// `promptCancelled`, `localCommandId`, `backgroundTask`, etc.) marks a discrete
// or cumulative frame that must pass through untouched at 0ms.
const COALESCABLE_UPDATE_META_KEYS = new Set([
  'parentToolCallId',
  'subagentType',
  'agent',
  'backgroundTurn',
  'timestamp',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

interface SourceRange {
  readonly firstEventId: number | undefined;
  readonly count: number;
}

/**
 * Source events a frame stands for, or `undefined` when its carried
 * `_meta.firstEventId` / `_meta.coalescedCount` disagree and it must not be
 * folded. ID-less batches have no `firstEventId` and carry only the count.
 */
function readSourceRange(event: BridgeEvent): SourceRange | undefined {
  const rawFirst = event._meta?.['firstEventId'];
  const rawCount = event._meta?.['coalescedCount'];
  if (rawFirst === undefined && rawCount === undefined) {
    return { firstEventId: event.id, count: 1 };
  }
  const count = readPositiveInteger(rawCount);
  if (count === undefined || count < 2) return undefined;
  if (event.id === undefined) {
    return rawFirst === undefined
      ? { firstEventId: undefined, count }
      : undefined;
  }
  const firstEventId = readPositiveInteger(rawFirst);
  if (firstEventId === undefined || event.id - firstEventId + 1 !== count) {
    return undefined;
  }
  return { firstEventId, count };
}

function parseCoalescableDelta(
  event: BridgeEvent,
): ParsedDeltaEvent | undefined {
  if (event.type !== 'session_update') return undefined;
  if (event.id !== undefined && readFiniteNumber(event.id) === undefined) {
    return undefined;
  }
  if (event._meta !== undefined) {
    if (!isPlainRecord(event._meta)) return undefined;
    if (
      Object.prototype.hasOwnProperty.call(event._meta, 'serverTimestamp') &&
      event._meta['serverTimestamp'] !== undefined &&
      readFiniteNumber(event._meta['serverTimestamp']) === undefined
    ) {
      return undefined;
    }
  }
  if (!isPlainRecord(event.data)) return undefined;
  const update = event.data['update'];
  if (!isPlainRecord(update)) return undefined;
  const sessionUpdate = update['sessionUpdate'];
  if (
    sessionUpdate !== 'agent_message_chunk' &&
    sessionUpdate !== 'agent_thought_chunk'
  ) {
    return undefined;
  }
  const content = update['content'];
  if (!isPlainRecord(content)) return undefined;
  if (
    content['type'] !== 'text' ||
    typeof content['text'] !== 'string' ||
    content['text'].length === 0
  ) {
    return undefined;
  }
  const updateMeta = update['_meta'];
  if (updateMeta !== undefined) {
    if (!isPlainRecord(updateMeta)) return undefined;
    for (const key of Object.keys(updateMeta)) {
      if (!COALESCABLE_UPDATE_META_KEYS.has(key)) {
        return undefined;
      }
    }
  }
  return {
    data: event.data,
    update,
    content,
    sessionUpdate,
    text: content['text'],
  };
}

function equalRecordsExcluding(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  excludedKeys: ReadonlySet<string>,
): boolean {
  const leftKeys = Object.keys(left).filter((key) => !excludedKeys.has(key));
  const rightKeys = Object.keys(right).filter((key) => !excludedKeys.has(key));
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!isDeepStrictEqual(left[key], right[key])) return false;
  }
  return true;
}

const EXCLUDE_COALESCER_ENVELOPE_META = new Set([
  'serverTimestamp',
  'firstEventId',
  'coalescedCount',
]);
const EXCLUDE_UPDATE = new Set(['update']);
const EXCLUDE_CONTENT = new Set(['content']);
const EXCLUDE_TEXT = new Set(['text']);

function normalizeUpdateMetaForMerge(
  update: Record<string, unknown>,
): Record<string, unknown> {
  const updateMeta = update['_meta'];
  if (!isPlainRecord(updateMeta) || !('timestamp' in updateMeta)) {
    return update;
  }
  const { timestamp: _timestamp, ...rest } = updateMeta;
  const normalized: Record<string, unknown> = { ...update };
  if (Object.keys(rest).length === 0) {
    delete normalized['_meta'];
  } else {
    normalized['_meta'] = rest;
  }
  return normalized;
}

function equalEnvelopeMeta(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
): boolean {
  if (left === undefined && right === undefined) return true;
  const leftObj = left ?? {};
  const rightObj = right ?? {};
  return equalRecordsExcluding(
    leftObj,
    rightObj,
    EXCLUDE_COALESCER_ENVELOPE_META,
  );
}

/**
 * Returns true if `prev` and `next` are adjacent pure-text delta frames that
 * can be safely folded without altering attribution, metadata, session/prompt
 * boundaries, or monotonic `Last-Event-ID` semantics.
 */
export function canCoalesceDeltaEvents(
  prev: BridgeEvent,
  next: BridgeEvent,
): boolean {
  const prevParsed = parseCoalescableDelta(prev);
  if (!prevParsed) return false;
  const nextParsed = parseCoalescableDelta(next);
  if (!nextParsed) return false;

  if (!readSourceRange(prev)) return false;
  const nextRange = readSourceRange(next);
  if (!nextRange) return false;

  if (prev.v !== next.v) return false;
  if (prev.promptId !== next.promptId) return false;
  if (prev.originatorClientId !== next.originatorClientId) return false;

  if ((prev.id === undefined) !== (next.id === undefined)) return false;
  // Require strictly contiguous IDs (`nextRange.firstEventId === prev.id + 1`)
  // so coalescing never folds across a real upstream gap and
  // `_meta.firstEventId..id` stays an exact contiguous range of source events
  // (including already-coalesced frames via `mergeCoalescedDeltaEvents`).
  if (prev.id !== undefined && nextRange.firstEventId !== prev.id + 1) {
    return false;
  }

  if (
    !equalRecordsExcluding(
      prev as unknown as Record<string, unknown>,
      next as unknown as Record<string, unknown>,
      KNOWN_TOP_LEVEL_KEYS,
    )
  ) {
    return false;
  }

  if (!equalEnvelopeMeta(prev._meta, next._meta)) return false;

  if (prevParsed.data['sessionId'] !== nextParsed.data['sessionId']) {
    return false;
  }
  if (
    !equalRecordsExcluding(prevParsed.data, nextParsed.data, EXCLUDE_UPDATE)
  ) {
    return false;
  }

  if (prevParsed.sessionUpdate !== nextParsed.sessionUpdate) return false;
  if (
    !equalRecordsExcluding(
      normalizeUpdateMetaForMerge(prevParsed.update),
      normalizeUpdateMetaForMerge(nextParsed.update),
      EXCLUDE_CONTENT,
    )
  ) {
    return false;
  }

  if (
    !equalRecordsExcluding(prevParsed.content, nextParsed.content, EXCLUDE_TEXT)
  ) {
    return false;
  }

  return true;
}

function buildMergedMeta(
  baseMeta: Record<string, unknown> | undefined,
  latestMeta: Record<string, unknown> | undefined,
  latestServerTimestamp: number | undefined,
  firstEventId: number | undefined,
  coalescedCount: number,
): Record<string, unknown> {
  const sourceMeta = latestMeta ?? baseMeta;
  const merged: Record<string, unknown> = { ...(sourceMeta ?? {}) };
  if (latestServerTimestamp !== undefined) {
    merged['serverTimestamp'] = latestServerTimestamp;
  } else {
    delete merged['serverTimestamp'];
  }
  if (firstEventId !== undefined) {
    merged['firstEventId'] = firstEventId;
  } else {
    delete merged['firstEventId'];
  }
  merged['coalescedCount'] = coalescedCount;
  return merged;
}

function buildMergedDeltaEvent(
  base: BridgeEvent,
  latest: BridgeEvent,
  maxId: number | undefined,
  latestServerTimestamp: number | undefined,
  mergedText: string,
  firstEventId: number | undefined,
  coalescedCount: number,
): BridgeEvent {
  const baseData = base.data as Record<string, unknown>;
  const baseUpdate = baseData['update'] as Record<string, unknown>;
  const baseContent = baseUpdate['content'] as Record<string, unknown>;
  const mergedMeta = buildMergedMeta(
    base._meta,
    latest._meta,
    latestServerTimestamp,
    firstEventId,
    coalescedCount,
  );

  const merged: BridgeEvent = {
    ...base,
    data: {
      ...baseData,
      update: {
        ...baseUpdate,
        content: {
          ...baseContent,
          text: mergedText,
        },
      },
    },
    _meta: mergedMeta,
  };

  if (maxId !== undefined) {
    merged.id = maxId;
  } else {
    delete merged.id;
  }

  return merged;
}

function resolveLatestServerTimestamp(
  prevTs: number | undefined,
  nextMeta: Record<string, unknown> | undefined,
): number | undefined {
  const nextTs = readFiniteNumber(nextMeta?.['serverTimestamp']);
  if (prevTs === undefined) return nextTs;
  if (nextTs === undefined) return prevTs;
  return Math.max(prevTs, nextTs);
}

function resolveEarliestServerTimestamp(
  prevTs: number | undefined,
  nextMeta: Record<string, unknown> | undefined,
): number | undefined {
  const nextTs = readFiniteNumber(nextMeta?.['serverTimestamp']);
  if (prevTs === undefined) return nextTs;
  if (nextTs === undefined) return prevTs;
  return Math.min(prevTs, nextTs);
}

/**
 * Immutably merges two coalescable adjacent delta events into a fresh
 * `BridgeEvent`, retaining the maximum `id` and latest `_meta.serverTimestamp`.
 */
export function mergeCoalescedDeltaEvents(
  prev: BridgeEvent,
  next: BridgeEvent,
): BridgeEvent {
  const prevParsed = parseCoalescableDelta(prev);
  const nextParsed = parseCoalescableDelta(next);
  if (!prevParsed || !nextParsed || !canCoalesceDeltaEvents(prev, next)) {
    throw new TypeError('Events cannot be coalesced');
  }

  const maxId =
    prev.id !== undefined && next.id !== undefined
      ? Math.max(prev.id, next.id)
      : undefined;
  const latestServerTimestamp = resolveLatestServerTimestamp(
    readFiniteNumber(prev._meta?.['serverTimestamp']),
    next._meta,
  );
  // Both ranges are readable: canCoalesceDeltaEvents checked them above.
  const prevRange = readSourceRange(prev)!;
  const nextRange = readSourceRange(next)!;

  return buildMergedDeltaEvent(
    prev,
    next,
    maxId,
    latestServerTimestamp,
    prevParsed.text + nextParsed.text,
    prevRange.firstEventId,
    prevRange.count + nextRange.count,
  );
}

export function resolveSseCoalesceWindowMs(
  overrideMs?: number,
  env: Readonly<Record<string, string | undefined>> = snapshotProcessEnv(),
): number {
  if (overrideMs !== undefined) {
    if (!Number.isFinite(overrideMs)) return DEFAULT_SSE_COALESCE_WINDOW_MS;
    if (overrideMs <= 0) return 0;
    return Math.min(MAX_SSE_COALESCE_WINDOW_MS, Math.floor(overrideMs));
  }
  const raw = env[QWEN_SERVE_SSE_COALESCE_MS_ENV]?.trim();
  if (!raw) return DEFAULT_SSE_COALESCE_WINDOW_MS;
  if (!/^\d+$/.test(raw)) return DEFAULT_SSE_COALESCE_WINDOW_MS;
  return Math.min(MAX_SSE_COALESCE_WINDOW_MS, Number.parseInt(raw, 10));
}

function resolveMaxCoalescedBytes(overrideBytes?: number): number {
  if (
    overrideBytes !== undefined &&
    Number.isFinite(overrideBytes) &&
    overrideBytes >= 1
  ) {
    return Math.floor(overrideBytes);
  }
  return DEFAULT_SSE_COALESCE_MAX_BYTES;
}

function buildSingleEventMeta(event: BridgeEvent): SseCoalescerEmitMeta {
  const ts = readFiniteNumber(event._meta?.['serverTimestamp']);
  return ts !== undefined ? { earliestServerTimestamp: ts } : {};
}

export function createSseDeltaCoalescer(
  options: SseDeltaCoalescerOptions,
): SseDeltaCoalescer {
  const windowMs = resolveSseCoalesceWindowMs(options.windowMs);
  const maxCoalescedBytes = resolveMaxCoalescedBytes(options.maxCoalescedBytes);

  let pending: PendingDelta | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastDeltaEmitAtMs: number | undefined;
  // Every push, flush, and timer-triggered background flush runs through one
  // strict FIFO serial chain so `options.emit` is always single-flight, frames
  // can never interleave or reorder under drain backpressure, and `push()`
  // naturally propagates socket backpressure upstream while an emit is active.
  let opChain: Promise<void> = Promise.resolve();
  let disposed = false;
  let closed = false;
  let deferredError: { error: unknown } | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const enqueueOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = opChain.then(fn);
    opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const takePending = ():
    | { event: BridgeEvent; meta: SseCoalescerEmitMeta }
    | undefined => {
    clearTimer();
    if (!pending) return undefined;
    const current = pending;
    pending = undefined;
    const event =
      current.texts.length === 1
        ? current.base
        : buildMergedDeltaEvent(
            current.base,
            current.latest,
            current.maxId,
            current.latestServerTimestamp,
            current.texts.join(''),
            current.firstEventId,
            current.coalescedCount,
          );
    const meta: SseCoalescerEmitMeta =
      current.earliestServerTimestamp !== undefined
        ? { earliestServerTimestamp: current.earliestServerTimestamp }
        : {};
    return { event, meta };
  };

  const invokeEmit = async (
    event: BridgeEvent,
    meta: SseCoalescerEmitMeta,
    isDelta: boolean,
  ): Promise<SseCoalescerEmitOutcome> => {
    if (disposed || closed) {
      closed = true;
      return 'closed';
    }
    try {
      const outcome = await options.emit(event, meta);
      if (outcome === 'closed') {
        closed = true;
      } else if (isDelta) {
        lastDeltaEmitAtMs = Date.now();
      }
      return outcome;
    } catch (error) {
      closed = true;
      throw error;
    }
  };

  // When idle (>= windowMs since the previous settled delta emit), arm a 0ms
  // macrotask timer: same-tick EventBus bursts still coalesce into one frame
  // before the timer fires, while pre-batched low-cadence streams (e.g. ACP
  // 24ms emitter batches) pass through with ~0ms added hold. Rapid streams and
  // backpressured drains fall inside `< windowMs` and coalesce for `windowMs`.
  const computeFlushDelayMs = (): number => {
    if (lastDeltaEmitAtMs === undefined) return 0;
    const elapsed = Date.now() - lastDeltaEmitAtMs;
    return elapsed >= 0 && elapsed < windowMs ? windowMs : 0;
  };

  const armTimer = (): void => {
    if (timer !== undefined || disposed || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || closed || !pending) return;
      void enqueueOp(async () => {
        if (disposed || closed || !pending) return;
        const materialized = takePending();
        if (!materialized) return;
        try {
          const outcome = await invokeEmit(
            materialized.event,
            materialized.meta,
            true,
          );
          if (outcome === 'closed' && !disposed) {
            try {
              options.onBackgroundClosed?.();
            } catch {
              /* hook errors must not surface as unhandled rejections */
            }
          }
        } catch (error) {
          if (!disposed) {
            if (deferredError === undefined) {
              deferredError = { error };
            }
            closed = true;
            try {
              options.onBackgroundError?.(error);
            } catch {
              /* hook errors must not surface as unhandled rejections */
            }
          }
        }
      });
    }, computeFlushDelayMs());
    timer.unref?.();
  };

  const startPending = (
    event: BridgeEvent,
    range: SourceRange,
    text: string,
    bytes: number,
  ): void => {
    const ts = readFiniteNumber(event._meta?.['serverTimestamp']);
    pending = {
      base: event,
      latest: event,
      maxId: event.id,
      firstEventId: range.firstEventId,
      coalescedCount: range.count,
      earliestServerTimestamp: ts,
      latestServerTimestamp: ts,
      texts: [text],
      bytes,
    };
    armTimer();
  };

  const consumeDeferredError = (): void => {
    if (deferredError !== undefined) {
      const { error } = deferredError;
      deferredError = undefined;
      clearTimer();
      pending = undefined;
      throw error;
    }
  };

  const push = (event: BridgeEvent): Promise<SseCoalescerEmitOutcome> =>
    enqueueOp(async () => {
      consumeDeferredError();
      if (disposed || closed) return 'closed';

      if (windowMs <= 0) {
        return invokeEmit(event, buildSingleEventMeta(event), false);
      }

      const parsed = parseCoalescableDelta(event);
      const range = parsed && readSourceRange(event);
      if (!parsed || !range) {
        const prior = takePending();
        if (prior) {
          const priorOutcome = await invokeEmit(prior.event, prior.meta, true);
          if (priorOutcome === 'closed' || disposed || closed) {
            return 'closed';
          }
        }
        return invokeEmit(
          event,
          buildSingleEventMeta(event),
          parsed !== undefined,
        );
      }

      const textBytes = Buffer.byteLength(parsed.text, 'utf8');

      if (
        pending &&
        (!canCoalesceDeltaEvents(pending.latest, event) ||
          pending.bytes + textBytes > maxCoalescedBytes)
      ) {
        const prior = takePending();
        if (prior) {
          const priorOutcome = await invokeEmit(prior.event, prior.meta, true);
          if (priorOutcome === 'closed' || disposed || closed) {
            return 'closed';
          }
        }
        if (textBytes >= maxCoalescedBytes) {
          return invokeEmit(event, buildSingleEventMeta(event), true);
        }
        startPending(event, range, parsed.text, textBytes);
        return 'settled';
      }

      if (pending) {
        pending.texts.push(parsed.text);
        pending.bytes += textBytes;
        pending.latest = event;
        if (event.id !== undefined) {
          pending.maxId =
            pending.maxId !== undefined
              ? Math.max(pending.maxId, event.id)
              : event.id;
        }
        pending.coalescedCount += range.count;
        pending.earliestServerTimestamp = resolveEarliestServerTimestamp(
          pending.earliestServerTimestamp,
          event._meta,
        );
        pending.latestServerTimestamp = resolveLatestServerTimestamp(
          pending.latestServerTimestamp,
          event._meta,
        );

        if (pending.bytes >= maxCoalescedBytes) {
          const current = takePending()!;
          return invokeEmit(current.event, current.meta, true);
        }
        return 'settled';
      }

      if (textBytes >= maxCoalescedBytes) {
        return invokeEmit(event, buildSingleEventMeta(event), true);
      }

      startPending(event, range, parsed.text, textBytes);
      return 'settled';
    });

  const flush = (): Promise<SseCoalescerEmitOutcome> =>
    enqueueOp(async () => {
      consumeDeferredError();
      if (disposed || closed) return 'closed';
      const current = takePending();
      if (!current) return 'settled';
      return invokeEmit(current.event, current.meta, true);
    });

  const dispose = (): void => {
    disposed = true;
    closed = true;
    deferredError = undefined;
    clearTimer();
    pending = undefined;
  };

  const hasPendingTimer = (): boolean => timer !== undefined;

  return {
    push,
    flush,
    dispose,
    hasPendingTimer,
  };
}
