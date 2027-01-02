/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceFileSystemFactory } from './workspace-file-system.js';
import type { ResolvedPath } from './paths.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';

vi.mock('../support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

describe('WorkspaceFileSystem - extra roots', () => {
  let scratch: string;
  let workspace: string;
  let extra: string;

  beforeEach(async () => {
    vi.mocked(writeStderrLine).mockClear();
    scratch = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-wfs-extra-')),
    );
    workspace = path.join(scratch, 'ws');
    extra = path.join(scratch, 'notes');
    await fsp.mkdir(workspace);
    await fsp.mkdir(extra);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  function makeFactory() {
    return createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
  }

  it('keeps the outermost extra root regardless of configured order', async () => {
    const sub = path.join(extra, 'sub');
    await fsp.mkdir(sub);
    await fsp.writeFile(path.join(extra, 'top.md'), 'top\n');
    await fsp.writeFile(path.join(sub, 'nested.md'), 'nested\n');
    const factory = makeFactory();

    for (const configured of [
      [sub, extra],
      [extra, sub],
    ]) {
      const fs = factory.forAdditionalRoots!(configured).forRequest({
        route: 'TEST /op',
      });
      await expect(
        fs.resolve(path.join(extra, 'top.md'), 'read'),
      ).resolves.toBe(path.join(extra, 'top.md'));
      await expect(
        fs.resolve(path.join(sub, 'nested.md'), 'read'),
      ).resolves.toBe(path.join(sub, 'nested.md'));
    }
  });

  it('skips stale, non-directory, and primary-contained entries', async () => {
    const fileEntry = path.join(scratch, 'a-file');
    await fsp.writeFile(fileEntry, 'x\n');
    const insidePrimary = path.join(workspace, 'inner');
    await fsp.mkdir(insidePrimary);
    await fsp.writeFile(path.join(workspace, 'a.txt'), 'a\n');
    await fsp.writeFile(path.join(extra, 'plan.md'), 'plan\n');
    const factory = makeFactory();

    // A primary-contained entry alone admits nothing: the base
    // factory comes back unchanged rather than a derived one with
    // the nested directory as an extra root.
    expect(factory.forAdditionalRoots!([insidePrimary])).toBe(factory);

    const fs = factory.forAdditionalRoots!([
      path.join(scratch, 'missing'),
      fileEntry,
      insidePrimary,
      workspace,
      extra,
    ]).forRequest({ route: 'TEST /op' });

    // The one valid entry works, the primary boundary is unchanged,
    // and skipped entries do not widen it.
    await expect(fs.resolve(path.join(extra, 'plan.md'), 'read')).resolves.toBe(
      path.join(extra, 'plan.md'),
    );
    await expect(fs.resolve('a.txt', 'read')).resolves.toBe(
      path.join(workspace, 'a.txt'),
    );
    await expect(fs.resolve(fileEntry, 'read')).rejects.toMatchObject({
      kind: 'path_outside_workspace',
    });
    await expect(
      fs.resolve(path.join(scratch, 'missing', 'x.md'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
  });

  it('returns the base factory when no entry is admissible', async () => {
    const factory = makeFactory();
    expect(factory.forAdditionalRoots!([path.join(scratch, 'missing')])).toBe(
      factory,
    );
    expect(factory.forAdditionalRoots!([workspace])).toBe(factory);
  });

  it('bounds the derived-factory cache', async () => {
    const factory = makeFactory();
    const first = factory.forFileScope!(workspace);
    expect(factory.forFileScope!(workspace)).toBe(first);

    for (let i = 0; i < 40; i++) {
      const cwd = path.join(scratch, `scope-${i}`);
      await fsp.mkdir(cwd);
      factory.forFileScope!(cwd);
    }

    // The earliest scope was evicted and is re-created on demand;
    // the most recent scopes stay cached.
    const recent = path.join(scratch, 'scope-39');
    const recentFactory = factory.forFileScope!(recent);
    expect(factory.forFileScope!(workspace)).not.toBe(first);
    expect(factory.forFileScope!(recent)).toBe(recentFactory);
  });

  it('refreshes LRU order when a cached scope is touched', async () => {
    const factory = makeFactory();
    const scopes: string[] = [];
    for (let i = 0; i < 32; i++) {
      const cwd = path.join(scratch, `lru-${i}`);
      await fsp.mkdir(cwd);
      scopes.push(cwd);
    }
    const oldest = factory.forFileScope!(scopes[0]!);
    const secondOldest = factory.forFileScope!(scopes[1]!);
    for (const cwd of scopes.slice(2)) factory.forFileScope!(cwd);

    // Touching the oldest entry makes the second-oldest the eviction
    // victim when one more scope overflows the cache.
    expect(factory.forFileScope!(scopes[0]!)).toBe(oldest);
    const overflow = path.join(scratch, 'lru-overflow');
    await fsp.mkdir(overflow);
    factory.forFileScope!(overflow);

    expect(factory.forFileScope!(scopes[0]!)).toBe(oldest);
    expect(factory.forFileScope!(scopes[1]!)).not.toBe(secondOldest);
  });

  it('caches additional-root factories and evicts the earliest root set', async () => {
    const factory = makeFactory();
    expect(factory.forAdditionalRoots!([extra])).toBe(
      factory.forAdditionalRoots!([extra]),
    );

    const roots: string[] = [];
    for (let i = 0; i < 33; i++) {
      const root = path.join(scratch, `root-${i}`);
      await fsp.mkdir(root);
      roots.push(root);
    }
    const first = factory.forAdditionalRoots!([roots[0]!]);
    for (const root of roots.slice(1)) factory.forAdditionalRoots!([root]);

    const recentFactory = factory.forAdditionalRoots!([roots[32]!]);
    expect(factory.forAdditionalRoots!([roots[0]!])).not.toBe(first);
    expect(factory.forAdditionalRoots!([roots[32]!])).toBe(recentFactory);
  });

  it('logs nested and replaced extra roots once per entry', async () => {
    const sub = path.join(extra, 'sub');
    await fsp.mkdir(sub);
    const lines = () =>
      vi
        .mocked(writeStderrLine)
        .mock.calls.map((call) => String(call[0]))
        .filter((line) => line.includes(sub));

    const nestedFactory = makeFactory();
    nestedFactory.forAdditionalRoots!([extra, sub]);
    nestedFactory.forAdditionalRoots!([extra, sub]);
    expect(lines()).toEqual([
      expect.stringContaining(
        'already inside a kept extra workspace directory',
      ),
    ]);

    vi.mocked(writeStderrLine).mockClear();
    makeFactory().forAdditionalRoots!([sub, extra]);
    expect(lines()).toEqual([
      expect.stringContaining(
        'replaced by an enclosing extra workspace directory',
      ),
    ]);
  });

  it('admits an extra root that contains the primary root', async () => {
    await fsp.writeFile(path.join(workspace, 'a.txt'), 'a\n');
    await fsp.writeFile(path.join(extra, 'plan.md'), 'plan\n');
    await fsp.mkdir(path.join(extra, '.git'), { recursive: true });
    await fsp.writeFile(path.join(extra, '.git', 'config'), 'secret\n');
    await fsp.mkdir(path.join(scratch, '.git'), { recursive: true });
    await fsp.writeFile(path.join(scratch, '.git', 'config'), 'secret\n');
    const factory = makeFactory();
    const fs = factory.forAdditionalRoots!([scratch]).forRequest({
      route: 'TEST /op',
    });

    // Sibling paths under the ancestor resolve; primary-relative
    // spelling keeps resolving against the primary root.
    await expect(fs.resolve(path.join(extra, 'plan.md'), 'read')).resolves.toBe(
      path.join(extra, 'plan.md'),
    );
    await expect(fs.resolve('a.txt', 'read')).resolves.toBe(
      path.join(workspace, 'a.txt'),
    );
    await expect(
      fs.resolve(path.join(workspace, 'a.txt'), 'read'),
    ).resolves.toBe(path.join(workspace, 'a.txt'));

    // Checkout metadata outside the primary stays off-limits.
    await expect(
      fs.resolve(path.join(extra, '.git', 'config'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    await expect(
      fs.resolve(path.join(scratch, '.git', 'config'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });

    const entries = await fs.list(scratch as ResolvedPath, {
      includeIgnored: true,
    });
    const names = entries.map((entry) => entry.name);
    expect(names).toContain('ws');
    expect(names).toContain('notes');
    expect(names).not.toContain('.git');

    await expect(
      fs.glob('notes/*.md', {
        cwd: scratch as ResolvedPath,
        includeIgnored: true,
      }),
    ).resolves.toContain(path.join(extra, 'plan.md'));
    // A glob without cwd stays on the primary root.
    await expect(fs.glob('*.txt', { includeIgnored: true })).resolves.toEqual([
      path.join(workspace, 'a.txt'),
    ]);

    // The scoped shape keeps its strict primary rules with an
    // ancestor extra root: absolute sibling paths in, absolute
    // primary paths still out.
    const scoped = factory.forFileScope!(workspace, [scratch]).forRequest({
      route: 'TEST /op',
    });
    await expect(
      scoped.resolve(path.join(extra, 'plan.md'), 'read'),
    ).resolves.toBe(path.join(extra, 'plan.md'));
    await expect(scoped.resolve('a.txt', 'read')).resolves.toBe(
      path.join(workspace, 'a.txt'),
    );
    await expect(
      scoped.resolve(path.join(workspace, 'a.txt'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
  });

  it('keeps checkout metadata under extra roots off-limits unscoped', async () => {
    await fsp.mkdir(path.join(extra, '.git'), { recursive: true });
    await fsp.writeFile(path.join(extra, '.git', 'config'), 'secret\n');
    await fsp.writeFile(path.join(extra, '.qwen-session'), 'secret\n');
    await fsp.writeFile(path.join(extra, 'plan.md'), 'plan\n');
    await fsp.mkdir(path.join(workspace, '.git'), { recursive: true });
    await fsp.writeFile(path.join(workspace, '.git', 'config'), 'primary\n');
    const fs = makeFactory().forAdditionalRoots!([extra]).forRequest({
      route: 'TEST /op',
    });

    await expect(
      fs.resolve(path.join(extra, '.git', 'config'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    await expect(
      fs.resolve(path.join(extra, '.qwen-session'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });

    const entries = await fs.list(extra as ResolvedPath, {
      includeIgnored: true,
    });
    const names = entries.map((entry) => entry.name);
    expect(names).toContain('plan.md');
    expect(names).not.toContain('.git');
    expect(names).not.toContain('.qwen-session');

    const matches = await fs.glob('**/*', {
      cwd: extra as ResolvedPath,
      includeIgnored: true,
    });
    expect(matches).toContain(path.join(extra, 'plan.md'));
    expect(matches).not.toContain(path.join(extra, '.qwen-session'));
    expect(matches).not.toContain(path.join(extra, '.git', 'config'));

    // Unscoped primary-root behavior is unchanged.
    await expect(fs.resolve(path.join('.git', 'config'), 'read')).resolves.toBe(
      path.join(workspace, '.git', 'config'),
    );
  });

  it('refuses extra roots that are or sit inside checkout metadata', async () => {
    const gitDir = path.join(extra, '.git');
    await fsp.mkdir(path.join(gitDir, 'objects'), { recursive: true });
    await fsp.writeFile(path.join(gitDir, 'config'), 'secret\n');
    const sessionDir = path.join(extra, '.qwen-session');
    await fsp.mkdir(sessionDir);
    await fsp.writeFile(path.join(sessionDir, 'state.json'), 'secret\n');
    const gitLink = path.join(scratch, 'git-link');
    await fsp.symlink(gitDir, gitLink, 'junction');
    const factory = makeFactory();

    // A metadata directory named directly, nested inside one, or
    // reached through a symlink admits nothing: the base factory
    // comes back unchanged and the skip is logged.
    for (const entry of [
      gitDir,
      path.join(gitDir, 'objects'),
      sessionDir,
      gitLink,
    ]) {
      expect(factory.forAdditionalRoots!([entry])).toBe(factory);
    }
    const lines = vi
      .mocked(writeStderrLine)
      .mock.calls.map((call) => String(call[0]));
    expect(lines).toContainEqual(
      expect.stringContaining('checkout metadata directory'),
    );

    const fs = factory.forAdditionalRoots!([
      gitDir,
      sessionDir,
      gitLink,
    ]).forRequest({ route: 'TEST /op' });
    await expect(
      fs.resolve(path.join(gitDir, 'config'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    await expect(fs.resolve(gitDir, 'read')).rejects.toMatchObject({
      kind: 'path_outside_workspace',
    });
    await expect(
      fs.resolve(path.join(sessionDir, 'state.json'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });

    const scoped = factory.forFileScope!(workspace, [gitDir]).forRequest({
      route: 'TEST /op',
    });
    await expect(
      scoped.resolve(path.join(gitDir, 'config'), 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
  });
});
