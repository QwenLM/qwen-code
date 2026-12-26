/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  isLazyWorktree,
  materializeLazyWorktree,
} from '@qwen-code/qwen-code-core/services/lazy-worktree.js';
import {
  createWorkspaceFileSystemFactory,
  type WorkspaceFileSystemFactory,
} from './index.js';
import { canonicalizeWorkspace } from './paths.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function createLazyHarness(): Promise<{
  scratch: string;
  workspace: string;
  worktree: string;
  worktreeRel: string;
  factory: WorkspaceFileSystemFactory;
}> {
  const scratch = await fsp.mkdtemp(
    path.join(tmpdir(), 'qwen-wfs-lazy-materialize-'),
  );
  const workspace = canonicalizeWorkspace(path.join(scratch, 'ws'));
  await fsp.mkdir(workspace);
  git(workspace, 'init', '-q', '-b', 'main');
  git(
    workspace,
    'config',
    'core.hooksPath',
    path.join(workspace, '.git/hooks'),
  );
  git(workspace, 'config', 'user.name', 'Test');
  git(workspace, 'config', 'user.email', 'test@example.invalid');
  await fsp.writeFile(path.join(workspace, 'AGENTS.md'), 'Use local tools');
  await fsp.mkdir(path.join(workspace, 'src'));
  await fsp.writeFile(path.join(workspace, 'src/a'), 'original');
  await fsp.writeFile(path.join(workspace, 'src/thing.ts'), 'export {};\n');
  await fsp.writeFile(path.join(workspace, 'README.md'), 'readme');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-qm', 'initial');
  const base = git(workspace, 'rev-parse', 'HEAD');
  const result = await new GitWorktreeService(workspace).createUserWorktree(
    'lazy',
    base,
    { detached: true, lazy: true },
  );
  expect(result.success).toBe(true);
  const worktree = result.worktree!.path;
  expect(await isLazyWorktree(worktree)).toBe(true);
  const factory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: true,
    emit: () => {},
  });
  return {
    scratch,
    workspace,
    worktree,
    worktreeRel: path.relative(workspace, worktree),
    factory,
  };
}

async function initRepo(cwd: string, readme: string): Promise<void> {
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'core.hooksPath', path.join(cwd, '.git/hooks'));
  git(cwd, 'config', 'user.name', 'Test');
  git(cwd, 'config', 'user.email', 'test@example.invalid');
  await fsp.writeFile(path.join(cwd, 'README.md'), readme);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'initial');
}

async function createNestedLazyHarness(): Promise<{
  scratch: string;
  workspace: string;
  worktree: string;
  factory: WorkspaceFileSystemFactory;
}> {
  const scratch = await fsp.mkdtemp(
    path.join(tmpdir(), 'qwen-wfs-lazy-nested-'),
  );
  const workspace = canonicalizeWorkspace(path.join(scratch, 'ws'));
  await fsp.mkdir(workspace);
  git(workspace, 'init', '-q', '-b', 'main');
  const nested = path.join(workspace, 'inner');
  await fsp.mkdir(nested);
  await initRepo(nested, 'nested readme');
  await fsp.mkdir(path.join(nested, 'src'));
  await fsp.writeFile(path.join(nested, 'src/data.txt'), 'nested data\n');
  git(nested, 'add', '.');
  git(nested, 'commit', '-qm', 'nested data');
  const base = git(nested, 'rev-parse', 'HEAD');
  const result = await new GitWorktreeService(nested).createUserWorktree(
    'lazy',
    base,
    { detached: true, lazy: true },
  );
  expect(result.success).toBe(true);
  const worktree = result.worktree!.path;
  expect(await isLazyWorktree(worktree)).toBe(true);
  await expect(
    fsp.access(path.join(workspace, '.qwen', 'worktrees')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
  const factory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: true,
    emit: () => {},
  });
  return { scratch, workspace, worktree, factory };
}

