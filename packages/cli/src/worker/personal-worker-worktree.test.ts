/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';

let wideRoot: string | undefined;
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async readdir(dir: string, options: { withFileTypes: true }) {
      const entries = await fs.readdir(dir, options);
      if (dir !== wideRoot) return entries;
      const child = entries.find((entry) => entry.name === 'child');
      return Array(20_001).fill(child);
    },
  };
});

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test User',
      '-c',
      'user.email=test@example.com',
      '-c',
      `core.hooksPath=${devNull}`,
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        SYSTEMROOT: process.env['SYSTEMROOT'],
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

describe('personal worker workspace worktree', () => {
  let tempRoot: string;
  let mainRepo: string;
  let mainMarkerId: string;
  let agent: PersonalWorkerAgent;

  function makeAgent(allowedRoots: string[], allowShell = false) {
    return new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:1',
        nodeId: 'pwn-wt',
        deviceToken: 'dev-token',
        displayName: 'wt-worker',
        allowedRoots,
        allowShell,
      },
      clientVersion: '0.36.0',
    });
  }

  function worktreeReq(
    targetAgent: PersonalWorkerAgent,
    body: Record<string, unknown>,
  ) {
    return targetAgent.handleRequest({
      requestId: 'req-wt',
      kind: 'WORKSPACE_WORKTREE',
      method: 'POST',
      path: '/workspace-worktree',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function legacyGitStatus(
    targetAgent: PersonalWorkerAgent,
    repoPath: string,
    markerId: string,
  ) {
    return targetAgent.handleRequest({
      requestId: 'req-git',
      kind: 'WORKSPACE_GIT',
      method: 'POST',
      path: '/workspace-git',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'status',
        path: repoPath,
        markerId,
      }),
    });
  }

  beforeEach(async () => {
    tempRoot = await realpath(
      await mkdtemp(path.join(tmpdir(), 'pw-worktree-test-')),
    );
    mainRepo = path.join(tempRoot, 'demo-repo');
    await mkdir(mainRepo, { recursive: true });
    gitIn(mainRepo, 'init', '-q', '-b', 'main');
    await writeFile(path.join(mainRepo, 'README.md'), 'hello\n');
    gitIn(mainRepo, 'add', 'README.md');
    gitIn(mainRepo, 'commit', '-qm', 'initial');
    mainMarkerId = (await workspaceIdentity(mainRepo)).markerId;
    agent = makeAgent([tempRoot], false);
  });

  afterEach(async () => {
    wideRoot = undefined;
    await agent.stop();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('advertises workspace/worktree/1 regardless of allowShell', async () => {
    expect(agent.capabilities()).toContain('workspace/worktree/1');
    const shellAgent = makeAgent([tempRoot], true);
    try {
      expect(shellAgent.capabilities()).toContain('workspace/worktree/1');
    } finally {
      await shellAgent.stop();
    }
  });

  it('runs inspect -> create -> legacy isWorktree -> preflightRemove -> remove end-to-end with real git worktree', async () => {
    const inspected = await worktreeReq(agent, {
      operation: 'inspect',
      path: mainRepo,
      markerId: mainMarkerId,
    });
    expect(inspected.status).toBe(200);
    expect(JSON.parse(inspected.body!)).toEqual({
      isGitRepo: true,
      isLinkedWorktree: false,
      mainRepoRoot: mainRepo,
      currentBranch: 'main',
      branches: ['main'],
      defaultTargetParent: tempRoot,
      canCreate: true,
      suggestedParents: [tempRoot],
    });

    const created = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/isolated-wt',
      baseRef: 'main',
    });
    expect(created.status).toBe(200);
    const createdBody = JSON.parse(created.body!) as {
      canonicalPath: string;
      markerId: string;
      branch: string;
      baseCommit: string;
      mainRepoRoot: string;
    };
    const expectedPath = path.join(
      tempRoot,
      '.qwen-worker-worktrees',
      'demo-repo',
      'feat-isolated-wt',
    );
    expect(createdBody.canonicalPath).toBe(expectedPath);
    expect(createdBody.branch).toBe('feat/isolated-wt');
    expect(createdBody.mainRepoRoot).toBe(mainRepo);
    expect(createdBody.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(path.join(expectedPath, 'README.md'))).toBe(true);

    // D3: legacy status marks main repo as isWorktree:false and linked worktree as isWorktree:true.
    const mainStatus = await legacyGitStatus(agent, mainRepo, mainMarkerId);
    expect(mainStatus.status).toBe(200);
    expect(JSON.parse(mainStatus.body!)).toEqual({
      branch: 'main',
      changed: 0,
      isWorktree: false,
    });
    const wtStatus = await legacyGitStatus(
      agent,
      createdBody.canonicalPath,
      createdBody.markerId,
    );
    expect(wtStatus.status).toBe(200);
    expect(JSON.parse(wtStatus.body!)).toEqual({
      branch: 'feat/isolated-wt',
      changed: 0,
      isWorktree: true,
    });

    // Clean worktree preflight passes.
    const pre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: createdBody.canonicalPath,
      markerId: createdBody.markerId,
    });
    expect(pre.status).toBe(200);
    expect(JSON.parse(pre.body!)).toEqual({
      isLinkedWorktree: true,
      canonicalRoot: createdBody.canonicalPath,
      supportsExpectedBranch: true,
      branch: 'feat/isolated-wt',
      canRemove: true,
      forceOverridable: false,
      blockers: [],
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
      ignoredCount: 0,
      scanComplete: true,
    });

    // D2 default: remove deletes worktree directory and keeps local branch.
    const removed = await worktreeReq(agent, {
      operation: 'remove',
      path: createdBody.canonicalPath,
      markerId: createdBody.markerId,
    });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.body!)).toEqual({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: false,
    });
    expect(existsSync(createdBody.canonicalPath)).toBe(false);
    expect(gitIn(mainRepo, 'branch', '--list', 'feat/isolated-wt').trim()).toBe(
      'feat/isolated-wt',
    );

    // Re-attaching the existing un-checked-out branch works with existingBranch:true.
    const reattached = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/isolated-wt',
      existingBranch: true,
    });
    expect(reattached.status).toBe(200);
    // Attempting again while already checked out fails with 409 worktree_branch_conflict.
    const dup = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/isolated-wt',
      existingBranch: true,
    });
    expect(dup.status).toBe(409);
    expect(dup.errorCode).toBe('worktree_branch_conflict');
  });

  it('D1: fails closed with 409 worktree_parent_outside_allowed_roots when parent is outside allowedRoots', async () => {
    const narrowAgent = makeAgent([mainRepo]);
    try {
      const inspected = await worktreeReq(narrowAgent, {
        operation: 'inspect',
        path: mainRepo,
        markerId: mainMarkerId,
      });
      expect(inspected.status).toBe(200);
      expect(JSON.parse(inspected.body!)).toMatchObject({
        isGitRepo: true,
        defaultTargetParent: null,
        canCreate: false,
        createBlocker: 'worktree_parent_outside_allowed_roots',
        suggestedParents: [],
      });

      const created = await worktreeReq(narrowAgent, {
        operation: 'create',
        path: mainRepo,
        markerId: mainMarkerId,
        branchName: 'feat/blocked',
      });
      expect(created.status).toBe(409);
      expect(created.errorCode).toBe('worktree_parent_outside_allowed_roots');
      const body = JSON.parse(created.body!) as Record<string, unknown>;
      expect(String(body['hint'])).toContain('qwen worker roots add');
      // Never creates a hidden directory inside mainRepo.
      expect(existsSync(path.join(mainRepo, '.qwen-worker-worktrees'))).toBe(
        false,
      );
    } finally {
      await narrowAgent.stop();
    }
  });

  it('refuses to nest a new worktree inside an existing worktree checkout', async () => {
    const first = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/outer-wt',
    });
    const outer = JSON.parse(first.body!) as { canonicalPath: string };

    const nested = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/inner-wt',
      parentPath: outer.canonicalPath,
    });
    expect(nested.status).toBe(409);
    expect(nested.errorCode).toBe('worktree_parent_outside_allowed_roots');
    expect(
      existsSync(path.join(outer.canonicalPath, '.qwen-worker-worktrees')),
    ).toBe(false);
  }, 30000);

  it('rejects option injection, invalid refs, symlink containers, and malicious hooks without executing them', async () => {
    for (const badBranch of [
      '--exec=evil',
      '-b',
      'HEAD',
      'feat..bad',
      'bad\\slash',
      'bad\nline',
      'bad space',
    ]) {
      const resp = await worktreeReq(agent, {
        operation: 'create',
        path: mainRepo,
        markerId: mainMarkerId,
        branchName: badBranch,
      });
      expect(resp.status).toBe(400);
      expect(resp.errorCode).toBe('worktree_invalid_ref');
    }

    for (const badBase of ['--upload-pack=evil', 'HEAD..main', 'bad\x00ref']) {
      const resp = await worktreeReq(agent, {
        operation: 'create',
        path: mainRepo,
        markerId: mainMarkerId,
        branchName: 'feat/ok-name',
        baseRef: badBase,
      });
      expect(resp.status).toBe(400);
      expect(resp.errorCode).toBe('worktree_invalid_ref');
    }

    // Symlink container escape is rejected.
    if (process.platform !== 'win32') {
      const outside = await realpath(
        await mkdtemp(path.join(tmpdir(), 'pw-wt-outside-')),
      );
      try {
        await symlink(outside, path.join(tempRoot, '.qwen-worker-worktrees'));
        const resp = await worktreeReq(agent, {
          operation: 'create',
          path: mainRepo,
          markerId: mainMarkerId,
          branchName: 'feat/symlink-escape',
        });
        expect(resp.status).toBe(409);
        expect(resp.errorCode).toBe('worktree_scope_invalid');
      } finally {
        await rm(path.join(tempRoot, '.qwen-worker-worktrees'), {
          force: true,
        });
        await rm(outside, { recursive: true, force: true });
      }
    }

    // Repository post-checkout hook is never executed.
    if (process.platform !== 'win32') {
      const sentinel = path.join(tempRoot, 'hook-ran');
      const hookFile = path.join(mainRepo, '.git', 'hooks', 'post-checkout');
      await mkdir(path.dirname(hookFile), { recursive: true });
      await writeFile(hookFile, `#!/bin/sh\necho pwned > "${sentinel}"\n`);
      await chmod(hookFile, 0o755);
      const created = await worktreeReq(agent, {
        operation: 'create',
        path: mainRepo,
        markerId: mainMarkerId,
        branchName: 'feat/no-hooks',
      });
      expect(created.status).toBe(200);
      expect(existsSync(sentinel)).toBe(false);
    }
  });

  it('refuses removing main repository, git-busy, nested repo, and submodule worktrees even with force:true', async () => {
    // 1. Main repo refusal (even with force:true).
    const mainPre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: mainRepo,
      markerId: mainMarkerId,
    });
    expect(mainPre.status).toBe(200);
    expect(JSON.parse(mainPre.body!)).toMatchObject({
      isLinkedWorktree: false,
      canRemove: false,
      forceOverridable: false,
      blockers: [
        expect.objectContaining({
          code: 'worktree_not_linked',
          overridable: false,
        }),
      ],
    });
    const mainRm = await worktreeReq(agent, {
      operation: 'remove',
      path: mainRepo,
      markerId: mainMarkerId,
      force: true,
    });
    expect(mainRm.status).toBe(409);
    expect(mainRm.errorCode).toBe('worktree_not_linked');
    expect(existsSync(mainRepo)).toBe(true);

    // Create a linked worktree to test non-overridable blockers.
    const created = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/blockers',
    });
    expect(created.status).toBe(200);
    const { canonicalPath: wtPath, markerId: wtMarker } = JSON.parse(
      created.body!,
    ) as { canonicalPath: string; markerId: string };

    // 2. Git busy lock (index.lock) -> non-overridable even with force:true.
    const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'feat-blockers');
    const lockFile = path.join(wtGitDir, 'index.lock');
    await writeFile(lockFile, '');
    const busyRm = await worktreeReq(agent, {
      operation: 'remove',
      path: wtPath,
      markerId: wtMarker,
      force: true,
    });
    expect(busyRm.status).toBe(409);
    expect(busyRm.errorCode).toBe('worktree_git_busy');
    await rm(lockFile);

    // 3. Nested git repository -> non-overridable even with force:true.
    const nested = path.join(wtPath, 'nested-sub');
    await mkdir(nested, { recursive: true });
    gitIn(nested, 'init', '-q', '-b', 'main');
    const nestedRm = await worktreeReq(agent, {
      operation: 'remove',
      path: wtPath,
      markerId: wtMarker,
      force: true,
    });
    expect(nestedRm.status).toBe(409);
    expect(nestedRm.errorCode).toBe('worktree_nested_repository');
    await rm(nested, { recursive: true, force: true });

    // 4. Git submodule (160000 gitlink in index) -> non-overridable even with force:true.
    const headSha = gitIn(mainRepo, 'rev-parse', 'HEAD').trim();
    gitIn(
      wtPath,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${headSha},vendor/sub`,
    );
    const subRm = await worktreeReq(agent, {
      operation: 'remove',
      path: wtPath,
      markerId: wtMarker,
      force: true,
    });
    expect(subRm.status).toBe(409);
    expect(subRm.errorCode).toBe('worktree_submodule_unsupported');
    expect(existsSync(wtPath)).toBe(true);
  });

  it('enforces dirty/unpushed preflight blockers and D2 branch deletion policy (-d vs -D)', async () => {
    // 1. Dirty + untracked worktree blocked without force, allowed with force, keeps branch by default.
    const c1 = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/dirty-case',
    });
    const wt1 = JSON.parse(c1.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    await writeFile(path.join(wt1.canonicalPath, 'README.md'), 'changed\n');
    await writeFile(path.join(wt1.canonicalPath, 'untracked.txt'), 'new\n');

    const pre1 = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt1.canonicalPath,
      markerId: wt1.markerId,
    });
    expect(pre1.status).toBe(200);
    expect(JSON.parse(pre1.body!)).toMatchObject({
      canRemove: false,
      forceOverridable: true,
      dirtyCount: 1,
      untrackedCount: 1,
      unpushedCount: 0,
      blockers: [
        expect.objectContaining({ code: 'worktree_dirty', overridable: true }),
      ],
    });

    const noForce1 = await worktreeReq(agent, {
      operation: 'remove',
      path: wt1.canonicalPath,
      markerId: wt1.markerId,
    });
    expect(noForce1.status).toBe(409);
    expect(noForce1.errorCode).toBe('worktree_dirty');
    expect(existsSync(wt1.canonicalPath)).toBe(true);

    // Force remove with deleteBranch:true (merged branch -> safe -d deletes it).
    const force1 = await worktreeReq(agent, {
      operation: 'remove',
      path: wt1.canonicalPath,
      markerId: wt1.markerId,
      force: true,
      deleteBranch: true,
      expectedBranch: 'feat/dirty-case',
    });
    expect(force1.status).toBe(200);
    expect(JSON.parse(force1.body!)).toEqual({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: true,
    });
    expect(gitIn(mainRepo, 'branch', '--list', 'feat/dirty-case').trim()).toBe(
      '',
    );

    // 2. Unpushed commit on unmerged branch:
    //    deleteBranch:true WITHOUT forceDeleteBranch keeps unmerged branch (-d fails safely).
    const c2 = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/unpushed-safe',
    });
    const wt2 = JSON.parse(c2.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    await writeFile(path.join(wt2.canonicalPath, 'feature.txt'), 'wip\n');
    gitIn(wt2.canonicalPath, 'add', 'feature.txt');
    gitIn(wt2.canonicalPath, 'commit', '-qm', 'unpushed work');

    const pre2 = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt2.canonicalPath,
      markerId: wt2.markerId,
    });
    expect(JSON.parse(pre2.body!)).toMatchObject({
      canRemove: false,
      forceOverridable: true,
      unpushedCount: 1,
      blockers: [
        expect.objectContaining({
          code: 'worktree_unpushed_commits',
          overridable: true,
        }),
      ],
    });

    const noForce2 = await worktreeReq(agent, {
      operation: 'remove',
      path: wt2.canonicalPath,
      markerId: wt2.markerId,
    });
    expect(noForce2.status).toBe(409);
    expect(noForce2.errorCode).toBe('worktree_unpushed_commits');

    const safeBranchRm = await worktreeReq(agent, {
      operation: 'remove',
      path: wt2.canonicalPath,
      markerId: wt2.markerId,
      force: true,
      deleteBranch: true,
      expectedBranch: 'feat/unpushed-safe',
    });
    expect(safeBranchRm.status).toBe(200);
    expect(JSON.parse(safeBranchRm.body!)).toEqual({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: false,
      branchDeleteReason: 'branch_not_merged',
    });
    expect(
      gitIn(mainRepo, 'branch', '--list', 'feat/unpushed-safe').trim(),
    ).toBe('feat/unpushed-safe');

    // 3. Unmerged branch with explicit deleteBranch:true + forceDeleteBranch:true uses -D.
    const c3 = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/unpushed-force-delete',
    });
    const wt3 = JSON.parse(c3.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    await writeFile(path.join(wt3.canonicalPath, 'wip2.txt'), 'wip2\n');
    gitIn(wt3.canonicalPath, 'add', 'wip2.txt');
    gitIn(wt3.canonicalPath, 'commit', '-qm', 'unpushed work 2');

    const forceBranchRm = await worktreeReq(agent, {
      operation: 'remove',
      path: wt3.canonicalPath,
      markerId: wt3.markerId,
      force: true,
      deleteBranch: true,
      expectedBranch: 'feat/unpushed-force-delete',
      forceDeleteBranch: true,
    });
    expect(forceBranchRm.status).toBe(200);
    expect(JSON.parse(forceBranchRm.body!)).toEqual({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: true,
    });
    expect(
      gitIn(mainRepo, 'branch', '--list', 'feat/unpushed-force-delete').trim(),
    ).toBe('');
  });

  it('rejects missing, switched and detached branch targets even with both force flags', async () => {
    const root = path.join(tempRoot, 'linked');
    gitIn(mainRepo, 'worktree', 'add', '-q', root);
    const { markerId } = await workspaceIdentity(root);
    const request = {
      operation: 'remove',
      path: root,
      markerId,
      force: true,
      deleteBranch: true,
      forceDeleteBranch: true,
    };
    expect((await worktreeReq(agent, request)).status).toBe(400);
    const pre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: root,
      markerId,
    });
    const expectedBranch = JSON.parse(pre.body!).branch;
    expect(expectedBranch).toBe('linked');
    gitIn(root, 'checkout', '-q', '-b', 'release./v1');
    const unsupported = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: root,
      markerId,
    });
    expect(JSON.parse(unsupported.body!).branch).toBe('release./v1');
    expect(JSON.parse(unsupported.body!).supportsExpectedBranch).not.toBe(true);
    for (const args of [['-b', 'other'], ['--detach']]) {
      gitIn(root, 'checkout', '-q', ...args);
      const denied = await worktreeReq(agent, {
        ...request,
        operation: 'removeWithBranch',
        expectedBranch,
      });
      expect(denied.errorCode).toBe('worktree_branch_changed');
      expect(existsSync(root)).toBe(true);
      for (const name of ['linked', 'other'])
        gitIn(mainRepo, 'show-ref', '--verify', `refs/heads/${name}`);
    }
  }, 30000);

  it.each(['only local', 'configured'])(
    'protects the %s default branch after releasing the worktree',
    async (mode) => {
      if (mode === 'configured') {
        gitIn(mainRepo, 'config', '--local', 'init.defaultBranch', 'main');
        gitIn(mainRepo, 'checkout', '-qb', 'dev');
      } else gitIn(mainRepo, 'checkout', '--detach', '-q');
      const created = await worktreeReq(agent, {
        operation: 'create',
        path: mainRepo,
        markerId: mainMarkerId,
        branchName: 'main',
        existingBranch: true,
      });
      expect(created.status).toBe(200);
      const wt = JSON.parse(created.body!) as {
        canonicalPath: string;
        markerId: string;
      };

      const rm = await worktreeReq(agent, {
        operation: 'remove',
        path: wt.canonicalPath,
        markerId: wt.markerId,
        force: true,
        deleteBranch: true,
        expectedBranch: 'main',
        forceDeleteBranch: true,
      });
      expect(rm.status).toBe(200);
      expect(JSON.parse(rm.body!)).toMatchObject({
        branchDeleted: false,
        branchDeleteReason: 'branch_is_default',
      });
      expect(gitIn(mainRepo, 'branch', '--list', 'main').trim()).toContain(
        'main',
      );
      gitIn(mainRepo, 'checkout', '-q', 'main');
    },
    30000,
  );

  it('distinguishes a complete zero from a bounded walk with zero counts', async () => {
    const root = path.join(tempRoot, 'wide');
    gitIn(mainRepo, 'worktree', 'add', '-q', '-b', 'wide', root);
    const { markerId } = await workspaceIdentity(root);
    const run = (operation: string, force = false) =>
      worktreeReq(agent, { operation, path: root, markerId, force });
    const clean = await run('preflightRemove');
    await mkdir(path.join(root, 'child'));
    wideRoot = root;
    const pre = await run('preflightRemove');
    const denied = await run('remove');
    expect(denied.status).toBe(409);
    expect(denied.errorCode).toBe('workspace_git_unavailable');
    expect(existsSync(root)).toBe(true);
    expect(JSON.parse(pre.body!).forceOverridable).toBe(false);
    for (const reply of [pre, denied]) {
      expect(JSON.parse(reply.body!)).toMatchObject({
        ignoredCount: 0,
        scanComplete: false,
        blockers: [{ code: 'workspace_git_unavailable', overridable: false }],
      });
    }
    const vendor = path.join(root, 'node_modules', 'vendor');
    await mkdir(path.join(mainRepo, '.git/info'), { recursive: true });
    await writeFile(
      path.join(mainRepo, '.git/info/exclude'),
      'node_modules/\n',
    );
    await mkdir(vendor, { recursive: true });
    gitIn(vendor, 'init', '-q', '-b', 'main');
    gitIn(vendor, 'commit', '-qm', 'local', '--allow-empty');
    const tip = gitIn(vendor, 'rev-parse', 'HEAD');
    const forced = await run('remove', true);
    expect(forced.status).toBe(409);
    expect(forced.errorCode).toBe('workspace_git_unavailable');
    expect(gitIn(vendor, 'rev-parse', 'HEAD')).toBe(tip);
    expect(JSON.parse(clean.body!)).toMatchObject({
      ignoredCount: 0,
      scanComplete: true,
      canRemove: true,
    });
  }, 30000);

  it('treats gitignored-only worktrees as dirty so removal cannot silently drop them', async () => {
    const c = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/ignored-case',
    });
    const wt = JSON.parse(c.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    await mkdir(path.join(mainRepo, '.git', 'info'), { recursive: true });
    await writeFile(path.join(mainRepo, '.git', 'info', 'exclude'), '.env\n');
    await writeFile(path.join(wt.canonicalPath, '.env'), 'SECRET=1\n');

    const pre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    expect(pre.status).toBe(200);
    expect(JSON.parse(pre.body!)).toMatchObject({
      canRemove: false,
      forceOverridable: true,
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
      ignoredCount: 1,
      scanComplete: true,
      blockers: [
        expect.objectContaining({ code: 'worktree_dirty', overridable: true }),
      ],
    });

    const noForce = await worktreeReq(agent, {
      operation: 'remove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    expect(noForce.status).toBe(409);
    expect(noForce.errorCode).toBe('worktree_dirty');
    expect(existsSync(path.join(wt.canonicalPath, '.env'))).toBe(true);

    const forced = await worktreeReq(agent, {
      operation: 'remove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
      force: true,
    });
    expect(forced.status).toBe(200);
    expect(existsSync(wt.canonicalPath)).toBe(false);
  }, 30000);

  it('finds a gitignored nested repository inside node_modules', async () => {
    const created = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/nested-node-modules',
    });
    const wt = JSON.parse(created.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    const vendored = path.join(wt.canonicalPath, 'node_modules', 'vendored');
    await mkdir(path.join(vendored, 'pkg'), { recursive: true });
    await writeFile(path.join(vendored, 'keep.txt'), 'history\n');
    gitIn(vendored, 'init', '-q');
    gitIn(vendored, 'add', 'keep.txt');
    gitIn(vendored, 'commit', '-qm', 'vendored');

    const pre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    expect(pre.status).toBe(200);
    const preBody = JSON.parse(pre.body!) as {
      canRemove: boolean;
      forceOverridable: boolean;
      blockers: Array<{ code: string; overridable: boolean }>;
    };
    expect(preBody.canRemove).toBe(false);
    expect(preBody.forceOverridable).toBe(false);
    expect(preBody.blockers).toContainEqual(
      expect.objectContaining({
        code: 'worktree_nested_repository',
        overridable: false,
      }),
    );

    const forced = await worktreeReq(agent, {
      operation: 'remove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
      force: true,
    });
    expect(forced.status).toBe(409);
    expect(forced.errorCode).toBe('worktree_nested_repository');
    expect(JSON.parse(pre.body!).scanComplete).toBe(false);
    expect(JSON.parse(forced.body!).scanComplete).toBe(false);
    expect(existsSync(path.join(vendored, 'keep.txt'))).toBe(true);
  }, 30000);

  it('treats a nested bare repository as a hard blocker', async () => {
    const created = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/nested-bare',
    });
    const wt = JSON.parse(created.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    const bare = path.join(wt.canonicalPath, 'vendor', 'mirror.git');
    await mkdir(bare, { recursive: true });
    gitIn(bare, 'init', '--bare', '-q');

    const pre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    expect(JSON.parse(pre.body!).blockers).toContainEqual(
      expect.objectContaining({
        code: 'worktree_nested_repository',
        overridable: false,
      }),
    );
    const forced = await worktreeReq(agent, {
      operation: 'remove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
      force: true,
    });
    expect(forced.status).toBe(409);
    expect(forced.errorCode).toBe('worktree_nested_repository');
    expect(existsSync(path.join(bare, 'HEAD'))).toBe(true);
    expect(existsSync(path.join(bare, 'objects'))).toBe(true);
  }, 30000);

  it('treats a case-variant .GIT directory and a symlinked .git as nested repositories', async () => {
    const created = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/case-git',
    });
    const wt = JSON.parse(created.body!) as {
      canonicalPath: string;
      markerId: string;
    };

    // A `.GIT` spelling is a valid git directory on a case-insensitive volume,
    // and git finds it through lstat, so the scan must match it too.
    const upper = path.join(wt.canonicalPath, 'vendor', 'upper');
    await mkdir(upper, { recursive: true });
    gitIn(upper, 'init', '-q');
    await rename(path.join(upper, '.git'), path.join(upper, '.GIT'));

    const upperPre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    const upperBody = JSON.parse(upperPre.body!) as {
      blockers: Array<{ code: string; overridable: boolean }>;
    };
    expect(upperBody.blockers).toContainEqual(
      expect.objectContaining({
        code: 'worktree_nested_repository',
        overridable: false,
      }),
    );

    await rm(upper, { recursive: true, force: true });

    // A symlinked `.git` is also a real repository, so it must not be skipped
    // by the generic symlink filter.
    const real = path.join(wt.canonicalPath, 'vendor', 'real');
    const linked = path.join(wt.canonicalPath, 'vendor', 'linked');
    await mkdir(real, { recursive: true });
    await mkdir(linked, { recursive: true });
    gitIn(real, 'init', '-q');
    await symlink('../real/.git', path.join(linked, '.git'));

    const linkPre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    const linkBody = JSON.parse(linkPre.body!) as {
      blockers: Array<{ code: string; overridable: boolean }>;
    };
    expect(linkBody.blockers).toContainEqual(
      expect.objectContaining({
        code: 'worktree_nested_repository',
        overridable: false,
      }),
    );
  }, 30000);

  it('refuses a parent directory that is itself a repository checkout', async () => {
    const other = path.join(tempRoot, 'other-repo');
    await mkdir(other, { recursive: true });
    gitIn(other, 'init', '-q');

    const sub = path.join(other, 'sub');
    await mkdir(sub);
    const source = { path: mainRepo, markerId: mainMarkerId };
    const info = await worktreeReq(makeAgent([tempRoot, other, sub]), {
      operation: 'inspect',
      ...source,
    });
    expect(JSON.parse(info.body!).suggestedParents).toEqual([tempRoot]);
    for (const parentPath of [other, sub]) {
      const resp = await worktreeReq(agent, {
        operation: 'create',
        ...source,
        branchName: 'feat/in-other',
        parentPath,
      });
      expect(resp.status).toBe(409);
      expect(resp.errorCode).toBe('worktree_parent_outside_allowed_roots');
      expect(existsSync(path.join(parentPath, '.qwen-worker-worktrees'))).toBe(
        false,
      );
    }
  }, 30000);

  it('finds a nested repository below the former depth cutoff', async () => {
    const created = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/nested-deep',
    });
    const wt = JSON.parse(created.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    const deep = path.join(wt.canonicalPath, ...Array<string>(14).fill('d'));
    await mkdir(deep, { recursive: true });
    gitIn(deep, 'init', '-q');

    const pre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    expect(pre.status).toBe(200);
    const preBody = JSON.parse(pre.body!) as {
      canRemove: boolean;
      forceOverridable: boolean;
      blockers: Array<{ code: string; overridable: boolean }>;
    };
    expect(preBody.canRemove).toBe(false);
    expect(preBody.forceOverridable).toBe(false);
    expect(preBody.blockers).toContainEqual(
      expect.objectContaining({
        code: 'worktree_nested_repository',
        overridable: false,
      }),
    );
  }, 30000);

  it('recovers idempotently via git worktree prune when directory is already deleted, and rejects out-of-root absent paths', async () => {
    const created = await worktreeReq(agent, {
      operation: 'create',
      path: mainRepo,
      markerId: mainMarkerId,
      branchName: 'feat/already-gone',
    });
    const wt = JSON.parse(created.body!) as {
      canonicalPath: string;
      markerId: string;
    };
    // Simulate directory removed outside Qwen Code before Step 3 retry.
    await rm(wt.canonicalPath, { recursive: true, force: true });

    const pre = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
    });
    expect(pre.status).toBe(200);
    expect(JSON.parse(pre.body!)).toMatchObject({
      canRemove: true,
      alreadyRemoved: true,
    });

    const removed = await worktreeReq(agent, {
      operation: 'remove',
      path: wt.canonicalPath,
      markerId: wt.markerId,
      sourceMainRepoRoot: mainRepo,
    });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.body!)).toEqual({
      ok: true,
      branchDeleted: false,
      alreadyRemoved: true,
    });
    const retry = await worktreeReq(agent, {
      operation: 'removeWithBranch',
      path: wt.canonicalPath,
      markerId: wt.markerId,
      deleteBranch: true,
      forceDeleteBranch: true,
      expectedBranch: 'feat/already-gone',
    });
    expect(JSON.parse(retry.body!)).toEqual({
      ok: true,
      alreadyRemoved: true,
      branchDeleted: false,
    });
    gitIn(mainRepo, 'show-ref', '--verify', 'refs/heads/feat/already-gone');
    // git worktree prune removed the stale metadata entry.
    expect(gitIn(mainRepo, 'worktree', 'list', '--porcelain')).not.toContain(
      'feat-already-gone',
    );

    // Absent path outside allowedRoots is denied (never treated as alreadyRemoved).
    const outsideAbsent = await worktreeReq(agent, {
      operation: 'preflightRemove',
      path: '/nonexistent-outside-root/wt',
      markerId: wt.markerId,
    });
    expect(outsideAbsent.status).toBe(403);
    expect(outsideAbsent.errorCode).toBe('local_policy_denied');

    // Dangling symlink inside allowedRoots is also denied.
    if (process.platform !== 'win32') {
      const dangling = path.join(tempRoot, 'dangling-wt');
      await symlink(path.join(tempRoot, 'missing-target'), dangling);
      const danglingResp = await worktreeReq(agent, {
        operation: 'remove',
        path: dangling,
        markerId: wt.markerId,
      });
      expect(danglingResp.status).toBe(403);
      expect(danglingResp.errorCode).toBe('local_policy_denied');
    }
  });
});
