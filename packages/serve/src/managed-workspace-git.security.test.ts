/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runManagedWorkspaceGit } from './managed-workspace-git.js';
import { readWorkspaceGit } from './workspace-git-read.js';

async function identity(dir: string) {
  const info = await fs.lstat(dir, { bigint: true });
  return { device: info.dev.toString(), inode: info.ino.toString() };
}

function runGit(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
}

function initCommitRepo(dir: string, branch = 'main', file = 'a.txt') {
  runGit(dir, 'init', '-q', '-b', branch);
  runGit(dir, 'config', 'user.name', 'Test');
  runGit(dir, 'config', 'user.email', 'test@example.invalid');
  runGit(dir, 'config', 'commit.gpgsign', 'false');
  return async (content = 'one\n') => {
    await fs.writeFile(path.join(dir, file), content);
    runGit(dir, 'add', file);
    runGit(dir, 'commit', '-qm', `commit-${branch}`);
  };
}

describe.skipIf(process.platform === 'win32')(
  'managed Git checkout boundary security',
  () => {
    let root: string;
    let victim: string;
    const statusReq = { protocolVersion: 1, operation: 'status' } as const;
    const okResult = {
      operation: 'status' as const,
      data: {
        v: 2 as const,
        branch: 'main',
        detached: false,
        hasHead: true,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      },
    };

    beforeEach(async () => {
      root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'managed-git-sec-')),
      );
      victim = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'managed-git-sec-victim-')),
      );
      await (
        await initCommitRepo(root)
      )();
      await (
        await initCommitRepo(victim, 'victim-secret', 'secret.env')
      )('API_KEY=secret\n');
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(victim, { recursive: true, force: true });
    });

    it('rejects <symlink>/.. worktree gitdir, commondir and gitdir back-link escapes while allowing clean relative pointers', async () => {
      const wtId = 'wt-1';
      const wtDir = path.join(root, '.qwen-managed-worktrees', wtId);
      await fs.mkdir(path.dirname(wtDir), { recursive: true });
      runGit(root, 'worktree', 'add', '-q', '-b', 'wt-branch', wtDir);
      const wtGitDir = path.join(root, '.git/worktrees', wtId);
      const wtScope = {
        sessionId: 's-sec',
        contextDigest: `sha256:${'a'.repeat(64)}`,
        worktreeId: wtId,
        worktreeRevision: 1,
        cwdRelative: `.qwen-managed-worktrees/${wtId}`,
        worktreeRootIdentity: await identity(wtDir),
      };
      const rootId = await identity(root);

      // Clean relative pointers (without --relative-paths flag for Git < 2.48 compatibility).
      const origDotGit = await fs.readFile(path.join(wtDir, '.git'), 'utf8');
      const origGitDir = await fs.readFile(
        path.join(wtGitDir, 'gitdir'),
        'utf8',
      );
      await fs.writeFile(
        path.join(wtDir, '.git'),
        `gitdir: ../../.git/worktrees/${wtId}\n`,
      );
      await fs.writeFile(
        path.join(wtGitDir, 'gitdir'),
        `../../../.qwen-managed-worktrees/${wtId}/.git\n`,
      );
      expect(
        await runManagedWorkspaceGit(
          root,
          `.qwen-managed-worktrees/${wtId}`,
          statusReq,
          rootId,
          wtScope,
          readWorkspaceGit,
        ),
      ).toMatchObject({
        protocolVersion: 1,
        operation: 'status',
        data: { branch: 'wt-branch' },
      });

      // Path A (relative & absolute): wtDir/jump -> stage/d1/d2/d3; gitdir: jump/../../../.git/worktrees/wt-1
      const stageGit = path.join(wtDir, 'stage/.git/worktrees', wtId);
      await fs.mkdir(path.join(wtDir, 'stage/d1/d2/d3'), { recursive: true });
      await fs.mkdir(stageGit, { recursive: true });
      await fs.writeFile(
        path.join(stageGit, 'HEAD'),
        'ref: refs/heads/victim-secret\n',
      );
      await fs.writeFile(
        path.join(stageGit, 'commondir'),
        `${path.join(victim, '.git')}\n`,
      );
      await fs.symlink(
        path.join(wtDir, 'stage/d1/d2/d3'),
        path.join(wtDir, 'jump'),
      );

      for (const crafted of [
        `gitdir: jump/../../../.git/worktrees/${wtId}\n`,
        `gitdir: ${wtDir}/jump/../../../.git/worktrees/${wtId}\n`,
      ]) {
        await fs.writeFile(path.join(wtDir, '.git'), crafted);
        const spy = vi.fn(readWorkspaceGit);
        expect(
          await runManagedWorkspaceGit(
            root,
            `.qwen-managed-worktrees/${wtId}`,
            statusReq,
            rootId,
            wtScope,
            spy,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(spy).not.toHaveBeenCalled();
      }
      await fs.writeFile(path.join(wtDir, '.git'), origDotGit);
      await fs.writeFile(path.join(wtGitDir, 'gitdir'), origGitDir);

      // Path B: wtGitDir/commondir = jump/../../.. where jump -> victim/.git/d1/d2/d3
      const origCommonDir = await fs.readFile(
        path.join(wtGitDir, 'commondir'),
        'utf8',
      );
      await fs.mkdir(path.join(victim, '.git/d1/d2/d3'), { recursive: true });
      await fs.symlink(
        path.join(victim, '.git/d1/d2/d3'),
        path.join(wtGitDir, 'jump'),
      );
      await fs.writeFile(path.join(wtGitDir, 'commondir'), 'jump/../../..\n');
      const spyB = vi.fn(readWorkspaceGit);
      expect(
        await runManagedWorkspaceGit(
          root,
          `.qwen-managed-worktrees/${wtId}`,
          statusReq,
          rootId,
          wtScope,
          spyB,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spyB).not.toHaveBeenCalled();
      await fs.writeFile(path.join(wtGitDir, 'commondir'), origCommonDir);

      // Path C: wtGitDir/gitdir = jump/.. back-link traversal
      await fs.writeFile(
        path.join(wtGitDir, 'gitdir'),
        `jump/../../../../.qwen-managed-worktrees/${wtId}/.git\n`,
      );
      const spyC = vi.fn(readWorkspaceGit);
      expect(
        await runManagedWorkspaceGit(
          root,
          `.qwen-managed-worktrees/${wtId}`,
          statusReq,
          rootId,
          wtScope,
          spyC,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spyC).not.toHaveBeenCalled();
    });

    it('rejects symlinked reftable directories and files while allowing regular reftable stub layout', async () => {
      const rootId = await identity(root);
      const extReftable = path.join(victim, 'reftable-dir');
      await fs.mkdir(extReftable, { recursive: true });
      await fs.writeFile(path.join(extReftable, 'tables.list'), '');

      await fs.symlink(extReftable, path.join(root, '.git/reftable'));
      const spy = vi.fn(async () => okResult);
      expect(
        await runManagedWorkspaceGit(
          root,
          '.',
          statusReq,
          rootId,
          undefined,
          spy,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spy).not.toHaveBeenCalled();

      await fs.rm(path.join(root, '.git/reftable'));
      await fs.mkdir(path.join(root, '.git/reftable'));
      await fs.symlink(
        path.join(extReftable, 'tables.list'),
        path.join(root, '.git/reftable/tables.list'),
      );
      expect(
        await runManagedWorkspaceGit(
          root,
          '.',
          statusReq,
          rootId,
          undefined,
          spy,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spy).not.toHaveBeenCalled();

      // Legitimate reftable layout has regular files in .git/reftable and a stub file at .git/refs/heads.
      await fs.rm(path.join(root, '.git/reftable/tables.list'));
      await fs.writeFile(path.join(root, '.git/reftable/tables.list'), '');
      await fs.rm(path.join(root, '.git/refs/heads'), {
        recursive: true,
        force: true,
      });
      await fs.writeFile(
        path.join(root, '.git/refs/heads'),
        'this repository uses the reftable format\n',
      );
      expect(
        await runManagedWorkspaceGit(
          root,
          '.',
          statusReq,
          rootId,
          undefined,
          spy,
        ),
      ).toEqual({ protocolVersion: 1, ...okResult });
    });

    it('rejects symlinked remotes, branches, sparse-checkout and transient markers before dispatch', async () => {
      const rootId = await identity(root);
      const extFile = path.join(victim, 'ext.txt');
      await fs.writeFile(
        extFile,
        'Pull: +refs/heads/*:refs/remotes/origin/*\n',
      );

      for (const rel of [
        'remotes/origin',
        'branches/origin',
        'info/sparse-checkout',
        'CHERRY_PICK_HEAD',
        'REVERT_HEAD',
        'MERGE_HEAD',
        'rebase-merge/head-name',
        'rebase-apply/head-name',
        'sequencer/todo',
      ]) {
        const target = path.join(root, '.git', rel);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.symlink(extFile, target);
        const spy = vi.fn(readWorkspaceGit);
        expect(
          await runManagedWorkspaceGit(
            root,
            '.',
            statusReq,
            rootId,
            undefined,
            spy,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(spy).not.toHaveBeenCalled();
        await fs.rm(target);
      }

      // Also check linked worktree private git/info/sparse-checkout symlink.
      const wtId = 'wt-sc';
      const wtDir = path.join(root, '.qwen-managed-worktrees', wtId);
      await fs.mkdir(path.dirname(wtDir), { recursive: true });
      runGit(root, 'worktree', 'add', '-q', '-b', 'wt-sc', wtDir);
      const wtInfo = path.join(root, '.git/worktrees', wtId, 'info');
      await fs.mkdir(wtInfo, { recursive: true });
      const wtScope = {
        sessionId: 's-sc',
        contextDigest: `sha256:${'b'.repeat(64)}`,
        worktreeId: wtId,
        worktreeRevision: 1,
        cwdRelative: `.qwen-managed-worktrees/${wtId}`,
        worktreeRootIdentity: await identity(wtDir),
      };
      // Positive control before planting symlink.
      expect(
        await runManagedWorkspaceGit(
          root,
          `.qwen-managed-worktrees/${wtId}`,
          statusReq,
          rootId,
          wtScope,
          readWorkspaceGit,
        ),
      ).toMatchObject({
        protocolVersion: 1,
        operation: 'status',
        data: { branch: 'wt-sc' },
      });
      await fs.symlink(extFile, path.join(wtInfo, 'sparse-checkout'));
      const spyWt = vi.fn(readWorkspaceGit);
      expect(
        await runManagedWorkspaceGit(
          root,
          `.qwen-managed-worktrees/${wtId}`,
          statusReq,
          rootId,
          wtScope,
          spyWt,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spyWt).not.toHaveBeenCalled();
    });

    it('rejects symref escapes via arbitrary .git entries, nested dirs, worktrees and common/HEAD while tolerating sibling worktree plain-file edits', async () => {
      const rootId = await identity(root);
      const victimHead = path.join(victim, '.git/HEAD');
      const victimGit = path.join(victim, '.git');
      const mainRef = path.join(root, '.git/refs/heads/main');
      const origMainRef = await fs.readFile(mainRef, 'utf8');

      for (const [linkRel, linkTarget, symref] of [
        ['ORIG_HEAD', victimHead, 'ref: ORIG_HEAD\n'],
        ['x', victimHead, 'ref: x\n'],
        ['evil_dir', victimGit, 'ref: evil_dir/HEAD\n'],
        ['a/b/c/evil', victimHead, 'ref: a/b/c/evil\n'],
        ['worktrees/evil', victimGit, 'ref: worktrees/evil/HEAD\n'],
        ['worktrees/evil/HEAD', victimHead, 'ref: worktrees/evil/HEAD\n'],
      ]) {
        const linkPath = path.join(root, '.git', linkRel);
        await fs.mkdir(path.dirname(linkPath), { recursive: true });
        await fs.symlink(linkTarget, linkPath);
        await fs.writeFile(mainRef, symref);
        const spy = vi.fn(readWorkspaceGit);
        expect(
          await runManagedWorkspaceGit(
            root,
            '.',
            statusReq,
            rootId,
            undefined,
            spy,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(spy).not.toHaveBeenCalled();
        await fs.writeFile(mainRef, origMainRef);
        await fs.rm(path.join(root, '.git', linkRel.split('/')[0]!), {
          recursive: true,
          force: true,
        });
      }

      // Linked worktree: common/HEAD symlink, git/ORIG_HEAD symlink, and sibling worktree isolation.
      const wt1 = path.join(root, '.qwen-managed-worktrees/wt-a');
      const wt2 = path.join(root, '.qwen-managed-worktrees/wt-b');
      await fs.mkdir(path.dirname(wt1), { recursive: true });
      runGit(root, 'worktree', 'add', '-q', '-b', 'branch-a', wt1);
      runGit(root, 'worktree', 'add', '-q', '-b', 'branch-b', wt2);
      const wt1Scope = {
        sessionId: 's-a',
        contextDigest: `sha256:${'c'.repeat(64)}`,
        worktreeId: 'wt-a',
        worktreeRevision: 1,
        cwdRelative: '.qwen-managed-worktrees/wt-a',
        worktreeRootIdentity: await identity(wt1),
      };

      // Sibling worktree wt-b plain file mutation during wt-a read must not false-409 wt-a.
      const siblingEditReader = vi.fn(
        async (repoRoot: string, q: Parameters<typeof readWorkspaceGit>[1]) => {
          await fs.writeFile(
            path.join(root, '.git/worktrees/wt-b/FETCH_HEAD'),
            'concurrent-sibling-write\n',
          );
          return readWorkspaceGit(repoRoot, q);
        },
      );
      expect(
        await runManagedWorkspaceGit(
          root,
          '.qwen-managed-worktrees/wt-a',
          statusReq,
          rootId,
          wt1Scope,
          siblingEditReader,
        ),
      ).toMatchObject({
        protocolVersion: 1,
        operation: 'status',
        data: { branch: 'branch-a' },
      });

      // Symlinked git/ORIG_HEAD inside wt-a is refused pre-dispatch.
      const wtOrigHead = path.join(root, '.git/worktrees/wt-a/ORIG_HEAD');
      await fs.rm(wtOrigHead, { force: true });
      await fs.symlink(victimHead, wtOrigHead);
      const spyWtOrig = vi.fn(readWorkspaceGit);
      expect(
        await runManagedWorkspaceGit(
          root,
          '.qwen-managed-worktrees/wt-a',
          statusReq,
          rootId,
          wt1Scope,
          spyWtOrig,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spyWtOrig).not.toHaveBeenCalled();
      await fs.rm(wtOrigHead);

      // Symlinked common/HEAD while reading linked worktree wt-a is refused pre-dispatch.
      const commonHead = path.join(root, '.git/HEAD');
      const origCommonHead = await fs.readFile(commonHead, 'utf8');
      await fs.rm(commonHead);
      await fs.symlink(victimHead, commonHead);
      const spyCommonHead = vi.fn(readWorkspaceGit);
      expect(
        await runManagedWorkspaceGit(
          root,
          '.qwen-managed-worktrees/wt-a',
          statusReq,
          rootId,
          wt1Scope,
          spyCommonHead,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spyCommonHead).not.toHaveBeenCalled();
      await fs.rm(commonHead);
      await fs.writeFile(commonHead, origCommonHead);
    });
  },
);
