/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { AcpSessionBridge } from '../../acp-session-bridge.js';
import type { DaemonLogger } from '../../daemon-logger.js';
import { sendBridgeError } from '../../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../../workspace-registry.js';
import type { WorktreeStandbyPoolManager } from '../../worktree-standby-pool.js';
import { registerSessionRoutes } from '../session.js';
import {
  inspectWorktreeBaseFreshness,
  resolveDefaultWorktreeBase,
} from './worktree-default-base.js';

const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'worktree-default-base-')),
);
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

function initGitUser(cwd: string): void {
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'user.name', 'Test User');
  git(cwd, 'config', 'commit.gpgsign', 'false');
}

function commitFile(
  cwd: string,
  filename: string,
  content: string,
  message: string,
): string {
  writeFileSync(path.join(cwd, filename), content, 'utf8');
  git(cwd, 'add', filename);
  git(cwd, 'commit', '-q', '-m', message, '--no-verify');
  return git(cwd, 'rev-parse', 'HEAD');
}

interface RemoteRepoFixture {
  dir: string;
  bareRemote: string;
  pusherDir: string;
  repoDir: string;
  initialCommit: string;
  remoteCommit: string;
}

function makeRepoWithOrigin(options?: {
  defaultBranch?: string;
  remoteAheadCommits?: number;
  setOriginHead?: boolean;
}): RemoteRepoFixture {
  const defaultBranch = options?.defaultBranch ?? 'main';
  const remoteAheadCommits = options?.remoteAheadCommits ?? 2;
  const setOriginHead = options?.setOriginHead ?? true;

  const dir = mkdtempSync(path.join(tmpRoot, 'repo-'));
  const bareRemote = path.join(dir, 'origin.git');
  const pusherDir = path.join(dir, 'pusher');
  const repoDir = path.join(dir, 'local');

  mkdirSync(bareRemote, { recursive: true });
  git(bareRemote, 'init', '--bare', '-q', '-b', defaultBranch);

  mkdirSync(pusherDir, { recursive: true });
  git(pusherDir, 'init', '-q', '-b', defaultBranch);
  initGitUser(pusherDir);
  const initialCommit = commitFile(pusherDir, 'README.md', 'v1\n', 'init');
  git(pusherDir, 'remote', 'add', 'origin', bareRemote);
  git(pusherDir, 'push', '-q', '-u', 'origin', defaultBranch);

  git(dir, 'clone', '-q', bareRemote, repoDir);
  initGitUser(repoDir);

  let remoteCommit = initialCommit;
  for (let i = 1; i <= remoteAheadCommits; i++) {
    remoteCommit = commitFile(
      pusherDir,
      'README.md',
      `v${i + 1}\n`,
      `remote-${i}`,
    );
  }
  if (remoteAheadCommits > 0) {
    git(pusherDir, 'push', '-q', 'origin', defaultBranch);
  }
  git(repoDir, 'fetch', '-q', 'origin');

  if (!setOriginHead) {
    git(repoDir, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  }

  return {
    dir,
    bareRemote,
    pusherDir,
    repoDir,
    initialCommit,
    remoteCommit,
  };
}

function makeMockLogger() {
  const info = vi.fn();
  const warn = vi.fn();
  const daemonLog = {
    info,
    warn,
  } as unknown as Pick<DaemonLogger, 'info' | 'warn'>;
  return { daemonLog, info, warn };
}

describe('inspectWorktreeBaseFreshness', () => {
  it('prefers refs/remotes/origin/HEAD including custom default branch names', async () => {
    const fixture = makeRepoWithOrigin({
      defaultBranch: 'develop',
      remoteAheadCommits: 3,
      setOriginHead: true,
    });

    const freshness = await inspectWorktreeBaseFreshness(fixture.repoDir);
    expect(freshness).toEqual({
      headCommit: fixture.initialCommit,
      remoteDefaultRef: 'origin/develop',
      remoteDefaultBranch: 'develop',
      remoteDefaultCommit: fixture.remoteCommit,
      behindCount: 3,
      aheadCount: 0,
      isShallow: false,
      unrelatedHistories: false,
      stale: true,
    });
  });

  it('falls back to refs/remotes/origin/main and then origin/master when origin/HEAD is absent', async () => {
    const mainFixture = makeRepoWithOrigin({
      defaultBranch: 'main',
      remoteAheadCommits: 2,
      setOriginHead: false,
    });
    const mainFreshness = await inspectWorktreeBaseFreshness(
      mainFixture.repoDir,
    );
    expect(mainFreshness.remoteDefaultRef).toBe('origin/main');
    expect(mainFreshness.behindCount).toBe(2);
    expect(mainFreshness.aheadCount).toBe(0);
    expect(mainFreshness.stale).toBe(true);

    const masterFixture = makeRepoWithOrigin({
      defaultBranch: 'master',
      remoteAheadCommits: 1,
      setOriginHead: false,
    });
    const masterFreshness = await inspectWorktreeBaseFreshness(
      masterFixture.repoDir,
    );
    expect(masterFreshness.remoteDefaultRef).toBe('origin/master');
    expect(masterFreshness.behindCount).toBe(1);
    expect(masterFreshness.stale).toBe(true);
  });

  it('falls back to origin/main when origin/HEAD is dangling', async () => {
    const fixture = makeRepoWithOrigin({
      defaultBranch: 'main',
      remoteAheadCommits: 1,
      setOriginHead: true,
    });
    git(
      fixture.repoDir,
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/deleted-branch',
    );

    const freshness = await inspectWorktreeBaseFreshness(fixture.repoDir);
    expect(freshness.remoteDefaultRef).toBe('origin/main');
    expect(freshness.remoteDefaultCommit).toBe(fixture.remoteCommit);
    expect(freshness.behindCount).toBe(1);
  });

  it('reports up-to-date, ahead-only, and diverged states accurately', async () => {
    const upToDate = makeRepoWithOrigin({ remoteAheadCommits: 0 });
    expect(await inspectWorktreeBaseFreshness(upToDate.repoDir)).toMatchObject({
      behindCount: 0,
      aheadCount: 0,
      stale: false,
      unrelatedHistories: false,
    });

    const aheadOnly = makeRepoWithOrigin({ remoteAheadCommits: 0 });
    commitFile(aheadOnly.repoDir, 'local.txt', 'a\n', 'local-1');
    commitFile(aheadOnly.repoDir, 'local.txt', 'b\n', 'local-2');
    expect(await inspectWorktreeBaseFreshness(aheadOnly.repoDir)).toMatchObject(
      {
        behindCount: 0,
        aheadCount: 2,
        stale: false,
        unrelatedHistories: false,
      },
    );

    const diverged = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    commitFile(diverged.repoDir, 'local.txt', 'a\n', 'local-1');
    expect(await inspectWorktreeBaseFreshness(diverged.repoDir)).toMatchObject({
      behindCount: 2,
      aheadCount: 1,
      stale: true,
      unrelatedHistories: false,
    });
  });

  it('detects shallow clones with disjoint history boundaries as unrelatedHistories', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 0 });
    const shallowDir = path.join(fixture.dir, 'shallow');
    git(
      fixture.dir,
      'clone',
      '-q',
      '--depth=1',
      `file://${fixture.bareRemote}`,
      shallowDir,
    );
    commitFile(fixture.pusherDir, 'README.md', 'r2\n', 'r2');
    const newRemoteCommit = commitFile(
      fixture.pusherDir,
      'README.md',
      'r3\n',
      'r3',
    );
    git(fixture.pusherDir, 'push', '-q', 'origin', 'main');
    git(shallowDir, 'fetch', '-q', '--depth=1', 'origin', 'main');

    const freshness = await inspectWorktreeBaseFreshness(shallowDir);
    expect(freshness).toEqual({
      headCommit: fixture.initialCommit,
      remoteDefaultRef: 'origin/main',
      remoteDefaultBranch: 'main',
      remoteDefaultCommit: newRemoteCommit,
      isShallow: true,
      unrelatedHistories: true,
      stale: false,
    });
  });

  it('forces GIT_NO_LAZY_FETCH on worktree base git probes so partial clones stay local-only', async () => {
    if (process.platform === 'win32') return;
    const fixture = makeRepoWithOrigin();
    const binDir = mkdtempSync(path.join(tmpRoot, 'fake-git-'));
    const logFile = path.join(tmpRoot, `lazy-fetch-${randomUUID()}.log`);
    const fakeGit = path.join(binDir, 'git');
    writeFileSync(
      fakeGit,
      `#!/bin/sh\nprintf '%s\\n' "$GIT_NO_LAZY_FETCH" >> '${logFile}'\nexit 1\n`,
      'utf8',
    );
    chmodSync(fakeGit, 0o755);

    await inspectWorktreeBaseFreshness(fixture.repoDir, {
      env: { PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
    });

    const lines = readFileSync(logFile, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line === '1')).toBe(true);
  });

  it('fails open on repos without origin, non-git directories, broken .git, and missing git binary', async () => {
    const plainDir = mkdtempSync(path.join(tmpRoot, 'plain-'));
    git(plainDir, 'init', '-q', '-b', 'main');
    initGitUser(plainDir);
    const sha = commitFile(plainDir, 'a.txt', '1\n', 'init');
    expect(await inspectWorktreeBaseFreshness(plainDir)).toEqual({
      headCommit: sha,
      isShallow: false,
      unrelatedHistories: false,
      stale: false,
    });

    const nonGit = mkdtempSync(path.join(tmpRoot, 'nongit-'));
    expect(await inspectWorktreeBaseFreshness(nonGit)).toEqual({
      isShallow: false,
      unrelatedHistories: false,
      stale: false,
    });

    const brokenGit = mkdtempSync(path.join(tmpRoot, 'broken-'));
    writeFileSync(
      path.join(brokenGit, '.git'),
      'gitdir: /nonexistent-git-dir\n',
      'utf8',
    );
    expect(await inspectWorktreeBaseFreshness(brokenGit)).toEqual({
      isShallow: false,
      unrelatedHistories: false,
      stale: false,
    });

    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    const noGitBin = await inspectWorktreeBaseFreshness(fixture.repoDir, {
      headCommit: fixture.initialCommit,
      env: { PATH: '' },
    });
    expect(noGitBin).toEqual({
      headCommit: fixture.initialCommit,
      isShallow: false,
      unrelatedHistories: false,
      stale: false,
    });
  });
});

