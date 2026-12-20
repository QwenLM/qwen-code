/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { BridgeOptions } from '@qwen-code/acp-bridge/bridgeOptions';
import type {
  BridgeSessionTranscriptPage,
  BridgeSessionTranscriptPageRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { ServeSessionWorkflowTaskStatus } from '@qwen-code/acp-bridge/status';
import type { WorkflowHistoryStorageAnchor } from '@qwen-code/acp-bridge/workflowHistory';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createBridgeFileSystemAdapter } from './bridge-file-system-adapter.js';
import type { DaemonLogger } from './daemon-logger.js';

const MAX_WORKFLOW_HISTORY_CACHE_DIRS = 64;
const LOCAL_WORKFLOW_HISTORY_TIMEOUT_MS = 60_000;

type LocalTranscriptDeps = {
  RequestError: typeof import('@agentclientprotocol/sdk').RequestError;
  SessionNotFoundError: typeof import('@qwen-code/acp-bridge/bridgeErrors').SessionNotFoundError;
  Storage: typeof import('@qwen-code/qwen-code-core/config/storage.js').Storage;
  SessionTranscriptReader: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').SessionTranscriptReader;
  InvalidSessionTranscriptCursorError: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').InvalidSessionTranscriptCursorError;
  InvalidSessionTranscriptTurnAnchorError: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').InvalidSessionTranscriptTurnAnchorError;
  SessionTranscriptSnapshotUnavailableError: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').SessionTranscriptSnapshotUnavailableError;
  SessionTranscriptTooLargeError: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').SessionTranscriptTooLargeError;
  SessionTranscriptPageTooLargeError: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').SessionTranscriptPageTooLargeError;
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES: number;
  encodeSessionTranscriptCursor: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').encodeSessionTranscriptCursor;
  replayTranscriptRecordPage: typeof import('@qwen-code/serve/support/acp-integration/session/history-replay-page.js').replayTranscriptRecordPage;
  acquireLightweightTranscriptReplayConfig: typeof import('@qwen-code/serve/support/acp-integration/session/history-replay-page.js').acquireLightweightTranscriptReplayConfig;
  debugLogger: ReturnType<
    typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js').createDebugLogger
  >;
};

type LocalWorkflowDeps = {
  Storage: typeof import('@qwen-code/qwen-code-core/config/storage.js').Storage;
  listWorkflowSnapshotsInDirDetailed: typeof import('@qwen-code/qwen-code-core/agents/workflow-snapshot.js').listWorkflowSnapshotsInDirDetailed;
  serializeWorkflowSnapshot: typeof import('@qwen-code/acp-bridge/workflowHistory').serializeWorkflowSnapshot;
  RequestError: typeof import('@agentclientprotocol/sdk').RequestError;
};

let transcriptDepsPromise: Promise<LocalTranscriptDeps> | undefined;
let workflowDepsPromise: Promise<LocalWorkflowDeps> | undefined;

