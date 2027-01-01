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
  DEFAULT_WORKTREE_ROOT,
  InvalidWorktreeRootError,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import {
  artifactPathKey,
  DEFAULT_STORAGE_INVENTORY_MAX_DEPTH,
  DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
  DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES,
  InventoryBudget,
  isReclaimableWorktreeDirName,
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
  verifiedWorktreeGitDir,
} from '../workspace-route-runtime.js';
import {
  runWithWorkspaceRuntimeStorage,
  workspaceChatsDirs,
} from '../workspace-runtime-storage.js';
import { applyReadHeaders } from './workspace-file-read.js';

export function matchesWorktreePath(
  candidate: string,
  target: string,
  separator = path.sep,
): boolean {
  return (
    (separator === '\\' ? candidate.replaceAll('/', '\\') : candidate) ===
    target
  );
}

export function worktreePathKey(
  value: string,
  platform = process.platform,
): string {
  const pathModule = platform === 'win32' ? path.win32 : path;
  const resolved = pathModule.resolve(value);
  if (platform === 'darwin') return resolved.normalize('NFC').toLowerCase();
  if (platform === 'win32') return resolved.toLowerCase();
  return resolved;
}

async function readHistory(
  runtime: WorkspaceRuntime,
  targets: readonly string[],
  budget: InventoryBudget,
) {
  const targetKeys = new Set(targets.map((target) => worktreePathKey(target)));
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
        if (!targetKeys.has(worktreePathKey(session.worktreePath))) continue;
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
  const workspace = await realpath(runtime.workspaceCwd);
  const parsed = readRuntimeWorktreeRoot(runtime);
  const root = resolveContainedWorktreeRoot(
    workspace,
    parsed,
    path.join(repo, '.git'),
  );
  const canonical = await realpath(root).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return root;
      throw error;
    },
  );
  const target = path.join(canonical, name);
  const targets = [
    target,
    path.join(root, name),
    path.join(runtime.workspaceCwd, ...parsed.segments, name),
  ];
  if (!parsed.isDefault) {
    const defaultRoot = path.join(workspace, DEFAULT_WORKTREE_ROOT);
    if ((await realpath(defaultRoot).catch(() => null)) === canonical) {
      targets.push(
        path.join(defaultRoot, name),
        path.join(runtime.workspaceCwd, DEFAULT_WORKTREE_ROOT, name),
      );
    }
  }
  const history = await readHistory(runtime, targets, budget);
  const reasons = new Set<string>();
  if (!history) reasons.add('unknown');
  else {
    if (history.active + history.archived > 1) reasons.add('shared');
    if (history.active) reasons.add('active-binding');
  }
  const result = { history, dirty: null, bytes: null, reviewBytes: null };
  const unknown = (directory = 'unknown') => ({
    ...result,
    directory,
    reasons: [...reasons.add('unknown')],
  });
  if (
    canonical === workspace ||
    !isSubpath(workspace, canonical) ||
    isSubpath(path.join(workspace, '.git'), canonical)
  )
    return unknown();
  const stat = await lstat(target).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? null : undefined,
  );
  if (stat === null)
    return { ...result, directory: 'missing', reasons: [...reasons] };
  if (
    !stat?.isDirectory() ||
    (await realpath(target).catch(() => null)) !== target
  )
    return unknown();
  if (history?.removed) reasons.add('reused-path');
  const present = { ...result, directory: 'present' };
  if (!budget.canContinue()) return unknown('present');
  const env = runtime.env.effectiveEnv;
  const entries = await listGitWorktrees(runtime.workspaceCwd, env).catch(
    () => [],
  );
  const [entry, duplicate] = entries.filter((item) =>
    targets.some((candidate) => matchesWorktreePath(item.path, candidate)),
  );
  if (
    !entry ||
    duplicate ||
    entry.isMain ||
    entry.bare ||
    entry.prunable !== undefined ||
    !budget.canContinue() ||
    !(await lstat(path.join(target, '.git')).catch(() => null))?.isFile()
  ) {
    return unknown('present');
  }
  const gitDir = await verifiedWorktreeGitDir(runtime, workspace, target);
  if (!gitDir) return unknown('present');
  if (entry.locked !== undefined) reasons.add('locked');
  // Full Git status reads the entire stash log. Probe only this checkout's metadata.
  for (const marker of [
    'modules',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_LOG',
    'BISECT_START',
    'MERGE_AUTOSTASH',
  ]) {
    if (!budget.consume()) return unknown('present');
    try {
      await lstat(path.join(gitDir, marker));
      reasons.add(
        marker === 'modules' ? 'nested-repository' : 'operation-in-progress',
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        reasons.add('unknown');
    }
  }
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
        gitDir,
        workTree: target,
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
  if (measured && !reasons.size) {
    let hiddenIndex = false;
    const tracked = await streamGitRecords(
      target,
      [
        `--git-dir=${gitDir}`,
        `--work-tree=${target}`,
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        'ls-files',
        '--stage',
        '-v',
        '-z',
      ],
      (record) => {
        if (!budget.consume()) return true;
        const text = record.toString();
        const tag = text[0] ?? '';
        if (text[1] !== ' ') {
          hiddenIndex = true;
          return true;
        }
        if (tag === 'S' || (tag >= 'a' && tag <= 'z')) {
          hiddenIndex = true;
          return true;
        }
        const entry = text.slice(2);
        const tab = entry.indexOf('\t');
        if (tab < 0) {
          hiddenIndex = true;
          return true;
        }
        const file = artifactPathKey(entry.slice(tab + 1));
        const gitlink = entry.startsWith('160000 ');
        if (gitlink && measured.artifactParents.has(file)) return true;
        const parts = file.split('/');
        if (!gitlink) parts.pop();
        return parts.some((part) => isReclaimableWorktreeDirName(part));
      },
      env,
      { signal, timeoutMs: DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS },
    ).catch(() => null);
    if (hiddenIndex) reasons.add('unknown');
    if (tracked === null || !budget.canContinue()) reasons.add('unknown');
    else if (tracked && !hiddenIndex) reasons.add('tracked-artifacts');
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
        ).catch((error: unknown) =>
          error instanceof InvalidWorktreeRootError ? error : null,
        );
        if (controller.signal.aborted) return;
        runtime.generationGuard?.assertOpen();
        if (report instanceof InvalidWorktreeRootError) {
          res.status(400).json({ code: 'invalid_worktree_root' });
          return;
        }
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
