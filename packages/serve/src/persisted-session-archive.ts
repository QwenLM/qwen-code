/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isHarnessEntryObject,
  resolveActiveHarnessChain,
} from '@qwen-code/acp-protocol/transcript/index.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  getCronFilePaths,
  parseCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  SessionService,
  type SessionArchiveState,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionTranscriptChangedError,
  SessionWriterLease,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { readSessionArchiveGeneration } from '@qwen-code/qwen-code-core/services/session-archive-write-fence.js';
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
  readHistoryFileStat,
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

interface HarnessNode extends Record<string, unknown> {
  toolIds?: string[];
}

function finishedBranch(branch: HarnessNode[]) {
  const pending = new Set<string>();
  let completed = false;
  let compacting = false;
  for (const node of branch) {
    const type = node['type'];
    if (type === 'system' && node['subtype'] === 'compact_boundary') {
      // A summary carries the preceding turn's state, never proof of a reply.
      completed = completed && !pending.size;
      pending.clear();
      compacting = true;
      continue;
    }
    if (type !== 'assistant' && type !== 'user') continue;
    if (compacting && node['prefix'] && !node.toolIds) continue;
    compacting = false;
    for (const call of node.toolIds ?? []) {
      if (type === 'assistant') {
        if (pending.has(call)) return false;
        pending.add(call);
      } else if (!pending.delete(call)) return false;
    }
    completed = node['completed'] === true;
  }
  return completed && !pending.size;
}

function sameHistoryPath(value: unknown, expected: string | undefined) {
  return (
    value === expected ||
    (os.platform() === 'win32' &&
      typeof value === 'string' &&
      expected !== undefined &&
      value.toLowerCase() === expected.toLowerCase())
  );
}

// The replay projection omits stop reasons. For maintenance we need positive
// evidence of a finished turn, even when the transcript ends in a title.
async function completedHarnessReply(
  file: string,
  id: string,
  cwd: string,
  shadow?: string,
) {
  const handle = await openNoFollow(file, { nonBlocking: true });
  try {
    // Keep only branch links and completion evidence, never message bodies.
    const entries: HarnessNode[] = [];
    const siblingResults = new Map<string, string[]>();
    let leaf: string | undefined;
    let conversationLeaf: string | undefined;
    let worktree: string | undefined;
    let relocation: string | undefined;
    let retained: string | undefined;
    let invalidCursor = false;
    for await (const line of handle.readLines()) {
      if (!line.trim()) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return false;
      }
      if (
        !entry ||
        !isHarnessEntryObject(entry) ||
        (entry['sessionId'] !== undefined && entry['sessionId'] !== id) ||
        (entry['cwd'] !== undefined &&
          !sameHistoryPath(entry['cwd'], cwd) &&
          !sameHistoryPath(entry['cwd'], worktree))
      )
        return false;
      if (entry['isSidechain'] === true) continue;
      const type = entry['type'];
      if (relocation && type !== 'worktree-state') return false;
      if (type === 'relocated') {
        const target = entry['relocatedCwd'];
        if (typeof target !== 'string' || !target) return false;
        if (!sameHistoryPath(target, cwd)) relocation = target;
        continue;
      }
      if (type === 'worktree-state') {
        const state = entry['worktreeSession'] as Record<
          string,
          unknown
        > | null;
        if (state === null) {
          if (relocation) return false;
          worktree = undefined;
          continue;
        }
        const root = state?.['worktreePath'];
        const target = state?.['worktreeCwd'] ?? root;
        if (
          !sameHistoryPath(state?.['originalCwd'], cwd) ||
          state['sessionId'] !== id ||
          typeof root !== 'string' ||
          !path.isAbsolute(root) ||
          typeof target !== 'string' ||
          !path.isAbsolute(target) ||
          !isWithinRoot(target, root) ||
          (relocation && !sameHistoryPath(relocation, target))
        )
          return false;
        relocation = undefined;
        worktree = state['pendingExit'] === true ? undefined : target;
        continue;
      }
      if (type === 'active-leaf') {
        const target = entry['leafUuid'];
        // A later checkpoint supersedes a historical rewind. Keep refusing
        // an effective rewind or a jump outside a retained segment.
        const initial = target === null && !leaf && entry['explicit'] === true;
        const current =
          typeof target === 'string' &&
          target &&
          (target === leaf ||
            target === conversationLeaf ||
            (target === retained && !entry['explicit']));
        invalidCursor = Boolean(entry['rewound']) || !(initial || current);
        if (invalidCursor) siblingResults.clear();
        if (current) leaf = target;
        entries.push({ type, leafUuid: target });
        continue;
      }
      if (
        type !== 'user' &&
        type !== 'assistant' &&
        type !== 'system' &&
        type !== 'attachment'
      )
        continue;
      const uuid = entry['uuid'];
      if (typeof uuid !== 'string' || !uuid) return false;
      const subtype = entry['subtype'];
      if (type === 'system' && subtype === 'compact_boundary') {
        const metadata = entry['compactMetadata'] as
          | { preservedSegment?: { tailUuid?: string } }
          | undefined;
        retained = metadata?.preservedSegment?.tailUuid ?? leaf;
        conversationLeaf = uuid;
        siblingResults.clear();
      }
      leaf = uuid;
      const node: HarnessNode = {
        type,
        uuid,
        subtype,
        parentUuid: entry['parentUuid'],
        logicalParentUuid: entry['logicalParentUuid'],
      };
      entries.push(node);
      if (type !== 'user' && type !== 'assistant') continue;
      conversationLeaf = uuid;
      // A retry can reuse the same assistant UUID after a rewind or a new turn.
      if (type === 'assistant' || !entry['sourceToolAssistantUUID'])
        siblingResults.clear();
      if (entry['sessionId'] !== id) return false;
      if (
        type === 'user' &&
        (entry['isCompactSummary'] === true ||
          entry['isCompactionPrefix'] === true)
      )
        node['prefix'] = true;
      else retained = undefined;
      const message = entry['message'] as {
        id?: string;
        role?: string;
        stop_reason?: string;
        content?: unknown;
      };
      if (message?.role !== type) return false;
      if (type === 'assistant' && message.id === 'msg_legacy_' + uuid)
        node['migrated'] = true;
      if (type === 'user' && typeof message.content === 'string') continue;
      if (!Array.isArray(message.content)) return false;
      let text = false;
      for (const block of message.content as Array<Record<string, unknown>>) {
        if (!block || typeof block !== 'object' || Array.isArray(block))
          return false;
        if (block['type'] === 'tool_use' || block['type'] === 'tool_result') {
          const result = block['type'] === 'tool_result';
          if (result !== (type === 'user')) return false;
          const call = result ? block['tool_use_id'] : block['id'];
          if (typeof call !== 'string' || !call) return false;
          // Parallel tool results can all point to the same assistant.
          // The active chain contains only one of those siblings.
          const source = entry['sourceToolAssistantUUID'];
          if (
            result &&
            typeof source === 'string' &&
            source === entry['parentUuid']
          ) {
            node.toolIds = siblingResults.get(source) ?? [];
            siblingResults.set(source, node.toolIds);
          }
          (node.toolIds ??= []).push(call);
        }
        if (
          block['type'] === 'text' &&
          typeof block['text'] === 'string' &&
          block['text'].trim()
        )
          text = true;
      }
      node['completed'] =
        type === 'assistant' &&
        (message.stop_reason === 'end_turn' ||
          message.stop_reason === 'max_tokens' ||
          message.stop_reason === 'refusal') &&
        text;
    }
    if (worktree || relocation || invalidCursor) return false;
    const branch = resolveActiveHarnessChain(entries);
    const tail = entries.at(-1);
    if (
      tail?.['type'] === 'active-leaf' &&
      branch.at(-1)?.['uuid'] !== tail['leafUuid']
    )
      return false;
    if (!finishedBranch(branch)) return false;
    return !shadow || (await checkLegacyReply(shadow, id, { branch, entries }));
  } finally {
    await handle.close();
  }
}