function loadLocalTranscriptDeps(): Promise<LocalTranscriptDeps> {
  if (!transcriptDepsPromise) {
    transcriptDepsPromise = (async () => {
      const sdkMod = await import('@agentclientprotocol/sdk');
      const errorsMod = await import('@qwen-code/acp-bridge/bridgeErrors');
      const storageMod = await import(
        '@qwen-code/qwen-code-core/config/storage.js'
      );
      const readerMod = await import(
        '@qwen-code/qwen-code-core/services/session-transcript-reader.js'
      );
      const loggerMod = await import(
        '@qwen-code/qwen-code-core/utils/debugLogger.js'
      );
      const replayMod = await import(
        '@qwen-code/serve/support/acp-integration/session/history-replay-page.js'
      );
      return {
        RequestError: sdkMod.RequestError,
        SessionNotFoundError: errorsMod.SessionNotFoundError,
        Storage: storageMod.Storage,
        SessionTranscriptReader: readerMod.SessionTranscriptReader,
        InvalidSessionTranscriptCursorError:
          readerMod.InvalidSessionTranscriptCursorError,
        InvalidSessionTranscriptTurnAnchorError:
          readerMod.InvalidSessionTranscriptTurnAnchorError,
        SessionTranscriptSnapshotUnavailableError:
          readerMod.SessionTranscriptSnapshotUnavailableError,
        SessionTranscriptTooLargeError:
          readerMod.SessionTranscriptTooLargeError,
        SessionTranscriptPageTooLargeError:
          readerMod.SessionTranscriptPageTooLargeError,
        SESSION_TRANSCRIPT_MAX_PAGE_BYTES:
          readerMod.SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
        encodeSessionTranscriptCursor: readerMod.encodeSessionTranscriptCursor,
        replayTranscriptRecordPage: replayMod.replayTranscriptRecordPage,
        acquireLightweightTranscriptReplayConfig:
          replayMod.acquireLightweightTranscriptReplayConfig,
        debugLogger: loggerMod.createDebugLogger('SERVE_LOCAL_TRANSCRIPT'),
      };
    })();
  }
  return transcriptDepsPromise;
}

function loadLocalWorkflowDeps(): Promise<LocalWorkflowDeps> {
  if (!workflowDepsPromise) {
    workflowDepsPromise = (async () => {
      const storageMod = await import(
        '@qwen-code/qwen-code-core/config/storage.js'
      );
      const snapshotMod = await import(
        '@qwen-code/qwen-code-core/agents/workflow-snapshot.js'
      );
      const workflowHistoryMod = await import(
        '@qwen-code/acp-bridge/workflowHistory'
      );
      const sdkMod = await import('@agentclientprotocol/sdk');
      return {
        Storage: storageMod.Storage,
        listWorkflowSnapshotsInDirDetailed:
          snapshotMod.listWorkflowSnapshotsInDirDetailed,
        serializeWorkflowSnapshot: workflowHistoryMod.serializeWorkflowSnapshot,
        RequestError: sdkMod.RequestError,
      };
    })();
  }
  return workflowDepsPromise;
}

type WorkflowDirSignatureResult =
  | { status: 'missing' }
  | { status: 'error' }
  | { status: 'ok'; signature: string };

async function computeWorkflowDirSignature(
  dir: string,
  onReadError?: (error: unknown) => void,
): Promise<WorkflowDirSignatureResult> {
  let entries: string[];
  try {
    entries = (await fs.readdir(dir))
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { status: 'missing' };
    }
    onReadError?.(error);
    return { status: 'error' };
  }
  if (entries.length === 0) {
    return { status: 'ok', signature: '' };
  }
  const parts = await Promise.all(
    entries.map(async (name) => {
      try {
        const stat = await fs.lstat(path.join(dir, name), { bigint: true });
        return `${name}:${stat.ino.toString()}:${stat.mtimeNs.toString()}:${stat.size.toString()}`;
      } catch {
        return `${name}:missing`;
      }
    }),
  );
  return { status: 'ok', signature: parts.join('|') };
}