describe.runIf(process.platform === 'linux')(
  'WorkspaceFileSystem lazy materialization',
  () => {
    let scratch: string | undefined;
    afterEach(async () => {
      if (scratch) {
        await fsp.rm(scratch, { recursive: true, force: true });
        scratch = undefined;
      }
    });

    it('materializes before createDirectory can poison a deferred path', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      await expect(
        fs.createDirectory!(path.join(h.worktreeRel, 'README.md')),
      ).rejects.toMatchObject({ kind: 'file_already_exists' });
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('readme');
    });

    it('materializes before deleting a deferred file', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      await fs.deleteFile!(path.join(h.worktreeRel, 'src/a'));
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      await expect(
        fsp.stat(path.join(h.worktree, 'src/a')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('materializes before same-host tool writes', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      await h.factory.writeSameHostToolText?.(
        { originatorClientId: 'client', sessionId: 'session', route: 'TEST' },
        {
          path: path.join(h.worktreeRel, 'README.md'),
          content: 'updated',
        },
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('updated');
    });

    it('materializes when fileScope uses the worktree itself as root', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const scoped = h.factory.forFileScope?.(h.worktree);
      expect(scoped).toBeDefined();
      const fs = scoped!.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(await fs.resolve('README.md', 'read')).toBe(
        path.join(h.worktree, 'README.md'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('readme');
    });

    it.each(['./', ''])(
      'materializes for a lazy worktree glob with prefix %j',
      async (prefix) => {
        const h = await createLazyHarness();
        scratch = h.scratch;
        const fs = h.factory.forRequest({
          originatorClientId: 'client',
          sessionId: 'session',
          route: 'TEST',
        });
        const hits = await fs.glob(`${prefix}${h.worktreeRel}/src/**/*.ts`, {
          includeIgnored: true,
        });
        expect(hits).toContain(path.join(h.worktree, 'src/thing.ts'));
        expect(await isLazyWorktree(h.worktree)).toBe(false);
      },
    );

    it('materializes before resolving a path with internal .. segments', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(
        await fs.resolve(`${h.worktreeRel}/src/../README.md`, 'read'),
      ).toBe(path.join(h.worktree, 'README.md'));
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('readme');
    });

    it('materializes when glob runs from a scoped lazy worktree root', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const scoped = h.factory.forFileScope?.(h.worktree);
      expect(scoped).toBeDefined();
      const fs = scoped!.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(await fs.glob('src/**/*.ts')).toContain(
        path.join(h.worktree, 'src/thing.ts'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
    });

    it('rejects an invalid path without materializing', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      await expect(
        fs.resolve(`${h.worktreeRel}/README.md\0`, 'read'),
      ).rejects.toThrow();
      expect(await isLazyWorktree(h.worktree)).toBe(true);
    });

    it('materializes a nested lazy worktree reached through a directory symlink alias', async () => {
      const h = await createNestedLazyHarness();
      scratch = h.scratch;
      await fsp.symlink(
        path.relative(h.workspace, h.worktree),
        path.join(h.workspace, 'alias'),
      );
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(await fs.resolve('alias/README.md', 'read')).toBe(
        path.join(h.worktree, 'README.md'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('nested readme');
    });

    it('materializes a deferred file reached through a dangling symlink alias', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      await fsp.symlink(
        path.join(h.worktreeRel, 'README.md'),
        path.join(h.workspace, 'alias.md'),
      );
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(await fs.resolve('alias.md', 'write')).toBe(
        path.join(h.worktree, 'README.md'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
    });

    it('materializes through a symlink into a missing deferred directory', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      await fsp.symlink(
        path.join(h.worktreeRel, 'src'),
        path.join(h.workspace, 'alias-src'),
      );
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(await fs.resolve('alias-src/a', 'read')).toBe(
        path.join(h.worktree, 'src/a'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(await fsp.readFile(path.join(h.worktree, 'src/a'), 'utf8')).toBe(
        'original',
      );
    });

    it('materializes through a missing deferred directory alias for write intent', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      await fsp.symlink(
        path.join(h.worktreeRel, 'src'),
        path.join(h.workspace, 'alias-src'),
      );
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(await fs.resolve('alias-src/thing.ts', 'write')).toBe(
        path.join(h.worktree, 'src/thing.ts'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
    });

    it('materializes through a missing deferred directory alias for stat intent', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      await fsp.symlink(
        path.join(h.worktreeRel, 'src'),
        path.join(h.workspace, 'alias-src'),
      );
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      expect(await fs.resolve('alias-src/thing.ts', 'stat')).toBe(
        path.join(h.worktree, 'src/thing.ts'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
    });

    it('does not materialize an ENOTDIR path under a lazy worktree', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      await expect(
        fs.resolve(`${h.worktreeRel}/AGENTS.md/child`, 'write'),
      ).rejects.toThrow();
      expect(await isLazyWorktree(h.worktree)).toBe(true);
    });

    it('materializes a lazy worktree of a nested repository on read', async () => {
      const h = await createNestedLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      const rel = path.relative(
        h.workspace,
        path.join(h.worktree, 'README.md'),
      );
      expect(await fs.resolve(rel, 'read')).toBe(
        path.join(h.worktree, 'README.md'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('nested readme');
    });

    it('materializes a lazy worktree of a nested repository before a write resolves', async () => {
      const h = await createNestedLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      const rel = path.relative(
        h.workspace,
        path.join(h.worktree, 'README.md'),
      );
      expect(await fs.resolve(rel, 'write')).toBe(
        path.join(h.worktree, 'README.md'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      await expect(
        materializeLazyWorktree(h.worktree),
      ).resolves.toBeUndefined();
    });

    it('materializes a nested lazy worktree reached through a symlink alias for glob', async () => {
      const h = await createNestedLazyHarness();
      scratch = h.scratch;
      await fsp.symlink(
        path.relative(h.workspace, h.worktree),
        path.join(h.workspace, 'alias'),
      );
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      const hits = await fs.glob('alias/src/**', {
        includeIgnored: true,
      });
      expect(hits).toContain(path.join(h.worktree, 'src/data.txt'));
      expect(await isLazyWorktree(h.worktree)).toBe(false);
    });

    it('materializes a nested lazy worktree for an explicit glob target', async () => {
      const h = await createNestedLazyHarness();
      scratch = h.scratch;
      const fs = h.factory.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      const rel = path.relative(h.workspace, h.worktree);
      const hits = await fs.glob(`${rel}/src/**`, { includeIgnored: true });
      expect(hits).toContain(path.join(h.worktree, 'src/data.txt'));
      expect(await isLazyWorktree(h.worktree)).toBe(false);
    });

    it('materializes a nested lazy worktree and its lazy parent workspace', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const nested = path.join(h.worktree, 'inner');
      await fsp.mkdir(nested);
      await initRepo(nested, 'child readme');
      const base = git(nested, 'rev-parse', 'HEAD');
      const result = await new GitWorktreeService(nested).createUserWorktree(
        'child',
        base,
        { detached: true, lazy: true },
      );
      expect(result.success).toBe(true);
      const childWorktree = result.worktree!.path;
      expect(await isLazyWorktree(h.worktree)).toBe(true);
      expect(await isLazyWorktree(childWorktree)).toBe(true);

      const scoped = h.factory.forFileScope?.(h.worktree);
      expect(scoped).toBeDefined();
      const fs = scoped!.forRequest({
        originatorClientId: 'client',
        sessionId: 'session',
        route: 'TEST',
      });
      const rel = path.relative(
        h.worktree,
        path.join(childWorktree, 'README.md'),
      );
      expect(await fs.resolve(rel, 'read')).toBe(
        path.join(childWorktree, 'README.md'),
      );
      expect(await isLazyWorktree(childWorktree)).toBe(false);
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(childWorktree, 'README.md'), 'utf8'),
      ).toBe('child readme');
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('readme');
    });
  },
);
