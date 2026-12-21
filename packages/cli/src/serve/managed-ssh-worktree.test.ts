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
import { afterEach, describe, expect, it } from 'vitest';
import { executeSshBootstrap } from './managed-runtime-bootstrap.js';

const tempDirs: string[] = [];

afterEach(async () => {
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

describe('executeSshBootstrap remote session worktrees (S2)', () => {
  it('runs concurrent isolated worktrees, enforces SSH sessionFileScope, checks blockers, and cleans up', async () => {
    const base = await makeTempDir('qwen-ssh-wt-');
    const stateDir = path.join(base, 'state');
    const rootsDir = path.join(base, 'work');
    const repoDir = path.join(rootsDir, 'repo');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(repoDir, { recursive: true });

    git(repoDir, ['init', '-b', 'main']);
    await fs.writeFile(path.join(repoDir, 'README.md'), 'initial\n', 'utf8');
    git(repoDir, ['add', 'README.md']);
    git(repoDir, ['commit', '-m', 'init']);

    // Probe + register SSH storage marker
    const probed = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [rootsDir],
      cwdRelative: '.',
    });
    const identity = probed['identity'] as Record<string, unknown>;
    const marker = {
      version: 2,
      tenantId: 'tenant-1',
      storageId: 'st-ssh-1',
      registrationId: randomUUID(),
      ...identity,
    };
    await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'register-storage',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
    });

    const baseReq = {
      protocolVersion: 1,
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
    };

    const branchInfo = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-current-branch',
      cwdRelative: '.',
    });
    expect(branchInfo['branch']).toBe('main');

    const source = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-source',
      cwdRelative: '.',
    });
    expect(source['repositoryRelative']).toBe('.');
    expect(source['offset']).toBe('.');
    expect(source['branches']).toContain('main');
    const localMainSource = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-source',
      cwdRelative: '.',
      baseRef: 'main',
      preferRemoteRef: false,
    });
    expect(localMainSource['commit']).toBe(source['commit']);

    // Prepare 3 isolated worktrees concurrently on the same SSH repository
    const ids = ['wt_a', 'wt_b', 'wt_c'];
    const plans = ids.map((id) => ({
      worktreeId: id,
      worktreeRoot: `.qwen-managed-worktrees/${id}`,
      cwdRelative: `.qwen-managed-worktrees/${id}`,
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: source['commit'],
      branch: `worktree-managed-${id}`,
    }));

    const prepared = await Promise.all(
      plans.map((plan) =>
        executeSshBootstrap({
          ...baseReq,
          operation: 'worktree-prepare',
          plan,
        }),
      ),
    );

    const canonicalRepo = await fs.realpath(repoDir);
    for (let i = 0; i < ids.length; i += 1) {
      const target = prepared[i]!['target'] as {
        device: string;
        inode: string;
        canonicalPath: string;
      };
      expect(target.canonicalPath).toBe(
        path.join(canonicalRepo, '.qwen-managed-worktrees', ids[i]!),
      );
      await fs.writeFile(
        path.join(target.canonicalPath, `file-${ids[i]}.txt`),
        `content-${ids[i]}\n`,
        'utf8',
      );
    }

    // Verify SSH sessionFileScope works inside wt_a and isolates from wt_b
    const targetA = prepared[0]!['target'] as {
      device: string;
      inode: string;
      canonicalPath: string;
    };
    const fileRes = await executeSshBootstrap({
      ...baseReq,
      operation: 'probe',
      cwdRelative: '.qwen-managed-worktrees/wt_a',
      sessionFileScope: {
        sessionId: 'sess-a',
        contextDigest: `sha256:${'a'.repeat(64)}`,
        worktreeId: 'wt_a',
        worktreeRevision: 1,
        cwdRelative: '.qwen-managed-worktrees/wt_a',
        worktreeRootIdentity: {
          device: targetA.device,
          inode: targetA.inode,
        },
      },
      files: {
        protocolVersion: 1,
        operation: 'query',
        directory: '.',
        limit: 50,
      },
    });
    const entries = (
      fileRes['files'] as { entries: Array<{ path: string }> }
    ).entries.map((entry) => entry.path);
    expect(entries).toContain('file-wt_a.txt');
    expect(entries).not.toContain('file-wt_b.txt');

    // Dirty wt_a reports worktree_dirty blocker
    const savedA = JSON.stringify({
      sshNodeId: 'build-01',
      worktreeId: 'wt_a',
      gitdir: prepared[0]!['gitdir'],
      branch: 'worktree-managed-wt_a',
      target: targetA,
    });
    const dirtyBlocker = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(dirtyBlocker['blocker']).toBe('worktree_dirty');

    // Index-flag hidden modifications must block cleanup without deleting content
    await fs.rm(path.join(targetA.canonicalPath, 'file-wt_a.txt'));
    const readmeA = path.join(targetA.canonicalPath, 'README.md');
    git(targetA.canonicalPath, [
      'update-index',
      '--skip-worktree',
      'README.md',
    ]);
    await fs.writeFile(readmeA, 'skip-worktree-edit\n', 'utf8');
    const skipWorktreeBlocker = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(skipWorktreeBlocker['blocker']).toBe('worktree_index_flags');
    const refusedSkipCleanup = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(refusedSkipCleanup['removed']).toBe(false);
    expect(refusedSkipCleanup['blocker']).toBe('worktree_index_flags');
    expect(await fs.readFile(readmeA, 'utf8')).toBe('skip-worktree-edit\n');
    git(targetA.canonicalPath, [
      'update-index',
      '--no-skip-worktree',
      'README.md',
    ]);
    git(targetA.canonicalPath, ['checkout', '--', 'README.md']);

    git(targetA.canonicalPath, [
      'update-index',
      '--assume-unchanged',
      'README.md',
    ]);
    await fs.writeFile(readmeA, 'assume-unchanged-edit\n', 'utf8');
    const assumeBlocker = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(assumeBlocker['blocker']).toBe('worktree_index_flags');
    const refusedAssumeCleanup = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(refusedAssumeCleanup['removed']).toBe(false);
    expect(await fs.readFile(readmeA, 'utf8')).toBe('assume-unchanged-edit\n');
    git(targetA.canonicalPath, [
      'update-index',
      '--no-assume-unchanged',
      'README.md',
    ]);
    git(targetA.canonicalPath, ['checkout', '--', 'README.md']);

    // Ignored files must also block cleanup (matching LOCAL worktree behavior)
    await fs.mkdir(path.join(repoDir, '.git', 'info'), { recursive: true });
    await fs.appendFile(
      path.join(repoDir, '.git', 'info', 'exclude'),
      'ignored.log\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(targetA.canonicalPath, 'ignored.log'),
      'keep me\n',
      'utf8',
    );
    const ignoredBlocker = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(ignoredBlocker['blocker']).toBe('worktree_dirty');
    const refusedCleanup = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(refusedCleanup['removed']).toBe(false);
    expect(refusedCleanup['blocker']).toBe('worktree_dirty');
    await expect(
      fs.stat(path.join(targetA.canonicalPath, 'ignored.log')),
    ).resolves.toBeTruthy();
    await fs.rm(path.join(targetA.canonicalPath, 'ignored.log'));

    // Clean wt_a and verify blocker clears + cleanup removes directory and branch
    const cleanBlocker = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup-blocker',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(cleanBlocker['blocker']).toBeNull();

    const cleaned = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup',
      plan: plans[0],
      savedIdentity: savedA,
    });
    expect(cleaned['removed']).toBe(true);
    await expect(fs.stat(targetA.canonicalPath)).rejects.toThrow();
  });

  it('clones mirror via mirror-ensure, fetches upstream commits via mirror-fetch, and checks out fresh commit in worktree (S3)', async () => {
    const base = await makeTempDir('qwen-ssh-mirror-');
    const stateDir = path.join(base, 'state');
    const rootsDir = path.join(base, 'work');
    const bareUpstream = path.join(base, 'upstream.git');
    const seedClone = path.join(base, 'seed');
    const mirrorDir = path.join(rootsDir, '.qwen-mirrors', 'repo-a');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(rootsDir, { recursive: true });

    git(base, ['init', '--bare', bareUpstream]);
    git(base, ['clone', bareUpstream, seedClone]);
    git(seedClone, ['checkout', '-b', 'main']);
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'v1\n', 'utf8');
    git(seedClone, ['add', 'app.txt']);
    git(seedClone, ['commit', '-m', 'v1']);
    git(seedClone, ['push', '-u', 'origin', 'main']);
    git(bareUpstream, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(seedClone, ['checkout', '-b', 'release']);
    git(seedClone, ['push', '-u', 'origin', 'release']);
    git(seedClone, ['checkout', 'main']);
    const v1Commit = git(seedClone, ['rev-parse', 'HEAD']);

    // 1. mirror-ensure clones the upstream repository inside allowedRoots
    const ensured = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'mirror-ensure',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      allowedRoots: [rootsDir],
      mirrorPath: mirrorDir,
      repoUrl: bareUpstream,
      defaultBranch: 'main',
    });
    expect(ensured['cloned']).toBe(true);
    expect(ensured['headCommit']).toBe(v1Commit);

    // Register the mirror directory as SSH_LOCAL storage
    const probed = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      cwdRelative: '.',
    });
    const identity = probed['identity'] as Record<string, unknown>;
    const marker = {
      version: 2,
      tenantId: 'tenant-1',
      storageId: 'st-mirror-1',
      registrationId: randomUUID(),
      ...identity,
    };
    await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'register-storage',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
    });

    // 2. Push a new v2 commit to upstream bare remote
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'v2\n', 'utf8');
    git(seedClone, ['add', 'app.txt']);
    git(seedClone, ['commit', '-m', 'v2']);
    git(seedClone, ['push', 'origin', 'main']);
    const v2Commit = git(seedClone, ['rev-parse', 'HEAD']);
    expect(v2Commit).not.toBe(v1Commit);
    git(seedClone, ['checkout', 'release']);
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'release-v2\n', 'utf8');
    git(seedClone, ['commit', '-am', 'release v2']);
    git(seedClone, ['push', 'origin', 'release']);
    const releaseV2 = git(seedClone, ['rev-parse', 'HEAD']);
    git(seedClone, ['checkout', 'main']);

    // 3. mirror-fetch refreshes origin/main on the remote node
    const fetched = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'mirror-fetch',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      repoUrl: bareUpstream,
      baseRef: 'main',
    });
    expect(fetched['fetched']).toBe(true);
    expect(fetched['headCommit']).toBe(v2Commit);

    // 4. worktree-source with origin/main resolves v2Commit and prepares isolated worktree at v2
    const mirrorRequest = {
      protocolVersion: 1,
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      cwdRelative: '.',
    };
    const source = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-source',
      baseRef: 'origin/main',
    });
    expect(source['commit']).toBe(v2Commit);
    const sourceSameNameBranch = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-source',
      baseRef: 'main',
      preferRemoteRef: true,
    });
    expect(sourceSameNameBranch['commit']).toBe(v2Commit);
    const sourceDefaultBranch = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-source',
      preferRemoteRef: true,
    });
    expect(sourceDefaultBranch['commit']).toBe(v2Commit);
    const sourceOtherBranch = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-source',
      baseRef: 'release',
      preferRemoteRef: true,
    });
    expect(sourceOtherBranch['commit']).toBe(releaseV2);

    // 5. Deleted upstream branch must fail even when a stale local branch exists
    git(seedClone, ['push', 'origin', ':release']);
    git(mirrorDir, ['branch', 'release', releaseV2]);
    await expect(
      executeSshBootstrap({
        protocolVersion: 1,
        operation: 'mirror-fetch',
        nodeId: 'build-01',
        stateDirectory: stateDir,
        root: mirrorDir,
        allowedRoots: [rootsDir],
        identity,
        marker,
        repoUrl: bareUpstream,
        baseRef: 'release',
      }),
    ).rejects.toMatchObject({ code: 'worktree_base_ref_not_found' });
    await expect(
      executeSshBootstrap({
        ...mirrorRequest,
        operation: 'worktree-source',
        baseRef: 'release',
        preferRemoteRef: true,
      }),
    ).rejects.toMatchObject({ code: 'worktree_base_ref_not_found' });

    // 6. Renamed upstream default branch (main -> trunk) must refresh origin/HEAD
    git(seedClone, ['checkout', '-b', 'trunk']);
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'v3-trunk\n', 'utf8');
    git(seedClone, ['commit', '-am', 'trunk v3']);
    git(seedClone, ['push', '-u', 'origin', 'trunk']);
    const trunkV3 = git(seedClone, ['rev-parse', 'HEAD']);
    git(bareUpstream, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    git(seedClone, ['push', 'origin', ':main']);
    await expect(
      executeSshBootstrap({
        ...mirrorRequest,
        operation: 'worktree-source',
        baseRef: 'origin/HEAD~1',
        preferRemoteRef: true,
      }),
    ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
    await expect(
      executeSshBootstrap({
        ...mirrorRequest,
        operation: 'worktree-source',
        baseRef: 'origin/HEAD~1',
      }),
    ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
    const fetchedRenamed = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'mirror-fetch',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      repoUrl: bareUpstream,
    });
    expect(fetchedRenamed['headCommit']).toBe(trunkV3);
    const sourceRenamed = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-source',
      preferRemoteRef: true,
    });
    expect(sourceRenamed['commit']).toBe(trunkV3);
    const planTrunk = {
      worktreeId: 'wt_trunk',
      worktreeRoot: '.qwen-managed-worktrees/wt_trunk',
      cwdRelative: '.qwen-managed-worktrees/wt_trunk',
      repositoryRelative: sourceRenamed['repositoryRelative'],
      sourceOffset: sourceRenamed['offset'],
      commonDirectory: sourceRenamed['commonDirectory'],
      commonIdentity: sourceRenamed['commonIdentity'],
      baseCommit: trunkV3,
      branch: 'worktree-managed-wt_trunk',
    };
    const preparedTrunk = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-prepare',
      plan: planTrunk,
    });
    const trunkTarget = preparedTrunk['target'] as {
      canonicalPath: string;
    };
    expect(
      await fs.readFile(
        path.join(trunkTarget.canonicalPath, 'app.txt'),
        'utf8',
      ),
    ).toBe('v3-trunk\n');

    // 7. Locked origin/HEAD keeps member refresh successful; only default-dependent requests reject
    git(seedClone, ['checkout', '-b', 'next']);
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'v4-next\n', 'utf8');
    git(seedClone, ['commit', '-am', 'next v4']);
    git(seedClone, ['push', '-u', 'origin', 'next']);
    const nextV4 = git(seedClone, ['rev-parse', 'HEAD']);
    git(bareUpstream, ['symbolic-ref', 'HEAD', 'refs/heads/next']);
    git(seedClone, ['push', 'origin', ':trunk']);
    const originRefs = path.join(
      mirrorDir,
      '.git',
      'refs',
      'remotes',
      'origin',
    );
    await fs.mkdir(originRefs, { recursive: true });
    const headLock = path.join(originRefs, 'HEAD.lock');
    await fs.writeFile(headLock, 'lock', 'utf8');
    const lockedFetch = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'mirror-fetch',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      repoUrl: bareUpstream,
    });
    expect(lockedFetch['fetched']).toBe(true);
    expect(lockedFetch['headCommit']).toBeUndefined();
    const explicitLockedFetch = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'mirror-fetch',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      repoUrl: bareUpstream,
      baseRef: 'next',
    });
    expect(explicitLockedFetch['headCommit']).toBe(nextV4);
    const explicitLockedSource = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-source',
      baseRef: 'next',
      preferRemoteRef: true,
    });
    expect(explicitLockedSource['commit']).toBe(nextV4);
    for (const baseRef of ['HEAD', 'origin/HEAD', 'refs/remotes/origin/HEAD']) {
      await expect(
        executeSshBootstrap({
          ...mirrorRequest,
          operation: 'worktree-source',
          baseRef,
          preferRemoteRef: true,
        }),
      ).rejects.toMatchObject({ code: 'worktree_remote_default_unresolved' });
      await expect(
        executeSshBootstrap({
          ...mirrorRequest,
          repoUrl: bareUpstream,
          operation: 'mirror-fetch',
          baseRef,
        }),
      ).rejects.toMatchObject({ code: 'worktree_remote_default_unresolved' });
    }
    for (const baseRef of ['origin/HEAD~1', 'HEAD^', 'next..HEAD']) {
      await expect(
        executeSshBootstrap({
          ...mirrorRequest,
          operation: 'worktree-source',
          baseRef,
          preferRemoteRef: true,
        }),
      ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
      await expect(
        executeSshBootstrap({
          ...mirrorRequest,
          repoUrl: bareUpstream,
          operation: 'mirror-fetch',
          baseRef,
        }),
      ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
    }
    await expect(
      executeSshBootstrap({
        ...mirrorRequest,
        operation: 'worktree-source',
        preferRemoteRef: true,
      }),
    ).rejects.toMatchObject({ code: 'worktree_remote_default_unresolved' });
    await fs.rm(headLock, { force: true });
    const fetchedNext = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'mirror-fetch',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      repoUrl: bareUpstream,
    });
    expect(fetchedNext['headCommit']).toBe(nextV4);
    const sourceNext = await executeSshBootstrap({
      ...mirrorRequest,
      operation: 'worktree-source',
      preferRemoteRef: true,
    });
    expect(sourceNext['commit']).toBe(nextV4);
    for (const baseRef of ['HEAD', 'origin/HEAD', 'refs/remotes/origin/HEAD']) {
      const sourceHead = await executeSshBootstrap({
        ...mirrorRequest,
        operation: 'worktree-source',
        baseRef,
        preferRemoteRef: true,
      });
      expect(sourceHead['commit']).toBe(nextV4);
      const fetchedHead = await executeSshBootstrap({
        ...mirrorRequest,
        repoUrl: bareUpstream,
        operation: 'mirror-fetch',
        baseRef,
      });
      expect(fetchedHead['headCommit']).toBe(nextV4);
    }

    // Deliberately dropping origin/HEAD rejects default-branch resolution
    git(mirrorDir, ['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
    await expect(
      executeSshBootstrap({
        ...mirrorRequest,
        operation: 'worktree-source',
        preferRemoteRef: true,
      }),
    ).rejects.toMatchObject({ code: 'worktree_remote_default_unresolved' });
  });

  it('fetches other remote branches from an existing single-branch clone (P2)', async () => {
    const base = await makeTempDir('qwen-ssh-single-branch-');
    const stateDir = path.join(base, 'state');
    const rootsDir = path.join(base, 'work');
    const bareUpstream = path.join(base, 'upstream.git');
    const seedClone = path.join(base, 'seed');
    const mirrorDir = path.join(rootsDir, '.qwen-mirrors', 'repo-single');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(path.join(rootsDir, '.qwen-mirrors'), { recursive: true });
    git(base, ['init', '--bare', bareUpstream]);
    git(base, ['clone', bareUpstream, seedClone]);
    git(seedClone, ['checkout', '-b', 'main']);
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'main-v1\n', 'utf8');
    git(seedClone, ['add', 'app.txt']);
    git(seedClone, ['commit', '-m', 'main v1']);
    git(seedClone, ['push', '-u', 'origin', 'main']);
    git(bareUpstream, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(seedClone, ['checkout', '-b', 'release']);
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'release-v1\n', 'utf8');
    git(seedClone, ['commit', '-am', 'release v1']);
    git(seedClone, ['push', '-u', 'origin', 'release']);
    git(base, [
      'clone',
      '--single-branch',
      '--branch',
      'main',
      bareUpstream,
      mirrorDir,
    ]);
    const probed = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      cwdRelative: '.',
    });
    const identity = probed['identity'] as Record<string, unknown>;
    const marker = {
      version: 2,
      tenantId: 'tenant-1',
      storageId: 'st-single-1',
      registrationId: randomUUID(),
      ...identity,
    };
    await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'register-storage',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
    });
    await fs.writeFile(path.join(seedClone, 'app.txt'), 'release-v2\n', 'utf8');
    git(seedClone, ['commit', '-am', 'release v2']);
    git(seedClone, ['push', 'origin', 'release']);
    const releaseV2 = git(seedClone, ['rev-parse', 'HEAD']);
    const fetched = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'mirror-fetch',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      repoUrl: bareUpstream,
      baseRef: 'release',
    });
    expect(fetched['fetched']).toBe(true);
    expect(fetched['headCommit']).toBe(releaseV2);
    const source = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'worktree-source',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      cwdRelative: '.',
      baseRef: 'release',
      preferRemoteRef: true,
    });
    expect(source['commit']).toBe(releaseV2);

    // Missing remote default branch must not block explicitly requested branches
    git(bareUpstream, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
    const explicitRequest = {
      protocolVersion: 1,
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: mirrorDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
      repoUrl: bareUpstream,
    };
    // Scheduler member refresh sends only repoUrl; it must stay successful for READY members.
    const schedulerRefresh = await executeSshBootstrap({
      ...explicitRequest,
      operation: 'mirror-fetch',
    });
    expect(schedulerRefresh['fetched']).toBe(true);
    expect(schedulerRefresh['headCommit']).toBeUndefined();
    const fetchedExplicit = await executeSshBootstrap({
      ...explicitRequest,
      operation: 'mirror-fetch',
      baseRef: 'release',
    });
    expect(fetchedExplicit['fetched']).toBe(true);
    expect(fetchedExplicit['headCommit']).toBe(releaseV2);
    const sourceExplicit = await executeSshBootstrap({
      ...explicitRequest,
      operation: 'worktree-source',
      cwdRelative: '.',
      baseRef: 'release',
      preferRemoteRef: true,
    });
    expect(sourceExplicit['commit']).toBe(releaseV2);
    await expect(
      executeSshBootstrap({
        ...explicitRequest,
        operation: 'worktree-source',
        cwdRelative: '.',
        preferRemoteRef: true,
      }),
    ).rejects.toMatchObject({ code: 'worktree_remote_default_unresolved' });
  });

  it('handles large indexes in the streaming index flag check (P2)', async () => {
    const base = await makeTempDir('qwen-ssh-large-index-');
    const stateDir = path.join(base, 'state');
    const rootsDir = path.join(base, 'work');
    const repoDir = path.join(rootsDir, 'repo');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(path.join(repoDir, 'd'.repeat(180)), { recursive: true });
    const longDir = 'd'.repeat(180);
    const totalFiles = 12_002;
    const fileName = (index: number) =>
      `f${String(index).padStart(5, '0')}${'x'.repeat(170)}`;
    git(repoDir, ['init', '-b', 'main']);
    for (let start = 0; start < totalFiles; start += 400) {
      const batch: Array<Promise<void>> = [];
      for (
        let index = start;
        index < Math.min(start + 400, totalFiles);
        index += 1
      ) {
        batch.push(
          fs.writeFile(path.join(repoDir, longDir, fileName(index)), 'x'),
        );
      }
      await Promise.all(batch);
    }
    git(repoDir, ['add', longDir]);
    git(repoDir, ['commit', '-m', 'bulk']);
    const probed = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [rootsDir],
      cwdRelative: '.',
    });
    const identity = probed['identity'] as Record<string, unknown>;
    const marker = {
      version: 2,
      tenantId: 'tenant-1',
      storageId: 'st-large-1',
      registrationId: randomUUID(),
      ...identity,
    };
    await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'register-storage',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
    });
    const baseReq = {
      protocolVersion: 1,
      nodeId: 'build-01',
      stateDirectory: stateDir,
      root: repoDir,
      allowedRoots: [rootsDir],
      identity,
      marker,
    };
    const source = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-source',
      cwdRelative: '.',
    });
    const plan = {
      worktreeId: 'wt_large',
      worktreeRoot: '.qwen-managed-worktrees/wt_large',
      cwdRelative: '.qwen-managed-worktrees/wt_large',
      repositoryRelative: source['repositoryRelative'],
      sourceOffset: source['offset'],
      commonDirectory: source['commonDirectory'],
      commonIdentity: source['commonIdentity'],
      baseCommit: source['commit'],
      branch: 'worktree-managed-wt_large',
    };
    const prepared = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-prepare',
      plan,
    });
    const target = prepared['target'] as {
      device: string;
      inode: string;
      canonicalPath: string;
    };
    const saved = JSON.stringify({
      sshNodeId: 'build-01',
      worktreeId: 'wt_large',
      gitdir: prepared['gitdir'],
      branch: 'worktree-managed-wt_large',
      target,
    });
    const clean = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup-blocker',
      plan,
      savedIdentity: saved,
    });
    expect(clean['blocker']).toBeNull();
    const lastFile = path.join(
      target.canonicalPath,
      longDir,
      fileName(totalFiles - 1),
    );
    git(target.canonicalPath, [
      'update-index',
      '--skip-worktree',
      `${longDir}/${fileName(totalFiles - 1)}`,
    ]);
    await fs.writeFile(lastFile, 'changed');
    const blocked = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup-blocker',
      plan,
      savedIdentity: saved,
    });
    expect(blocked['blocker']).toBe('worktree_index_flags');
    const refused = await executeSshBootstrap({
      ...baseReq,
      operation: 'worktree-cleanup',
      plan,
      savedIdentity: saved,
    });
    expect(refused['removed']).toBe(false);
    expect(refused['blocker']).toBe('worktree_index_flags');
    expect(await fs.readFile(lastFile, 'utf8')).toBe('changed');
  }, 120_000);
});
