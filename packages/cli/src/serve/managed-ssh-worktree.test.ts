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
    env: {
      ...process.env,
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

    // Clean wt_a and verify blocker clears + cleanup removes directory and branch
    await fs.rm(path.join(targetA.canonicalPath, 'file-wt_a.txt'));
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
});