describe('resolveDefaultWorktreeBase safety invariants', () => {
  it('upgrades to remote default commit when all four safety invariants hold on default branch', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    const { daemonLog, info } = makeMockLogger();

    const result = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'main',
      daemonLog,
    });

    expect(result).toMatchObject({
      baseCommit: fixture.remoteCommit,
      baseBranch: 'main',
      upgradedToRemoteBase: true,
      carryDirtyState: false,
      freshness: {
        remoteDefaultRef: 'origin/main',
        behindCount: 2,
        aheadCount: 0,
        stale: true,
        unrelatedHistories: false,
      },
    });
    expect(info).toHaveBeenCalledWith(
      'upgraded default worktree base to remote default branch',
      expect.objectContaining({
        baseCommit: fixture.remoteCommit,
        behindCount: 2,
        remoteDefaultRef: 'origin/main',
      }),
    );
  });

  it('allows upgrade when only gitignored files exist in the workspace', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 1 });
    writeFileSync(
      path.join(fixture.repoDir, '.git', 'info', 'exclude'),
      'ignored-artifact.tmp\n',
      'utf8',
    );
    writeFileSync(
      path.join(fixture.repoDir, 'ignored-artifact.tmp'),
      'ok\n',
      'utf8',
    );

    const result = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'main',
    });

    expect(result.upgradedToRemoteBase).toBe(true);
    expect(result.baseCommit).toBe(fixture.remoteCommit);
    expect(result.carryDirtyState).toBe(false);
  });

  it('still recognizes the default branch when a tag with the same name exists', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 1 });
    git(fixture.repoDir, 'tag', 'main', fixture.initialCommit);

    const result = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'main',
    });

    expect(result.upgradedToRemoteBase).toBe(true);
    expect(result.baseCommit).toBe(fixture.remoteCommit);
    expect(result.baseBranch).toBe('main');
  });

  it('upgrades when detached HEAD points to the old local default branch or an older origin/main', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    git(fixture.repoDir, 'checkout', '-q', '--detach', 'main');

    const detachedLocalDefault = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'HEAD',
    });
    expect(detachedLocalDefault.upgradedToRemoteBase).toBe(true);
    expect(detachedLocalDefault.baseCommit).toBe(fixture.remoteCommit);
    expect(detachedLocalDefault.baseBranch).toBe('main');
    expect(detachedLocalDefault.carryDirtyState).toBe(false);

    // Also allow pure detached checkout with no local default branch.
    git(fixture.repoDir, 'branch', '-D', 'main');
    const detachedNoLocalMain = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'HEAD',
    });
    expect(detachedNoLocalMain.upgradedToRemoteBase).toBe(true);
    expect(detachedNoLocalMain.baseCommit).toBe(fixture.remoteCommit);
    expect(detachedNoLocalMain.baseBranch).toBe('main');
  });

  it('does not mistake a merged side branch for an old detached default', async () => {
    const { repoDir, pusherDir } = makeRepoWithOrigin();
    git(pusherDir, 'switch', '-qc', 'side', 'main~2');
    const side = commitFile(pusherDir, 'side.txt', 'side\n', 'side');
    git(pusherDir, 'switch', '-q', 'main');
    git(pusherDir, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    git(pusherDir, 'push', '-q', 'origin', 'main');
    git(repoDir, 'fetch', '-q', 'origin');
    for (const [commit, expected] of [
      [side, false],
      [git(repoDir, 'rev-parse', 'origin/main~1'), true],
    ] as const) {
      git(repoDir, 'checkout', '-q', '--detach', commit);
      const result = await resolveDefaultWorktreeBase({
        workspaceCwd: repoDir,
        headCommit: commit,
      });
      expect(result.upgradedToRemoteBase).toBe(expected);
    }
  });

  it('never upgrades when explicitBaseRef or explicitBranch is provided', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });

    const withBaseRef = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'main',
      explicitBaseRef: 'HEAD',
    });
    expect(withBaseRef.upgradedToRemoteBase).toBe(false);
    expect(withBaseRef.baseCommit).toBe(fixture.initialCommit);
    expect(withBaseRef.carryDirtyState).toBe(false);

    const withBranch = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'main',
      explicitBranch: 'feat/custom',
    });
    expect(withBranch.upgradedToRemoteBase).toBe(false);
    expect(withBranch.baseCommit).toBe(fixture.initialCommit);
    expect(withBranch.carryDirtyState).toBe(true);
  });

  it('never upgrades on a feature branch or detached HEAD pointing to a feature branch or older commit', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    git(fixture.repoDir, 'checkout', '-q', '-b', 'feat/work');

    const onFeatureBranch = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'feat/work',
    });
    expect(onFeatureBranch.upgradedToRemoteBase).toBe(false);
    expect(onFeatureBranch.baseCommit).toBe(fixture.initialCommit);
    expect(onFeatureBranch.baseBranch).toBe('feat/work');
    expect(onFeatureBranch.carryDirtyState).toBe(true);
    expect(onFeatureBranch.freshness.stale).toBe(true);

    // Advance local main one commit, then detach at initialCommit where feat/work still points.
    git(fixture.repoDir, 'checkout', '-q', 'main');
    const firstRemoteChild = git(fixture.repoDir, 'rev-parse', 'origin/main~1');
    git(fixture.repoDir, 'merge', '-q', '--ff-only', firstRemoteChild);
    git(fixture.repoDir, 'checkout', '-q', '--detach', 'feat/work');

    const detachedAtFeature = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'HEAD',
    });
    expect(detachedAtFeature.upgradedToRemoteBase).toBe(false);
    expect(detachedAtFeature.baseCommit).toBe(fixture.initialCommit);

    // Even after deleting feat/work, detached HEAD behind local main must stay at the intentionally checked-out older commit.
    git(fixture.repoDir, 'branch', '-D', 'feat/work');
    const detachedBehindLocalMain = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'HEAD',
    });
    expect(detachedBehindLocalMain.upgradedToRemoteBase).toBe(false);
    expect(detachedBehindLocalMain.baseCommit).toBe(fixture.initialCommit);
  });

  it('never upgrades when the main workspace has unstaged, staged, or untracked changes', async () => {
    const unstaged = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    writeFileSync(path.join(unstaged.repoDir, 'README.md'), 'dirty\n', 'utf8');
    const r1 = await resolveDefaultWorktreeBase({
      workspaceCwd: unstaged.repoDir,
      headCommit: unstaged.initialCommit,
      currentBranch: 'main',
    });
    expect(r1.upgradedToRemoteBase).toBe(false);
    expect(r1.baseCommit).toBe(unstaged.initialCommit);
    expect(r1.carryDirtyState).toBe(true);
    expect(r1.freshness.stale).toBe(true);

    const staged = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    writeFileSync(path.join(staged.repoDir, 'staged.txt'), 'staged\n', 'utf8');
    git(staged.repoDir, 'add', 'staged.txt');
    const r2 = await resolveDefaultWorktreeBase({
      workspaceCwd: staged.repoDir,
      headCommit: staged.initialCommit,
      currentBranch: 'main',
    });
    expect(r2.upgradedToRemoteBase).toBe(false);
    expect(r2.baseCommit).toBe(staged.initialCommit);
    expect(r2.carryDirtyState).toBe(true);

    const untracked = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    writeFileSync(
      path.join(untracked.repoDir, 'untracked.txt'),
      'new\n',
      'utf8',
    );
    const r3 = await resolveDefaultWorktreeBase({
      workspaceCwd: untracked.repoDir,
      headCommit: untracked.initialCommit,
      currentBranch: 'main',
    });
    expect(r3.upgradedToRemoteBase).toBe(false);
    expect(r3.baseCommit).toBe(untracked.initialCommit);
    expect(r3.carryDirtyState).toBe(true);
  });

  it('never upgrades when local main has ahead commits (never drops unpushed commits)', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    const localCommit = commitFile(
      fixture.repoDir,
      'local-only.txt',
      'keep me\n',
      'unpushed local commit',
    );
    const { daemonLog, info } = makeMockLogger();

    const result = await resolveDefaultWorktreeBase({
      workspaceCwd: fixture.repoDir,
      headCommit: localCommit,
      currentBranch: 'main',
      daemonLog,
    });

    expect(result.upgradedToRemoteBase).toBe(false);
    expect(result.baseCommit).toBe(localCommit);
    expect(result.carryDirtyState).toBe(true);
    expect(result.freshness).toMatchObject({
      behindCount: 2,
      aheadCount: 1,
      stale: true,
      unrelatedHistories: false,
    });
    expect(info).toHaveBeenCalledWith(
      'worktree base is behind remote default branch; keeping local HEAD',
      expect.objectContaining({
        aheadCount: 1,
        behindCount: 2,
        stale: true,
      }),
    );
  });

  it('never upgrades on shallow unrelated histories and logs a warning', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 0 });
    const shallowDir = path.join(fixture.dir, 'shallow');
    git(
      fixture.dir,
      'clone',
      '-q',
      '--depth=1',
      `file://${fixture.bareRemote}`,
      shallowDir,
    );
    commitFile(fixture.pusherDir, 'README.md', 'r2\n', 'r2');
    commitFile(fixture.pusherDir, 'README.md', 'r3\n', 'r3');
    git(fixture.pusherDir, 'push', '-q', 'origin', 'main');
    git(shallowDir, 'fetch', '-q', '--depth=1', 'origin', 'main');

    const { daemonLog, warn } = makeMockLogger();
    const result = await resolveDefaultWorktreeBase({
      workspaceCwd: shallowDir,
      headCommit: fixture.initialCommit,
      currentBranch: 'main',
      daemonLog,
    });

    expect(result.upgradedToRemoteBase).toBe(false);
    expect(result.baseCommit).toBe(fixture.initialCommit);
    expect(result.carryDirtyState).toBe(true);
    expect(result.freshness.isShallow).toBe(true);
    expect(result.freshness.unrelatedHistories).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      'worktree base has unrelated histories with remote default branch',
      expect.objectContaining({
        isShallow: true,
        unrelatedHistories: true,
      }),
    );
  });

  it('fails open to original headCommit when workspace is invalid or git fails', async () => {
    const missingDir = path.join(tmpRoot, 'does-not-exist');
    const result = await resolveDefaultWorktreeBase({
      workspaceCwd: missingDir,
      headCommit: 'a'.repeat(40),
      currentBranch: 'main',
    });

    expect(result.upgradedToRemoteBase).toBe(false);
    expect(result.baseCommit).toBe('a'.repeat(40));
    expect(result.baseBranch).toBe('main');
    expect(result.carryDirtyState).toBe(true);
  });
});

