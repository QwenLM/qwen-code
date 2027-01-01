/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { BridgeEvent } from '../eventBus.js';
import type { BridgeRestoredSession, BridgeSession } from '../bridgeTypes.js';
import {
  DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS,
  resolveGeneratedUiRefreshCacheTtlMs,
} from './session-attach-tuning.js';

export {
  DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS,
  resolveGeneratedUiRefreshCacheTtlMs,
};

type AttachStatusReadKind = 'context' | 'stats' | 'sources';

export interface TranscriptFileStamp {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export function transcriptFileStampsEqual(
  left: TranscriptFileStamp,
  right: TranscriptFileStamp,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export async function readTranscriptFileStamp(
  filePath: string,
): Promise<TranscriptFileStamp | null> {
  try {
    const stats = await fs.stat(filePath, { bigint: true });
    if (!stats.isFile()) return null;
    return {
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeNs: stats.mtimeNs,
      ctimeNs: stats.ctimeNs,
    };
  } catch {
    return null;
  }
}

export interface AttachFastPathStatusCache {
  invalidate(
    key: object,
    kinds?: AttachStatusReadKind | readonly AttachStatusReadKind[],
  ): void;
  delete(key: object): void;
  onEvent(key: object, event: Omit<BridgeEvent, 'id' | 'v'>): void;
}

export interface AttachFastPathEntry {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly events: {
    readonly lastEventId: number;
    readonly epoch: string;
    readonly replayProjectionWatermark: number;
  };
  readonly pendingInteractions: { readonly size: number };
  promptActive: boolean;
  goalTurnActive?: boolean;
  backgroundTurn?: unknown;
  turnErrorEvent?: BridgeEvent;
  rewindGeneration?: number;
  generatedUi?: BridgeSession['generatedUi'];
  generatedUiReceiptKnown?: true;
  generatedUiRefreshGeneration?: number;
  closing?: boolean;
  activeWorkCloseInFlight?: boolean;
  readonly artifacts: {
    listRestored(): Promise<NonNullable<BridgeRestoredSession['artifacts']>>;
  };
}

export interface CachedReplayPayload {
  partial?: true;
  replayError?: string;
}

interface ReplayCacheKey {
  readonly historyPageSize: number;
  readonly liveReplayMode: 'full' | 'summary';
  readonly lastEventId: number;
  readonly eventEpoch: string;
  readonly projectionWatermark: number;
  readonly turnErrorEvent: BridgeEvent | undefined;
  readonly rewindGeneration: number | undefined;
}

// Cached `replayFields` objects and their replay arrays are shared by reference
// across subsequent warm-attach hits while the session remains idle and
// unchanged. Downstream consumers (copy-on-write redaction, summary projection,
// and JSON serialization) must treat them as immutable and never mutate in place.
interface CachedReplayEntry<TReplay> {
  readonly key: ReplayCacheKey;
  readonly stamp: TranscriptFileStamp;
  readonly replayFields: TReplay;
  readonly historyAnchorRecordId: string | undefined;
}

interface CachedGeneratedUiEntry {
  readonly refreshedAt: number;
  readonly generation: number;
  readonly contextSeq: number;
}

const CONTEXT_INVALIDATING_EVENT_TYPES = new Set([
  'session_closed',
  'session_died',
  'settings_changed',
  'extensions_changed',
  'mcp_server_changed',
  'mcp_server_added',
  'mcp_server_removed',
  'session_cwd_changed',
  'model_switched',
  'approval_mode_changed',
  'language_changed',
  'turn_complete',
  'turn_error',
  'prompt_cancelled',
  'session_rewound',
  'session_messages_deleted',
]);

const CONTEXT_INVALIDATING_SESSION_UPDATES = new Set([
  'config_option_update',
  'current_mode_update',
  'current_model_update',
  'available_commands_update',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isContextInvalidation(
  kinds?: AttachStatusReadKind | readonly AttachStatusReadKind[],
): boolean {
  if (kinds === undefined) return true;
  if (typeof kinds === 'string') return kinds === 'context';
  return kinds.includes('context');
}

function isGeneratedUiContextEvent(
  event: Omit<BridgeEvent, 'id' | 'v'>,
): boolean {
  if (CONTEXT_INVALIDATING_EVENT_TYPES.has(event.type)) return true;
  if (event.type !== 'session_update' || !isRecord(event.data)) return false;
  const rawUpdate = event.data['update'];
  const update = isRecord(rawUpdate) ? rawUpdate : event.data;
  const sessionUpdate = update['sessionUpdate'];
  return (
    typeof sessionUpdate === 'string' &&
    CONTEXT_INVALIDATING_SESSION_UPDATES.has(sessionUpdate)
  );
}

function isIdleForReplayCache(entry: AttachFastPathEntry): boolean {
  return (
    !entry.promptActive &&
    entry.goalTurnActive !== true &&
    !entry.backgroundTurn &&
    entry.pendingInteractions.size === 0 &&
    !entry.closing &&
    !entry.activeWorkCloseInFlight
  );
}

function snapshotReplayKey(
  entry: AttachFastPathEntry,
  historyPageSize: number,
  liveReplayMode: 'full' | 'summary',
): ReplayCacheKey {
  return {
    historyPageSize,
    liveReplayMode,
    lastEventId: entry.events.lastEventId,
    eventEpoch: entry.events.epoch,
    projectionWatermark: entry.events.replayProjectionWatermark,
    turnErrorEvent: entry.turnErrorEvent,
    rewindGeneration: entry.rewindGeneration,
  };
}

function replayKeysEqual(left: ReplayCacheKey, right: ReplayCacheKey): boolean {
  return (
    left.historyPageSize === right.historyPageSize &&
    left.liveReplayMode === right.liveReplayMode &&
    left.lastEventId === right.lastEventId &&
    left.eventEpoch === right.eventEpoch &&
    left.projectionWatermark === right.projectionWatermark &&
    left.turnErrorEvent === right.turnErrorEvent &&
    left.rewindGeneration === right.rewindGeneration
  );
}

function resolveTranscriptPath(
  entry: Pick<AttachFastPathEntry, 'sessionId' | 'workspaceCwd'>,
  runtimeBaseDir: string | undefined,
): string | null {
  try {
    const filePath = new SessionService(entry.workspaceCwd, {
      runtimeBaseDir,
    }).getSessionTranscriptPath(entry.sessionId);
    if (path.basename(filePath) !== `${entry.sessionId}.jsonl`) {
      return null;
    }
    return filePath;
  } catch {
    return null;
  }
}

export interface SessionAttachFastPath<TEntry extends AttachFastPathEntry> {
  markCacheableReplay<TReplay extends CachedReplayPayload>(
    replayFields: TReplay,
    cacheable: boolean,
  ): TReplay;
  resolveReplay<TReplay extends CachedReplayPayload>(
    entry: TEntry,
    historyPageSize: number | undefined,
    liveReplayMode: 'full' | 'summary',
    fetchPersisted: (pageSize: number) => Promise<TReplay>,
    buildInMemory: () => TReplay,
    resolveAnchor: (replayFields: TReplay) => Promise<string | undefined>,
  ): Promise<{
    replayFields: TReplay;
    historyAnchorRecordId: string | undefined;
    anchorResolved: boolean;
  }>;
  refreshGeneratedUi(
    entry: TEntry,
    refreshFn: (entry: TEntry) => Promise<void>,
  ): Promise<void>;
  finishAttachTail(
    entry: TEntry,
    refreshGeneratedUi: (entry: TEntry) => Promise<void>,
    cachedAnchor: string | undefined,
    resolveAnchor?: () => Promise<string | undefined>,
  ): Promise<{
    artifacts: NonNullable<BridgeRestoredSession['artifacts']>;
    historyAnchorRecordId: string | undefined;
  }>;
}

const instrumentedStatusCaches = new WeakSet<object>();

export function createSessionAttachFastPath<
  TEntry extends AttachFastPathEntry,
>(deps: {
  statusCache: AttachFastPathStatusCache;
  hasLocalTranscriptReader: boolean;
  runtimeBaseDir?: string;
  generatedUiRefreshCacheTtlMs?: number;
  isEntryLive: (entry: TEntry) => boolean;
}): SessionAttachFastPath<TEntry> {
  const generatedUiTtlMs = resolveGeneratedUiRefreshCacheTtlMs(
    deps.generatedUiRefreshCacheTtlMs,
  );
  const replayCache = new WeakMap<
    object,
    CachedReplayEntry<CachedReplayPayload>
  >();
  const cacheableReplayObjects = new WeakSet<object>();
  const generatedUiCache = new WeakMap<object, CachedGeneratedUiEntry>();
  const contextSeqByKey = new WeakMap<object, number>();

  const getContextSeq = (key: object): number => contextSeqByKey.get(key) ?? 0;

  const bumpContextSeq = (key: object): void => {
    contextSeqByKey.set(key, getContextSeq(key) + 1);
    generatedUiCache.delete(key);
  };

  const invalidateSession = (key: object): void => {
    replayCache.delete(key);
    bumpContextSeq(key);
  };

  // Instrument the bridge's single statusCache coordinator so every session
  // event, MCP/workspace/settings reload, prompt start, rewind, and teardown
  // eagerly invalidates attach caches without duplicating hooks across the
  // control plane. Guard against double instrumentation so a second attach
  // fast path over the same coordinator cannot stack wrappers and double-bump
  // `contextSeq`.
  const { statusCache } = deps;
  if (instrumentedStatusCaches.has(statusCache)) {
    throw new Error(
      'createSessionAttachFastPath cannot instrument the same statusCache twice',
    );
  }
  instrumentedStatusCaches.add(statusCache);
  const origInvalidate = statusCache.invalidate.bind(statusCache);
  const origDelete = statusCache.delete.bind(statusCache);
  const origOnEvent = statusCache.onEvent.bind(statusCache);

  statusCache.invalidate = (key, kinds) => {
    if (isContextInvalidation(kinds)) {
      bumpContextSeq(key);
    }
    origInvalidate(key, kinds);
  };

  statusCache.delete = (key) => {
    invalidateSession(key);
    origDelete(key);
  };

  statusCache.onEvent = (key, event) => {
    replayCache.delete(key);
    if (isGeneratedUiContextEvent(event)) {
      bumpContextSeq(key);
    }
    origOnEvent(key, event);
  };

  const readEntryTranscriptStamp = async (
    entry: TEntry,
  ): Promise<TranscriptFileStamp | null> => {
    if (!deps.hasLocalTranscriptReader) return null;
    const filePath = resolveTranscriptPath(entry, deps.runtimeBaseDir);
    if (!filePath) return null;
    return await readTranscriptFileStamp(filePath);
  };

  const markCacheableReplay = <TReplay extends CachedReplayPayload>(
    replayFields: TReplay,
    cacheable: boolean,
  ): TReplay => {
    if (cacheable) {
      cacheableReplayObjects.add(replayFields);
    }
    return replayFields;
  };

  const resolveReplay: SessionAttachFastPath<TEntry>['resolveReplay'] = async <
    TReplay extends CachedReplayPayload,
  >(
    entry: TEntry,
    historyPageSize: number | undefined,
    liveReplayMode: 'full' | 'summary',
    fetchPersisted: (pageSize: number) => Promise<TReplay>,
    buildInMemory: () => TReplay,
    resolveAnchor: (replayFields: TReplay) => Promise<string | undefined>,
  ) => {
    if (historyPageSize === undefined) {
      return {
        replayFields: buildInMemory(),
        historyAnchorRecordId: undefined,
        anchorResolved: false,
      };
    }

    if (!isIdleForReplayCache(entry)) {
      replayCache.delete(entry.events);
      const replayFields = await fetchPersisted(historyPageSize);
      const historyAnchorRecordId = await resolveAnchor(replayFields);
      return { replayFields, historyAnchorRecordId, anchorResolved: true };
    }

    const keyBefore = snapshotReplayKey(entry, historyPageSize, liveReplayMode);
    const stampBefore = await readEntryTranscriptStamp(entry);
    const cached = replayCache.get(entry.events) as
      | CachedReplayEntry<TReplay>
      | undefined;
    if (
      cached !== undefined &&
      stampBefore !== null &&
      deps.isEntryLive(entry) &&
      isIdleForReplayCache(entry) &&
      replayKeysEqual(cached.key, keyBefore) &&
      replayKeysEqual(
        keyBefore,
        snapshotReplayKey(entry, historyPageSize, liveReplayMode),
      ) &&
      transcriptFileStampsEqual(cached.stamp, stampBefore)
    ) {
      return {
        replayFields: cached.replayFields,
        historyAnchorRecordId: cached.historyAnchorRecordId,
        anchorResolved: true,
      };
    }

    replayCache.delete(entry.events);
    const replayFields = await fetchPersisted(historyPageSize);
    const historyAnchorRecordId = await resolveAnchor(replayFields);

    if (
      cacheableReplayObjects.has(replayFields) &&
      stampBefore !== null &&
      deps.isEntryLive(entry) &&
      isIdleForReplayCache(entry) &&
      replayFields.partial !== true &&
      replayFields.replayError === undefined &&
      replayKeysEqual(
        keyBefore,
        snapshotReplayKey(entry, historyPageSize, liveReplayMode),
      )
    ) {
      const stampAfter = await readEntryTranscriptStamp(entry);
      if (
        stampAfter !== null &&
        deps.isEntryLive(entry) &&
        isIdleForReplayCache(entry) &&
        replayKeysEqual(
          keyBefore,
          snapshotReplayKey(entry, historyPageSize, liveReplayMode),
        ) &&
        transcriptFileStampsEqual(stampBefore, stampAfter)
      ) {
        replayCache.set(entry.events, {
          key: keyBefore,
          stamp: stampAfter,
          replayFields,
          historyAnchorRecordId,
        });
      }
    }

    return { replayFields, historyAnchorRecordId, anchorResolved: true };
  };

  const refreshGeneratedUi = async (
    entry: TEntry,
    refreshFn: (entry: TEntry) => Promise<void>,
  ): Promise<void> => {
    if (!entry.generatedUiReceiptKnown) return;
    if (generatedUiTtlMs <= 0) {
      await refreshFn(entry);
      return;
    }

    const cached = generatedUiCache.get(entry.events);
    if (cached !== undefined) {
      const ageMs = Date.now() - cached.refreshedAt;
      if (
        entry.generatedUi !== undefined &&
        entry.generatedUiRefreshGeneration === cached.generation &&
        getContextSeq(entry.events) === cached.contextSeq &&
        ageMs >= 0 &&
        ageMs < generatedUiTtlMs
      ) {
        return;
      }
      generatedUiCache.delete(entry.events);
    }

    // refreshGeneratedUiStatus invalidates context exactly twice on a clean
    // success (clearing before the RPC, then writing the validated receipt).
    // Requiring `seqAfterEnd === seqBefore + 2` alongside unchanged generation
    // and non-undefined receipt guarantees any concurrent external invalidation
    // (workspace reload, MCP/config mutation, or overlapping refresh) fails
    // closed and skips caching. `session-attach-fast-path.test.ts` pins this
    // contract end-to-end against `createAcpSessionBridge`.
    const seqBefore = getContextSeq(entry.events);
    const refreshPromise = refreshFn(entry);
    const genAfterStart = entry.generatedUiRefreshGeneration;
    await refreshPromise;
    const seqAfterEnd = getContextSeq(entry.events);

    if (
      deps.isEntryLive(entry) &&
      !entry.closing &&
      !entry.activeWorkCloseInFlight &&
      entry.generatedUi !== undefined &&
      genAfterStart !== undefined &&
      entry.generatedUiRefreshGeneration === genAfterStart &&
      seqAfterEnd === seqBefore + 2
    ) {
      generatedUiCache.set(entry.events, {
        refreshedAt: Date.now(),
        generation: genAfterStart,
        contextSeq: seqAfterEnd,
      });
    }
  };

  const finishAttachTail: SessionAttachFastPath<TEntry>['finishAttachTail'] =
    async (entry, refreshFn, cachedAnchor, resolveAnchor) => {
      const [, artifacts, resolvedAnchor] = await Promise.all([
        refreshGeneratedUi(entry, refreshFn),
        entry.artifacts.listRestored(),
        resolveAnchor ? resolveAnchor() : Promise.resolve(cachedAnchor),
      ]);
      return { artifacts, historyAnchorRecordId: resolvedAnchor };
    };

  return {
    markCacheableReplay,
    resolveReplay,
    refreshGeneratedUi,
    finishAttachTail,
  };
}
