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
import type { WorkflowHistoryStorageAnchor } from '@qwen-code/acp-bridge/sameHostStaging';
import type { ServeSessionWorkflowTaskStatus } from '@qwen-code/acp-bridge/status';
import { createBridgeFileSystemAdapter } from './bridge-file-system-adapter.js';

const MAX_WORKFLOW_HISTORY_CACHE_DIRS = 64;

type LocalTranscriptDeps = {
  SessionNotFoundError: typeof import('@qwen-code/acp-bridge/bridgeErrors').SessionNotFoundError;
  Storage: typeof import('@qwen-code/qwen-code-core/config/storage.js').Storage;
  SessionTranscriptReader: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').SessionTranscriptReader;
  SessionTranscriptSnapshotUnavailableError: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').SessionTranscriptSnapshotUnavailableError;
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES: number;
  encodeSessionTranscriptCursor: typeof import('@qwen-code/qwen-code-core/services/session-transcript-reader.js').encodeSessionTranscriptCursor;
  replayTranscriptRecordPage: typeof import('../acp-integration/session/history-replay-page.js').replayTranscriptRecordPage;
};

type LocalWorkflowDeps = {
  Storage: typeof import('@qwen-code/qwen-code-core/config/storage.js').Storage;
  listWorkflowSnapshotsInDir: typeof import('@qwen-code/qwen-code-core/agents/workflow-snapshot.js').listWorkflowSnapshotsInDir;
  serializeWorkflowSnapshot: typeof import('@qwen-code/acp-bridge/sameHostStaging').serializeWorkflowSnapshot;
};

let transcriptDepsPromise: Promise<LocalTranscriptDeps> | undefined;
let workflowDepsPromise: Promise<LocalWorkflowDeps> | undefined;

function loadLocalTranscriptDeps(): Promise<LocalTranscriptDeps> {
  if (!transcriptDepsPromise) {
    transcriptDepsPromise = (async () => {
      const errorsMod = await import('@qwen-code/acp-bridge/bridgeErrors');
      const storageMod = await import(
        '@qwen-code/qwen-code-core/config/storage.js'
      );
      const readerMod = await import(
        '@qwen-code/qwen-code-core/services/session-transcript-reader.js'
      );
      const replayMod = await import(
        '../acp-integration/session/history-replay-page.js'
      );
      return {
        SessionNotFoundError: errorsMod.SessionNotFoundError,
        Storage: storageMod.Storage,
        SessionTranscriptReader: readerMod.SessionTranscriptReader,
        SessionTranscriptSnapshotUnavailableError:
          readerMod.SessionTranscriptSnapshotUnavailableError,
        SESSION_TRANSCRIPT_MAX_PAGE_BYTES:
          readerMod.SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
        encodeSessionTranscriptCursor: readerMod.encodeSessionTranscriptCursor,
        replayTranscriptRecordPage: replayMod.replayTranscriptRecordPage,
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
      const stagingMod = await import('@qwen-code/acp-bridge/sameHostStaging');
      return {
        Storage: storageMod.Storage,
        listWorkflowSnapshotsInDir: snapshotMod.listWorkflowSnapshotsInDir,
        serializeWorkflowSnapshot: stagingMod.serializeWorkflowSnapshot,
      };
    })();
  }
  return workflowDepsPromise;
}

async function computeWorkflowDirSignature(
  dir: string,
): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = (await fs.readdir(dir))
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch {
    return undefined;
  }
  if (entries.length === 0) return '';
  const parts = await Promise.all(
    entries.map(async (name) => {
      try {
        const stat = await fs.stat(path.join(dir, name), { bigint: true });
        return `${name}:${stat.ino.toString()}:${stat.mtimeNs.toString()}:${stat.size.toString()}`;
      } catch {
        return `${name}:missing`;
      }
    }),
  );
  return parts.join('|');
}

export interface SameHostBridgeOptionsInput {
  workspaceCwd: string;
  fsFactory: Parameters<typeof createBridgeFileSystemAdapter>[0] & {
    sshWorkspace?: unknown;
  };
  allowSameHostToolWritesOutsideWorkspace?: boolean;
  isWorkspaceTrusted: () => boolean;
  sessionRuntimeBaseDir: string | null | undefined;
}

export type SameHostBridgeOptionsResult = Pick<
  BridgeOptions,
  | 'delegateReadTextFileToClient'
  | 'fileSystem'
  | 'stageLargeSameHostWrites'
  | 'readLocalTranscriptPage'
  | 'readLocalWorkflowHistory'
>;

export function createSameHostBridgeOptions(
  input: SameHostBridgeOptionsInput,
): SameHostBridgeOptionsResult {
  const {
    workspaceCwd,
    fsFactory,
    allowSameHostToolWritesOutsideWorkspace = true,
    isWorkspaceTrusted,
    sessionRuntimeBaseDir,
  } = input;
  const fileSystem = createBridgeFileSystemAdapter(fsFactory, {
    allowSameHostToolWritesOutsideWorkspace,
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
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new deps.SessionNotFoundError(req.sessionId);
          }
          throw error;
        }
        if (page.records.some((record) => record.sessionId !== req.sessionId)) {
          throw new deps.SessionTranscriptSnapshotUnavailableError(
            req.sessionId,
          );
        }
        const finalizeAfterRead = options?.shouldFinalizeDangling?.() ?? true;
        const replay = await deps.replayTranscriptRecordPage({
          sessionId: req.sessionId,
          page,
          finalizeDangling: finalizeBeforeRead && finalizeAfterRead,
          encodeCursor: (state) =>
            deps.encodeSessionTranscriptCursor(state, workspaceCwd),
        });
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
    return deps.Storage.runWithResolvedRuntimeBaseDir(
      resolvedBaseDir,
      async () => {
        const anchorCwd =
          params.anchor === 'effective'
            ? params.effectiveCwd
            : params.workspaceCwd;
        const dir = new deps.Storage(
          anchorCwd,
          resolvedBaseDir,
        ).getWorkflowRunsDir();
        const signature = await computeWorkflowDirSignature(dir);
        if (signature === undefined || signature === '') {
          workflowHistoryCache.delete(dir);
          return [];
        }
        const cached = workflowHistoryCache.get(dir);
        if (cached && cached.signature === signature) {
          return cached.tasks;
        }
        const snapshots = await deps.listWorkflowSnapshotsInDir(dir);
        const tasks = snapshots.map((snapshot) =>
          deps.serializeWorkflowSnapshot(snapshot),
        );
        if (
          !workflowHistoryCache.has(dir) &&
          workflowHistoryCache.size >= MAX_WORKFLOW_HISTORY_CACHE_DIRS
        ) {
          const oldestKey = workflowHistoryCache.keys().next().value;
          if (oldestKey !== undefined) workflowHistoryCache.delete(oldestKey);
        }
        workflowHistoryCache.set(dir, { signature, tasks });
        return tasks;
      },
    );
  };

  return {
    delegateReadTextFileToClient: false,
    fileSystem,
    stageLargeSameHostWrites: true,
    readLocalTranscriptPage,
    readLocalWorkflowHistory,
  };
}
