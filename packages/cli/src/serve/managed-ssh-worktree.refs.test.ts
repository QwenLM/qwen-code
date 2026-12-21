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
import { afterEach, expect, it } from 'vitest';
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

it('preserves full remote ref names and raw base ref bytes (P2)', async () => {
  const base = await makeTempDir('qwen-ssh-refs-');
  const stateDir = path.join(base, 'state');
  const rootsDir = path.join(base, 'work');
  const bareUpstream = path.join(base, 'upstream.git');
  const seedClone = path.join(base, 'seed');
  const mirrorDir = path.join(rootsDir, '.qwen-mirrors', 'repo-refs');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(path.join(rootsDir, '.qwen-mirrors'), { recursive: true });
  git(base, ['init', '--bare', bareUpstream]);
  git(base, ['clone', bareUpstream, seedClone]);
  git(seedClone, ['checkout', '-b', 'main']);
  await fs.writeFile(path.join(seedClone, 'app.txt'), 'main\n', 'utf8');
  git(seedClone, ['add', 'app.txt']);
  git(seedClone, ['commit', '-m', 'main']);
  git(seedClone, ['push', '-u', 'origin', 'main']);
  const mainCommit = git(seedClone, ['rev-parse', 'HEAD']);
  git(bareUpstream, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(seedClone, ['checkout', '-b', 'release']);
  await fs.writeFile(path.join(seedClone, 'app.txt'), 'release\n', 'utf8');
  git(seedClone, ['commit', '-am', 'release']);
  git(seedClone, ['push', '-u', 'origin', 'release']);
  const releaseCommit = git(seedClone, ['rev-parse', 'HEAD']);
  git(seedClone, ['checkout', '-b', 'origin/release']);
  await fs.writeFile(path.join(seedClone, 'app.txt'), 'nested\n', 'utf8');
  git(seedClone, ['commit', '-am', 'nested']);
  git(seedClone, ['push', '-u', 'origin', 'origin/release']);
  const nestedCommit = git(seedClone, ['rev-parse', 'HEAD']);
  const nbspBranch = 'release\u00a0';
  git(seedClone, ['checkout', '-b', nbspBranch]);
  await fs.writeFile(path.join(seedClone, 'app.txt'), 'nbsp\n', 'utf8');
  git(seedClone, ['commit', '-am', 'nbsp']);
  git(seedClone, ['push', '-u', 'origin', nbspBranch]);
  const nbspCommit = git(seedClone, ['rev-parse', 'HEAD']);
  git(base, ['clone', bareUpstream, mirrorDir]);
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
    storageId: 'st-refs-1',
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
  const request = {
    protocolVersion: 1,
    nodeId: 'build-01',
    stateDirectory: stateDir,
    root: mirrorDir,
    allowedRoots: [rootsDir],
    identity,
    marker,
  };
  expect(nestedCommit).not.toBe(releaseCommit);
  const fetchedNested = await executeSshBootstrap({
    ...request,
    operation: 'mirror-fetch',
    repoUrl: bareUpstream,
    baseRef: 'refs/remotes/origin/origin/release',
  });
  expect(fetchedNested['headCommit']).toBe(nestedCommit);
  for (const [index, baseRef] of [
    'refs/remotes/origin/origin/release',
    'origin/origin/release',
  ].entries()) {
    const sourceNested = await executeSshBootstrap({
      ...request,
      operation: 'worktree-source',
      cwdRelative: '.',
      baseRef,
      preferRemoteRef: true,
    });
    expect(sourceNested['commit']).toBe(nestedCommit);
    if (index === 0) {
      const prepared = await executeSshBootstrap({
        ...request,
        operation: 'worktree-prepare',
        plan: {
          worktreeId: 'wt_nested',
          worktreeRoot: '.qwen-managed-worktrees/wt_nested',
          cwdRelative: '.qwen-managed-worktrees/wt_nested',
          repositoryRelative: sourceNested['repositoryRelative'],
          sourceOffset: sourceNested['offset'],
          commonDirectory: sourceNested['commonDirectory'],
          commonIdentity: sourceNested['commonIdentity'],
          baseCommit: nestedCommit,
          branch: 'worktree-managed-wt_nested',
        },
      });
      const target = prepared['target'] as { canonicalPath: string };
      expect(
        await fs.readFile(path.join(target.canonicalPath, 'app.txt'), 'utf8'),
      ).toBe('nested\n');
    }
  }
  const fetchedNbsp = await executeSshBootstrap({
    ...request,
    operation: 'mirror-fetch',
    repoUrl: bareUpstream,
    baseRef: nbspBranch,
  });
  expect(fetchedNbsp['headCommit']).toBe(nbspCommit);
  const sourceNbsp = await executeSshBootstrap({
    ...request,
    operation: 'worktree-source',
    cwdRelative: '.',
    baseRef: nbspBranch,
    preferRemoteRef: true,
  });
  expect(sourceNbsp['commit']).toBe(nbspCommit);
  git(bareUpstream, ['symbolic-ref', 'HEAD', `refs/heads/${nbspBranch}`]);
  const fetchedDefaultNbsp = await executeSshBootstrap({
    ...request,
    operation: 'mirror-fetch',
    repoUrl: bareUpstream,
  });
  expect(fetchedDefaultNbsp['headCommit']).toBe(nbspCommit);
  expect(git(mirrorDir, ['rev-parse', 'refs/remotes/origin/HEAD'])).toBe(
    nbspCommit,
  );
  const sourceDefaultNbsp = await executeSshBootstrap({
    ...request,
    operation: 'worktree-source',
    cwdRelative: '.',
    preferRemoteRef: true,
  });
  expect(sourceDefaultNbsp['commit']).toBe(nbspCommit);
  for (const baseRef of ['HEAD', 'origin/HEAD', 'refs/remotes/origin/HEAD']) {
    const sourceHead = await executeSshBootstrap({
      ...request,
      operation: 'worktree-source',
      cwdRelative: '.',
      baseRef,
      preferRemoteRef: true,
    });
    expect(sourceHead['commit']).toBe(nbspCommit);
  }
  const preparedNbsp = await executeSshBootstrap({
    ...request,
    operation: 'worktree-prepare',
    plan: {
      worktreeId: 'wt_nbsp_default',
      worktreeRoot: '.qwen-managed-worktrees/wt_nbsp_default',
      cwdRelative: '.qwen-managed-worktrees/wt_nbsp_default',
      repositoryRelative: sourceDefaultNbsp['repositoryRelative'],
      sourceOffset: sourceDefaultNbsp['offset'],
      commonDirectory: sourceDefaultNbsp['commonDirectory'],
      commonIdentity: sourceDefaultNbsp['commonIdentity'],
      baseCommit: nbspCommit,
      branch: 'worktree-managed-wt_nbsp_default',
    },
  });
  const nbspTarget = preparedNbsp['target'] as { canonicalPath: string };
  expect(
    await fs.readFile(path.join(nbspTarget.canonicalPath, 'app.txt'), 'utf8'),
  ).toBe('nbsp\n');
  git(bareUpstream, ['symbolic-ref', 'HEAD', 'refs/heads/release']);
  const fetchedRelease = await executeSshBootstrap({
    ...request,
    operation: 'mirror-fetch',
    repoUrl: bareUpstream,
  });
  expect(fetchedRelease['headCommit']).toBe(releaseCommit);
  git(mirrorDir, ['tag', 'origin/release', mainCommit]);
  const fetchedTagged = await executeSshBootstrap({
    ...request,
    operation: 'mirror-fetch',
    repoUrl: bareUpstream,
  });
  expect(fetchedTagged['headCommit']).toBe(releaseCommit);
  for (const baseRef of [
    undefined,
    'HEAD',
    'origin/HEAD',
    'refs/remotes/origin/HEAD',
    'release',
  ]) {
    const sourceTagged = await executeSshBootstrap({
      ...request,
      operation: 'worktree-source',
      cwdRelative: '.',
      ...(baseRef === undefined ? {} : { baseRef }),
      preferRemoteRef: true,
    });
    expect(sourceTagged['commit']).toBe(releaseCommit);
  }
  for (const baseRef of ['main\n', '-main', 'main..release']) {
    await expect(
      executeSshBootstrap({
        ...request,
        operation: 'worktree-source',
        cwdRelative: '.',
        baseRef,
        preferRemoteRef: true,
      }),
    ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
    await expect(
      executeSshBootstrap({
        ...request,
        operation: 'worktree-source',
        cwdRelative: '.',
        baseRef,
        preferRemoteRef: false,
      }),
    ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
    await expect(
      executeSshBootstrap({
        ...request,
        operation: 'mirror-fetch',
        repoUrl: bareUpstream,
        baseRef,
      }),
    ).rejects.toMatchObject({ code: 'worktree_invalid_ref' });
  }
  git(seedClone, ['push', 'origin', ':origin/release']);
  await executeSshBootstrap({
    ...request,
    operation: 'mirror-fetch',
    repoUrl: bareUpstream,
  });
  await expect(
    executeSshBootstrap({
      ...request,
      operation: 'worktree-source',
      cwdRelative: '.',
      baseRef: 'refs/remotes/origin/origin/release',
      preferRemoteRef: true,
    }),
  ).rejects.toMatchObject({ code: 'worktree_base_ref_not_found' });
  await expect(
    executeSshBootstrap({
      ...request,
      operation: 'mirror-fetch',
      repoUrl: bareUpstream,
      baseRef: 'refs/remotes/origin/origin/release',
    }),
  ).rejects.toMatchObject({ code: 'worktree_base_ref_not_found' });
});