describe('POST /session default worktree base integration', () => {
  function makeRouteApp(
    repoRoot: string,
    opts?: {
      worktreeStandbyPools?: WorktreeStandbyPoolManager;
      daemonLog?: DaemonLogger;
    },
  ) {
    const dir = mkdtempSync(path.join(tmpRoot, 'route-'));
    const home = path.join(dir, 'home');
    const runtimeBaseDir = path.join(dir, 'storage');
    mkdirSync(home, { recursive: true });
    const sessionService = new SessionService(repoRoot, { runtimeBaseDir });
    const sessions = new Map<
      string,
      {
        sessionId: string;
        effectiveCwd: string;
        worktree?: { slug: string; path: string; branch: string };
        clientCount: number;
      }
    >();

    const bridge = {
      spawnOrAttach: async () => {
        const sessionId = randomUUID();
        sessions.set(sessionId, {
          sessionId,
          effectiveCwd: repoRoot,
          clientCount: 1,
        });
        return {
          sessionId,
          clientId: randomUUID(),
          attached: false,
          currentCwd: repoRoot,
          workspaceCwd: repoRoot,
        };
      },
      getSessionSummary: (id: string) => {
        const s = sessions.get(id);
        if (!s) throw new Error(`Session not found: ${id}`);
        return {
          sessionId: s.sessionId,
          workspaceCwd: repoRoot,
          hasActivePrompt: false,
          activePromptId: undefined,
          worktree: s.worktree,
        };
      },
      getSessionExecutionSnapshot: (id: string) => {
        const s = sessions.get(id);
        if (!s) throw new Error(`Session not found: ${id}`);
        return {
          sessionId: s.sessionId,
          workspaceCwd: repoRoot,
          effectiveCwd: s.effectiveCwd,
          worktree: s.worktree,
        };
      },
      listWorkspaceSessions: () => [...sessions.values()],
      hasAdmittedPrompt: () => false,
      changeSessionCwd: async (id: string, req: { path: string }) => {
        const s = sessions.get(id)!;
        const previousCwd = s.effectiveCwd;
        const landed = realpathSync(req.path);
        s.effectiveCwd = landed;
        return { previousCwd, newCwd: landed, warnings: [] };
      },
      setSessionWorktree: (
        id: string,
        wt: { slug: string; path: string; branch: string },
      ) => {
        const s = sessions.get(id);
        if (s) s.worktree = wt;
      },
      clearSessionWorktree: (id: string) => {
        const s = sessions.get(id);
        if (s) s.worktree = undefined;
      },
      setSessionBaseCommit: () => {},
      setSessionResetPending: () => true,
      clearSessionResetPending: () => {},
      isWorktreePathLive: () => false,
    } as unknown as AcpSessionBridge;

    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repoRoot,
      primary: true,
      trusted: true,
      removable: false,
      sessionRuntimeBaseDir: runtimeBaseDir,
      generationGuard: createWorkspaceGenerationGuard(),
      routeFileSystemFactory: { sshWorkspace: false },
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: {
          PATH: process.env['PATH'],
          HOME: home,
          USERPROFILE: home,
          QWEN_HOME: path.join(home, '.qwen'),
          QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
            dir,
            'missing-system-settings.json',
          ),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
            dir,
            'missing-system-defaults.json',
          ),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        },
      },
      bridge,
    } as unknown as WorkspaceRuntime;

    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([runtime]);
    registerSessionRoutes(app, {
      boundWorkspace: repoRoot,
      bridge,
      workspaceRegistry: registry,
      archiveCoordinator: {
        runSharedMany: async (_ids: string[], fn: () => Promise<unknown>) =>
          await fn(),
        assertNotTransitioning: () => {},
      } as unknown as Parameters<
        typeof registerSessionRoutes
      >[1]['archiveCoordinator'],
      mutate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
      sendBridgeError,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
      ...(opts?.worktreeStandbyPools !== undefined
        ? { worktreeStandbyPools: opts.worktreeStandbyPools }
        : {}),
      ...(opts?.daemonLog !== undefined ? { daemonLog: opts.daemonLog } : {}),
    });

    return { app, sessionService };
  }

  it('upgrades clean behind default-branch checkout to origin/main and forwards baseCommit to standby pool', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    const claimCalls: Array<Record<string, unknown>> = [];
    const warmCalls: Array<{
      cwd: string;
      options?: Record<string, unknown>;
    }> = [];
    const pools = {
      size: 1,
      claimForWorkspace: async (
        _cwd: string,
        options: Record<string, unknown>,
      ) => {
        claimCalls.push(options);
        return null;
      },
      warmForWorkspace: async (
        cwd: string,
        options?: Record<string, unknown>,
      ) => {
        warmCalls.push({ cwd, options });
      },
    } as unknown as WorktreeStandbyPoolManager;

    const { app, sessionService } = makeRouteApp(fixture.repoDir, {
      worktreeStandbyPools: pools,
    });

    const res = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'fresh-base' } });

    expect(res.status).toBe(200);
    const wtPath = res.body.worktree.path as string;
    expect(git(wtPath, 'rev-parse', 'HEAD')).toBe(fixture.remoteCommit);
    expect(readFileSync(path.join(wtPath, 'README.md'), 'utf8')).toBe('v3\n');
    expect(res.body.worktree.baseCommit).toBe(fixture.remoteCommit);
    expect(res.body.worktree.baseBranch).toBe('main');

    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]).toMatchObject({
      slug: 'fresh-base',
      baseCommit: fixture.remoteCommit,
      carryDirtyState: false,
      detached: true,
    });
    expect(warmCalls).toHaveLength(1);
    expect(warmCalls[0]?.options).toMatchObject({
      baseCommit: fixture.remoteCommit,
    });

    const sidecar = await readWorktreeSessionStrict(
      sessionService.getWorktreeSessionPath(res.body.sessionId as string),
    );
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBase).toBe(fixture.remoteCommit);
      expect(sidecar.session.originalBranch).toBe('main');
      expect(sidecar.session.originalHeadCommit).toBe(fixture.initialCommit);
    }
    const back = await request(app)
      .post(`/session/${res.body.sessionId}/worktree-handoff`)
      .send({ to: 'local' });
    expect(back.status).toBe(200);
    expect(back.body.worktree).toBeNull();
    expect(git(fixture.repoDir, 'rev-parse', 'HEAD')).toBe(
      fixture.initialCommit,
    );
  });

  it('preserves the source index lock refusal on a clean behind checkout', async () => {
    const { repoDir } = makeRepoWithOrigin();
    const { app } = makeRouteApp(repoDir);
    const lock = path.join(repoDir, '.git', 'index.lock');
    writeFileSync(lock, 'held');
    const res = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'locked' } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_git_locked');
    expect(readFileSync(lock, 'utf8')).toBe('held');
  });

  it('keeps local HEAD and carries dirty state when a behind default-branch checkout is dirty', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    writeFileSync(path.join(fixture.repoDir, 'dirty.txt'), 'untracked\n');
    const { app } = makeRouteApp(fixture.repoDir);

    const res = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'dirty-behind' } });

    expect(res.status).toBe(200);
    const wtPath = res.body.worktree.path as string;
    expect(git(wtPath, 'rev-parse', 'HEAD')).toBe(fixture.initialCommit);
    expect(existsSync(path.join(wtPath, 'dirty.txt'))).toBe(true);
    expect(res.body.worktree.baseCommit).toBe(fixture.initialCommit);
  });

  it('keeps local HEAD when on a behind feature branch or when explicit branch is requested', async () => {
    const fixture = makeRepoWithOrigin({ remoteAheadCommits: 2 });
    const { daemonLog, info } = makeMockLogger();
    const { app } = makeRouteApp(fixture.repoDir, {
      daemonLog: daemonLog as DaemonLogger,
    });

    const namedRes = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'explicit-branch', branch: 'feat/explicit' } });
    expect(namedRes.status).toBe(200);
    expect(
      git(namedRes.body.worktree.path as string, 'rev-parse', 'HEAD'),
    ).toBe(fixture.initialCommit);

    git(fixture.repoDir, 'checkout', '-q', '-b', 'feat/local');
    const featureRes = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'feature-head' } });
    expect(featureRes.status).toBe(200);
    expect(
      git(featureRes.body.worktree.path as string, 'rev-parse', 'HEAD'),
    ).toBe(fixture.initialCommit);
    expect(info).toHaveBeenCalledWith(
      'worktree base is behind remote default branch; keeping local HEAD',
      expect.objectContaining({
        currentBranch: 'feat/local',
        behindCount: 2,
        stale: true,
      }),
    );
  });
});
