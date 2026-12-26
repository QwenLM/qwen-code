/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

function request(h: { factory: WorkspaceFileSystemFactory }) {
  return h.factory.forRequest({
    originatorClientId: 'client',
    sessionId: 'session',
    route: 'TEST',
  });
}

async function linkNestedAlias(
  h: {
    scratch: string;
    workspace: string;
    worktree: string;
  },
  kind: 'workspace' | 'outside' | 'symlinked-parent',
): Promise<string> {
  const linkRoot = kind === 'outside' ? h.scratch : h.workspace;
  const alias = path.join(linkRoot, 'alias');
  await fsp.symlink(path.relative(linkRoot, h.worktree), alias);
  if (kind !== 'symlinked-parent') return path.join(alias, 'README.md');
  const wsLink = path.join(h.scratch, 'ws-link');
  await fsp.symlink(path.relative(h.scratch, h.workspace), wsLink);
  return path.join(wsLink, 'alias', 'README.md');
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
      const fs = request(h);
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
      const fs = request(h);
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

    it.each(['resolve', 'glob'] as const)(
      'materializes when fileScope uses the worktree itself as root for %s',
      async (mode) => {
        const h = await createLazyHarness();
        scratch = h.scratch;
        const scoped = h.factory.forFileScope?.(h.worktree);
        expect(scoped).toBeDefined();
        const fs = scoped!.forRequest({
          originatorClientId: 'client',
          sessionId: 'session',
          route: 'TEST',
        });
        if (mode === 'resolve') {
          expect(await fs.resolve('README.md', 'read')).toBe(
            path.join(h.worktree, 'README.md'),
          );
        } else {
          expect(await fs.glob('src/**/*.ts')).toContain(
            path.join(h.worktree, 'src/thing.ts'),
          );
        }
        expect(await isLazyWorktree(h.worktree)).toBe(false);
        expect(
          await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
        ).toBe('readme');
      },
    );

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
      const fs = request(h);
      expect(
        await fs.resolve(`${h.worktreeRel}/src/../README.md`, 'read'),
      ).toBe(path.join(h.worktree, 'README.md'));
      expect(await isLazyWorktree(h.worktree)).toBe(false);
      expect(
        await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
      ).toBe('readme');
    });

    it('rejects an invalid path without materializing', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const fs = request(h);
      await expect(
        fs.resolve(`${h.worktreeRel}/README.md\0`, 'read'),
      ).rejects.toThrow();
      expect(await isLazyWorktree(h.worktree)).toBe(true);
    });

    it.each(['workspace', 'outside', 'symlinked-parent'] as const)(
      'materializes a nested lazy worktree through a %s symlink alias on read',
      async (kind) => {
        const h = await createNestedLazyHarness();
        scratch = h.scratch;
        const target = await linkNestedAlias(h, kind);
        const fs = h.factory.forRequest({
          originatorClientId: 'client',
          sessionId: 'session',
          route: 'TEST',
        });
        expect(await fs.resolve(target, 'read')).toBe(
          path.join(h.worktree, 'README.md'),
        );
        expect(await isLazyWorktree(h.worktree)).toBe(false);
        expect(
          await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
        ).toBe('nested readme');
      },
    );

    it.each(['workspace', 'outside', 'symlinked-parent'] as const)(
      'materializes before same-host write through a %s symlink alias',
      async (kind) => {
        const h = await createNestedLazyHarness();
        scratch = h.scratch;
        const target = await linkNestedAlias(h, kind);
        await h.factory.writeSameHostToolText?.(
          { originatorClientId: 'client', sessionId: 'session', route: 'TEST' },
          { path: target, content: 'updated' },
        );
        expect(await isLazyWorktree(h.worktree)).toBe(false);
        await expect(
          materializeLazyWorktree(h.worktree),
        ).resolves.toBeUndefined();
        expect(
          await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
        ).toBe('updated');
      },
    );

    it('materializes a deferred file reached through a dangling symlink alias', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      await fsp.symlink(
        path.join(h.worktreeRel, 'README.md'),
        path.join(h.workspace, 'alias.md'),
      );
      const fs = request(h);
      expect(await fs.resolve('alias.md', 'write')).toBe(
        path.join(h.worktree, 'README.md'),
      );
      expect(await isLazyWorktree(h.worktree)).toBe(false);
    });

    it.each(['read', 'write', 'stat'] as const)(
      'materializes through a missing deferred directory alias for %s intent',
      async (intent) => {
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
        const relative =
          intent === 'read' ? 'alias-src/a' : 'alias-src/thing.ts';
        const expected = path.join(
          h.worktree,
          'src',
          intent === 'read' ? 'a' : 'thing.ts',
        );
        expect(await fs.resolve(relative, intent)).toBe(expected);
        expect(await isLazyWorktree(h.worktree)).toBe(false);
        if (intent === 'read') {
          expect(await fsp.readFile(expected, 'utf8')).toBe('original');
        }
      },
    );

    it('does not materialize an ENOTDIR path under a lazy worktree', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const fs = request(h);
      await expect(
        fs.resolve(`${h.worktreeRel}/AGENTS.md/child`, 'write'),
      ).rejects.toThrow();
      expect(await isLazyWorktree(h.worktree)).toBe(true);
    });

    it.each(['read', 'write'] as const)(
      'materializes a lazy worktree of a nested repository on %s',
      async (intent) => {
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
        expect(await fs.resolve(rel, intent)).toBe(
          path.join(h.worktree, 'README.md'),
        );
        expect(await isLazyWorktree(h.worktree)).toBe(false);
        if (intent === 'read') {
          expect(
            await fsp.readFile(path.join(h.worktree, 'README.md'), 'utf8'),
          ).toBe('nested readme');
        } else {
          await expect(
            materializeLazyWorktree(h.worktree),
          ).resolves.toBeUndefined();
        }
      },
    );

    it.each(['alias', 'explicit'] as const)(
      'materializes a nested lazy worktree for %s glob target',
      async (mode) => {
        const h = await createNestedLazyHarness();
        scratch = h.scratch;
        let pattern: string;
        if (mode === 'alias') {
          await fsp.symlink(
            path.relative(h.workspace, h.worktree),
            path.join(h.workspace, 'alias'),
          );
          pattern = 'alias/src/**';
        } else {
          pattern = `${path.relative(h.workspace, h.worktree)}/src/**`;
        }
        const fs = h.factory.forRequest({
          originatorClientId: 'client',
          sessionId: 'session',
          route: 'TEST',
        });
        const hits = await fs.glob(pattern, { includeIgnored: true });
        expect(hits).toContain(path.join(h.worktree, 'src/data.txt'));
        expect(await isLazyWorktree(h.worktree)).toBe(false);
      },
    );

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

    it('does not canonicalize an ordinary write outside the workspace', async () => {
      const h = await createLazyHarness();
      scratch = h.scratch;
      const outside = path.join(h.scratch, 'outside.txt');
      await fsp.writeFile(outside, 'outside');
      const fs = request(h);
      const spy = vi.spyOn(fsp, 'realpath');
      try {
        await expect(fs.resolve(outside, 'write')).rejects.toThrow();
        expect(
          spy.mock.calls.filter(([candidate]) => String(candidate) === outside),
        ).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    });
  },
);
