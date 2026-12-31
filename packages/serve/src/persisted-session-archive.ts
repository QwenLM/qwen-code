/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getCronFilePaths,
  parseCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  SessionService,
  type SessionArchiveState,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { assertSessionArchiveReadIdentity } from '@qwen-code/qwen-code-core/services/session-archive-write-fence.js';
import { readManagedExecutionEvidenceSync } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import {
  openNoFollow,
  openSyncNoFollow,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { detectTurnInterruption } from '@qwen-code/qwen-code-core/core/turn-interruption.js';
import { parseRuntimeStatus } from '@qwen-code/qwen-code-core/utils/runtimeStatus.js';
import {
  readLocalBootId,
  readPidNamespaceId,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { isNodeError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from './support/config/session-id.js';
import {
  HistoryBusyError,
  withHistoryMaintenance,
} from '@qwen-code/qwen-code-core/services/history-ownership.js';
import {
  readDaemonDiscoveries,
  resolveDaemonDiscoveryDir,
} from './daemon-discovery.js';
import {
  hasWorkspacePathConflict,
  verifyHistorySession,
  type PersistedWorkspaceHistory,
} from './persisted-workspace-history.js';
import {
  SessionArchivingError,
  SessionConflictError,
} from './acp-session-bridge.js';
import { invalidateWorkspaceSessionListCache } from './server/session-list.js';
import {
  DaemonDrainingError,
  type SessionArchiveCoordinator,
} from './server/session-archive.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from './workspace-runtime-storage.js';

class HistoryWriteError extends Error {}

// Older headless recorders can be awaiting a model without a writer lease
// or runtime file. Never move a pending prompt or an in-flight tool call.
export async function hasCompletedReply(
  file: string,
  id: string,
  service?: SessionService,
) {
  // Check the lease's original transcript once. A later title append can
  // push the last reply outside a fixed-size tail window.
  const handle = await openNoFollow(file, { nonBlocking: true });
  try {
    let last: ChatRecord | undefined;
    for await (const line of handle.readLines()) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as ChatRecord;
      if (record.sessionId !== id) return false;
      if (record.type !== 'system' || (service && record.subtype === 'rewind'))
        last = record;
    }
    // Rewind leaves discarded turns on disk. The restore reader follows
    // the active branch and verifies Goal permits and explicit tool-loop ends.
    const rewound = last?.type === 'system';
    const projection =
      service && (rewound || last?.type === 'tool_result')
        ? await service.readRestoreProjection(id, { replay: { kind: 'none' } })
        : undefined;
    const runtime = projection?.runtime;
    if (
      rewound &&
      (!runtime?.sourceReadComplete || runtime.historyGaps?.length)
    )
      return false;
    const message = rewound ? runtime?.apiHistory.at(-1) : last?.message;
    const parts = message?.parts;
    if (!Array.isArray(parts)) return false;
    if (runtime && (last?.type === 'tool_result' || message?.role === 'user')) {
      const completed = runtime.completedToolCallIds;
      return (
        parts.some((part) =>
          completed?.includes(part.functionResponse?.id ?? ''),
        ) &&
        detectTurnInterruption(runtime.apiHistory, completed).kind === 'none'
      );
    }
    return (
      (rewound ? message?.role === 'model' : last?.type === 'assistant') &&
      parts.some((part) => part.text && !part.thought) &&
      !parts.some((part) => part.functionCall)
    );
  } finally {
    await handle.close();
  }
}

// Interactive sessions deliberately keep their runtime record after clean exit.
function exitedRuntime(file: string, id: string, cwd: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.nlink !== 1) return false;
  let fd: number | undefined;
  let raw: string;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
    const current = fs.fstatSync(fd);
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      stat.dev !== current.dev ||
      stat.ino !== current.ino
    )
      return false;
    raw = fs.readFileSync(fd, 'utf8');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const status = parseRuntimeStatus(raw);
  if (
    !status ||
    status.sessionId !== id ||
    path.resolve(status.workDir) !== status.workDir ||
    getProjectHash(status.workDir) !== getProjectHash(cwd) ||
    status.hostname !== os.hostname() ||
    status.pid <= 0 ||
    status.pidNs !== readPidNamespaceId() ||
    (process.platform === 'linux' &&
      (!status.pidNs || status.procStart?.split(':')[0] !== readLocalBootId()))
  )
    return false;
  try {
    process.kill(status.pid, 0);
    return false;
  } catch (error) {
    return isNodeError(error) && error.code === 'ESRCH';
  }
}

