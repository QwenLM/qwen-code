/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  SessionTranscriptCursorCodec,
  type SessionTranscriptCursorState,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
  encodeSessionTranscriptCursor,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionBookmarkLimitError,
  isValidBookmarkTurnId,
  sessionBookmarksSidecarPathForTranscript,
} from '@qwen-code/qwen-code-core/services/session-bookmarks-sidecar.js';
import { mutateSessionTurnBookmark } from '@qwen-code/qwen-code-core/services/session-transcript-reader-bookmarks.js';
import { sessionTelemetrySidecarPathForTranscript } from '@qwen-code/qwen-code-core/services/session-telemetry-sidecar.js';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core';
import {
  SessionArchivedError,
  SessionConflictError,
  SessionNotFoundError,
  canonicalizeWorkspaceAsync,
} from '../../acp-session-bridge.js';
import {
  SessionToolCallsLimitError,
  SessionToolCallsReplayError,
  readSessionToolCalls,
} from '../../session-tool-calls.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../../workspace-registry.js';
import {
  isAcpMethodNotFoundError,
  type SendBridgeError,
} from '../../server/error-response.js';
import {
  assertSessionArchived,
  assertSessionLoadable,
  type SessionArchiveCoordinator,
} from '../../server/session-archive.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../../workspace-runtime-storage.js';
import {
  sendHistoryAccessError,
  verifyHistorySession,
  type PersistedWorkspaceHistory,
  type ResolveHistory,
} from '../../persisted-workspace-history.js';
import { assertSessionArchiveReadIdentity } from '@qwen-code/qwen-code-core/services/session-archive-write-fence.js';
import { SessionTranscriptChangedError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import * as crypto from 'node:crypto';
import * as fsp from 'node:fs/promises';
import {
  exportSessionTranscript,
  parseSessionExportFormat,
  sessionExportFormatValues,
  writeSessionExportBody,
} from '../../server/session-export.js';
import { omitSkillDetailsForSdkSurface } from '../../skill-details-redaction.js';
import {
  parseChapterTimeZoneQuery,
  parseIncludeBookmarksQuery,
  parseTranscriptCursorQuery,
  parseTranscriptDirectionQuery,
  parseTranscriptLimitQuery,
  parseTranscriptRecordBoundaryQuery,
  parseTranscriptSnapshotQuery,
  parseTranscriptStartQuery,
  parseTranscriptTurnAnchorQuery,
} from '../session-transcript-query.js';
import { parseReplayMode } from '../session-request-parsers.js';
import { redactWorkflowsFromAvailableCommandsEvent } from '../../workflow-session-gate.js';
import {
  registerAgentTranscriptRoute,
  serializeWorkspaceTranscriptResponse,
} from '../agent-transcript.js';
import { replayTranscriptRecordPage } from '../../support/acp-integration/session/history-replay-page.js';
import {
  requireSessionId,
  withRequestAbortSignal,
} from '../../server/request-helpers.js';
import { resolveRuntimeWorktreeRootSetting } from '../../server/worktree-root.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { summarizeReplay } from '@qwen-code/acp-bridge';
import type { CaptureRuntimeGenerationAssertion } from './shared.js';
import { matchesIfNoneMatch } from '../../server/if-none-match.js';
import {
  TranscriptFlushCoalescer,
  TranscriptResponseCache,
  TranscriptSingleFlight,
  createWeakTranscriptEtag,
  type TranscriptFileStamp,
} from './transcript-response-cache.js';

const WORKSPACE_TRANSCRIPT_CURSOR_MAX_BYTES = 64 * 1024;

interface TranscriptLiveSummaryState {
  readonly live: boolean;
  readonly activePrompt: boolean;
  readonly active: boolean;
  readonly summaryStamp: string;
}
const TRANSCRIPT_CURSOR_TOO_LARGE_REPLAY_ERROR =
  'Transcript pagination state exceeds the safe limit';

function redactSdkSurfaceEvent<T extends { type: string; data: unknown }>(
  event: T,
  workspaceTrusted: boolean,
): T {
  const shaped = omitSkillDetailsForSdkSurface(event);
  return workspaceTrusted
    ? shaped
    : redactWorkflowsFromAvailableCommandsEvent(shaped);
}

export function workspaceTranscriptCursorExceedsLimit(
  cursor: string,
  maxBytes = WORKSPACE_TRANSCRIPT_CURSOR_MAX_BYTES,
): boolean {
  return Buffer.byteLength(cursor) > maxBytes;
}

type TranscriptSource = WorkspaceRuntime | PersistedWorkspaceHistory;

export interface SessionTranscriptRouteDeps {
  resolveHistory?: ResolveHistory;
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  exportChannel?: string;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  captureRuntimeGenerationAssertion: CaptureRuntimeGenerationAssertion;
  resolveQualifiedSessionTarget: (
    req: Request,
    res: Response,
    options?: { allowUntrustedSecondary?: boolean },
  ) =>
    | { kind: 'internal'; entry: WorkspaceEntry }
    | { kind: 'ordinary'; runtime: WorkspaceRuntime }
    | undefined;
  resolveQualifiedSessionRuntime: (
    req: Request,
    res: Response,
    route: string,
    sessionIds: readonly string[],
    archiveState: SessionArchiveState | 'any',
    options?: { lifecycleMaintenance?: boolean },
  ) => Promise<WorkspaceRuntime | undefined>;
  resolveTranscriptSessionRuntime: (
    res: Response,
    route: string,
    sessionId: string,
    hasCursor: boolean,
    legacyPrimaryFallback?: boolean,
  ) => Promise<WorkspaceRuntime | undefined>;
}

export function registerSessionTranscriptRoutes(
  app: Application,
  deps: SessionTranscriptRouteDeps,
): void {
  const {
    workspaceRegistry,
    archiveCoordinator,
    exportChannel,
    mutate,
    sendBridgeError,
    captureRuntimeGenerationAssertion,
    resolveQualifiedSessionTarget,
    resolveQualifiedSessionRuntime,
    resolveTranscriptSessionRuntime,
  } = deps;
  const bookmarkMutationQueues = new Map<string, Promise<void>>();
  const runSerializedBookmarkMutation = async <T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = bookmarkMutationQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => next);
    bookmarkMutationQueues.set(key, queued);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (bookmarkMutationQueues.get(key) === queued) {
        bookmarkMutationQueues.delete(key);
      }
    }
  };
  const transcriptCursorMasterKey = crypto.randomBytes(32);
  const transcriptCursorCodecs = new Map<
    string,
    SessionTranscriptCursorCodec
  >();

  const transcriptCursorCodecByRuntime = new WeakMap<
    TranscriptSource,
    SessionTranscriptCursorCodec
  >();

  const getTranscriptCursorCodec = async (
    runtime: TranscriptSource,
  ): Promise<SessionTranscriptCursorCodec> => {
    const byRuntime = transcriptCursorCodecByRuntime.get(runtime);
    if (byRuntime) return byRuntime;
    const canonicalCwd =
      'bridge' in runtime
        ? await canonicalizeWorkspaceAsync(runtime.workspaceCwd)
        : runtime.workspaceCwd;
    const cacheKey = `${runtime.workspaceId}\0${canonicalCwd}`;
    const cached = transcriptCursorCodecs.get(cacheKey);
    if (cached) {
      transcriptCursorCodecByRuntime.set(runtime, cached);
      return cached;
    }
    const derivedKey = crypto.hkdfSync(
      'sha256',
      transcriptCursorMasterKey,
      Buffer.alloc(0),
      Buffer.from(cacheKey, 'utf8'),
      32,
    );
    const codec = new SessionTranscriptCursorCodec(new Uint8Array(derivedKey));
    transcriptCursorCodecs.set(cacheKey, codec);
    transcriptCursorCodecByRuntime.set(runtime, codec);
    return codec;
  };

  const assertWorkspaceTranscript = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    continuing = false,
  ): Promise<void> => {
    if (!continuing) {
      const location = await assertSessionLoadable(
        runtime.workspaceCwd,
        sessionId,
        runtime.sessionRuntimeBaseDir,
        {
          allowActiveConflict: true,
          worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
        },
      );
      if (location === 'active') return;
    }
    // A missing location also covers a live session before its first flush.
    // A cursor can outlive a move that changed only the shared file's owner.
    const service = createWorkspaceRuntimeSessionService(runtime);
    const owned = await service.readSessionHeadOwnership(sessionId, 'active');
    if (owned) return;
    if (owned === undefined) {
      const stamp = await readTranscriptFileStamp(
        service.getSessionTranscriptPath(sessionId),
      );
      if (stamp === null || stamp?.size === '0') return;
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    if (continuing)
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    throw new SessionNotFoundError(sessionId);
  };

  const transcriptResponseCache = new TranscriptResponseCache();
  const MAX_VALIDATED_TRANSCRIPT_ETAGS = 2048;
  const validatedTranscriptEtags = new Set<string>();
  const recordValidatedTranscriptEtag = (etag: string): void => {
    if (validatedTranscriptEtags.has(etag)) {
      validatedTranscriptEtags.delete(etag);
    } else if (
      validatedTranscriptEtags.size >= MAX_VALIDATED_TRANSCRIPT_ETAGS
    ) {
      const oldest = validatedTranscriptEtags.values().next().value;
      if (oldest !== undefined) validatedTranscriptEtags.delete(oldest);
    }
    validatedTranscriptEtags.add(etag);
  };
  const touchValidatedTranscriptEtag = (etag: string): boolean => {
    if (!validatedTranscriptEtags.has(etag)) return false;
    validatedTranscriptEtags.delete(etag);
    validatedTranscriptEtags.add(etag);
    return true;
  };
  const toTranscriptEtagLiveState = (
    state: TranscriptLiveSummaryState,
  ): TranscriptLiveSummaryState => ({
    live: false,
    active: state.activePrompt,
    activePrompt: state.activePrompt,
    summaryStamp: state.activePrompt ? 'active' : 'idle',
  });
  const transcriptSingleFlight = new TranscriptSingleFlight<{
    serialized: string;
    cacheable: boolean;
  }>();
  const transcriptFlushCoalescer = new TranscriptFlushCoalescer();
  const transcriptEtagNonce = crypto
    .createHash('sha256')
    .update(transcriptCursorMasterKey)
    .digest('base64url')
    .slice(0, 12);
  const transcriptRuntimeCacheIds = new WeakMap<WorkspaceRuntime, number>();
  let nextTranscriptRuntimeCacheId = 1;
  const getTranscriptRuntimeCacheId = (runtime: WorkspaceRuntime): number => {
    const existing = transcriptRuntimeCacheIds.get(runtime);
    if (existing !== undefined) return existing;
    const id = nextTranscriptRuntimeCacheId;
    nextTranscriptRuntimeCacheId += 1;
    transcriptRuntimeCacheIds.set(runtime, id);
    return id;
  };

  const NO_LIVE_SUMMARY_STATE: TranscriptLiveSummaryState = {
    live: false,
    activePrompt: false,
    active: false,
    summaryStamp: 'none',
  };

  const readLiveSummaryState = (
    runtime: TranscriptSource,
    sessionId: string,
  ): TranscriptLiveSummaryState => {
    if (!('bridge' in runtime)) return NO_LIVE_SUMMARY_STATE;
    try {
      const summary = runtime.bridge.getSessionSummary(sessionId);
      if (!summary) {
        return {
          live: true,
          activePrompt: false,
          active: false,
          summaryStamp: 'live',
        };
      }
      const activePrompt = summary.hasActivePrompt === true;
      const pendingPromptCount = summary.pendingPromptCount ?? 0;
      const pendingInteractionCount = summary.pendingInteractionCount ?? 0;
      const backgroundActive =
        summary.hasRunningBackgroundTasks === true ||
        summary.backgroundTurn !== undefined;
      return {
        live: true,
        activePrompt,
        active:
          activePrompt ||
          pendingPromptCount > 0 ||
          pendingInteractionCount > 0 ||
          backgroundActive,
        summaryStamp: JSON.stringify([
          activePrompt,
          pendingPromptCount,
          pendingInteractionCount,
          backgroundActive,
          summary.updatedAt ?? null,
          summary.recencyAt ?? null,
          summary.lastUserPromptAt ?? null,
          summary.hasTurnError ?? null,
          summary.displayName ?? null,
          summary.titleSource ?? null,
        ]),
      };
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        return {
          live: false,
          activePrompt: false,
          active: false,
          summaryStamp: 'cold',
        };
      }
      throw error;
    }
  };

  const tryGetSessionFilePath = (
    reader: SessionTranscriptReader,
    sessionId: string,
  ): string | undefined => {
    try {
      return reader.getSessionFilePath(sessionId);
    } catch {
      return undefined;
    }
  };

  const readTranscriptFileStamp = async (
    filePath: string,
  ): Promise<TranscriptFileStamp | null | undefined> => {
    try {
      const stats = await fsp.stat(filePath, { bigint: true });
      return {
        dev: stats.dev.toString(),
        ino: stats.ino.toString(),
        size: stats.size.toString(),
        mtimeNs: stats.mtimeNs.toString(),
        ctimeNs: stats.ctimeNs.toString(),
      };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? null
        : undefined;
    }
  };

  const buildTranscriptEtagMaterial = (params: {
    routeKind: string;
    runtime: TranscriptSource;
    sessionId: string;
    query: readonly unknown[];
    stamp: TranscriptFileStamp;
    liveStates: readonly TranscriptLiveSummaryState[];
  }): string =>
    JSON.stringify([
      1,
      transcriptEtagNonce,
      params.routeKind,
      'bridge' in params.runtime
        ? getTranscriptRuntimeCacheId(params.runtime)
        : 'history:' + params.runtime.workspaceId,
      params.runtime.trusted ? 1 : 0,
      params.sessionId,
      params.query,
      [
        params.stamp.dev,
        params.stamp.ino,
        params.stamp.size,
        params.stamp.mtimeNs,
        params.stamp.ctimeNs,
      ],
      params.liveStates.map((state) => [
        state.live ? 1 : 0,
        state.activePrompt ? 1 : 0,
        state.summaryStamp,
      ]),
    ]);

  const coalesceTranscriptFlush = (
    runtime: WorkspaceRuntime,
    sessionId: string,
    state: TranscriptLiveSummaryState,
    signal: AbortSignal | undefined,
    run: () => Promise<void>,
  ): Promise<void> =>
    transcriptFlushCoalescer.flush({
      key: `${getTranscriptRuntimeCacheId(runtime)}\0${sessionId}`,
      signal,
      state: { active: state.active, summaryStamp: state.summaryStamp },
      captureState: () => {
        const next = readLiveSummaryState(runtime, sessionId);
        return { active: next.active, summaryStamp: next.summaryStamp };
      },
      run,
    });

  const transcriptFileStampsEqual = (
    left: TranscriptFileStamp | null | undefined,
    right: TranscriptFileStamp | null | undefined,
  ): boolean => {
    if (left === right) return true;
    if (!left || !right) return false;
    return (
      left.dev === right.dev &&
      left.ino === right.ino &&
      left.size === right.size &&
      left.mtimeNs === right.mtimeNs &&
      left.ctimeNs === right.ctimeNs
    );
  };

  const computeSerializedWithCache = async (
    material: string | undefined,
    etag: string | undefined,
    signal: AbortSignal,
    compute: (computeSignal: AbortSignal) => Promise<string>,
    canCache?: (computeSignal: AbortSignal) => Promise<boolean>,
  ): Promise<{ serialized: string; cacheable: boolean }> => {
    if (material === undefined || etag === undefined) {
      signal.throwIfAborted();
      const serialized = await compute(signal);
      signal.throwIfAborted();
      return { serialized, cacheable: false };
    }
    return transcriptSingleFlight.run(
      material,
      signal,
      async (computeSignal) => {
        computeSignal.throwIfAborted();
        const serialized = await compute(computeSignal);
        computeSignal.throwIfAborted();
        const cacheable = canCache ? await canCache(computeSignal) : true;
        computeSignal.throwIfAborted();
        if (cacheable) {
          transcriptResponseCache.set(material, etag, serialized);
        }
        return { serialized, cacheable };
      },
    );
  };

  const sendTranscriptRoutePayload = (
    res: Response,
    payload: {
      notModified: boolean;
      etag?: string;
      serialized?: string;
    },
  ): void => {
    if (payload.etag !== undefined) res.setHeader('ETag', payload.etag);
    res.setHeader('Cache-Control', 'no-store');
    if (payload.notModified) {
      res.status(304).end();
      return;
    }
    res.status(200).type('application/json').send(payload.serialized);
  };

  const readTranscriptPageResult = async (params: {
    runtime: TranscriptSource;
    sessionId: string;
    opts: {
      limit?: number;
      cursor?: string;
      direction?: 'backward';
      beforeRecordId?: string;
      atRecordId?: string;
      snapshot?: string;
      signal?: AbortSignal;
    };
    reader: SessionTranscriptReader;
    encodeCursor: (state: SessionTranscriptCursorState) => string;
    promptStateBeforeRead: { live: boolean; activePrompt: boolean };
    getLivePromptState: () => { live: boolean; activePrompt: boolean };
    assertRuntimeGenerationOpen?: () => void;
  }) => {
    const {
      runtime,
      sessionId,
      opts,
      reader,
      encodeCursor,
      promptStateBeforeRead,
      getLivePromptState,
      assertRuntimeGenerationOpen,
    } = params;
    const {
      limit,
      cursor,
      direction,
      beforeRecordId,
      atRecordId,
      snapshot,
      signal,
    } = opts;
    let page;
    try {
      page = await reader.readPage(sessionId, {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(direction !== undefined ? { direction } : {}),
        ...(beforeRecordId !== undefined ? { beforeRecordId } : {}),
        ...(atRecordId !== undefined ? { atRecordId } : {}),
        ...(snapshot !== undefined ? { snapshot } : {}),
        ...(signal !== undefined ? { signal } : {}),
        maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      if (cursor !== undefined || snapshot !== undefined) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      if (!('bridge' in runtime)) throw new SessionNotFoundError(sessionId);
      const location =
        await createWorkspaceRuntimeSessionService(runtime).getSessionLocation(
          sessionId,
        );
      if (location === 'archived') {
        throw new SessionArchivedError(sessionId);
      }
      if (location === 'conflict') {
        throw new SessionConflictError(sessionId);
      }
      throw new SessionNotFoundError(sessionId);
    }
    signal?.throwIfAborted();
    if (page.records.some((record) => record.sessionId !== sessionId)) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    const activePromptAfterRead = getLivePromptState().activePrompt;
    const replay = await replayTranscriptRecordPage({
      sessionId,
      page,
      finalizeDangling:
        !promptStateBeforeRead.activePrompt && !activePromptAfterRead,
      encodeCursor,
    });
    signal?.throwIfAborted();
    assertRuntimeGenerationOpen?.();
    const cursorTooLarge =
      replay.nextCursor !== undefined &&
      Buffer.byteLength(replay.nextCursor) >
        WORKSPACE_TRANSCRIPT_CURSOR_MAX_BYTES;
    return {
      v: 1 as const,
      sessionId,
      events: replay.updates.map((update) =>
        redactSdkSurfaceEvent(
          {
            v: 1 as const,
            type: 'session_update' as const,
            data: update,
          },
          runtime.trusted,
        ),
      ),
      ...(replay.nextCursor && !cursorTooLarge
        ? { nextCursor: replay.nextCursor }
        : {}),
      hasMore: cursorTooLarge ? false : replay.hasMore,
      startTime: replay.startTime,
      lastUpdated: replay.lastUpdated,
      ...(replay.partial || cursorTooLarge
        ? {
            partial: true as const,
            replayError: cursorTooLarge
              ? TRANSCRIPT_CURSOR_TOO_LARGE_REPLAY_ERROR
              : replay.replayError,
          }
        : {}),
      ...(page.targetRecordId ? { targetRecordId: page.targetRecordId } : {}),
      ...(page.hasOlder !== undefined ? { hasOlder: page.hasOlder } : {}),
    };
  };

  // Daemon-local transcript read shared by the workspace-qualified route and
  // the default (singular) route. Reading in the daemon process keeps the
  // index cache alive across ACP child exits (session switch, the session
  // idle TTL, a child crash/respawn), so default-route pagination stops
  // rebuilding the whole transcript on every cold reopen. The cache is an
  // in-memory Map, so a daemon restart still rebuilds it once. readerCodec
  // selects how incoming cursors and snapshots are decoded: the workspace
  // route passes
  // its per-runtime codec; the singular route passes undefined so the reader
  // falls back to the persisted per-workspace key the ACP child also uses,
  // keeping cursors issued by either side interchangeable. encodeCursor must
  // sign with that same key. Ownership is still enforced by each route's
  // runtime resolution before this helper runs; the loadable re-check here
  // mirrors the workspace route and tolerates an active conflict the caller
  // already admitted.
  const readDaemonLocalTranscriptPage = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    opts: {
      limit?: number;
      cursor?: string;
      direction?: 'backward';
      beforeRecordId?: string;
      atRecordId?: string;
      snapshot?: string;
      signal?: AbortSignal;
    },
    readerCodec: SessionTranscriptCursorCodec | undefined,
    encodeCursor: (state: SessionTranscriptCursorState) => string,
    assertRuntimeGenerationOpen?: () => void,
    recheckLoadable = true,
  ) => {
    const { cursor, direction, signal } = opts;
    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      signal?.throwIfAborted();
      // The default route's resolution already gated loadability: the
      // active-runtime path asserts it (allowActiveConflict:false) and the
      // persisted fallback only returns loadable conversations. The readPage
      // ENOENT mapping below still distinguishes archived/conflict/missing, so
      // the redundant re-check is skipped. The workspace route's resolution
      // does not gate loadability, so it keeps the re-check.
      if (recheckLoadable) {
        await assertWorkspaceTranscript(
          runtime,
          sessionId,
          cursor !== undefined || opts.snapshot !== undefined,
        );
        signal?.throwIfAborted();
      }
      const reader = new SessionTranscriptReader(
        runtime.workspaceCwd,
        readerCodec,
        undefined,
        { allowPersistedIndexCache: runtime.trusted },
      );
      const getLivePromptState = (): {
        live: boolean;
        activePrompt: boolean;
      } => {
        const state = readLiveSummaryState(runtime, sessionId);
        return { live: state.live, activePrompt: state.activePrompt };
      };
      signal?.throwIfAborted();
      const liveStateBeforeRead = readLiveSummaryState(runtime, sessionId);
      const promptStateBeforeRead = {
        live: liveStateBeforeRead.live,
        activePrompt: liveStateBeforeRead.activePrompt,
      };
      if (
        cursor === undefined &&
        direction === 'backward' &&
        promptStateBeforeRead.live
      ) {
        signal?.throwIfAborted();
        try {
          await coalesceTranscriptFlush(
            runtime,
            sessionId,
            liveStateBeforeRead,
            signal,
            async () => {
              if (runtime.bridge.flushSessionTranscript) {
                await runtime.bridge.flushSessionTranscript(sessionId);
              } else {
                await runtime.bridge.getSessionTranscriptPage({
                  sessionId,
                  direction,
                  limit: 1,
                });
              }
            },
          );
        } catch (error) {
          if (
            !(error instanceof SessionNotFoundError) &&
            !isAcpMethodNotFoundError(error)
          ) {
            throw error;
          }
        }
        signal?.throwIfAborted();
      }
      return readTranscriptPageResult({
        runtime,
        sessionId,
        opts,
        reader,
        encodeCursor,
        promptStateBeforeRead,
        getLivePromptState,
        assertRuntimeGenerationOpen,
      });
    });
  };

  const readFrom = async <T>(
    source: TranscriptSource,
    id: string,
    read: (sessionId: string, assertOpen?: () => void) => Promise<T>,
  ) => {
    if ('bridge' in source) {
      const assertOpen = captureRuntimeGenerationAssertion(source);
      assertOpen?.();
      return runWithWorkspaceRuntimeStorage(source, () => read(id, assertOpen));
    }
    const selected = await source.assertCurrent(id);
    if (!selected) throw new SessionNotFoundError(id);
    const { storedId, state } = selected;
    if (state === 'archived') {
      await verifyHistorySession(source, storedId, 'archived');
      throw new SessionArchivedError(id);
    }
    const { file, identity } = await verifyHistorySession(
      source,
      storedId,
      'active',
    );
    const result = await runWithWorkspaceRuntimeStorage(source, () =>
      read(storedId, source.assertAvailable),
    );
    const latest = await source.assertCurrent(id);
    if (latest?.storedId !== storedId || latest.state !== 'active') {
      throw new SessionTranscriptChangedError();
    }
    assertSessionArchiveReadIdentity(file, identity, true);
    return result;
  };

  const handleTranscriptRequest = async (
    req: Request,
    res: Response,
    options: {
      route: string;
      routeKind: 'transcript' | 'workspace-transcript';
      sessionId: string;
      compactedReplayMode: 'full' | 'summary' | undefined;
      limit?: number;
      cursor?: string;
      direction?: 'backward';
      beforeRecordId?: string;
      atRecordId?: string;
      snapshot?: string;
      resolveRuntime: () => Promise<TranscriptSource | undefined>;
      resolveReaderCodec: (
        runtime: TranscriptSource,
      ) =>
        | SessionTranscriptCursorCodec
        | undefined
        | Promise<SessionTranscriptCursorCodec | undefined>;
      recheckLoadable: boolean;
    },
  ): Promise<void> => {
    const {
      route,
      routeKind,
      sessionId,
      compactedReplayMode,
      limit,
      cursor,
      direction,
      beforeRecordId,
      atRecordId,
      snapshot,
      resolveRuntime,
      resolveReaderCodec,
      recheckLoadable,
    } = options;
    try {
      const payload = await withRequestAbortSignal(req, res, (signal) =>
        runWithoutDebugLogSession(() =>
          archiveCoordinator.runSharedMany([sessionId], async () => {
            signal.throwIfAborted();
            const runtime = await resolveRuntime();
            if (!runtime) return undefined;
            signal.throwIfAborted();
            return readFrom(runtime, sessionId, async (id, assertOpen) => {
              signal.throwIfAborted();
              if (recheckLoadable && 'bridge' in runtime) {
                await assertWorkspaceTranscript(
                  runtime,
                  id,
                  cursor !== undefined || snapshot !== undefined,
                );
                signal.throwIfAborted();
              }
              const readerCodec = await resolveReaderCodec(runtime);
              signal.throwIfAborted();
              const encodeCursor = readerCodec
                ? (state: SessionTranscriptCursorState) =>
                    readerCodec.encode(state)
                : (state: SessionTranscriptCursorState) =>
                    encodeSessionTranscriptCursor(state, runtime.workspaceCwd);
              const reader = new SessionTranscriptReader(
                runtime.workspaceCwd,
                readerCodec,
                undefined,
                {
                  allowPersistedIndexCache:
                    'bridge' in runtime && runtime.trusted,
                },
              );
              const getLivePromptState = (): {
                live: boolean;
                activePrompt: boolean;
              } => {
                const state = readLiveSummaryState(runtime, id);
                return { live: state.live, activePrompt: state.activePrompt };
              };
              const liveStateBefore = readLiveSummaryState(runtime, id);
              const promptStateBeforeRead = {
                live: liveStateBefore.live,
                activePrompt: liveStateBefore.activePrompt,
              };
              let liveStateAfterFlush = liveStateBefore;
              if (
                cursor === undefined &&
                direction === 'backward' &&
                'bridge' in runtime &&
                promptStateBeforeRead.live
              ) {
                signal.throwIfAborted();
                try {
                  await coalesceTranscriptFlush(
                    runtime,
                    id,
                    liveStateBefore,
                    signal,
                    async () => {
                      if (runtime.bridge.flushSessionTranscript) {
                        await runtime.bridge.flushSessionTranscript(id);
                      } else {
                        await runtime.bridge.getSessionTranscriptPage({
                          sessionId: id,
                          direction,
                          limit: 1,
                        });
                      }
                    },
                  );
                } catch (error) {
                  if (
                    !(error instanceof SessionNotFoundError) &&
                    !isAcpMethodNotFoundError(error)
                  ) {
                    throw error;
                  }
                }
                signal.throwIfAborted();
                liveStateAfterFlush = readLiveSummaryState(runtime, id);
              }
              const filePath = tryGetSessionFilePath(reader, id);
              const sidecarPath = filePath
                ? sessionTelemetrySidecarPathForTranscript(filePath)
                : undefined;
              const [stamp, telemetryStamp] = filePath
                ? await Promise.all([
                    readTranscriptFileStamp(filePath),
                    readTranscriptFileStamp(sidecarPath!),
                  ])
                : [undefined, undefined];
              signal.throwIfAborted();
              const material =
                stamp && telemetryStamp !== undefined
                  ? buildTranscriptEtagMaterial({
                      routeKind,
                      runtime,
                      sessionId: id,
                      query: [
                        telemetryStamp,
                        limit ?? null,
                        cursor ?? null,
                        direction ?? null,
                        beforeRecordId ?? null,
                        atRecordId ?? null,
                        snapshot ?? null,
                        compactedReplayMode ?? null,
                      ],
                      stamp,
                      liveStates: [
                        toTranscriptEtagLiveState(liveStateBefore),
                        toTranscriptEtagLiveState(liveStateAfterFlush),
                      ],
                    })
                  : undefined;
              const etag = material
                ? createWeakTranscriptEtag(material)
                : undefined;
              if (material !== undefined && etag !== undefined) {
                signal.throwIfAborted();
                assertOpen?.();
                const ifNoneMatch = req.header('if-none-match');
                if (
                  ifNoneMatch !== undefined &&
                  matchesIfNoneMatch(ifNoneMatch, etag)
                ) {
                  const isWildcard = ifNoneMatch.trim() === '*';
                  const contentDependent =
                    cursor !== undefined ||
                    snapshot !== undefined ||
                    beforeRecordId !== undefined ||
                    atRecordId !== undefined;
                  const validated =
                    transcriptResponseCache.has(material) ||
                    touchValidatedTranscriptEtag(etag);
                  if ((!contentDependent && !isWildcard) || validated) {
                    return { notModified: true, etag };
                  }
                }
                const cached = transcriptResponseCache.get(material);
                if (cached) {
                  return {
                    notModified: false,
                    etag: cached.etag,
                    serialized: cached.body,
                  };
                }
              }
              let activePromptAfterRead: boolean | undefined;
              const getLivePromptStateForRead = (): {
                live: boolean;
                activePrompt: boolean;
              } => {
                const state = getLivePromptState();
                activePromptAfterRead = state.activePrompt;
                return state;
              };
              const computed = await computeSerializedWithCache(
                material,
                etag,
                signal,
                async (computeSignal) => {
                  const result = await readTranscriptPageResult({
                    runtime,
                    sessionId: id,
                    opts: {
                      limit,
                      cursor,
                      direction,
                      beforeRecordId,
                      atRecordId,
                      snapshot,
                      signal: computeSignal,
                    },
                    reader,
                    encodeCursor,
                    promptStateBeforeRead,
                    getLivePromptState: getLivePromptStateForRead,
                    assertRuntimeGenerationOpen: assertOpen,
                  });
                  computeSignal.throwIfAborted();
                  return serializeWorkspaceTranscriptResponse(
                    compactedReplayMode === 'summary'
                      ? {
                          ...result,
                          events: summarizeReplay(result.events),
                        }
                      : result,
                    id,
                  );
                },
                async (computeSignal) => {
                  computeSignal.throwIfAborted();
                  if (
                    !filePath ||
                    !sidecarPath ||
                    liveStateBefore.activePrompt !==
                      liveStateAfterFlush.activePrompt ||
                    (activePromptAfterRead ??
                      liveStateAfterFlush.activePrompt) !==
                      liveStateAfterFlush.activePrompt
                  ) {
                    return false;
                  }
                  const [postStamp, postTelemetryStamp] = await Promise.all([
                    readTranscriptFileStamp(filePath),
                    readTranscriptFileStamp(sidecarPath),
                  ]);
                  computeSignal.throwIfAborted();
                  return (
                    transcriptFileStampsEqual(stamp, postStamp) &&
                    transcriptFileStampsEqual(
                      telemetryStamp,
                      postTelemetryStamp,
                    )
                  );
                },
              );
              assertOpen?.();
              if (etag !== undefined && computed.cacheable) {
                recordValidatedTranscriptEtag(etag);
              }
              return {
                notModified: false,
                ...(etag !== undefined && computed.cacheable ? { etag } : {}),
                serialized: computed.serialized,
              };
            });
          }),
        ),
      );
      if (payload === undefined) return;
      sendTranscriptRoutePayload(res, payload);
    } catch (err) {
      if (sendHistoryAccessError(res, err, workspaceRegistry)) return;
      sendBridgeError(res, err, {
        route,
        sessionId,
      });
    }
  };

  const handleTurnIndexRequest = async (
    req: Request,
    res: Response,
    options: {
      route: string;
      routeKind: 'turn-index' | 'workspace-turn-index';
      sessionId: string;
      limit?: number;
      snapshot?: string;
      start?: number;
      chapterTimeZone?: string;
      includeBookmarks?: boolean;
      resolveRuntime: () => Promise<TranscriptSource | undefined>;
      resolveReaderCodec: (
        runtime: TranscriptSource,
      ) => Promise<SessionTranscriptCursorCodec | undefined>;
      flushLive: boolean;
      recheckLoadable: boolean;
    },
  ): Promise<void> => {
    const {
      route,
      routeKind,
      sessionId,
      limit,
      snapshot,
      start,
      chapterTimeZone,
      includeBookmarks,
      resolveRuntime,
      resolveReaderCodec,
      flushLive,
      recheckLoadable,
    } = options;
    try {
      const payload = await withRequestAbortSignal(req, res, (signal) =>
        runWithoutDebugLogSession(() =>
          archiveCoordinator.runSharedMany([sessionId], async () => {
            signal.throwIfAborted();
            const runtime = await resolveRuntime();
            if (!runtime) return undefined;
            signal.throwIfAborted();
            return readFrom(runtime, sessionId, async (id, assertOpen) => {
              signal.throwIfAborted();
              let liveState = NO_LIVE_SUMMARY_STATE;
              if ('bridge' in runtime && flushLive && snapshot === undefined) {
                liveState = readLiveSummaryState(runtime, id);
                signal.throwIfAborted();
                if (liveState.live) {
                  signal.throwIfAborted();
                  try {
                    await coalesceTranscriptFlush(
                      runtime,
                      id,
                      liveState,
                      signal,
                      async () => {
                        if (runtime.bridge.flushSessionTranscript) {
                          await runtime.bridge.flushSessionTranscript(id);
                        }
                      },
                    );
                  } catch (error) {
                    if (
                      !(error instanceof SessionNotFoundError) &&
                      !isAcpMethodNotFoundError(error)
                    ) {
                      throw error;
                    }
                  }
                  signal.throwIfAborted();
                }
              }
              if (recheckLoadable && 'bridge' in runtime) {
                await assertWorkspaceTranscript(
                  runtime,
                  id,
                  snapshot !== undefined,
                );
                signal.throwIfAborted();
              }
              const liveStateAfterFlush =
                flushLive && snapshot === undefined && liveState.live
                  ? readLiveSummaryState(runtime, id)
                  : liveState;
              const readerCodec = await resolveReaderCodec(runtime);
              signal.throwIfAborted();
              const reader = new SessionTranscriptReader(
                runtime.workspaceCwd,
                readerCodec,
                undefined,
                {
                  allowPersistedIndexCache:
                    'bridge' in runtime && runtime.trusted,
                },
              );
              const filePath = tryGetSessionFilePath(reader, id);
              const stamp = filePath
                ? await readTranscriptFileStamp(filePath)
                : undefined;
              // Turns can be bookmarked without the transcript changing, so
              // the sidecar stamp joins the material just like telemetryStamp.
              const bookmarksStamp =
                filePath && includeBookmarks
                  ? await readTranscriptFileStamp(
                      sessionBookmarksSidecarPathForTranscript(filePath),
                    )
                  : null;
              signal.throwIfAborted();
              const material =
                stamp && bookmarksStamp !== undefined
                  ? buildTranscriptEtagMaterial({
                      routeKind,
                      runtime,
                      sessionId: id,
                      query: [
                        limit ?? null,
                        snapshot ?? null,
                        start ?? null,
                        chapterTimeZone ?? null,
                        includeBookmarks ? 1 : 0,
                        bookmarksStamp,
                      ],
                      stamp,
                      liveStates: [liveState, liveStateAfterFlush],
                    })
                  : undefined;
              const etag = material
                ? createWeakTranscriptEtag(material)
                : undefined;
              if (material !== undefined && etag !== undefined) {
                signal.throwIfAborted();
                assertOpen?.();
                const ifNoneMatch = req.header('if-none-match');
                if (
                  ifNoneMatch !== undefined &&
                  matchesIfNoneMatch(ifNoneMatch, etag)
                ) {
                  const isWildcard = ifNoneMatch.trim() === '*';
                  const contentDependent =
                    snapshot !== undefined || start !== undefined;
                  if (
                    (!contentDependent && !isWildcard) ||
                    transcriptResponseCache.has(material)
                  ) {
                    return { notModified: true, etag };
                  }
                }
                const cached = transcriptResponseCache.get(material);
                if (cached) {
                  return {
                    notModified: false,
                    etag: cached.etag,
                    serialized: cached.body,
                  };
                }
              }
              const computed = await computeSerializedWithCache(
                material,
                etag,
                signal,
                async (computeSignal) => {
                  try {
                    const page = await reader.readTurnIndexPage(id, {
                      ...(snapshot !== undefined ? { snapshot } : {}),
                      ...(start !== undefined ? { start } : {}),
                      ...(limit !== undefined ? { limit } : {}),
                      chapterTimeZone,
                      ...(includeBookmarks ? { includeBookmarks: true } : {}),
                      signal: computeSignal,
                    });
                    computeSignal.throwIfAborted();
                    assertOpen?.();
                    return serializeWorkspaceTranscriptResponse(page, id);
                  } catch (error) {
                    if (computeSignal.aborted) {
                      throw error;
                    }
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                      throw error;
                    }
                    if (snapshot !== undefined) {
                      throw new SessionTranscriptSnapshotUnavailableError(id);
                    }
                    if (!('bridge' in runtime))
                      throw new SessionNotFoundError(id);
                    const location =
                      await createWorkspaceRuntimeSessionService(
                        runtime,
                      ).getSessionLocation(id);
                    if (location === 'archived') {
                      throw new SessionArchivedError(id);
                    }
                    if (location === 'conflict') {
                      throw new SessionConflictError(id);
                    }
                    throw new SessionNotFoundError(id);
                  }
                },
                async (computeSignal) => {
                  computeSignal.throwIfAborted();
                  if (!filePath) return false;
                  const postStamp = await readTranscriptFileStamp(filePath);
                  computeSignal.throwIfAborted();
                  return transcriptFileStampsEqual(stamp, postStamp);
                },
              );
              assertOpen?.();
              return {
                notModified: false,
                ...(etag !== undefined && computed.cacheable ? { etag } : {}),
                serialized: computed.serialized,
              };
            });
          }),
        ),
      );
      if (payload === undefined) return;
      sendTranscriptRoutePayload(res, payload);
    } catch (err) {
      if (sendHistoryAccessError(res, err, workspaceRegistry)) return;
      sendBridgeError(res, err, { route, sessionId });
    }
  };

  const handleSessionExport = async (
    req: Request,
    res: Response,
    target: {
      route: string;
      runtime?: WorkspaceRuntime;
      resolveRuntime?: (
        sessionId: string,
      ) => Promise<WorkspaceRuntime | undefined>;
      workspaceQualified?: boolean;
      archiveState?: SessionArchiveState;
    },
  ): Promise<void> => {
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    let preResolvedRuntime = target.runtime;
    if (target.workspaceQualified && !preResolvedRuntime) {
      const qualifiedTarget = resolveQualifiedSessionTarget(req, res);
      if (!qualifiedTarget) return;
      if (qualifiedTarget.kind === 'ordinary') {
        preResolvedRuntime = qualifiedTarget.runtime;
      }
    }
    const rawFormat = req.query['format'];
    const format = parseSessionExportFormat(rawFormat);
    if (!format) {
      res.status(400).json({
        error: 'Invalid export format',
        code: 'invalid_export_format',
        format: typeof rawFormat === 'string' ? rawFormat : String(rawFormat),
        allowedFormats: sessionExportFormatValues(),
      });
      return;
    }
    const exportAbort = new AbortController();
    const onResponseClose = (): void => {
      if (!res.writableEnded) {
        exportAbort.abort();
      }
    };
    res.once('close', onResponseClose);
    try {
      const result = await archiveCoordinator.runSharedMany([sessionId], () =>
        (async () => {
          const runtime =
            preResolvedRuntime ?? (await target.resolveRuntime?.(sessionId));
          if (!runtime) return undefined;
          const assertRuntimeGenerationOpen =
            captureRuntimeGenerationAssertion(runtime);
          assertRuntimeGenerationOpen?.();
          return runWithWorkspaceRuntimeStorage(runtime, async () => {
            const worktreeRoot = resolveRuntimeWorktreeRootSetting(runtime);
            if (target.archiveState === 'archived') {
              await assertSessionArchived(
                runtime.workspaceCwd,
                sessionId,
                runtime.sessionRuntimeBaseDir,
                worktreeRoot,
              );
            } else {
              await assertSessionLoadable(
                runtime.workspaceCwd,
                sessionId,
                runtime.sessionRuntimeBaseDir,
                { allowActiveConflict: true, worktreeRoot },
              );
            }
            assertRuntimeGenerationOpen?.();
            return exportSessionTranscript({
              workspaceCwd: runtime.workspaceCwd,
              sessionId,
              format,
              archiveState: target.archiveState,
              config: { getChannel: () => exportChannel ?? 'daemon' },
              worktreeRoot,
              preferStream: true,
              signal: exportAbort.signal,
            });
          });
        })(),
      );
      if (!result || exportAbort.signal.aborted) return;
      const filename = result.filename.replace(/["\\\r\n]/g, '_');
      res
        .status(200)
        .set('Cache-Control', 'no-store')
        .set('X-Content-Type-Options', 'nosniff')
        .set('Content-Type', result.mimeType)
        .set('Content-Disposition', `attachment; filename="${filename}"`);
      await writeSessionExportBody(res, result);
    } catch (err) {
      if (exportAbort.signal.aborted) {
        return;
      }
      if (res.headersSent) {
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
        return;
      }
      if (target.workspaceQualified && err instanceof SessionNotFoundError) {
        res.status(404).json({
          error: err.message,
          code: 'session_not_found',
          sessionId: err.sessionId,
        });
        return;
      }
      sendBridgeError(res, err, {
        route: target.route,
        sessionId,
        ...(target.workspaceQualified
          ? { workspaceCwd: target.runtime?.workspaceCwd }
          : {}),
      });
    } finally {
      res.off('close', onResponseClose);
    }
  };

  app.get('/session/:id/export', async (req, res) => {
    await handleSessionExport(req, res, {
      route: 'GET /session/:id/export',
      resolveRuntime: (sessionId) =>
        resolveTranscriptSessionRuntime(
          res,
          'GET /session/:id/export',
          sessionId,
          false,
          true,
        ),
    });
  });

  app.get('/workspaces/:workspace/session/:id/export', async (req, res) => {
    const route = 'GET /workspaces/:workspace/session/:id/export';
    await handleSessionExport(req, res, {
      route,
      resolveRuntime: (sessionId) =>
        resolveQualifiedSessionRuntime(req, res, route, [sessionId], 'active'),
      workspaceQualified: true,
    });
  });

  app.get(
    '/workspaces/:workspace/session/:id/archive/export',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/session/:id/archive/export';
      await handleSessionExport(req, res, {
        route,
        resolveRuntime: (sessionId) =>
          resolveQualifiedSessionRuntime(
            req,
            res,
            route,
            [sessionId],
            'archived',
          ),
        workspaceQualified: true,
        archiveState: 'archived',
      });
    },
  );

  app.get('/session/:id/transcript', async (req, res) => {
    const route = 'GET /session/:id/transcript';
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const compactedReplayMode = parseReplayMode(
      req.query,
      res,
      'compactedReplayMode',
    );
    if (compactedReplayMode === null) return;
    const limit = parseTranscriptLimitQuery(req.query['limit'], res);
    if (limit === null) return;
    const cursor = parseTranscriptCursorQuery(req.query['cursor'], res);
    if (cursor === null) return;
    const direction = parseTranscriptDirectionQuery(
      req.query['direction'],
      res,
    );
    if (direction === null) return;
    const beforeRecordId = parseTranscriptRecordBoundaryQuery(
      req.query['beforeRecordId'],
      res,
    );
    if (beforeRecordId === null) return;
    const atRecordId = parseTranscriptTurnAnchorQuery(
      req.query['atRecordId'],
      res,
    );
    if (atRecordId === null) return;
    const snapshot = parseTranscriptSnapshotQuery(req.query['snapshot'], res);
    if (snapshot === null) return;
    if (
      (direction !== undefined &&
        (cursor !== undefined ||
          beforeRecordId !== undefined ||
          atRecordId !== undefined ||
          snapshot !== undefined)) ||
      (cursor !== undefined &&
        (beforeRecordId !== undefined ||
          atRecordId !== undefined ||
          snapshot !== undefined)) ||
      (atRecordId !== undefined &&
        (beforeRecordId !== undefined || snapshot === undefined)) ||
      (snapshot !== undefined &&
        atRecordId === undefined &&
        beforeRecordId === undefined)
    ) {
      res.status(400).json({
        error: 'Invalid transcript cursor and anchor combination',
        code: 'invalid_transcript_cursor',
      });
      return;
    }
    if (
      (cursor !== undefined && workspaceTranscriptCursorExceedsLimit(cursor)) ||
      (snapshot !== undefined &&
        workspaceTranscriptCursorExceedsLimit(snapshot))
    ) {
      res.status(400).json({
        error: 'Transcript cursor or snapshot exceeds the maximum size',
        code: 'invalid_transcript_cursor',
      });
      return;
    }

    await handleTranscriptRequest(req, res, {
      route,
      routeKind: 'transcript',
      sessionId,
      compactedReplayMode,
      limit,
      cursor,
      direction,
      beforeRecordId,
      atRecordId,
      snapshot,
      resolveRuntime: () =>
        resolveTranscriptSessionRuntime(
          res,
          route,
          sessionId,
          cursor !== undefined || snapshot !== undefined,
        ),
      resolveReaderCodec: () => undefined,
      recheckLoadable: false,
    });
  });

  registerAgentTranscriptRoute(app, {
    archiveCoordinator,
    resolveQualifiedSessionTarget,
    withRequestAbortSignal,
    readTranscript: async (runtime, sessionId, signal, assertOpen) => {
      const codec = await getTranscriptCursorCodec(runtime);
      return readDaemonLocalTranscriptPage(
        runtime,
        sessionId,
        { limit: 100, direction: 'backward', signal },
        codec,
        (state) => codec.encode(state),
        assertOpen,
      );
    },
    sendBridgeError,
  });

  const resolveTranscriptSource = async (req: Request, res: Response) => {
    const history = await deps.resolveHistory?.(
      req.params['workspace'] ?? '',
      res,
    );
    if (history !== undefined) return history;
    const target = resolveQualifiedSessionTarget(req, res, {
      allowUntrustedSecondary: true,
    });
    if (!target) return null;
    return target.kind === 'ordinary' ? target.runtime : undefined;
  };

  app.get('/workspaces/:workspace/session/:id/transcript', async (req, res) => {
    const route = 'GET /workspaces/:workspace/session/:id/transcript';
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const preResolvedRuntime = await resolveTranscriptSource(req, res);
    if (preResolvedRuntime === null) return;
    const compactedReplayMode = parseReplayMode(
      req.query,
      res,
      'compactedReplayMode',
    );
    if (compactedReplayMode === null) return;
    const limit = parseTranscriptLimitQuery(req.query['limit'], res);
    if (limit === null) return;
    const cursor = parseTranscriptCursorQuery(req.query['cursor'], res);
    if (cursor === null) return;
    const direction = parseTranscriptDirectionQuery(
      req.query['direction'],
      res,
    );
    if (direction === null) return;
    const beforeRecordId = parseTranscriptRecordBoundaryQuery(
      req.query['beforeRecordId'],
      res,
    );
    if (beforeRecordId === null) return;
    const atRecordId = parseTranscriptTurnAnchorQuery(
      req.query['atRecordId'],
      res,
    );
    if (atRecordId === null) return;
    const snapshot = parseTranscriptSnapshotQuery(req.query['snapshot'], res);
    if (snapshot === null) return;
    if (
      (direction !== undefined &&
        (cursor !== undefined ||
          beforeRecordId !== undefined ||
          atRecordId !== undefined ||
          snapshot !== undefined)) ||
      (cursor !== undefined &&
        (beforeRecordId !== undefined ||
          atRecordId !== undefined ||
          snapshot !== undefined)) ||
      (atRecordId !== undefined &&
        (beforeRecordId !== undefined || snapshot === undefined)) ||
      (snapshot !== undefined &&
        atRecordId === undefined &&
        beforeRecordId === undefined)
    ) {
      res.status(400).json({
        error: 'Invalid transcript cursor and anchor combination',
        code: 'invalid_transcript_cursor',
      });
      return;
    }
    if (
      (cursor !== undefined && workspaceTranscriptCursorExceedsLimit(cursor)) ||
      (snapshot !== undefined &&
        workspaceTranscriptCursorExceedsLimit(snapshot))
    ) {
      res.status(400).json({
        error: 'Transcript cursor or snapshot exceeds the maximum size',
        code: 'invalid_transcript_cursor',
      });
      return;
    }

    await handleTranscriptRequest(req, res, {
      route,
      routeKind: 'workspace-transcript',
      sessionId,
      compactedReplayMode,
      limit,
      cursor,
      direction,
      beforeRecordId,
      atRecordId,
      snapshot,
      resolveRuntime: async () =>
        preResolvedRuntime ??
        (await resolveQualifiedSessionRuntime(
          req,
          res,
          route,
          [sessionId],
          'active',
        )),
      resolveReaderCodec: (runtime) => getTranscriptCursorCodec(runtime),
      recheckLoadable: true,
    });
  });

  app.get('/workspaces/:workspace/session/:id/tool-calls', async (req, res) => {
    const route = 'GET /workspaces/:workspace/session/:id/tool-calls';
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const qualifiedTarget = resolveQualifiedSessionTarget(req, res, {
      allowUntrustedSecondary: true,
    });
    if (!qualifiedTarget) return;
    const turnId = req.query['turnId'];
    if (typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200) {
      res.status(400).json({
        error: '`turnId` must be a non-empty persisted turn record id',
        code: 'invalid_turn_anchor',
      });
      return;
    }
    try {
      const result = await withRequestAbortSignal(req, res, (signal) =>
        runWithoutDebugLogSession(() =>
          archiveCoordinator.runSharedMany([sessionId], async () => {
            signal.throwIfAborted();
            const runtime =
              qualifiedTarget.kind === 'ordinary'
                ? qualifiedTarget.runtime
                : await resolveQualifiedSessionRuntime(
                    req,
                    res,
                    route,
                    [sessionId],
                    'active',
                  );
            if (!runtime) return undefined;
            signal.throwIfAborted();
            const assertRuntimeGenerationOpen =
              captureRuntimeGenerationAssertion(runtime);
            assertRuntimeGenerationOpen?.();
            return runWithWorkspaceRuntimeStorage(runtime, async () => {
              signal.throwIfAborted();
              await assertWorkspaceTranscript(runtime, sessionId);
              signal.throwIfAborted();
              try {
                runtime.bridge.getSessionSummary(sessionId);
                signal.throwIfAborted();
                if (runtime.bridge.flushSessionTranscript) {
                  await runtime.bridge.flushSessionTranscript(sessionId);
                } else {
                  await runtime.bridge.getSessionTranscriptPage({
                    sessionId,
                    direction: 'backward',
                    limit: 1,
                  });
                }
              } catch (error) {
                if (
                  !(error instanceof SessionNotFoundError) &&
                  !isAcpMethodNotFoundError(error)
                ) {
                  throw error;
                }
              }
              signal.throwIfAborted();
              const codec = await getTranscriptCursorCodec(runtime);
              const reader = new SessionTranscriptReader(
                runtime.workspaceCwd,
                codec,
                undefined,
                { allowPersistedIndexCache: runtime.trusted },
              );
              const hasActivePrompt = () => {
                try {
                  return runtime.bridge.getSessionSummary(sessionId)
                    .hasActivePrompt;
                } catch (error) {
                  if (error instanceof SessionNotFoundError) return false;
                  throw error;
                }
              };
              let events;
              try {
                events = await readSessionToolCalls({
                  sessionId,
                  turnId,
                  reader,
                  codec,
                  hasActivePrompt,
                  signal,
                });
              } catch (error) {
                if (signal.aborted) throw error;
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                  throw error;
                const location =
                  await createWorkspaceRuntimeSessionService(
                    runtime,
                  ).getSessionLocation(sessionId);
                if (location === 'archived')
                  throw new SessionArchivedError(sessionId);
                if (location === 'conflict')
                  throw new SessionConflictError(sessionId);
                throw new SessionNotFoundError(sessionId);
              }
              assertRuntimeGenerationOpen?.();
              return {
                v: 1 as const,
                sessionId,
                turnId,
                events: events.map((event) =>
                  redactSdkSurfaceEvent(event, runtime.trusted),
                ),
              };
            });
          }),
        ),
      );
      if (result === undefined) return;
      res
        .status(200)
        .set('Cache-Control', 'no-store')
        .type('application/json')
        .send(serializeWorkspaceTranscriptResponse(result, sessionId));
    } catch (error) {
      if (error instanceof SessionToolCallsLimitError) {
        res.status(413).json({
          error: error.message,
          code: 'tool_calls_limit_exceeded',
          sessionId,
        });
        return;
      }
      if (error instanceof SessionToolCallsReplayError) {
        res.status(500).json({
          error: error.message,
          code: 'tool_calls_replay_incomplete',
          sessionId,
        });
        return;
      }
      sendBridgeError(res, error, { route, sessionId });
    }
  });

  for (const route of [
    '/session/:id/turns/:promptId/hooks',
    '/workspaces/:workspace/session/:id/turns/:promptId/hooks',
  ]) {
    app.get(route, async (req, res) => {
      const routeName = `GET ${route}`;
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      const promptId = req.params['promptId'];
      if (typeof promptId !== 'string' || !promptId.trim()) {
        res.status(400).json({
          code: 'invalid_prompt_id',
          error: 'A history prompt ID is required',
        });
        return;
      }
      const qualified = route.startsWith('/workspaces/');
      const target = qualified
        ? resolveQualifiedSessionTarget(req, res, {
            allowUntrustedSecondary: true,
          })
        : undefined;
      if (qualified && !target) return;
      const limit = parseTranscriptLimitQuery(req.query['limit'], res);
      if (limit === null) return;
      const snapshot = parseTranscriptSnapshotQuery(req.query['snapshot'], res);
      if (snapshot === null) return;
      const start = parseTranscriptStartQuery(req.query['start'], res);
      if (start === null) return;
      if (
        (start !== undefined && snapshot === undefined) ||
        (snapshot !== undefined &&
          workspaceTranscriptCursorExceedsLimit(snapshot))
      ) {
        res.status(400).json({
          code: 'invalid_transcript_cursor',
          error: 'Invalid hook page snapshot or start',
        });
        return;
      }
      try {
        const result = await withRequestAbortSignal(req, res, (signal) =>
          runWithoutDebugLogSession(() =>
            archiveCoordinator.runSharedMany([sessionId], async () => {
              signal.throwIfAborted();
              const runtime = qualified
                ? target?.kind === 'ordinary'
                  ? target.runtime
                  : await resolveQualifiedSessionRuntime(
                      req,
                      res,
                      routeName,
                      [sessionId],
                      'active',
                    )
                : await resolveTranscriptSessionRuntime(
                    res,
                    routeName,
                    sessionId,
                    snapshot !== undefined,
                  );
              if (!runtime) return undefined;
              signal.throwIfAborted();
              const assertOpen = captureRuntimeGenerationAssertion(runtime);
              assertOpen?.();
              return runWithWorkspaceRuntimeStorage(runtime, async () => {
                signal.throwIfAborted();
                if (qualified || snapshot === undefined) {
                  await assertWorkspaceTranscript(
                    runtime,
                    sessionId,
                    snapshot !== undefined,
                  );
                  signal.throwIfAborted();
                }
                if (snapshot === undefined) {
                  try {
                    runtime.bridge.getSessionSummary(sessionId);
                    signal.throwIfAborted();
                    if (runtime.bridge.flushSessionTranscript)
                      await runtime.bridge.flushSessionTranscript(sessionId);
                    else
                      await runtime.bridge.getSessionTranscriptPage({
                        sessionId,
                        direction: 'backward',
                        limit: 1,
                      });
                  } catch (error) {
                    if (
                      !(error instanceof SessionNotFoundError) &&
                      !isAcpMethodNotFoundError(error)
                    ) {
                      throw error;
                    }
                  }
                  signal.throwIfAborted();
                  assertOpen?.();
                }
                try {
                  const page = await new SessionTranscriptReader(
                    runtime.workspaceCwd,
                    await getTranscriptCursorCodec(runtime),
                    undefined,
                    { allowPersistedIndexCache: runtime.trusted },
                  ).readTurnHooksPage(sessionId, promptId, {
                    ...(snapshot !== undefined ? { snapshot } : {}),
                    ...(start !== undefined ? { start } : {}),
                    ...(limit !== undefined ? { limit } : {}),
                    signal,
                  });
                  assertOpen?.();
                  if (!page)
                    res.status(404).json({
                      code: 'turn_not_found',
                      error: 'History turn not found',
                      sessionId,
                    });
                  return page;
                } catch (error) {
                  if (signal.aborted) throw error;
                  if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                    throw error;
                  if (snapshot !== undefined)
                    throw new SessionTranscriptSnapshotUnavailableError(
                      sessionId,
                    );
                  const location =
                    await createWorkspaceRuntimeSessionService(
                      runtime,
                    ).getSessionLocation(sessionId);
                  if (location === 'archived')
                    throw new SessionArchivedError(sessionId);
                  if (location === 'conflict')
                    throw new SessionConflictError(sessionId);
                  throw new SessionNotFoundError(sessionId);
                }
              });
            }),
          ),
        );
        if (result === undefined) return;
        res
          .status(200)
          .set('Cache-Control', 'no-store')
          .type('application/json')
          .send(serializeWorkspaceTranscriptResponse(result, sessionId));
      } catch (error) {
        sendBridgeError(res, error, { route: routeName, sessionId });
      }
    });
  }

  app.get('/session/:id/turn-index', async (req, res) => {
    const route = 'GET /session/:id/turn-index';
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const limit = parseTranscriptLimitQuery(req.query['limit'], res);
    if (limit === null) return;
    const snapshot = parseTranscriptSnapshotQuery(req.query['snapshot'], res);
    if (snapshot === null) return;
    const start = parseTranscriptStartQuery(req.query['start'], res);
    if (start === null) return;
    const chapterTimeZone = parseChapterTimeZoneQuery(
      req.query['chapterTimeZone'],
    );
    const includeBookmarks = parseIncludeBookmarksQuery(
      req.query['includeBookmarks'],
    );
    if (start !== undefined && snapshot === undefined) {
      res.status(400).json({
        error: '`start` requires `snapshot`',
        code: 'invalid_transcript_cursor',
      });
      return;
    }
    if (
      snapshot !== undefined &&
      workspaceTranscriptCursorExceedsLimit(snapshot)
    ) {
      res.status(400).json({
        error: '`snapshot` exceeds the maximum size',
        code: 'invalid_transcript_cursor',
      });
      return;
    }

    await handleTurnIndexRequest(req, res, {
      route,
      routeKind: 'turn-index',
      sessionId,
      limit,
      snapshot,
      start,
      chapterTimeZone,
      includeBookmarks,
      resolveRuntime: () =>
        resolveTranscriptSessionRuntime(
          res,
          route,
          sessionId,
          snapshot !== undefined,
        ),
      resolveReaderCodec: async () => undefined,
      flushLive: true,
      recheckLoadable: false,
    });
  });

  app.get('/workspaces/:workspace/session/:id/turn-index', async (req, res) => {
    const route = 'GET /workspaces/:workspace/session/:id/turn-index';
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const preResolvedRuntime = await resolveTranscriptSource(req, res);
    if (preResolvedRuntime === null) return;
    const limit = parseTranscriptLimitQuery(req.query['limit'], res);
    if (limit === null) return;
    const snapshot = parseTranscriptSnapshotQuery(req.query['snapshot'], res);
    if (snapshot === null) return;
    const start = parseTranscriptStartQuery(req.query['start'], res);
    if (start === null) return;
    const chapterTimeZone = parseChapterTimeZoneQuery(
      req.query['chapterTimeZone'],
    );
    const includeBookmarks = parseIncludeBookmarksQuery(
      req.query['includeBookmarks'],
    );
    if (start !== undefined && snapshot === undefined) {
      res.status(400).json({
        error: '`start` requires `snapshot`',
        code: 'invalid_transcript_cursor',
      });
      return;
    }
    if (
      snapshot !== undefined &&
      workspaceTranscriptCursorExceedsLimit(snapshot)
    ) {
      res.status(400).json({
        error: '`snapshot` exceeds the maximum size',
        code: 'invalid_transcript_cursor',
      });
      return;
    }

    await handleTurnIndexRequest(req, res, {
      route,
      routeKind: 'workspace-turn-index',
      sessionId,
      limit,
      snapshot,
      start,
      chapterTimeZone,
      includeBookmarks,
      resolveRuntime: async () =>
        preResolvedRuntime ??
        (await resolveQualifiedSessionRuntime(
          req,
          res,
          route,
          [sessionId],
          'active',
        )),
      resolveReaderCodec: (runtime) => getTranscriptCursorCodec(runtime),
      flushLive: false,
      recheckLoadable: true,
    });
  });

  const handleTurnBookmarkMutation = async (
    req: Request,
    res: Response,
    options: {
      route: string;
      action: 'add' | 'remove';
      workspaceQualified: boolean;
    },
  ): Promise<void> => {
    const { route, action, workspaceQualified } = options;
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const turnId = req.params['turnId'];
    if (!isValidBookmarkTurnId(turnId)) {
      res.status(400).json({
        error: '`turnId` must be a non-empty persisted turn record id',
        code: 'invalid_turn_anchor',
      });
      return;
    }
    try {
      const result = await withRequestAbortSignal(req, res, (signal) =>
        runWithoutDebugLogSession(() =>
          archiveCoordinator.runSharedMany([sessionId], async () => {
            signal.throwIfAborted();
            const runtime = workspaceQualified
              ? await resolveQualifiedSessionRuntime(
                  req,
                  res,
                  route,
                  [sessionId],
                  'active',
                )
              : await resolveTranscriptSessionRuntime(
                  res,
                  route,
                  sessionId,
                  false,
                );
            if (!runtime) return undefined;
            signal.throwIfAborted();
            const assertRuntimeGenerationOpen =
              captureRuntimeGenerationAssertion(runtime);
            assertRuntimeGenerationOpen?.();
            const queueKey = `${runtime.workspaceCwd}\0${sessionId}`;
            return runSerializedBookmarkMutation(queueKey, () =>
              runWithWorkspaceRuntimeStorage(runtime, async () => {
                signal.throwIfAborted();
                assertRuntimeGenerationOpen?.();
                if (workspaceQualified) {
                  await assertWorkspaceTranscript(runtime, sessionId);
                  signal.throwIfAborted();
                }
                let live = false;
                try {
                  runtime.bridge.getSessionSummary(sessionId);
                  live = true;
                } catch (error) {
                  if (!(error instanceof SessionNotFoundError)) throw error;
                }
                if (live) {
                  signal.throwIfAborted();
                  try {
                    await runtime.bridge.flushSessionTranscript?.(sessionId);
                  } catch (error) {
                    if (
                      !(error instanceof SessionNotFoundError) &&
                      !isAcpMethodNotFoundError(error)
                    ) {
                      throw error;
                    }
                  }
                }
                signal.throwIfAborted();
                const reader = new SessionTranscriptReader(
                  runtime.workspaceCwd,
                  workspaceQualified
                    ? await getTranscriptCursorCodec(runtime)
                    : undefined,
                  undefined,
                  { allowPersistedIndexCache: runtime.trusted },
                );
                try {
                  const bookmarks = await mutateSessionTurnBookmark(
                    reader,
                    sessionId,
                    action,
                    turnId,
                    {
                      signal,
                      beforeWrite: () => assertRuntimeGenerationOpen?.(),
                    },
                  );
                  if (bookmarks === null) {
                    res.status(404).json({
                      error: 'History turn not found',
                      code: 'turn_not_found',
                      sessionId,
                    });
                    return undefined;
                  }
                  assertRuntimeGenerationOpen?.();
                  return { bookmarks };
                } catch (error) {
                  if (error instanceof SessionBookmarkLimitError) {
                    res.status(409).json({
                      error: error.message,
                      code: 'session_bookmark_limit_exceeded',
                      maxBookmarks: error.maxBookmarks,
                    });
                    return undefined;
                  }
                  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    throw error;
                  }
                  const service = createWorkspaceRuntimeSessionService(runtime);
                  const location = await service.getSessionLocation(sessionId);
                  if (location === 'archived') {
                    throw new SessionArchivedError(sessionId);
                  }
                  if (location === 'conflict') {
                    throw new SessionConflictError(sessionId);
                  }
                  throw new SessionNotFoundError(sessionId);
                }
              }),
            );
          }),
        ),
      );
      if (result === undefined) return;
      res.status(200).set('Cache-Control', 'no-store').json(result);
    } catch (err) {
      sendBridgeError(res, err, { route, sessionId });
    }
  };

  app.put('/session/:id/bookmarks/:turnId', mutate(), async (req, res) => {
    await handleTurnBookmarkMutation(req, res, {
      route: 'PUT /session/:id/bookmarks/:turnId',
      action: 'add',
      workspaceQualified: false,
    });
  });

  app.delete('/session/:id/bookmarks/:turnId', mutate(), async (req, res) => {
    await handleTurnBookmarkMutation(req, res, {
      route: 'DELETE /session/:id/bookmarks/:turnId',
      action: 'remove',
      workspaceQualified: false,
    });
  });

  app.put(
    '/workspaces/:workspace/session/:id/bookmarks/:turnId',
    mutate(),
    async (req, res) => {
      await handleTurnBookmarkMutation(req, res, {
        route: 'PUT /workspaces/:workspace/session/:id/bookmarks/:turnId',
        action: 'add',
        workspaceQualified: true,
      });
    },
  );

  app.delete(
    '/workspaces/:workspace/session/:id/bookmarks/:turnId',
    mutate(),
    async (req, res) => {
      await handleTurnBookmarkMutation(req, res, {
        route: 'DELETE /workspaces/:workspace/session/:id/bookmarks/:turnId',
        action: 'remove',
        workspaceQualified: true,
      });
    },
  );
}
