/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkspaceFileSystemFactory } from './workspace-file-system.js';
import type { ResolvedPath } from './paths.js';

describe('WorkspaceFileSystem - extra roots', () => {
  let scratch: string;
  let workspace: string;
  let extra: string;

  beforeEach(async () => {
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

  it('skips stale, non-directory, and primary-overlapping entries', async () => {
    const fileEntry = path.join(scratch, 'a-file');
    await fsp.writeFile(fileEntry, 'x\n');
    const insidePrimary = path.join(workspace, 'inner');
    await fsp.mkdir(insidePrimary);
    await fsp.writeFile(path.join(workspace, 'a.txt'), 'a\n');
    await fsp.writeFile(path.join(extra, 'plan.md'), 'plan\n');
    const factory = makeFactory();

    const fs = factory.forAdditionalRoots!([
      path.join(scratch, 'missing'),
      fileEntry,
      scratch,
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
    expect(factory.forAdditionalRoots!([scratch])).toBe(factory);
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
    expect(factory.forFileScope!(workspace)).not.toBe(first);
    const recent = path.join(scratch, 'scope-39');
    expect(factory.forFileScope!(recent)).toBe(factory.forFileScope!(recent));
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
});