export function mapLocalTranscriptReadError(
  error: unknown,
  req: BridgeSessionTranscriptPageRequest,
  deps: LocalTranscriptDeps,
): Error {
  if (
    error instanceof deps.InvalidSessionTranscriptCursorError ||
    error instanceof deps.InvalidSessionTranscriptTurnAnchorError ||
    error instanceof RangeError
  ) {
    return new deps.RequestError(
      -32602,
      error instanceof Error ? error.message : 'Invalid transcript',
      {
        errorKind:
          error instanceof deps.InvalidSessionTranscriptCursorError
            ? 'invalid_transcript_cursor'
            : error instanceof deps.InvalidSessionTranscriptTurnAnchorError
              ? 'invalid_turn_anchor'
              : 'invalid_transcript_limit',
      },
    );
  }
  if (error instanceof deps.SessionTranscriptSnapshotUnavailableError) {
    return new deps.RequestError(-32010, error.message, {
      errorKind: 'transcript_snapshot_unavailable',
      sessionId: req.sessionId,
    });
  }
  if (error instanceof deps.SessionTranscriptTooLargeError) {
    return new deps.RequestError(-32011, error.message, {
      errorKind: 'transcript_too_large',
      sessionId: req.sessionId,
      snapshotSize: error.snapshotSize,
      maxBytes: error.maxBytes,
      ...(error.dimension !== 'snapshot' ? { dimension: error.dimension } : {}),
      ...(error.measuredBytes !== undefined
        ? { measuredBytes: error.measuredBytes }
        : {}),
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    });
  }
  if (error instanceof deps.SessionTranscriptPageTooLargeError) {
    return new deps.RequestError(-32012, error.message, {
      errorKind: 'transcript_page_too_large',
      sessionId: req.sessionId,
      pageBytes: error.pageBytes,
      maxBytes: error.maxBytes,
    });
  }
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    if (typeof req.cursor === 'string' || typeof req.snapshot === 'string') {
      return new deps.RequestError(
        -32010,
        `Transcript snapshot is unavailable for session ${req.sessionId}`,
        {
          errorKind: 'transcript_snapshot_unavailable',
          sessionId: req.sessionId,
        },
      );
    }
    return new deps.SessionNotFoundError(req.sessionId);
  }
  return error instanceof Error ? error : new Error(String(error));
}

export interface SameHostBridgeOptionsInput {
  workspaceCwd: string;
  fsFactory: Parameters<typeof createBridgeFileSystemAdapter>[0] & {
    sshWorkspace?: unknown;
  };
  allowSameHostToolWritesOutsideWorkspace?: boolean;
  blockDelegatedWrites?: boolean;
  isWorkspaceTrusted: () => boolean;
  sessionRuntimeBaseDir: string | null | undefined;
  daemonLog?: Pick<DaemonLogger, 'warn'>;
}

export type SameHostBridgeOptionsResult = Pick<
  BridgeOptions,
  | 'delegateReadTextFileToClient'
  | 'fileSystem'
  | 'stageLargeSameHostWrites'
  | 'readLocalTranscriptPage'
  | 'readLocalWorkflowHistory'
>;

export function createServerSameHostBridgeOptions(
  input: Omit<SameHostBridgeOptionsInput, 'sessionRuntimeBaseDir'>,
): SameHostBridgeOptionsResult {
  return createSameHostBridgeOptions({
    ...input,
    sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
  });
}

