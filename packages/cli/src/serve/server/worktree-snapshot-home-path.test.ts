/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { anchorDetachedSnapshotCommit } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { unanchorDetachedSnapshotCommitWithRestore } from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import { makeRetentionRepo } from '../../test-utils/worktree-session-retention-fixtures.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  prepareWorkspaceSnapshotRegistrationStore,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';

function git(repository: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repository,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: repository,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const originalCwd = process.cwd();
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(originalCwd);
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('uses the registration store location for a relative QWEN_HOME', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-relative-snapshot-home-'),
  );
  roots.push(root);
  const target = makeRetentionRepo(root, 'primary');
  const launch = path.join(root, 'launch');
  const formerWorkspace = path.join(root, 'former-workspace');
  fs.mkdirSync(launch, { recursive: true });
  fs.mkdirSync(formerWorkspace, { recursive: true });
  process.chdir(launch);

  const relativeHome = 'relative-qwen-home';
  vi.stubEnv('QWEN_HOME', relativeHome);
  const legacyStore = new WorkspaceRegistrationStore(target.repo);
  fs.mkdirSync(path.dirname(legacyStore.filePath), { recursive: true });
  await legacyStore.add(formerWorkspace);
  await legacyStore.recordSnapshotConsumerHistoryUnavailable();
  expect((await legacyStore.readSnapshotConsumerHistory()).complete).toBe(
    false,
  );

  const runtime = {
    ...target.runtime,
    env: {
      ...target.runtime.env,
      effectiveEnv: {
        ...target.runtime.env.effectiveEnv,
        QWEN_HOME: relativeHome,
      },
    },
  };
  const registry = createWorkspaceRegistry([runtime]);

  const sessionId = '550e8400-e29b-41d4-a716-4466554400f1';
  const worktree = path.join(root, 'detached-legacy');
  git(target.repo, 'worktree', 'add', '--detach', worktree);
  fs.writeFileSync(path.join(worktree, 'recover.txt'), 'recover\n');
  git(worktree, 'add', '.');
  git(
    worktree,
    '-c',
    'user.name=Rig',
    '-c',
    'user.email=rig@example.invalid',
    'commit',
    '-qm',
    'legacy base',
    '--no-verify',
  );
  const base = git(worktree, 'rev-parse', 'HEAD');
  git(target.repo, 'worktree', 'remove', '--force', worktree);
  expect(await anchorDetachedSnapshotCommit(target.repo, sessionId, base)).toBe(
    true,
  );
  const ref = `refs/qwen-worktree-snapshots/${sessionId}`;

  const historyStore = prepareWorkspaceSnapshotRegistrationStore(registry);
  expect(historyStore?.filePath).toBe(legacyStore.filePath);
  expect(historyStore?.filePath).not.toContain(
    path.join(target.repo, relativeHome),
  );
  expect((await historyStore?.readSnapshotConsumerHistory())?.complete).toBe(
    false,
  );

  await withWorkspaceSnapshotConsumers(
    registry,
    target.repo,
    async (directories, canUnanchor) => {
      expect(directories).toBeUndefined();
      expect(canUnanchor()).toBe(false);
      await unanchorDetachedSnapshotCommitWithRestore(
        target.repo,
        sessionId,
        canUnanchor,
      );
    },
  );
  expect(git(target.repo, 'for-each-ref', '--format=%(objectname)', ref)).toBe(
    base,
  );
});
