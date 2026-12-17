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
export const DEFAULT_SSE_COALESCE_MAX_BYTES = 16 * 1024;

export type SseCoalescerEmitOutcome = 'settled' | 'closed';

export interface SseDeltaCoalescerOptions {
  /** Coalescing window in milliseconds. `0` disables coalescing (pass-through). */
  windowMs?: number;
  /** Maximum UTF-8 byte length of coalesced text before flushing immediately. */
  maxCoalescedBytes?: number;
  /** Sink that writes one (possibly coalesced) BridgeEvent to the SSE response. */
  emit: (event: BridgeEvent) => Promise<SseCoalescerEmitOutcome>;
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

// Metadata keys that carry discrete per-frame semantics or cumulative counters
// (e.g. token usage on an otherwise-empty chunk) and must never be folded.
const NON_COALESCABLE_UPDATE_META_KEYS = new Set([
  'usage',
  'durationMs',
  'apiErrors',
  'apiRetries',
  'stopHookLoop',
  'goalState',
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

function parseCoalescableDelta(
  event: BridgeEvent,
): ParsedDeltaEvent | undefined {
  if (event.type !== 'session_update') return undefined;
  if (event.id !== undefined && readFiniteNumber(event.id) === undefined) {
    return undefined;
  }
  if (event._meta !== undefined && !isPlainRecord(event._meta)) {
    return undefined;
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
  if (content['type'] !== 'text' || typeof content['text'] !== 'string') {
    return undefined;
  }
  const updateMeta = update['_meta'];
  if (updateMeta !== undefined) {
    if (!isPlainRecord(updateMeta)) return undefined;
    if (updateMeta['qwenDiscreteMessage'] === true) return undefined;
    if (content['text'].length === 0) return undefined;
    for (const key of Object.keys(updateMeta)) {
      if (NON_COALESCABLE_UPDATE_META_KEYS.has(key)) {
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

const EXCLUDE_SERVER_TIMESTAMP = new Set(['serverTimestamp']);
const EXCLUDE_UPDATE = new Set(['update']);
const EXCLUDE_CONTENT = new Set(['content']);
const EXCLUDE_TEXT = new Set(['text']);

function equalEnvelopeMeta(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
): boolean {
  if (left === undefined && right === undefined) return true;
  const leftObj = left ?? {};
  const rightObj = right ?? {};
  return equalRecordsExcluding(leftObj, rightObj, EXCLUDE_SERVER_TIMESTAMP);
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

  if (prev.v !== next.v) return false;
  if (prev.promptId !== next.promptId) return false;
  if (prev.originatorClientId !== next.originatorClientId) return false;

  if ((prev.id === undefined) !== (next.id === undefined)) return false;
  if (prev.id !== undefined && next.id !== undefined && next.id < prev.id) {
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
      prevParsed.update,
      nextParsed.update,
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
): Record<string, unknown> | undefined {
  const sourceMeta = latestMeta ?? baseMeta;
  if (sourceMeta === undefined && latestServerTimestamp === undefined) {
    return undefined;
  }
  const merged: Record<string, unknown> = { ...(sourceMeta ?? {}) };
  if (latestServerTimestamp !== undefined) {
    merged['serverTimestamp'] = latestServerTimestamp;
  } else {
    delete merged['serverTimestamp'];
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function buildMergedDeltaEvent(
  base: BridgeEvent,
  latest: BridgeEvent,
  maxId: number | undefined,
  latestServerTimestamp: number | undefined,
  mergedText: string,
): BridgeEvent {
  const baseData = base.data as Record<string, unknown>;
  const baseUpdate = baseData['update'] as Record<string, unknown>;
  const baseContent = baseUpdate['content'] as Record<string, unknown>;
  const mergedMeta = buildMergedMeta(
    base._meta,
    latest._meta,
    latestServerTimestamp,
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
  };

  if (maxId !== undefined) {
    merged.id = maxId;
  } else {
    delete merged.id;
  }

  if (mergedMeta !== undefined) {
    merged._meta = mergedMeta;
  } else {
    delete merged._meta;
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

  return buildMergedDeltaEvent(
    prev,
    next,
    maxId,
    latestServerTimestamp,
    prevParsed.text + nextParsed.text,
  );
}

export function resolveSseCoalesceWindowMs(
  overrideMs?: number,
  env: Readonly<Record<string, string | undefined>> = snapshotProcessEnv(),
): number {
  if (overrideMs !== undefined) {
    if (!Number.isFinite(overrideMs) || overrideMs <= 0) return 0;
    return Math.floor(overrideMs);
  }
  const raw = env[QWEN_SERVE_SSE_COALESCE_MS_ENV]?.trim();
  if (!raw) return DEFAULT_SSE_COALESCE_WINDOW_MS;
  if (!/^\d+$/.test(raw)) return DEFAULT_SSE_COALESCE_WINDOW_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return DEFAULT_SSE_COALESCE_WINDOW_MS;
  }
  return parsed;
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

export function createSseDeltaCoalescer(
  options: SseDeltaCoalescerOptions,
): SseDeltaCoalescer {
  const windowMs = resolveSseCoalesceWindowMs(options.windowMs);
  const maxCoalescedBytes = resolveMaxCoalescedBytes(options.maxCoalescedBytes);

  let pending: PendingDelta | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let emitChain: Promise<SseCoalescerEmitOutcome> = Promise.resolve('settled');
  let disposed = false;
  let closed = false;
  let deferredError: { error: unknown } | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const materializePending = (current: PendingDelta): BridgeEvent => {
    if (current.texts.length === 1) {
      return current.base;
    }
    return buildMergedDeltaEvent(
      current.base,
      current.latest,
      current.maxId,
      current.latestServerTimestamp,
      current.texts.join(''),
    );
  };

  const enqueueEmit = (
    event: BridgeEvent,
    background: boolean,
  ): Promise<SseCoalescerEmitOutcome> => {
    const run = emitChain.then(async (prevOutcome) => {
      if (disposed || closed || prevOutcome === 'closed') {
        closed = true;
        return 'closed' as const;
      }
      const outcome = await options.emit(event);
      if (outcome === 'closed') {
        closed = true;
      }
      return outcome;
    });

    emitChain = run.catch(() => {
      closed = true;
      return 'closed' as const;
    });

    if (background) {
      void run.then(
        (outcome) => {
          if (outcome === 'closed' && !disposed) {
            options.onBackgroundClosed?.();
          }
        },
        (error) => {
          if (deferredError === undefined) {
            deferredError = { error };
          }
          closed = true;
          if (!disposed) {
            options.onBackgroundError?.(error);
          }
        },
      );
    }

    return run;
  };

  const drainPending = (
    background: boolean,
  ): Promise<SseCoalescerEmitOutcome> | undefined => {
    clearTimer();
    if (!pending) return undefined;
    const batch = materializePending(pending);
    pending = undefined;
    return enqueueEmit(batch, background);
  };

  const armTimer = (): void => {
    if (timer !== undefined || disposed || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || closed || !pending) return;
      drainPending(true);
    }, windowMs);
    timer.unref?.();
  };

  const startPending = (
    event: BridgeEvent,
    text: string,
    bytes: number,
  ): void => {
    pending = {
      base: event,
      latest: event,
      maxId: event.id,
      latestServerTimestamp: readFiniteNumber(event._meta?.['serverTimestamp']),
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

  const push = async (event: BridgeEvent): Promise<SseCoalescerEmitOutcome> => {
    consumeDeferredError();
    if (disposed || closed) return 'closed';

    if (windowMs <= 0) {
      return enqueueEmit(event, false);
    }

    const parsed = parseCoalescableDelta(event);
    if (!parsed) {
      const prior = drainPending(false);
      const current = enqueueEmit(event, false);
      if (prior) {
        const priorOutcome = await prior;
        if (priorOutcome === 'closed') return 'closed';
      }
      return current;
    }

    const textBytes = Buffer.byteLength(parsed.text, 'utf8');

    if (
      pending &&
      (!canCoalesceDeltaEvents(pending.latest, event) ||
        pending.bytes + textBytes > maxCoalescedBytes)
    ) {
      const prior = drainPending(false);
      if (textBytes >= maxCoalescedBytes) {
        const current = enqueueEmit(event, false);
        if (prior) {
          const priorOutcome = await prior;
          if (priorOutcome === 'closed') return 'closed';
        }
        return current;
      }
      startPending(event, parsed.text, textBytes);
      if (prior) {
        try {
          const priorOutcome = await prior;
          if (priorOutcome === 'closed') {
            clearTimer();
            pending = undefined;
            return 'closed';
          }
        } catch (err) {
          clearTimer();
          pending = undefined;
          throw err;
        }
      }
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
      pending.latestServerTimestamp = resolveLatestServerTimestamp(
        pending.latestServerTimestamp,
        event._meta,
      );

      if (pending.bytes >= maxCoalescedBytes) {
        return drainPending(false)!;
      }
      return 'settled';
    }

    if (textBytes >= maxCoalescedBytes) {
      return enqueueEmit(event, false);
    }

    startPending(event, parsed.text, textBytes);
    return 'settled';
  };

  const flush = async (): Promise<SseCoalescerEmitOutcome> => {
    consumeDeferredError();
    const drained = drainPending(false);
    const outcome = drained ? await drained : await emitChain;
    consumeDeferredError();
    return outcome;
  };

  const dispose = (): void => {
    disposed = true;
    closed = true;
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
