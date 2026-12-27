/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { promises as fsPromises } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runManagedWorkspaceGit } from './managed-workspace-git.js';
import type { SessionWorkspaceFileScope } from './managed-workspace-files.js';

async function identity(dir: string) {
  const info = await fs.stat(dir, { bigint: true });
  return { device: String(info.dev), inode: String(info.ino) };
}

describe.skipIf(process.platform === 'win32')(
  'managed Git checkout boundary',
  () => {
    let root: string;
    const request = { protocolVersion: 1, operation: 'log' };
    const result = {
      operation: 'log' as const,
      data: { v: 1 as const, available: true, entries: [], hasMore: false },
    };
    const read = vi.fn(async () => result);
    function git(...args: string[]) {
      return execFileSync('git', args, {
        encoding: 'utf8',
        cwd: root,
        env: {
          PATH: process.env['PATH'],
          HOME: root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
        stdio: 'pipe',
      });
    }
    async function run(
      raw: unknown = request,
      scope?: SessionWorkspaceFileScope,
    ) {
      return runManagedWorkspaceGit(
        root,
        scope?.cwdRelative ?? 'src',
        raw,
        await identity(root),
        scope,
        read,
      );
    }
    beforeEach(async () => {
      read.mockClear();
      root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'managed-git-')),
      );
      await fs.mkdir(path.join(root, 'src'));
      git('init', '-b', 'main');
    });
    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });
    it('discovers only up to the authorized root and passes no transport fields', async () => {
      expect(await run()).toEqual({ protocolVersion: 1, ...result });
      expect(read).toHaveBeenCalledWith(
        root,
        { operation: 'log', skip: 0, limit: 50 },
        expect.any(Number),
      );
      const sub = path.join(root, 'src');
      expect(
        await runManagedWorkspaceGit(
          sub,
          '.',
          request,
          await identity(sub),
          undefined,
          read,
        ),
      ).toMatchObject({ error: { code: 'workspace_git_not_repository' } });
      expect(read).toHaveBeenCalledTimes(1);
    });
    it('stops before dispatch at a nested checkout marker', async () => {
      await fs.writeFile(path.join(root, 'src', '.git'), 'gitdir: elsewhere');
      expect(
        await runManagedWorkspaceGit(
          root,
          '.',
          { protocolVersion: 1, operation: 'diffFile', path: 'src/private' },
          await identity(root),
          undefined,
          read,
        ),
      ).toMatchObject({ error: { code: 'invalid_request' } });
      expect(read).not.toHaveBeenCalled();
    });
    it('reads a HEAD deletion when a file replaces its parent directory', async () => {
      const dir = path.join(root, 'dir');
      const file = 'dir/old.txt';
      await fs.mkdir(dir);
      await fs.writeFile(path.join(root, file), 'old\n');
      git('add', file);
      git(
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'base',
      );
      await fs.rm(dir, { recursive: true });
      await fs.writeFile(dir, 'replacement\n');
      expect(
        git('diff', '--no-renames', '--name-status', 'HEAD', '--', file),
      ).toBe(`D\t${file}\n`);
      const data = { v: 1 as const, available: true, path: file, hunks: [] };
      const reader = vi.fn(async () => ({
        operation: 'diffFile' as const,
        data,
      }));
      const query = { operation: 'diffFile', path: file };
      expect(
        await runManagedWorkspaceGit(
          root,
          'src',
          { protocolVersion: 1, ...query },
          await identity(root),
          undefined,
          reader,
        ),
      ).toEqual({ protocolVersion: 1, operation: 'diffFile', data });
      expect(reader).toHaveBeenCalledWith(root, query, expect.any(Number));
    });
    it('refuses invalid requests and symlinks before reading', async () => {
      await fs.symlink(os.tmpdir(), path.join(root, 'escape'));
      for (const raw of [
        { ...request, auth: {} },
        { ...request, skip: 10001 },
        { ...request, limit: 0 },
        { ...request, limit: 1.5 },
        { ...request, protocolVersion: '1' },
        { ...request, operation: 'status', path: 'x' },
        ...[
          '../x',
          '.',
          'a\nb',
          'a\u0085b',
          'd/'.repeat(512) + 'x',
          'escape/file',
          'C:/x',
          'a//b',
          'a\\b',
          '/x',
          '.git/config',
          '.qwen-managed-worktrees/x',
        ].map((file) => ({ ...request, operation: 'diffFile', path: file })),
      ]) {
        expect(await run(raw)).toEqual({
          protocolVersion: 1,
          error: { code: 'invalid_request' },
        });
      }
      expect(read).not.toHaveBeenCalled();
    });
    it.each([
      'objects/ab',
      'objects/ab/loose',
      'objects/pack/pack-test.pack',
      'objects/pack/pack-test.idx',
      'refs/heads/main',
      'refs/remotes/origin/main',
    ])('rejects a symlink at %s before dispatch', async (relative) => {
      const entry = path.join(root, '.git', relative);
      await fs.mkdir(path.dirname(entry), { recursive: true });
      const target = relative === 'objects/ab' ? 'src' : '.git/HEAD';
      await fs.symlink(path.join(root, target), entry);
      expect(await run()).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(read).not.toHaveBeenCalled();
    });
    it.each(['objects/ab/loose', 'objects/pack/test.idx', 'refs/heads/main'])(
      'discards reads when %s changes in place',
      async (relative) => {
        const entry = path.join(root, '.git', relative);
        await fs.mkdir(path.dirname(entry), { recursive: true });
        await fs.writeFile(entry, 'before');
        read.mockImplementationOnce(async () => {
          await fs.writeFile(entry, 'changed');
          return result;
        });
        expect(await run()).toMatchObject({
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(read).toHaveBeenCalledTimes(1);
      },
    );
    it('stops at the metadata depth limit before dispatch', async () => {
      await fs.mkdir(path.join(root, '.git/refs', 'd/'.repeat(33)), {
        recursive: true,
      });
      expect(await run()).toMatchObject({
        error: { code: 'workspace_git_unavailable' },
      });
      expect(read).not.toHaveBeenCalled();
    });
    it('stops at the metadata entry limit before dispatch', async () => {
      const target = path.join(root, '.git/refs/tags');
      const realOpendir = fsPromises.opendir.bind(fsPromises);
      const spy = vi
        .spyOn(fsPromises, 'opendir')
        .mockImplementation(async (dirPath, options) => {
          if (String(dirPath) !== target) {
            return realOpendir(dirPath, options);
          }
          return {
            async *[Symbol.asyncIterator]() {
              for (let i = 0; i < 20_001; i++) {
                yield { name: `tag-${i}` };
              }
            },
          } as unknown as Awaited<ReturnType<typeof fsPromises.opendir>>;
        });
      try {
        expect(await run()).toMatchObject({
          error: { code: 'workspace_git_unavailable' },
        });
        expect(read).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
    it('rejects redirected metadata and object stores', async () => {
      const marker = path.join(root, '.git');
      const invalid = { error: { code: 'workspace_git_scope_invalid' } };
      await fs.writeFile(
        path.join(marker, 'objects/info/alternates'),
        '/outside',
      );
      expect(await run()).toMatchObject(invalid);
      await fs.rename(marker, path.join(root, 'metadata'));
      await fs.writeFile(marker, 'gitdir: /outside');
      expect(await run()).toMatchObject(invalid);
      expect(read).not.toHaveBeenCalled();
    });
    it('rechecks identity after reads and suppresses diagnostics', async () => {
      read.mockRejectedValueOnce(new Error('/secret'));
      expect(await run()).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_unavailable' },
      });
      read.mockImplementationOnce(async () => {
        await fs.rename(path.join(root, 'src'), path.join(root, 'old'));
        await fs.mkdir(path.join(root, 'src'));
        return result;
      });
      expect(await run()).toMatchObject({
        error: { code: 'workspace_git_scope_invalid' },
      });
    });
    it('pins a linked checkout even while its parent remains valid', async () => {
      git(
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'base',
      );
      const cwdRelative = '.qwen-managed-worktrees/one';
      const target = path.join(root, cwdRelative);
      git('worktree', 'add', '-b', 'other', target);
      const scope = {
        sessionId: 's',
        contextDigest: `sha256:${'a'.repeat(64)}`,
        worktreeId: 'one',
        worktreeRevision: 1,
        cwdRelative,
        worktreeRootIdentity: await identity(target),
      };
      expect(await run(request, scope)).toEqual({
        protocolVersion: 1,
        ...result,
      });
      expect(read).toHaveBeenCalledWith(
        target,
        expect.anything(),
        expect.any(Number),
      );
      const invalid = { error: { code: 'workspace_git_scope_invalid' } };
      const privateRefs = path.join(root, '.git/worktrees/one/refs/worktree');
      await fs.mkdir(privateRefs, { recursive: true });
      await fs.symlink(target, path.join(privateRefs, 'alias'));
      expect(await run(request, scope)).toMatchObject(invalid);
      await fs.unlink(path.join(privateRefs, 'alias'));
      expect(
        await run(request, {
          ...scope,
          worktreeRootIdentity: { device: '0', inode: '0' },
        }),
      ).toMatchObject(invalid);
      await fs.writeFile(
        path.join(root, '.git/worktrees/one/gitdir'),
        path.join(root, '.git'),
      );
      expect(await run(request, scope)).toMatchObject(invalid);
      await fs.unlink(path.join(target, '.git'));
      expect(await run(request, scope)).toMatchObject(invalid);
      await fs.rm(target, { recursive: true });
      expect(await run(request, scope)).toMatchObject(invalid);
      expect(read).toHaveBeenCalledTimes(1);
    });
    it('returns workspace_git_not_repository for all four operations outside a repository', async () => {
      const plain = path.join(root, 'plain');
      await fs.mkdir(plain);
      const identityOfPlain = await identity(plain);
      const ops = [
        { operation: 'status' },
        { operation: 'diff' },
        { operation: 'diffFile', path: 'a.txt' },
        { operation: 'log' },
      ];
      for (const query of ops) {
        expect(
          await runManagedWorkspaceGit(
            plain,
            '.',
            { protocolVersion: 1, ...query },
            identityOfPlain,
            undefined,
            read,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_not_repository' },
        });
      }
      expect(read).not.toHaveBeenCalled();
    });
    it('detects metadata and pointer swaps during read even when restored', async () => {
      const invalid = { error: { code: 'workspace_git_scope_invalid' } };
      let calls = 0;
      const mutateAndRestore = async (mutate: () => Promise<void>) =>
        runManagedWorkspaceGit(
          root,
          'src',
          request,
          await identity(root),
          undefined,
          async () => {
            calls++;
            await mutate();
            return result;
          },
        );
      expect(
        await mutateAndRestore(async () => {
          const head = path.join(root, '.git/HEAD');
          const original = await fs.readFile(head, 'utf8');
          await fs.writeFile(head, 'ref: refs/heads/swapped\n');
          await fs.writeFile(head, original);
        }),
      ).toMatchObject(invalid);
      expect(
        await mutateAndRestore(async () => {
          const alt = path.join(root, '.git/objects/info/alternates');
          await fs.writeFile(alt, '/outside\n');
          await fs.unlink(alt);
        }),
      ).toMatchObject(invalid);
      expect(calls).toBe(2);
    });
    it('rejects a diffFile intermediate symlink introduced during read', async () => {
      const outside = path.join(root, 'outside-dir');
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'f.txt'), 'secret\n');
      const sub = path.join(root, 'sub');
      await fs.mkdir(sub);
      const file = 'sub/alias/f.txt';
      const out = await runManagedWorkspaceGit(
        root,
        'src',
        { protocolVersion: 1, operation: 'diffFile', path: file },
        await identity(root),
        undefined,
        async () => {
          await fs.symlink(outside, path.join(sub, 'alias'));
          return {
            operation: 'diffFile',
            data: { v: 1 as const, available: true, path: file, hunks: [] },
          };
        },
      );
      expect(out).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
    });
    it('rejects object store and ref namespace symlinks and metadata windows', async () => {
      const invalid = { error: { code: 'workspace_git_scope_invalid' } };
      const objects = path.join(root, '.git/objects');
      const packDir = path.join(objects, 'pack');
      const externalPack = path.join(root, 'external-pack');
      await fs.mkdir(externalPack);
      await fs.rm(packDir, { recursive: true });
      await fs.symlink(externalPack, packDir);
      expect(await run()).toMatchObject(invalid);
      await fs.unlink(packDir);
      await fs.mkdir(packDir);

      const refsHeads = path.join(root, '.git/refs/heads');
      await fs.rm(refsHeads, { recursive: true, force: true });
      const externalRefs = path.join(root, 'external-refs');
      await fs.mkdir(externalRefs);
      await fs.symlink(externalRefs, refsHeads);
      expect(await run()).toMatchObject(invalid);
      await fs.unlink(refsHeads);
      await fs.mkdir(refsHeads);
      expect(await run()).toMatchObject({ operation: 'log' });
      await fs.writeFile(path.join(objects, '.DS_Store'), 'finder');
      expect(await run()).toMatchObject({ operation: 'log' });

      const packedRefs = path.join(root, '.git/packed-refs');
      await fs.writeFile(packedRefs, 'a'.repeat(40) + ' refs/heads/main\n');
      const original = await fs.readFile(packedRefs, 'utf8');
      const custom = vi.fn(async () => {
        await fs.writeFile(packedRefs, 'b'.repeat(40) + ' refs/heads/main\n');
        await fs.writeFile(packedRefs, original);
        return result;
      });
      expect(
        await runManagedWorkspaceGit(
          root,
          'src',
          request,
          await identity(root),
          undefined,
          custom,
        ),
      ).toMatchObject(invalid);
      expect(custom).toHaveBeenCalledTimes(1);
    });
    it('accepts non-drive Unicode paths and the workspace length limit', async () => {
      for (const pathValue of ['ſ:a', 'K:a', 'd/'.repeat(511) + 'ok']) {
        const reader = vi.fn(async () => ({
          operation: 'diffFile' as const,
          data: { v: 1 as const, available: true, path: pathValue, hunks: [] },
        }));
        expect(
          await runManagedWorkspaceGit(
            root,
            'src',
            { protocolVersion: 1, operation: 'diffFile', path: pathValue },
            await identity(root),
            undefined,
            reader,
          ),
        ).toMatchObject({ operation: 'diffFile' });
        expect(reader).toHaveBeenCalledTimes(1);
      }
      expect(await run({ operation: 'diffFile', path: 's:a' })).toEqual({
        protocolVersion: 1,
        error: { code: 'invalid_request' },
      });
    });
    it('accepts repositories without optional empty objects/info directory', async () => {
      await fs.rmdir(path.join(root, '.git/objects/info'));
      expect(await run()).toEqual({ protocolVersion: 1, ...result });
    });
    it('refuses a symlinked Git index and accepts a missing index', async () => {
      const victim = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'managed-git-victim-')),
      );
      try {
        git(
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@e',
          'commit',
          '--allow-empty',
          '-qm',
          'base',
        );
        execFileSync('git', ['init', '-q', '-b', 'main', victim]);
        execFileSync('git', [
          '-C',
          victim,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@e',
          'commit',
          '--allow-empty',
          '-qm',
          'victim',
        ]);
        await fs.writeFile(
          path.join(victim, 'victim-only-index-entry.txt'),
          'v\n',
        );
        execFileSync('git', [
          '-C',
          victim,
          'add',
          'victim-only-index-entry.txt',
        ]);

        const indexPath = path.join(root, '.git/index');
        await fs.rm(indexPath);
        await fs.symlink(path.join(victim, '.git/index'), indexPath);

        const statusReader = vi.fn(async (repoRoot: string) => {
          execFileSync('git', ['status', '--porcelain=v1'], {
            cwd: repoRoot,
            env: {
              PATH: process.env['PATH'],
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_OPTIONAL_LOCKS: '0',
            },
          });
          return {
            operation: 'status' as const,
            data: {
              v: 2 as const,
              branch: 'main',
              detached: false,
              hasHead: true,
              staged: 1,
              unstaged: 0,
              untracked: 0,
              conflicted: 0,
            },
          };
        });
        expect(
          await runManagedWorkspaceGit(
            root,
            'src',
            { protocolVersion: 1, operation: 'status' },
            await identity(root),
            undefined,
            statusReader,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(statusReader).not.toHaveBeenCalled();

        await fs.unlink(indexPath);
        expect(await run()).toEqual({ protocolVersion: 1, ...result });
      } finally {
        await fs.rm(victim, { recursive: true, force: true });
      }
    });
    it('discards reads when .git/index content changes in place during read', async () => {
      await fs.writeFile(path.join(root, 'tracked.txt'), 'v1\n');
      git('add', 'tracked.txt');
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'base');
      const indexPath = path.join(root, '.git/index');
      const gitDirBefore = await fs.lstat(path.join(root, '.git'), {
        bigint: true,
      });
      const origBytes = await fs.readFile(indexPath);
      const swapped = Buffer.concat([origBytes, Buffer.from([0])]);
      const out = await runManagedWorkspaceGit(
        root,
        'src',
        request,
        await identity(root),
        undefined,
        async () => {
          await fs.writeFile(indexPath, swapped);
          return result;
        },
      );
      const gitDirAfter = await fs.lstat(path.join(root, '.git'), {
        bigint: true,
      });
      expect(gitDirAfter.mtimeNs).toBe(gitDirBefore.mtimeNs);
      expect(out).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
    });
    it('refuses symlinked split-index companions while keeping legitimate split indexes readable', async () => {
      const victim = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'managed-git-split-victim-')),
      );
      try {
        await fs.writeFile(path.join(root, 'safe.txt'), 's\n');
        git('add', 'safe.txt');
        git(
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@e',
          'commit',
          '-qm',
          'base',
        );
        git('update-index', '--split-index');

        const realStatusReader = vi.fn(async (repoRoot: string) => {
          execFileSync(
            'git',
            ['--no-optional-locks', 'status', '--porcelain=v1'],
            {
              cwd: repoRoot,
              env: {
                PATH: process.env['PATH'],
                HOME: root,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
              },
            },
          );
          return {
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
        });
        expect(
          await runManagedWorkspaceGit(
            root,
            'src',
            { protocolVersion: 1, operation: 'status' },
            await identity(root),
            undefined,
            realStatusReader,
          ),
        ).toMatchObject({ protocolVersion: 1, operation: 'status' });
        expect(realStatusReader).toHaveBeenCalledTimes(1);

        execFileSync('git', ['init', '-q', '-b', 'main', victim]);
        await fs.writeFile(path.join(victim, 'victim-split-entry.txt'), 'v\n');
        execFileSync('git', ['-C', victim, 'add', 'victim-split-entry.txt']);
        execFileSync('git', [
          '-C',
          victim,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@e',
          'commit',
          '-qm',
          'victim',
        ]);
        execFileSync('git', ['-C', victim, 'update-index', '--split-index']);
        const victimShared = (await fs.readdir(path.join(victim, '.git'))).find(
          (name) => /^sharedindex\./i.test(name),
        );
        expect(victimShared).toBeDefined();

        for (const name of await fs.readdir(path.join(root, '.git'))) {
          if (/^sharedindex\./i.test(name)) {
            await fs.rm(path.join(root, '.git', name));
          }
        }
        await fs.copyFile(
          path.join(victim, '.git/index'),
          path.join(root, '.git/index'),
        );
        await fs.symlink(
          path.join(victim, '.git', victimShared!),
          path.join(root, '.git', victimShared!),
        );

        const lsFilesReader = vi.fn(async (repoRoot: string) => {
          const tracked = execFileSync('git', ['ls-files'], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: {
              PATH: process.env['PATH'],
              HOME: root,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
            },
          });
          return {
            operation: 'log' as const,
            data: {
              v: 1 as const,
              available: true,
              entries: [],
              hasMore: false,
              leaked: tracked.trim(),
            },
          };
        });
        expect(
          await runManagedWorkspaceGit(
            root,
            'src',
            request,
            await identity(root),
            undefined,
            lsFilesReader,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(lsFilesReader).not.toHaveBeenCalled();

        await fs.unlink(path.join(root, '.git', victimShared!));
        git('read-tree', 'HEAD');
        const cwdRelative = '.qwen-managed-worktrees/wt-split';
        const wtTarget = path.join(root, cwdRelative);
        git('worktree', 'add', '-b', 'wt-split-branch', wtTarget);
        const wtGitDir = path.join(root, '.git/worktrees/wt-split');
        await fs.copyFile(
          path.join(victim, '.git/index'),
          path.join(wtGitDir, 'index'),
        );
        await fs.symlink(
          path.join(victim, '.git', victimShared!),
          path.join(wtGitDir, victimShared!),
        );
        const scope = {
          sessionId: 's-split',
          contextDigest: `sha256:${'b'.repeat(64)}`,
          worktreeId: 'wt-split',
          worktreeRevision: 1,
          cwdRelative,
          worktreeRootIdentity: await identity(wtTarget),
        };
        expect(
          await runManagedWorkspaceGit(
            root,
            cwdRelative,
            request,
            await identity(root),
            scope,
            lsFilesReader,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(lsFilesReader).not.toHaveBeenCalled();
      } finally {
        await fs.rm(victim, { recursive: true, force: true });
      }
    });
    it('stops at the .git top-level entry limit before dispatch', async () => {
      const target = path.join(root, '.git');
      const realOpendir = fsPromises.opendir.bind(fsPromises);
      const spy = vi
        .spyOn(fsPromises, 'opendir')
        .mockImplementation(async (dirPath, options) => {
          if (String(dirPath) !== target) {
            return realOpendir(dirPath, options);
          }
          return {
            async *[Symbol.asyncIterator]() {
              for (let i = 0; i < 20_001; i++) {
                yield { name: `entry-${i}` };
              }
            },
          } as unknown as Awaited<ReturnType<typeof fsPromises.opendir>>;
        });
      try {
        expect(await run()).toMatchObject({
          error: { code: 'workspace_git_unavailable' },
        });
        expect(read).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
    it('refuses symlinked info/exclude, shallow or info directory links while allowing regular or missing exclude files', async () => {
      const victim = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'managed-git-exclude-victim-')),
      );
      try {
        await fs.writeFile(path.join(root, 'kept.txt'), 'k\n');
        git('add', 'kept.txt');
        git(
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@e',
          'commit',
          '-qm',
          'base',
        );
        await fs.writeFile(path.join(root, 'hidden-by-victim.txt'), 'u\n');
        await fs.writeFile(
          path.join(victim, 'victim-exclude'),
          'hidden-by-victim.txt\n',
        );
        await fs.symlink(
          path.join(victim, 'victim-exclude'),
          path.join(root, '.git/info/exclude') + '.link',
        );
        await fs.rm(path.join(root, '.git/info/exclude'));
        await fs.rename(
          path.join(root, '.git/info/exclude') + '.link',
          path.join(root, '.git/info/exclude'),
        );

        const realStatusReader = vi.fn(async (repoRoot: string) => {
          const out = execFileSync(
            'git',
            [
              '--no-optional-locks',
              'status',
              '--porcelain=v1',
              '--untracked-files=all',
            ],
            {
              cwd: repoRoot,
              encoding: 'utf8',
              env: {
                PATH: process.env['PATH'],
                HOME: root,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
              },
            },
          );
          const untracked = out
            .split('\n')
            .filter((l) => l.startsWith('??')).length;
          return {
            operation: 'status' as const,
            data: {
              v: 2 as const,
              branch: 'main',
              detached: false,
              hasHead: true,
              staged: 0,
              unstaged: 0,
              untracked,
              conflicted: 0,
            },
          };
        });
        expect(
          await runManagedWorkspaceGit(
            root,
            'src',
            { protocolVersion: 1, operation: 'status' },
            await identity(root),
            undefined,
            realStatusReader,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(realStatusReader).not.toHaveBeenCalled();

        await fs.rm(path.join(root, '.git/info/exclude'));
        expect(await run()).toEqual({ protocolVersion: 1, ...result });

        const shallowVictim = path.join(victim, 'shallow');
        await fs.writeFile(shallowVictim, '0'.repeat(40) + '\n');
        await fs.symlink(shallowVictim, path.join(root, '.git/shallow'));
        expect(await run()).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        await fs.rm(path.join(root, '.git/shallow'));

        await fs.rm(path.join(root, '.git/info'), {
          recursive: true,
          force: true,
        });
        await fs.symlink(victim, path.join(root, '.git/info'));
        expect(await run()).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
      } finally {
        await fs.rm(victim, { recursive: true, force: true });
      }
    });
    it('refuses symlinked info/attributes and logs/refs/stash, binds attributes in place, and returns invalid_request for FIFO path segments', async () => {
      const victim = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'managed-git-attr-victim-')),
      );
      try {
        await fs.writeFile(path.join(root, 'a.txt'), 'one\n');
        git('add', 'a.txt');
        git(
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@e',
          'commit',
          '-qm',
          'base',
        );
        await fs.writeFile(path.join(root, 'a.txt'), 'two\n');
        const extAttr = path.join(victim, 'attributes');
        await fs.writeFile(extAttr, '*.txt -diff\n');
        await fs.symlink(extAttr, path.join(root, '.git/info/attributes'));
        expect(await run()).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(read).not.toHaveBeenCalled();

        await fs.rm(path.join(root, '.git/info/attributes'));
        await fs.writeFile(
          path.join(root, '.git/info/attributes'),
          '*.bin binary\n',
        );
        expect(await run()).toEqual({ protocolVersion: 1, ...result });

        read.mockImplementationOnce(async () => {
          await fs.writeFile(
            path.join(root, '.git/info/attributes'),
            '*.txt -diff\n',
          );
          return result;
        });
        expect(await run()).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });

        git(
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@e',
          'stash',
          'push',
          '-qm',
          'wip',
        );
        expect(await run()).toEqual({ protocolVersion: 1, ...result });

        const extStash = path.join(victim, 'stash');
        await fs.writeFile(extStash, '0'.repeat(40) + '\n');
        await fs.rm(path.join(root, '.git/logs/refs/stash'));
        await fs.symlink(extStash, path.join(root, '.git/logs/refs/stash'));
        expect(await run()).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        await fs.rm(path.join(root, '.git/logs/refs/stash'));

        execFileSync('mkfifo', [path.join(root, 'pipe')]);
        expect(
          await runManagedWorkspaceGit(
            root,
            'src',
            {
              protocolVersion: 1,
              operation: 'diffFile',
              path: 'pipe/child.txt',
            },
            await identity(root),
            undefined,
            read,
          ),
        ).toEqual({
          protocolVersion: 1,
          error: { code: 'invalid_request' },
        });
      } finally {
        await fs.rm(victim, { recursive: true, force: true });
      }
    });
  },
);