export function createSameHostBridgeOptions(
  input: SameHostBridgeOptionsInput,
): SameHostBridgeOptionsResult {
  const {
    workspaceCwd,
    fsFactory,
    allowSameHostToolWritesOutsideWorkspace = true,
    blockDelegatedWrites = false,
    isWorkspaceTrusted,
    sessionRuntimeBaseDir,
    daemonLog,
  } = input;
  const allowOutsideToolWrites =
    allowSameHostToolWritesOutsideWorkspace && !blockDelegatedWrites;
  const fileSystem = createBridgeFileSystemAdapter(fsFactory, {
    allowSameHostToolWritesOutsideWorkspace: allowOutsideToolWrites,
    blockDelegatedWrites,
  });
  const enableSameHostOffload =
    allowSameHostToolWritesOutsideWorkspace && !fsFactory.sshWorkspace;

  if (!enableSameHostOffload) {
    return {
      delegateReadTextFileToClient: false,
      fileSystem,
    };
  }

  const workflowHistoryCache = new Map<
    string,
    { signature: string; tasks: ServeSessionWorkflowTaskStatus[] }
  >();
  // Each retained key is one unrecovered (directory, errno) pair.
  const workflowDirWarnings = new Map<string, string>();

  const readLocalTranscriptPage = async (
    req: BridgeSessionTranscriptPageRequest,
    options?: { shouldFinalizeDangling?: () => boolean },
  ): Promise<BridgeSessionTranscriptPage> => {
    const deps = await loadLocalTranscriptDeps();
    const resolvedBaseDir =
      sessionRuntimeBaseDir ?? deps.Storage.getRuntimeBaseDir();
    return deps.Storage.runWithResolvedRuntimeBaseDir(
      resolvedBaseDir,
      async () => {
        const reader = new deps.SessionTranscriptReader(
          workspaceCwd,
          undefined,
          undefined,
          { allowPersistedIndexCache: isWorkspaceTrusted() },
        );
        const finalizeBeforeRead = options?.shouldFinalizeDangling?.() ?? true;
        let page;
        try {
          page = await reader.readPage(req.sessionId, {
            ...(req.limit !== undefined ? { limit: req.limit } : {}),
            ...(req.cursor !== undefined ? { cursor: req.cursor } : {}),
            ...(req.direction !== undefined
              ? { direction: req.direction }
              : {}),
            ...(req.beforeRecordId !== undefined
              ? { beforeRecordId: req.beforeRecordId }
              : {}),
            ...(req.atRecordId !== undefined
              ? { atRecordId: req.atRecordId }
              : {}),
            ...(req.snapshot !== undefined ? { snapshot: req.snapshot } : {}),
            maxBytes: deps.SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
          });
        } catch (error) {
          throw mapLocalTranscriptReadError(error, req, deps);
        }
        if (page.records.some((record) => record.sessionId !== req.sessionId)) {
          throw new deps.RequestError(
            -32010,
            `Transcript snapshot is unavailable for session ${req.sessionId}`,
            {
              errorKind: 'transcript_snapshot_unavailable',
              sessionId: req.sessionId,
            },
          );
        }
        const finalizeAfterRead = options?.shouldFinalizeDangling?.() ?? true;
        const lease = await deps.acquireLightweightTranscriptReplayConfig(
          workspaceCwd,
          resolvedBaseDir,
          deps.debugLogger,
        );
        let replay;
        try {
          replay = await deps.replayTranscriptRecordPage({
            sessionId: req.sessionId,
            page,
            ...(lease.config ? { config: lease.config } : {}),
            finalizeDangling: finalizeBeforeRead && finalizeAfterRead,
            encodeCursor: (state) =>
              deps.encodeSessionTranscriptCursor(state, workspaceCwd),
            logger: deps.debugLogger,
          });
        } finally {
          lease.release();
        }
        return {
          v: 1,
          sessionId: req.sessionId,
          events: replay.updates.map((update) => ({
            v: 1,
            type: 'session_update',
            data: update,
          })),
          ...(replay.nextCursor !== undefined
            ? { nextCursor: replay.nextCursor }
            : {}),
          hasMore: replay.hasMore,
          startTime: replay.startTime,
          lastUpdated: replay.lastUpdated,
          ...(replay.replayError !== undefined
            ? { partial: true, replayError: replay.replayError }
            : {}),
          ...(page.targetRecordId
            ? { targetRecordId: page.targetRecordId }
            : {}),
          ...(page.hasOlder !== undefined ? { hasOlder: page.hasOlder } : {}),
        };
      },
    );
  };

  const readLocalWorkflowHistory = async (params: {
    workspaceCwd: string;
    effectiveCwd: string;
    anchor: WorkflowHistoryStorageAnchor;
  }): Promise<ServeSessionWorkflowTaskStatus[]> => {
    const deps = await loadLocalWorkflowDeps();
    const resolvedBaseDir =
      sessionRuntimeBaseDir ?? deps.Storage.getRuntimeBaseDir();
    // The channel read this replaces was bounded by the bridge's request
    // timeout. A hung workflow mount must not pin the ~4s tasks poll (and
    // the HTTP request behind it) forever, so bound the local read too.
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new deps.RequestError(
            -32603,
            `Workflow history read timed out after ${LOCAL_WORKFLOW_HISTORY_TIMEOUT_MS}ms`,
            { errorKind: 'workflow_history_timeout' },
          ),
        );
      }, LOCAL_WORKFLOW_HISTORY_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        readLocalWorkflowHistoryUncapped(params, deps, resolvedBaseDir),
        bound,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const readLocalWorkflowHistoryUncapped = async (
    params: {
      workspaceCwd: string;
      effectiveCwd: string;
      anchor: WorkflowHistoryStorageAnchor;
    },
    deps: LocalWorkflowDeps,
    resolvedBaseDir: string,
  ): Promise<ServeSessionWorkflowTaskStatus[]> =>
    deps.Storage.runWithResolvedRuntimeBaseDir(resolvedBaseDir, async () => {
      const anchorCwd =
        params.anchor === 'effective'
          ? params.effectiveCwd
          : params.workspaceCwd;
      const dir = new deps.Storage(
        anchorCwd,
        resolvedBaseDir,
      ).getWorkflowRunsDir();
      let directoryReadFailed = false;
      const reportDirectoryReadError = (error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return;
        directoryReadFailed = true;
        const key = JSON.stringify([dir, code]);
        if (workflowDirWarnings.has(key)) return;
        if (workflowDirWarnings.size >= MAX_WORKFLOW_HISTORY_CACHE_DIRS) {
          const oldest = workflowDirWarnings.keys().next().value;
          if (oldest !== undefined) workflowDirWarnings.delete(oldest);
        }
        // The directory is the value so recovery can clear all its pairs.
        workflowDirWarnings.set(key, dir);
        daemonLog?.warn('skipping unreadable workflow dir', {
          directory: dir,
          ...(code ? { errno: code } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      };
      const clearDirectoryWarnings = () => {
        for (const [key, directory] of workflowDirWarnings) {
          if (directory === dir) workflowDirWarnings.delete(key);
        }
      };
      const sig = await computeWorkflowDirSignature(
        dir,
        reportDirectoryReadError,
      );
      if (sig.status === 'missing') {
        clearDirectoryWarnings();
        workflowHistoryCache.delete(dir);
        return [];
      }
      if (sig.status === 'error') {
        return workflowHistoryCache.get(dir)?.tasks ?? [];
      }
      if (sig.signature === '') {
        clearDirectoryWarnings();
        workflowHistoryCache.delete(dir);
        return [];
      }
      const cached = workflowHistoryCache.get(dir);
      if (cached && cached.signature === sig.signature) {
        clearDirectoryWarnings();
        return cached.tasks;
      }
      const listing = await deps.listWorkflowSnapshotsInDirDetailed(
        dir,
        reportDirectoryReadError,
      );
      // Unresolved directory errors must not be re-armed by the healthy scan.
      if (!directoryReadFailed) clearDirectoryWarnings();
      const tasks = listing.snapshots.map((snapshot) =>
        deps.serializeWorkflowSnapshot(snapshot),
      );
      // Only a read failure can converge on retry, and a permission flip need
      // not move any stat field on coarse-timestamp filesystems, so those
      // listings must not be cached. Schema-invalid files are permanent:
      // bypassing the cache for them would re-parse the directory every poll.
      if (listing.readErrors > 0) return tasks;
      if (
        !workflowHistoryCache.has(dir) &&
        workflowHistoryCache.size >= MAX_WORKFLOW_HISTORY_CACHE_DIRS
      ) {
        const oldestKey = workflowHistoryCache.keys().next().value;
        if (oldestKey !== undefined) workflowHistoryCache.delete(oldestKey);
      }
      workflowHistoryCache.set(dir, { signature: sig.signature, tasks });
      return tasks;
    });

  return {
    delegateReadTextFileToClient: false,
    fileSystem,
    ...(blockDelegatedWrites ? {} : { stageLargeSameHostWrites: true }),
    readLocalTranscriptPage,
    readLocalWorkflowHistory,
  };
}