// Older headless recorders can be awaiting a model without a writer lease
// or runtime file. Never move a pending prompt or an in-flight tool call.
export function hasCompletedReply(
  file: string,
  id: string,
  service?: SessionService,
) {
  return checkLegacyReply(file, id, { service });
}

async function checkLegacyReply(
  file: string,
  id: string,
  {
    service,
    branch,
    entries,
  }: {
    service?: SessionService;
    branch?: HarnessNode[];
    entries?: HarnessNode[];
  },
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
    // Resume preserves the legacy message UUIDs but writes further turns
    // only to Harness. An unmatched tail could still be a live 0.x prompt.
    if (branch && (last?.type === 'user' || last?.type === 'tool_result')) {
      return (
        !last.isSidechain &&
        branch.some(
          (entry) =>
            entry['type'] === 'user' &&
            entry['uuid'] === last.uuid &&
            !!entry.toolIds === (last.type === 'tool_result'),
        )
      );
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
    if (
      branch &&
      entries &&
      last?.type === 'assistant' &&
      parts.some((part) => part.functionCall)
    ) {
      if (last.isSidechain) return false;
      const calls = parts.flatMap((part, i) =>
        part.functionCall
          ? [part.functionCall.id || `legacy_call_${last.uuid}_${i}`]
          : [],
      );
      const call = entries.find(
        (node) => node['type'] === 'assistant' && node['uuid'] === last.uuid,
      );
      if (
        !call?.toolIds ||
        call.toolIds.length !== calls.length ||
        !call.toolIds.every((id, i) => id === calls[i])
      )
        return false;
      if (branch.includes(call)) return true;
      // Resume skips an interrupted tool call and continues from its parent.
      // Only accept a converter-stamped copy followed by a new, finished turn.
      const next = branch.findLast(
        (node) => node['type'] === 'user' && !node['prefix'] && !node.toolIds,
      );
      return (
        call['migrated'] === true &&
        !!next &&
        entries.indexOf(next) > entries.indexOf(call)
      );
    }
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
  sources: ReadonlyArray<{ file: string }>,
  from: SessionArchiveState,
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
  const legacyArchive = path.join(history.chats, 'archive');
  const harnessArchive = path.join(history.harness, 'archive');
  const transcriptDirs = [
    history.chats,
    legacyArchive,
    history.harness,
    harnessArchive,
  ];
  for (const dir of [
    path.join(root, 'tmp'),
    tasks.tempDir,
    path.dirname(path.dirname(tasks.filePath)),
    path.dirname(tasks.filePath),
    ...discoveryDirs,
    path.dirname(path.dirname(history.chats)),
    path.dirname(history.chats),
    ...transcriptDirs,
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
  if (
    sources.some(({ file }) => readManagedExecutionEvidenceSync(file) !== false)
  )
    throw new HistoryWriteError('Session requires online maintenance');
  sourceSidecarNames.clear();
  const sidecars = from === 'active' ? history.chats : legacyArchive;
  for (const dir of transcriptDirs) {
    const active = dir === history.chats || dir === history.harness;
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) continue;
    const seen = new Set<string>();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name.toLowerCase();
      if (!name.startsWith(id + '.')) continue;
      const generation = id + '.jsonl.archive-generation';
      if (active && entry.name === generation + '.lock' && entry.isDirectory())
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
      if (active && name === generation) continue;
      if (name === id + '.jsonl') {
        if (!sources.some((copy) => copy.file === file))
          throw new SessionConflictError(id);
        continue;
      }
      if (dir === history.harness || dir === harnessArchive)
        throw new HistoryWriteError('Unexpected Harness session sidecar');
      if (name === id + '.runtime.json') {
        if (
          dir !== history.chats ||
          !exitedRuntime(file, id, history.workspaceCwd)
        )
          throw new HistoryWriteError('Session may be in use');
        continue;
      }
      if (dir !== sidecars)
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
    if (from !== located.state) throw new SessionConflictError(id);
    const source = await verifyHistorySession(history, id, from);
    const { file, identity, worktree, legacyShadow } = source;
    if (source.root !== located.root || !!legacyShadow !== located.shadowed)
      throw new SessionConflictError(id);
    if (worktree)
      throw new HistoryWriteError(
        'Worktree sessions require online maintenance',
      );
    const sources = legacyShadow ? [source, legacyShadow] : [source];
    checkMaintenance(history, id, sources, from, sourceSidecarNames);
    // The lease excludes writers by session ID but tracks the content of
    // only the preferred file. A restore may append a title to that file.
    const shadowStat = legacyShadow && readHistoryFileStat(legacyShadow.file);
    // Archived files use the generations beside their active paths.
    const generations =
      from === 'archived'
        ? sources.map(({ root }) => {
            const active = path.join(root, id + '.jsonl');
            return { active, generation: readSessionArchiveGeneration(active) };
          })
        : [];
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
            checkMaintenance(history, id, sources, from, sourceSidecarNames);
            if (registry.resolveLiveSessionOwner(id).kind !== 'not_found')
              throw new HistoryWriteError('Session may be in use');
            source.assertUnchanged();
            for (const { active, generation } of generations) {
              if (readSessionArchiveGeneration(active) !== generation)
                throw new SessionConflictError(id);
            }
            if (legacyShadow && shadowStat) {
              const current = readHistoryFileStat(legacyShadow.file);
              if (
                current.size !== shadowStat.size ||
                current.mtimeNs !== shadowStat.mtimeNs ||
                current.ctimeNs !== shadowStat.ctimeNs
              )
                throw new SessionConflictError(id);
            }
          };
          const assertStorageUnchanged = async () => {
            const current = await history.assertCurrent(id);
            if (
              current?.root !== located.root ||
              current.shadowed !== located.shadowed
            )
              throw new SessionConflictError(id);
            if ((await verifyHistorySession(history, id, from)).worktree)
              throw new HistoryWriteError(
                'Worktree sessions require online maintenance',
              );
            await lease.assertOwnedAndUnchanged();
          };
          const completed =
            located.root === history.harness
              ? await completedHarnessReply(
                  file,
                  id,
                  workspaceCwd,
                  legacyShadow?.file,
                )
              : await hasCompletedReply(file, id);
          if (!completed) throw new HistoryWriteError('Session may be in use');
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
            final.root !== source.root ||
            final.identity.dev !== identity.dev ||
            final.identity.ino !== identity.ino ||
            final.legacyShadow?.identity.dev !== legacyShadow?.identity.dev ||
            final.legacyShadow?.identity.ino !== legacyShadow?.identity.ino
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
            error instanceof SessionTranscriptChangedError ||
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
