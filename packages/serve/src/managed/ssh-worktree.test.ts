/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeSshBootstrap } from '../managed-runtime-bootstrap.js';
import { pinHostMachineId } from '../managed-runtime-bootstrap.test-helper.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function setupRegisteredRepo(prefix: string) {
  const base = await makeTempDir(prefix);
  const stateDir = path.join(base, 'state');
  const rootsDir = path.join(base, 'work');
  const repoDir = path.join(rootsDir, 'repo');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  await fs.mkdir(path.join(repoDir, 'sub'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  await fs.writeFile(path.join(repoDir, '.gitignore'), 'ignored.log\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'sub', 'file.txt'), 'sub\n', 'utf8');
  git(repoDir, ['add', 'README.md', '.gitignore', 'sub/file.txt']);
  git(repoDir, ['commit', '-m', 'initial']);
  const headCommit = git(repoDir, ['rev-parse', 'HEAD']);

  const probed = await executeSshBootstrap({
    protocolVersion: 1,
    operation: 'probe',
    nodeId: 'build-01',
    stateDirectory: stateDir,
    root: rootsDir,
    allowedRoots: [rootsDir],
    cwdRelative: '.',
  });
  const identity = probed['identity'] as Record<string, unknown>;
  const marker = {
    version: 2,
    tenantId: 'tenant-1',
    storageId: 'st-1',
    registrationId: randomUUID(),
    ...identity,
  };
  await executeSshBootstrap({
    protocolVersion: 1,
    operation: 'register-storage',
    nodeId: 'build-01',
    stateDirectory: stateDir,
    root: rootsDir,
    allowedRoots: [rootsDir],
    identity,
    marker,
  });
  const baseRequest = {
    protocolVersion: 1,
    nodeId: 'build-01',
    stateDirectory: stateDir,
    root: rootsDir,
    allowedRoots: [rootsDir],
    identity,
    marker,
  };
  return { base, stateDir, rootsDir, repoDir, headCommit, baseRequest };
}

describe('managed-ssh-worktree', () => {
  beforeEach(() => {
    pinHostMachineId();
  });

  it('supports concurrent isolated SSH worktrees, sessionFileScope, cleanup blockers, and branch-preserving cleanup', async () => {
    const { repoDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-wt-');

    // Current branch and source resolution
    const cur = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-current-branch',
      cwdRelative: 'repo',
    });
    expect(cur['branch']).toBe('main');

    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    expect(source['repositoryRelative']).toBe('repo');
    expect(source['offset']).toBe('.');
    expect(source['commit']).toBe(headCommit);
    expect(source['branches']).toContain('main');

    // Private .qwen-managed-worktrees path is rejected as worktree source.
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-source',
        cwdRelative: '.qwen-managed-worktrees/wt_nested',
      }),
    ).rejects.toMatchObject({ code: 'worktree_source_private' });

    // Prepare 3 concurrent isolated worktrees.
    const plans = [1, 2, 3].map((i) => ({
      worktreeId: `wt_parallel_000${i}`,
      worktreeRoot: `.qwen-managed-worktrees/wt_parallel_000${i}`,
      cwdRelative: `.qwen-managed-worktrees/wt_parallel_000${i}`,
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: `worktree-managed-wt_parallel_000${i}`,
    }));
    const prepared = await Promise.all(
      plans.map((plan) =>
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
        }),
      ),
    );
    expect(prepared).toHaveLength(3);

    // Independent writes do not bleed across worktrees.
    const targets = prepared.map(
      (res) =>
        res['target'] as {
          canonicalPath: string;
          device: string;
          inode: string;
        },
    );
    await fs.writeFile(
      path.join(targets[0]!.canonicalPath, 'README.md'),
      'edited-in-1\n',
      'utf8',
    );
    expect(
      await fs.readFile(
        path.join(targets[1]!.canonicalPath, 'README.md'),
        'utf8',
      ),
    ).toBe('hello\n');
    expect(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(
      'hello\n',
    );

    // SSH probe with sessionFileScope reads inside worktree-1 and blocks escaping or mismatched identity.
    const validScope = {
      sessionId: 'sess-1',
      contextDigest: `sha256:${'a'.repeat(64)}`,
      worktreeId: plans[0]!.worktreeId,
      worktreeRevision: 1,
      cwdRelative: plans[0]!.cwdRelative,
      worktreeRootIdentity: {
        device: targets[0]!.device,
        inode: targets[0]!.inode,
      },
    };
    const fileRead = await executeSshBootstrap({
      ...baseRequest,
      operation: 'probe',
      cwdRelative: plans[0]!.cwdRelative,
      sessionFileScope: validScope,
      files: { protocolVersion: 1, operation: 'read', path: 'README.md' },
    });
    expect((fileRead['files'] as { text: string }).text).toBe('edited-in-1\n');
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'probe',
        cwdRelative: plans[0]!.cwdRelative,
        sessionFileScope: validScope,
        files: { protocolVersion: 1, operation: 'read', path: '../README.md' },
      }),
    ).rejects.toThrow();
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'probe',
        cwdRelative: plans[0]!.cwdRelative,
        sessionFileScope: {
          ...validScope,
          worktreeRootIdentity: {
            device: targets[0]!.device,
            inode: `${targets[0]!.inode}999`,
          },
        },
        files: { protocolVersion: 1, operation: 'read', path: 'README.md' },
      }),
    ).rejects.toThrow();

    // Tracked dirty change blocks cleanup.
    const dirtyRes = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(dirtyRes['blocker']).toBe('worktree_dirty');
    git(targets[0]!.canonicalPath, ['checkout', '--', 'README.md']);

    // Ignored file also blocks cleanup (--ignored=matching).
    await fs.writeFile(
      path.join(targets[0]!.canonicalPath, 'ignored.log'),
      'secret\n',
      'utf8',
    );
    const ignoredRes = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(ignoredRes['blocker']).toBe('worktree_dirty');
    await fs.rm(path.join(targets[0]!.canonicalPath, 'ignored.log'));

    // Assume-unchanged / skip-worktree index flags block cleanup.
    git(targets[0]!.canonicalPath, [
      'update-index',
      '--skip-worktree',
      'README.md',
    ]);
    const indexFlagRes = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(indexFlagRes['blocker']).toBe('worktree_index_flags');
    git(targets[0]!.canonicalPath, [
      'update-index',
      '--no-skip-worktree',
      'README.md',
    ]);

    // Git busy lock sentinel blocks cleanup.
    const gitdir0 = prepared[0]!['gitdir'] as string;
    const lockFile = path.join(gitdir0, 'index.lock');
    await fs.writeFile(lockFile, 'lock', 'utf8');
    const busyRes = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(busyRes['blocker']).toBe('worktree_git_busy');
    await fs.rm(lockFile);

    // Nested .git directory blocks cleanup.
    const nestedGit = path.join(targets[0]!.canonicalPath, 'nested', '.git');
    await fs.mkdir(nestedGit, { recursive: true });
    const nestedRes = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(nestedRes['blocker']).toBe('worktree_nested_repository');
    await fs.rm(path.join(targets[0]!.canonicalPath, 'nested'), {
      recursive: true,
      force: true,
    });

    // Detached unretained commit blocks cleanup; committing on the worktree branch is retained and cleanable.
    git(targets[0]!.canonicalPath, ['checkout', '--detach']);
    await fs.writeFile(
      path.join(targets[0]!.canonicalPath, 'README.md'),
      'detached-work\n',
      'utf8',
    );
    git(targets[0]!.canonicalPath, ['commit', '-am', 'detached']);
    const unretainedRes = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(unretainedRes['blocker']).toBe('worktree_unretained_commit');

    // Attach work to the managed branch: checkout is clean and retained, cleanup removes checkout and keeps branch.
    git(targets[0]!.canonicalPath, ['checkout', '-B', plans[0]!.branch]);
    const cleaned = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(cleaned['removed']).toBe(true);
    const branchAfterCleanup = git(repoDir, [
      'for-each-ref',
      '--format=%(refname:short)',
      `refs/heads/${plans[0]!.branch}`,
    ]);
    expect(branchAfterCleanup).toBe(plans[0]!.branch);

    // Re-preparing the same cleaned worktree id is refused: its completion
    // record is preserved (local ownership parity).
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan: plans[0],
      }),
    ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });

    // A fresh id whose allocated branch already exists is a branch conflict.
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan: {
          ...plans[0],
          worktreeId: 'wt_parallel_0009',
          worktreeRoot: '.qwen-managed-worktrees/wt_parallel_0009',
          cwdRelative: '.qwen-managed-worktrees/wt_parallel_0009',
        },
      }),
    ).rejects.toMatchObject({ code: 'worktree_branch_conflict' });
  });

  it('validates raw baseRef bytes, rejects revision expressions, and preserves non-breaking spaces in branch names', async () => {
    const { repoDir, baseRequest } = await setupRegisteredRepo('qwen-ssh-ref-');
    const nbspBranch = 'release\u00a0';
    git(repoDir, ['checkout', '-b', nbspBranch]);
    await fs.writeFile(path.join(repoDir, 'README.md'), 'nbsp\n', 'utf8');
    git(repoDir, ['commit', '-am', 'nbsp commit']);
    const nbspCommit = git(repoDir, ['rev-parse', 'HEAD']);

    const cur = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-current-branch',
      cwdRelative: 'repo',
    });
    expect(cur['branch']).toBe(nbspBranch);

    const sourceNbsp = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
      baseRef: nbspBranch,
    });
    expect(sourceNbsp['commit']).toBe(nbspCommit);
    expect(sourceNbsp['branches']).toContain(nbspBranch);

    for (const invalidRef of [
      'main\n',
      '-main',
      'main..HEAD',
      'HEAD~1',
      'HEAD^',
    ]) {
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-source',
          cwdRelative: 'repo',
          baseRef: invalidRef,
        }),
      ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
    }

    // Missing subdirectory at older commit fails with worktree_directory_missing.
    git(repoDir, ['checkout', 'main']);
    const mainCommit = git(repoDir, ['rev-parse', 'HEAD']);
    await fs.mkdir(path.join(repoDir, 'later-dir'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'later-dir', 'a.txt'), 'a\n', 'utf8');
    git(repoDir, ['add', 'later-dir/a.txt']);
    git(repoDir, ['commit', '-m', 'add later-dir']);
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-source',
        cwdRelative: 'repo/later-dir',
        baseRef: mainCommit,
      }),
    ).rejects.toMatchObject({ code: 'worktree_directory_missing' });
  });

  it('streams large git indexes (>4 MiB ls-files output) without maxBuffer overflow', async () => {
    const { repoDir, baseRequest } = await setupRegisteredRepo('qwen-ssh-big-');
    const dirName =
      'very-long-directory-segment-for-streaming-index-verification-1234567890';
    const count = 12_002;
    const bulkDir = path.join(repoDir, dirName);
    await fs.mkdir(bulkDir, { recursive: true });
    const blobSha = git(repoDir, ['hash-object', '-w', '--stdin']);
    const entries: string[] = [];
    for (let i = 0; i < count; i++) {
      entries.push(
        `100644 ${blobSha}\t${dirName}/file-${String(i).padStart(5, '0')}.txt`,
      );
    }
    execFileSync('git', ['update-index', '--index-info'], {
      cwd: repoDir,
      input: entries.join('\n') + '\n',
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    });
    git(repoDir, ['checkout', '--', dirName]);
    git(repoDir, ['commit', '-m', 'large index']);
    const headCommit = git(repoDir, ['rev-parse', 'HEAD']);

    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    const plan = {
      worktreeId: 'wt_large_index_1',
      worktreeRoot: '.qwen-managed-worktrees/wt_large_index_1',
      cwdRelative: '.qwen-managed-worktrees/wt_large_index_1',
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: 'worktree-managed-wt_large_index_1',
    };
    const prepared = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-prepare',
      plan,
    });
    const cleanBlocker = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan,
      savedIdentity: prepared,
    });
    expect(cleanBlocker['blocker']).toBeNull();

    const targetPath = (prepared['target'] as { canonicalPath: string })
      .canonicalPath;
    git(targetPath, [
      'update-index',
      '--skip-worktree',
      `${dirName}/file-${String(count - 1).padStart(5, '0')}.txt`,
    ]);
    const tailFlagBlocker = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan,
      savedIdentity: prepared,
    });
    expect(tailFlagBlocker['blocker']).toBe('worktree_index_flags');
  }, 60_000);

  it('neutralizes repository hooks/fsmonitor and refuses filters/includes (local parity)', async () => {
    const { repoDir, rootsDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-hostile-');
    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    const plan = {
      worktreeId: 'wt_hostile_0001',
      worktreeRoot: '.qwen-managed-worktrees/wt_hostile_0001',
      cwdRelative: '.qwen-managed-worktrees/wt_hostile_0001',
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: 'worktree-managed-wt_hostile_0001',
    };

    // Hostile post-checkout hook and fsmonitor must never run.
    const hookSentinel = path.join(rootsDir, 'hook-ran');
    const fsSentinel = path.join(rootsDir, 'fsmonitor-ran');
    const hooksDir = path.join(repoDir, '.git', 'hooks');
    await fs.mkdir(hooksDir, { recursive: true });
    await fs.writeFile(
      path.join(hooksDir, 'post-checkout'),
      `#!/bin/sh\necho ran > '${hookSentinel}'\n`,
      { mode: 0o755 },
    );
    const fsmonitorScript = path.join(rootsDir, 'fsmonitor.sh');
    await fs.writeFile(
      fsmonitorScript,
      `#!/bin/sh\necho ran > '${fsSentinel}'\n`,
      { mode: 0o755 },
    );
    git(repoDir, ['config', 'core.fsmonitor', fsmonitorScript]);

    const prepared = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-prepare',
      plan,
    });
    expect(prepared['gitdir']).toBeTruthy();
    await expect(fs.lstat(hookSentinel)).rejects.toThrow();
    await expect(fs.lstat(fsSentinel)).rejects.toThrow();

    // A smudge filter section is refused before any checkout.
    git(repoDir, ['config', 'filter.evil.smudge', 'cat']);
    await fs.writeFile(
      path.join(repoDir, '.gitattributes'),
      '*.txt filter=evil\n',
      'utf8',
    );
    git(repoDir, ['add', '.gitattributes']);
    git(repoDir, ['commit', '-m', 'attributes']);
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-source',
        cwdRelative: 'repo',
      }),
    ).rejects.toMatchObject({ code: 'worktree_config_unsupported' });

    // An include that could hide program-naming keys is refused too.
    git(repoDir, ['config', '--unset', 'filter.evil.smudge']);
    const includeFile = path.join(rootsDir, 'extra.config');
    await fs.writeFile(includeFile, '[core]\n\tpager = cat\n', 'utf8');
    git(repoDir, ['config', 'include.path', includeFile]);
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-source',
        cwdRelative: 'repo',
      }),
    ).rejects.toMatchObject({ code: 'worktree_config_unsupported' });
  });

  it('refuses to adopt or remove a pre-existing worktree without an ownership marker', async () => {
    const { repoDir, rootsDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-adopt-');
    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    const target = path.join(
      rootsDir,
      '.qwen-managed-worktrees',
      'wt_adopt_0001',
    );
    await fs.mkdir(path.dirname(target), { recursive: true });
    git(repoDir, [
      'worktree',
      'add',
      '-b',
      'preexisting-branch',
      '--',
      target,
      headCommit,
    ]);
    const plan = {
      worktreeId: 'wt_adopt_0001',
      worktreeRoot: '.qwen-managed-worktrees/wt_adopt_0001',
      cwdRelative: '.qwen-managed-worktrees/wt_adopt_0001',
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: 'worktree-managed-wt_adopt_0001',
    };
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan,
      }),
    ).rejects.toMatchObject({ code: 'worktree_path_conflict' });
    expect((await fs.lstat(target)).isDirectory()).toBe(true);

    const blocker = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan,
    });
    expect(blocker['blocker']).toBe('worktree_identity_conflict');
    const cleanup = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup',
      plan,
    });
    expect(cleanup['removed']).toBe(false);
    expect((await fs.lstat(target)).isDirectory()).toBe(true);
  });

  it('refuses a repository located at the storage root (local layout parity)', async () => {
    const base = await makeTempDir('qwen-ssh-rootrepo-');
    const stateDir = path.join(base, 'state');
    const repoDir = path.join(base, 'repo');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(repoDir, { recursive: true });
    git(repoDir, ['init', '-b', 'main']);
    await fs.writeFile(path.join(repoDir, 'README.md'), 'v1\n', 'utf8');
    git(repoDir, ['add', 'README.md']);
    git(repoDir, ['commit', '-m', 'init']);
    const probed = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [repoDir],
      cwdRelative: '.',
    });
    const identity = probed['identity'] as Record<string, unknown>;
    const marker = {
      version: 2,
      tenantId: 'tenant-1',
      storageId: 'st-1',
      registrationId: randomUUID(),
      ...identity,
    };
    await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'register-storage',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [repoDir],
      identity,
      marker,
    });
    const req = {
      protocolVersion: 1,
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [repoDir],
      identity,
      marker,
    };
    await expect(
      executeSshBootstrap({
        ...req,
        operation: 'worktree-source',
        cwdRelative: '.',
      }),
    ).rejects.toMatchObject({ code: 'worktree_layout_unsupported' });
  });

  it('refuses prepare after the source repository is replaced, creating nothing', async () => {
    const { repoDir, rootsDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-reinit-');
    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    const planFor = (id: string) => ({
      worktreeId: id,
      worktreeRoot: `.qwen-managed-worktrees/${id}`,
      cwdRelative: `.qwen-managed-worktrees/${id}`,
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: `worktree-managed-${id}`,
    });
    const expectNothingCreated = async (id: string) => {
      await expect(
        fs.lstat(path.join(rootsDir, '.qwen-managed-worktrees', id)),
      ).rejects.toThrow();
      expect(
        git(repoDir, [
          'for-each-ref',
          '--format=%(refname)',
          `refs/heads/worktree-managed-${id}`,
        ]),
      ).toBe('');
      expect(git(repoDir, ['worktree', 'list', '--porcelain'])).not.toContain(
        id,
      );
    };

    // A replacement repository that still holds the allocated commit: without
    // the source anchor the checkout would land in the wrong repository.
    const cloneDir = path.join(rootsDir, 'clone');
    git(rootsDir, ['clone', '-q', repoDir, cloneDir]);
    await fs.rm(path.join(repoDir, '.git'), { recursive: true, force: true });
    await fs.rename(path.join(cloneDir, '.git'), path.join(repoDir, '.git'));
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan: planFor('wt_replaced_0001'),
      }),
    ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
    await expectNothingCreated('wt_replaced_0001');

    // Re-init at the same path can be handed the very same device/inode, so the
    // anchor must include birth time (local fileKey:creationTime parity).
    await fs.rm(path.join(repoDir, '.git'), { recursive: true, force: true });
    git(repoDir, ['init', '-b', 'main']);
    await fs.writeFile(path.join(repoDir, 'README.md'), 'reinit\n', 'utf8');
    git(repoDir, ['add', 'README.md']);
    git(repoDir, ['commit', '-m', 'reinit']);
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan: planFor('wt_reinit_0002'),
      }),
    ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
    await expectNothingCreated('wt_reinit_0002');
  });

  it('reports a dangling registration and never prunes other sessions worktrees', async () => {
    const { repoDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-dangling-');
    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    const plans = [1, 2].map((i) => ({
      worktreeId: `wt_dangling_000${i}`,
      worktreeRoot: `.qwen-managed-worktrees/wt_dangling_000${i}`,
      cwdRelative: `.qwen-managed-worktrees/wt_dangling_000${i}`,
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: `worktree-managed-wt_dangling_000${i}`,
    }));
    const prepared = await Promise.all(
      plans.map((plan) =>
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
        }),
      ),
    );
    for (const res of prepared) {
      await fs.rm((res['target'] as { canonicalPath: string }).canonicalPath, {
        recursive: true,
        force: true,
      });
    }

    const blocker = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(blocker['blocker']).toBe('worktree_registration_incomplete');
    const cleanup = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup',
      plan: plans[0],
      savedIdentity: prepared[0],
    });
    expect(cleanup['removed']).toBe(false);
    expect(cleanup['blocker']).toBe('worktree_registration_incomplete');

    // Both registrations survive: cleanup must not prune repository-wide.
    const listed = git(repoDir, ['worktree', 'list', '--porcelain']);
    expect(listed).toContain('wt_dangling_0001');
    expect(listed).toContain('wt_dangling_0002');
  });

  it('treats a worktree closed before its first prepare as absent and cleans it idempotently', async () => {
    const { rootsDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-never-');
    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    const plan = {
      worktreeId: 'wt_never_0001',
      worktreeRoot: '.qwen-managed-worktrees/wt_never_0001',
      cwdRelative: '.qwen-managed-worktrees/wt_never_0001',
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: 'worktree-managed-wt_never_0001',
    };

    const verified = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-verify',
      plan,
    });
    expect(verified['exists']).toBe(false);
    const blocker = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup-blocker',
      plan,
    });
    expect(blocker['blocker']).toBeNull();
    const cleanup = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup',
      plan,
    });
    expect(cleanup['removed']).toBe(true);

    // A directory without ownership proof is still refused, never treated as
    // an uncreated worktree.
    const foreignRoot = '.qwen-managed-worktrees/wt_never_0002';
    await fs.mkdir(path.join(rootsDir, foreignRoot), { recursive: true });
    const plan2 = {
      ...plan,
      worktreeId: 'wt_never_0002',
      worktreeRoot: foreignRoot,
      cwdRelative: foreignRoot,
      branch: 'worktree-managed-wt_never_0002',
    };
    await expect(
      executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-verify',
        plan: plan2,
      }),
    ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
    const cleanup2 = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup',
      plan: plan2,
    });
    expect(cleanup2['removed']).toBe(false);
    expect(cleanup2['blocker']).toBe('worktree_identity_conflict');
    await expect(
      fs.lstat(path.join(rootsDir, foreignRoot)),
    ).resolves.toBeDefined();
  });

  it('verifies and cleans up a checkout after the source linked worktree is removed', async () => {
    const { repoDir, rootsDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-srcgone-');
    const linked = path.join(rootsDir, 'src-linked');
    git(repoDir, [
      'worktree',
      'add',
      '-b',
      'linked-source',
      '--',
      linked,
      headCommit,
    ]);
    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'src-linked',
    });
    expect(source['repositoryRelative']).toBe('src-linked');
    const plan = {
      worktreeId: 'wt_srcgone_0001',
      worktreeRoot: '.qwen-managed-worktrees/wt_srcgone_0001',
      cwdRelative: '.qwen-managed-worktrees/wt_srcgone_0001',
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: 'worktree-managed-wt_srcgone_0001',
    };
    const prepared = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-prepare',
      plan,
    });
    expect(
      (
        await executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan,
          savedIdentity: prepared,
        })
      )['exists'],
    ).toBe(true);
    expect(
      (
        await executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-cleanup-blocker',
          plan,
          savedIdentity: prepared,
        })
      )['blocker'],
    ).toBeNull();

    git(repoDir, ['worktree', 'remove', '--', linked]);

    expect(
      (
        await executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan,
          savedIdentity: prepared,
        })
      )['exists'],
    ).toBe(true);
    expect(
      (
        await executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-cleanup-blocker',
          plan,
          savedIdentity: prepared,
        })
      )['blocker'],
    ).toBeNull();
    const cleanup = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-cleanup',
      plan,
      savedIdentity: prepared,
    });
    expect(cleanup['removed']).toBe(true);
    expect(
      git(repoDir, [
        'for-each-ref',
        '--format=%(refname:short)',
        `refs/heads/${plan.branch}`,
      ]),
    ).toBe(plan.branch);
  });

  it('records a step lease and issues a stop proof bound to the step', async () => {
    const { rootsDir, headCommit, baseRequest } =
      await setupRegisteredRepo('qwen-ssh-step-');
    const source = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-source',
      cwdRelative: 'repo',
    });
    const plan = {
      worktreeId: 'wt_step_0001',
      worktreeRoot: '.qwen-managed-worktrees/wt_step_0001',
      cwdRelative: '.qwen-managed-worktrees/wt_step_0001',
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: headCommit,
      branch: 'worktree-managed-wt_step_0001',
    };
    const step = { generation: 7, execution: 'exec-0001' };
    await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-prepare',
      plan,
      step,
    });
    const leaseFile = path.join(
      rootsDir,
      '.qwen-managed-worktrees',
      `${plan.worktreeId}.step`,
    );
    await expect(fs.lstat(leaseFile)).rejects.toThrow();

    const noLease = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-stop-proof',
      plan,
      step,
    });
    expect(noLease['stopped']).toBe(true);
    expect(noLease['reason']).toBe('no-lease');
    expect(noLease['nodeId']).toBe('build-01');
    expect(noLease['hostId']).toBe(
      (baseRequest.identity as Record<string, unknown>)['hostId'],
    );
    expect(noLease['generation']).toBe(7);
    expect(noLease['execution']).toBe('exec-0001');
    expect(noLease['lease']).toBeNull();

    const lease = (pid: number, execution: string, generation: number) =>
      JSON.stringify({
        version: 1,
        worktreeId: plan.worktreeId,
        generation,
        execution,
        pid,
        bootId: null,
        processStart: null,
      });
    await fs.writeFile(leaseFile, lease(process.pid, 'exec-0001', 7));
    const running = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-stop-proof',
      plan,
      step,
    });
    expect(running['stopped']).toBe(false);
    expect(running['reason']).toBe('running');

    await fs.writeFile(leaseFile, lease(99999999, 'exec-0001', 7));
    const gone = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-stop-proof',
      plan,
      step,
    });
    expect(gone['stopped']).toBe(true);
    expect(gone['reason']).toBe('process-gone');
    expect((gone['lease'] as Record<string, unknown>)['execution']).toBe(
      'exec-0001',
    );

    await fs.writeFile(leaseFile, lease(99999999, 'exec-other', 8));
    const unbound = await executeSshBootstrap({
      ...baseRequest,
      operation: 'worktree-stop-proof',
      plan,
      step,
    });
    expect(unbound['stopped']).toBe(false);
    expect(unbound['reason']).toBe('unbound-lease');
    await fs.unlink(leaseFile);
  });
});