function requiresTaskMaintenance(
  { filePath, legacyPath, updateLockPath }: ReturnType<typeof getCronFilePaths>,
  id: string,
  allowUnbound = false,
) {
  if (fs.lstatSync(updateLockPath, { throwIfNoEntry: false })) return true;
  // Offline checks must see pre-upgrade tasks without migrating them.
  const legacy = fs.lstatSync(legacyPath, { throwIfNoEntry: false });
  const durable = fs.lstatSync(filePath, { throwIfNoEntry: false });
  const stat = durable ?? legacy;
  if (!stat) return false;
  const file = durable ? filePath : legacyPath;
  if (!stat.isFile() || stat.nlink !== 1) return true;
  const fd = openSyncNoFollow(file, { nonBlocking: true });
  try {
    const current = fs.fstatSync(fd);
    if (stat.dev !== current.dev || stat.ino !== current.ino) return true;
    const raw = fs.readFileSync(fd, 'utf8');
    if (!raw && current.size === 0) return false;
    return parseCronTasks(raw, file).some((task) => {
      const owner = parseCallerSuppliedSessionId(task.sessionId);
      return (
        owner.kind === 'invalid' ||
        (owner.kind === 'absent' && !allowUnbound) ||
        (owner.kind === 'valid' && owner.sessionId === id) ||
        task.runs?.some(
          (run) =>
            run.sessionId !== undefined &&
            normalizeSessionIdForLookup(run.sessionId) === id,
        )
      );
    });
  } catch {
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

export function canMoveIdleSession(
  cwd: string,
  transcript: string,
  id: string,
) {
  const runtime = path.join(path.dirname(transcript), id + '.runtime.json');
  return (
    (!fs.lstatSync(runtime, { throwIfNoEntry: false }) ||
      exitedRuntime(runtime, id, cwd)) &&
    !requiresTaskMaintenance(getCronFilePaths(cwd), id.toLowerCase(), true)
  );
}

function checkMaintenance(
  history: PersistedWorkspaceHistory,
  id: string,
  source: string,
  sourceSidecarNames: Map<string, string>,
) {
  history.assertAvailable();
  const root = history.sessionRuntimeBaseDir;
  const tasks = getCronFilePaths(history.workspaceCwd);
  const discoveryDirs = [
    ...new Set([
      path.resolve(history.discoveryDir ?? resolveDaemonDiscoveryDir()),
      path.resolve(path.join(root, 'daemon')),
    ]),
  ];
  for (const dir of [
    path.join(root, 'tmp'),
    tasks.tempDir,
    path.dirname(path.dirname(tasks.filePath)),
    path.dirname(tasks.filePath),
    ...discoveryDirs,
    path.dirname(path.dirname(history.chats)),
    path.dirname(history.chats),
    history.chats,
    path.join(history.chats, 'archive'),
  ]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory())
      throw new HistoryWriteError('Unsafe maintenance directory');
  }
  for (const discovery of discoveryDirs) {
    const { entries, invalid } = readDaemonDiscoveries(discovery);
    if (
      invalid.length ||
      entries.some(({ record }) =>
        [record.primaryWorkspace, ...record.workspaces].some(
          (workspace) =>
            workspace.length > 0 &&
            hasWorkspacePathConflict(workspace, history.workspaceCwd),
        ),
      )
    )
      throw new HistoryWriteError('Workspace may be in use');
  }
  if (requiresTaskMaintenance(tasks, id))
    throw new HistoryWriteError('Scheduled tasks require online maintenance');
  if (readManagedExecutionEvidenceSync(source) !== false)
    throw new HistoryWriteError('Session requires online maintenance');
  sourceSidecarNames.clear();
  for (const dir of [history.chats, path.join(history.chats, 'archive')]) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) continue;
    const seen = new Set<string>();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name.toLowerCase();
      if (!name.startsWith(id + '.')) continue;
      const generation = id + '.jsonl.archive-generation';
      if (
        dir === history.chats &&
        entry.name === generation + '.lock' &&
        entry.isDirectory()
      )
        continue;
      const file = path.join(dir, entry.name);
      const suffix = entry.name.slice(id.length);
      if (
        !entry.isFile() ||
        seen.has(name) ||
        (name !== entry.name &&
          !/^\.(?:(?:title|branch|artifacts|prompt-time|recency|attribution|telemetry|cwd|followup|bookmarks|goal|pr|runtime)\.json|ledger\.jsonl)$/.test(
            suffix,
          )) ||
        name.includes('.worktree') ||
        fs.lstatSync(file).nlink !== 1
      )
        throw new HistoryWriteError('Conflicting or unsafe session sidecar');
      seen.add(name);
      if (dir === history.chats && name === generation) continue;
      if (name === id + '.runtime.json') {
        if (
          dir !== history.chats ||
          !exitedRuntime(file, id, history.workspaceCwd)
        )
          throw new HistoryWriteError('Session may be in use');
        continue;
      }
      if (dir !== path.dirname(source))
        throw new HistoryWriteError('Conflicting session sidecar');
      if (name !== entry.name)
        sourceSidecarNames.set(path.join(dir, name), entry.name);
    }
  }
}

