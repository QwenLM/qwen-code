/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, opendir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { Application } from 'express';
import { isStandbyWorktreeName } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { listGitWorktrees } from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import { streamGitRecords } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import {
  findGitRoot,
  NO_EXEC_CONFIG,
} from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  DEFAULT_STORAGE_INVENTORY_MAX_DEPTH,
  DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
  DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES,
  InventoryBudget,
  measureWorktreePreview,
} from '../daemon-storage-inventory.js';
import {
  readRuntimeWorktreeRoot,
  resolveContainedWorktreeRoot,
} from '../server/worktree-root.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
  verifyWorktreeRegistration,
} from '../workspace-route-runtime.js';
import {
  runWithWorkspaceRuntimeStorage,
  workspaceChatsDirs,
} from '../workspace-runtime-storage.js';
import { applyReadHeaders } from './workspace-file-read.js';

async function readHistory(
  runtime: WorkspaceRuntime,
  target: string,
  budget: InventoryBudget,
) {
  const counts = { active: 0, archived: 0, removed: 0 };
  for (const [index, dir] of workspaceChatsDirs(runtime).entries()) {
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory()) return null;
      for await (const file of await opendir(dir)) {
        if (!budget.consume()) return null;
        if (!file.name.endsWith('.worktree.json')) continue;
        const record = await readWorktreeSessionStrict(
          path.join(dir, file.name),
        );
        if (record.state !== 'valid') return null;
        const session = record.session;
        if (!path.isAbsolute(session.worktreePath)) return null;
        if (path.normalize(session.worktreePath) !== target) continue;
        if (session.worktreeRemoved) counts.removed++;
        else if (index === 0) counts.active++;
        else counts.archived++;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  return counts;
}

type CountLive = (
  registry: WorkspaceRegistry,
  target: string,
  consume: () => boolean,
) => Promise<{ sessions: number; unknown: number }>;

async function preview(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  name: string,
  signal: AbortSignal,
  countLive: CountLive,
) {
  const budget = new InventoryBudget({
    maxEntries: DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES,
    maxDepth: DEFAULT_STORAGE_INVENTORY_MAX_DEPTH,
    deadlineMs: Date.now() + DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
    now: Date.now,
    signal,
  });
  const base = findGitRoot(runtime.workspaceCwd);
  if (!base) return null;
  const repo = await realpath(base);
  const root = resolveContainedWorktreeRoot(
    repo,
    readRuntimeWorktreeRoot(runtime),
  );
  const target = path.join(root, name);
  const history = await readHistory(runtime, target, budget);
  const result = { history, dirty: null, bytes: null, reviewBytes: null };
  const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return { ...result, directory: 'missing' };
  if (!stat.isDirectory() || (await realpath(target)) !== target) return null;
  const present = { ...result, directory: 'present' };
  if (!budget.canContinue()) return { ...present, reasons: ['unknown'] };
  const env = runtime.env.effectiveEnv;
  const entries = await listGitWorktrees(runtime.workspaceCwd, env).catch(
    () => [],
  );
  const entry = entries.find((item) => item.path === target);
  if (
    !entry ||
    entry.isMain ||
    entry.bare ||
    entry.prunable !== undefined ||
    !budget.canContinue() ||
    !(await lstat(path.join(target, '.git')).catch(() => null))?.isFile() ||
    !(await verifyWorktreeRegistration(runtime, runtime.workspaceCwd, target))
  ) {
    return { ...present, reasons: ['unknown'] };
  }
  const reasons = new Set<string>();
  if (!history) reasons.add('unknown');
  else {
    if (history.active + history.archived > 1) reasons.add('shared');
    if (history.active) reasons.add('active-binding');
    if (history.removed) reasons.add('reused-path');
  }
  if (entry.locked !== undefined) reasons.add('locked');
  for (const workspace of registry.listAllEntries()) {
    if (!budget.consume()) break;
    const cwd = await realpath(workspace.workspaceCwd).catch(() => null);
    if (!cwd) reasons.add('unknown');
    else if (isSubpath(target, cwd)) reasons.add('registered-workspace');
    else if (
      workspace.workspaceCwd !== runtime.workspaceCwd &&
      isSubpath(repo, cwd)
    )
      reasons.add('shared-root');
  }
  const live = await countLive(registry, target, () => budget.consume());
  if (live.sessions) reasons.add('in-use');
  if (live.unknown) reasons.add('unknown');
  const status = budget.canContinue()
    ? await getGitWorkingTreeStatus(target, {
        env,
        lightweight: true,
        countHiddenUntracked: true,
      }).catch(() => null)
    : null;
  const dirty = status
    ? Boolean(
        status.staged ||
          status.unstaged ||
          status.untracked ||
          status.conflicted,
      )
    : null;
  if (!status?.hasHead) reasons.add('unknown');
  if (dirty) reasons.add('dirty');
  const measured = await measureWorktreePreview(target, stat, budget);
  if (!measured) reasons.add('unknown');
  if (measured?.reclaimableBytes && !reasons.size) {
    const tracked = await streamGitRecords(
      target,
      [
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        'ls-files',
        '-z',
        '--',
        ':(glob)**/dist/**',
        ':(glob)**/node_modules/**',
      ],
      () => true,
      env,
      { signal, timeoutMs: DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS },
    ).catch(() => null);
    if (tracked === null || !budget.canContinue()) reasons.add('unknown');
    else if (tracked) reasons.add('tracked-artifacts');
  }
  return {
    ...present,
    dirty,
    reasons: [...reasons],
    bytes: measured?.bytes ?? null,
    reviewBytes: measured && !reasons.size ? measured.reclaimableBytes : null,
  };
}

export function registerWorktreePreview(
  app: Application,
  registry: WorkspaceRegistry,
  countLive: CountLive,
): void {
  app.get(
    '/workspaces/:workspace/git/worktrees/storage-preview',
    async (req, res) => {
      const runtime = resolveTrustedRuntime(registry, req, res);
      if (!runtime) return;
      applyReadHeaders(res);
      const name = req.query['name'];
      if (
        Object.keys(req.query).length !== 1 ||
        typeof name !== 'string' ||
        !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(name) ||
        name.endsWith('.') ||
        isStandbyWorktreeName(name)
      ) {
        res.status(400).json({ code: 'invalid_worktree_name' });
        return;
      }
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        runtime.generationGuard?.assertOpen();
        const report = await runWithWorkspaceRuntimeStorage(runtime, () =>
          preview(runtime, registry, name, controller.signal, countLive),
        ).catch(() => null);
        if (controller.signal.aborted) return;
        runtime.generationGuard?.assertOpen();
        res.json({
          v: 1,
          name,
          ...(report ?? {
            directory: 'unknown',
            history: null,
            dirty: null,
            bytes: null,
            reviewBytes: null,
            reasons: ['unknown'],
          }),
        });
      } catch (error) {
        if (!sendGenerationClosedError(res, error)) res.sendStatus(500);
      }
    },
  );
}
