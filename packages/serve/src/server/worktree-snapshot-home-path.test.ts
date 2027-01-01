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
import { pruneWorktreeSnapshots } from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  prepareWorkspaceSnapshotRegistrationStore,
  withWorkspaceSnapshotConsumerMutation,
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

async function writeLegacySnapshot(
  root: string,
  target: ReturnType<typeof makeRetentionRepo>,
  sessionId: string,
): Promise<{ base: string; archivePath: string }> {
  const base = git(
    target.repo,
    'commit-tree',
    'HEAD^{tree}',
    '-p',
    'HEAD',
    '-m',
    'historical consumer',
  );
  target.head = base;
  const session = await makeRetainedSession(target, {
    slug: `legacy-${sessionId.slice(0, 8)}`,
    sessionId,
    dirty: true,
    activity: '2001-01-01T00:00:00Z',
  });
  const archiveDir = path.join(root, 'historical-consumer-storage', 'chats');
  const archivePath = path.join(
    archiveDir,
    `${sessionId}.older.worktree-snapshot.tar.gz`,
  );
  const metaPath = path.join(
    archiveDir,
    `${sessionId}.older.worktree-snapshot.json`,
  );
  await fs.promises.mkdir(archiveDir, { recursive: true });
  execFileSync('tar', [
    '-czf',
    archivePath,
    '-C',
    session.worktreePath,
    '--',
    'tracked.txt',
    'untracked.bin',
  ]);
  await fs.promises.chmod(archivePath, 0o600);
  const headCommit = git(session.worktreePath, 'rev-parse', 'HEAD');
  expect(headCommit).toBe(base);
  await fs.promises.writeFile(
    metaPath,
    `${JSON.stringify(
      {
        version: 3,
        sessionId,
        slug: session.sidecar.slug,
        baseCommit:
          session.sidecar.worktreeBase || session.sidecar.originalHeadCommit,
        headCommit,
        branch: session.sidecar.worktreeBranch,
        dirty: { tracked: 2, untracked: 1, deleted: ['delete-me.txt'] },
        createdAt: Date.now(),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600, flag: 'wx' },
  );
  await writeWorktreeSession(session.sidecarPath, {
    ...session.sidecar,
    worktreeRemoved: { archiveKey: path.basename(archivePath) },
  });
  git(target.repo, 'worktree', 'remove', '--force', session.worktreePath);
  expect(await anchorDetachedSnapshotCommit(target.repo, sessionId, base)).toBe(
    true,
  );
  return { base, archivePath };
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

it.each(['relative-qwen-home', ''])(
  'preserves legacy history and snapshots with QWEN_HOME %s',
  async (relativeHome) => {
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

    if (relativeHome === '') vi.stubEnv('HOME', target.home);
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
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      runtime,
      undefined,
      () => undefined,
    );

    const sessionId = '550e8400-e29b-41d4-a716-4466554400f1';
    const { base, archivePath } = await writeLegacySnapshot(
      root,
      target,
      sessionId,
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
        await pruneWorktreeSnapshots({
          directories: [],
          repoDir: target.repo,
          withSnapshotConsumers: async (operation) =>
            operation(directories, canUnanchor),
        });
      },
    );
    expect(
      git(target.repo, 'for-each-ref', '--format=%(objectname)', ref),
    ).toBe(base);
    git(target.repo, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, 'gc', '--aggressive', '--prune=now');
    expect(git(target.repo, 'cat-file', '-t', base)).toBe('commit');
    expect(
      execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' })
        .trim()
        .split('\n')
        .sort(),
    ).toEqual(['tracked.txt', 'untracked.bin']);
  },
);