export async function changeHistoryArchive(
  history: PersistedWorkspaceHistory,
  sessionIds: readonly string[],
  target: SessionArchiveState,
  coordinator: SessionArchiveCoordinator,
  registry: WorkspaceRegistry,
) {
  const moved: string[] = [];
  const unchanged: string[] = [];
  const notFound: string[] = [];
  const errors: Array<{ sessionId: string; error: Error }> = [];
  const { workspaceCwd, sessionRuntimeBaseDir: runtimeBaseDir } = history;
  const run = async (id: string) => {
    const warnings: string[] = [];
    const sourceSidecarNames = new Map<string, string>();
    const service = new SessionService(workspaceCwd, {
      runtimeBaseDir,
      sourceSidecarNames,
      onWarning: (message) => warnings.push(message),
    });
    const located = await history.assertCurrent(id);
    if (!located) {
      notFound.push(id);
      return;
    }
    if (located.storedId !== id) {
      throw new HistoryWriteError('Session requires online maintenance');
    }
    const from = await service.getSessionTranscriptLocationForLifecycle(id);
    if (!from) {
      notFound.push(id);
      return;
    }
    if (from === 'conflict') throw new SessionConflictError(id);
    const { file, identity, worktree } = await verifyHistorySession(
      history,
      id,
      from,
    );
    if (worktree)
      throw new HistoryWriteError(
        'Worktree sessions require online maintenance',
      );
    checkMaintenance(history, id, file, sourceSidecarNames);
    await withHistoryMaintenance(
      runtimeBaseDir,
      workspaceCwd,
      async (assertExclusive) => {
        const lease = await SessionWriterLease.acquire({
          runtimeBaseDir,
          sessionId: id,
          transcriptPath: file,
          processKind: 'daemon',
          reclaimPolicy: 'local',
          takeoverPolicy: 'never',
        });
        try {
          const assertCanMutate = () => {
            lease.assertCleanupOwned();
            assertExclusive();
            checkMaintenance(history, id, file, sourceSidecarNames);
            if (registry.resolveLiveSessionOwner(id).kind !== 'not_found')
              throw new HistoryWriteError('Session may be in use');
            assertSessionArchiveReadIdentity(file, identity, true);
          };
          const assertStorageUnchanged = async () => {
            await history.assertCurrent(id);
            if ((await verifyHistorySession(history, id, from)).worktree)
              throw new HistoryWriteError(
                'Worktree sessions require online maintenance',
              );
            await lease.assertOwnedAndUnchanged();
          };
          if (!(await hasCompletedReply(file, id)))
            throw new HistoryWriteError('Session may be in use');
          await assertStorageUnchanged();
          assertCanMutate();
          if (from === target) {
            unchanged.push(id);
            return;
          }
          const guards = {
            assertCanMutate,
            assertStorageUnchanged,
            assertCleanupOwned: () => lease.assertCleanupOwned(),
          };
          const result = await (
            target === 'archived'
              ? service.archiveSessions([id], guards)
              : service.unarchiveSessions([id], guards)
          ).catch((error: unknown) => ({ errors: [{ error }], notFound: [] }));
          const failure = result.errors[0]?.error;
          if (failure instanceof DaemonDrainingError) throw failure;
          // A rename can commit before a sidecar, ledger or lock release fails.
          // If it did not, keep the original failure instead of the missing target.
          const final = await verifyHistorySession(history, id, target).catch(
            (error: unknown) => {
              throw failure ?? error;
            },
          );
          if (
            final.identity.dev !== identity.dev ||
            final.identity.ino !== identity.ino
          )
            throw new SessionConflictError(id);
          moved.push(id);
          if (result.errors.length || result.notFound.length || warnings.length)
            throw new HistoryWriteError('Session moved but maintenance failed');
        } finally {
          await lease.release();
        }
      },
    );
  };
  try {
    for (const id of new Set(sessionIds.map(normalizeSessionIdForLookup))) {
      try {
        if (parseCallerSuppliedSessionId(id).kind !== 'valid')
          throw new HistoryWriteError('Invalid session ID');
        await coordinator.runExclusiveMany([id], () =>
          runWithWorkspaceRuntimeStorage(history, () => run(id)),
        );
      } catch (error) {
        if (error instanceof DaemonDrainingError) throw error;
        errors.push({
          sessionId: id,
          error:
            error instanceof HistoryWriteError ||
            error instanceof HistoryBusyError ||
            error instanceof SessionArchivingError ||
            error instanceof SessionConflictError
              ? error
              : new Error('Session maintenance could not be verified'),
        });
      }
    }
  } finally {
    invalidateWorkspaceSessionListCache({
      workspaceCwd,
      runtimeBaseDir,
      archiveStates: ['active', 'archived'],
    });
  }
  return { moved, unchanged, notFound, errors, resolvedConflicts: [] };
}
