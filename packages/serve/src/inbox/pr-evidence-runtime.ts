/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  runStatusAsync,
  STATE_FILE_RE,
} from '@qwen-code/serve/support/commands/autofix-pr/status.js';
import {
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecordsAsync,
} from '@qwen-code/acp-bridge/promptLedger';
import { RECONCILE_LEDGER_MAX_BYTES } from '../prompt-terminal-ledger.js';
import {
  cloneWorktreesOf,
  resolveGitCommonDirAsync,
} from '../routes/autofix-pr-watches.js';
import { prWatchKey } from '../routes/session-pr-watches.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import type { InboxExecutionDeps } from './case-execution.js';
import { inspectInboxPrRuntime } from './runtime-adapter.js';

function stamp(path: string, dir = false) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  if (dir ? !st.isDirectory() : !st.isFile())
    throw new Error('Unknown Inbox source');
  return `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
}

export async function inspectPrSources(
  deps: Pick<InboxExecutionDeps, 'registry' | 'collectPrWatches'>,
  runtime: WorkspaceRuntime,
  pr: { url: string; number: number },
  developer: string,
  bound?: string,
  completedTurn?: { turnId: string; promptId: string },
) {
  const { workspaceId, workspaceCwd: cwd, bridge } = runtime;
  const common = (await resolveGitCommonDirAsync(cwd))?.commonDir;
  if (!common) return;
  const membership = join(common, 'worktrees');
  const before = stamp(membership, true);
  const roots = await cloneWorktreesOf(cwd);
  if (
    !roots.length ||
    roots.length > 1024 ||
    stamp(membership, true) !== before
  )
    return;
  const [service, cron] = runWithWorkspaceRuntimeStorage(
    runtime,
    () =>
      [
        createWorkspaceRuntimeSessionService(runtime),
        getCronFilePath(cwd),
      ] as const,
  );
  const ids = new Set([developer, ...(bound ? [bound] : [])]);
  if ([...ids].some((id) => !/^(?!\.\.?$)[\w.-]{1,160}$/.test(id))) return;
  const key = prWatchKey(pr.url, pr.number);
  if (!key) return;
  const watchNames = new Set<string>();
  // Bracket S4's asynchronous disk reads. A TTL cannot detect a newly installed watch.
  function signature() {
    const sidecars = service.listSessionIdsWithPrSidecar('active').sort();
    if (sidecars.length > 1024) throw new Error('Inbox sidecar limit');
    watchNames.clear();
    const watches = roots.map((root) => {
      const tmp = join(root, '.qwen', 'tmp');
      if (!stamp(tmp, true)) return null;
      return readdirSync(tmp)
        .filter((name) => STATE_FILE_RE.test(name))
        .sort()
        .map((name) => {
          if (watchNames.has(name)) throw new Error('Ambiguous Inbox watch');
          watchNames.add(name);
          return [name, stamp(join(tmp, name))];
        });
    });
    const live = bridge
      .listWorkspaceSessions(cwd)
      .filter(
        (row) =>
          ids.has(row.sessionId) ||
          row.prs?.some((p) => prWatchKey(p.url, p.number) === key),
      )
      .map((row) => {
        const { sessionId, workspaceCwd, isArchived, prs } = row;
        if (!ids.has(sessionId))
          return [
            sessionId,
            workspaceCwd,
            isArchived,
            prs?.filter((p) => prWatchKey(p.url, p.number) === key),
          ];
        return [
          sessionId,
          workspaceCwd,
          isArchived,
          prs,
          row.createdAt,
          row.activeWorkState,
          row.pendingInteractions,
          row.pendingInteractionCount,
          row.hasActivePrompt,
          row.pendingPromptCount,
          row.hasTurnError,
          row.hasRunningBackgroundTasks,
          row.isWaitingForPermission,
          row.isWaitingForUserQuestion,
          row.needsContinuation,
          row.retryStatus,
          row.scheduledTaskPending,
          row.worktree,
        ];
      });
    return JSON.stringify([
      stamp(membership, true),
      stamp(join(common!, 'config')),
      stamp(cron),
      watches,
      live,
      sidecars.map((id) => [
        id,
        stamp(service.getPrSessionPathForArchiveState(id, 'active')),
      ]),
      [...ids].map((id) => stamp(service.getSessionTranscriptPath(id))),
      bound && completedTurn && stamp(service.getPromptLedgerPath(bound)),
    ]);
  }
  const initial = signature();
  if (watchNames.size > 1024) return;
  if (stamp(membership, true) !== before) return;
  if (watchNames.size) {
    const { outcome, cacheable } = await runStatusAsync({ roots });
    if (
      !cacheable ||
      outcome.unreadable?.length ||
      outcome.watches.length !== watchNames.size ||
      outcome.watches.some(
        (w) =>
          !w.ended &&
          !w.stopped &&
          (ids.has(w.session) || prWatchKey(w.url, w.pr) === key),
      )
    )
      return;
  }
  const view = await inspectInboxPrRuntime(
    deps.registry,
    [workspaceId],
    workspaceId,
    pr,
    bound,
    deps.collectPrWatches,
  );
  if (!view || view.runtime !== runtime || view.developer !== developer) return;
  const states = [...ids].map((id) => view.status(id));
  if (states.some((s) => !s)) return;
  if (completedTurn) {
    const { turnId, promptId } = completedTurn;
    const boundStatus = bound ? view.status(bound) : undefined;
    if (
      !bound ||
      (boundStatus !== 'idle' && boundStatus !== 'cold') ||
      !stamp(service.getPromptLedgerPath(bound)) ||
      (await service.readSessionHeadOwnership(bound, 'active')) !== true
    )
      return;
    const records = await readPromptLedgerRecordsAsync(
      service.getPromptLedgerPath(bound),
      { maxBytes: RECONCILE_LEDGER_MAX_BYTES },
    );
    const turns = records
      .filter(isPromptLedgerTerminalRecord)
      .filter((t) => t.turnId === turnId);
    const completed = turns[0];
    if (turns.length !== 1 || completed?.terminal !== 'completed') return;
    const matches = records.filter((t) => t.promptId === promptId);
    if (
      matches.at(-1) !== completed ||
      matches.filter(isPromptLedgerTerminalRecord).length !== 1
    )
      return;
  }
  function current() {
    view!.assertCurrent();
    return (
      signature() === initial &&
      [...ids].every((id, i) => view!.status(id) === states[i])
    );
  }
  if (current()) return { ...view, current };
  return undefined;
}
