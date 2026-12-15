/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, { promises as fsp } from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceFileSystemFactory } from './index.js';
import { canonicalizeWorkspace } from './paths.js';

const tmpDirs: string[] = [];

async function makeWorkspace(): Promise<string> {
  const scratch = await fsp.mkdtemp(
    path.join(
      os.tmpdir(),
      `qwen-wfs-glob-async-${randomBytes(4).toString('hex')}-`,
    ),
  );
  tmpDirs.push(scratch);
  const wsDir = path.join(scratch, 'ws');
  await fsp.mkdir(wsDir);
  return canonicalizeWorkspace(wsDir);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('WorkspaceFileSystem.glob async fixed-prefix pre-verification', () => {
  it('prunes ignored subtrees under physical fixed prefixes without calling lstatSync', async () => {
    const workspace = await makeWorkspace();
    await fsp.writeFile(path.join(workspace, '.gitignore'), 'dist/\n');
    await fsp.mkdir(path.join(workspace, 'packages', 'core', 'src'), {
      recursive: true,
    });
    await fsp.mkdir(path.join(workspace, 'packages', 'core', 'dist'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(workspace, 'packages', 'core', 'src', 'index.ts'),
      'export const ok = 1;\n',
    );
    await fsp.writeFile(
      path.join(workspace, 'packages', 'core', 'dist', 'bundle.ts'),
      'export const ignored = 2;\n',
    );

    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    const wfs = factory.forRequest({
      originatorClientId: 'client-1',
      sessionId: 'sess-1',
      route: 'TEST /glob',
    });

    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const readdirSpy = vi.spyOn(fsp, 'readdir');

    const matches = await wfs.glob('packages/core/**/*.ts');
    expect(matches).toEqual([
      path.join(workspace, 'packages', 'core', 'src', 'index.ts'),
    ]);
    expect(lstatSyncSpy).not.toHaveBeenCalled();
    // Walk-time pruning verified: packages/core/dist was never descended into.
    const distDir = path.join(workspace, 'packages', 'core', 'dist');
    const readdirTargets = readdirSpy.mock.calls.map(([p]) => String(p));
    expect(readdirTargets).not.toContain(distDir);
  });

  it('preserves symlinked fixed-prefix semantics alongside physical prefixes in brace patterns', async () => {
    const workspace = await makeWorkspace();
    await fsp.writeFile(
      path.join(workspace, '.gitignore'),
      '/alias/*.ts\ndist/\n',
    );
    await fsp.mkdir(path.join(workspace, 'src'), { recursive: true });
    await fsp.mkdir(path.join(workspace, 'packages', 'core', 'src'), {
      recursive: true,
    });
    await fsp.mkdir(path.join(workspace, 'packages', 'core', 'dist'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(workspace, 'src', 'a.ts'),
      'export const a = 1;\n',
    );
    await fsp.writeFile(
      path.join(workspace, 'packages', 'core', 'src', 'b.ts'),
      'export const b = 2;\n',
    );
    await fsp.writeFile(
      path.join(workspace, 'packages', 'core', 'dist', 'skip.ts'),
      'export const skip = 3;\n',
    );
    await fsp.symlink(
      path.join(workspace, 'src'),
      path.join(workspace, 'alias'),
      'dir',
    );

    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    const wfs = factory.forRequest({
      originatorClientId: 'client-1',
      sessionId: 'sess-1',
      route: 'TEST /glob',
    });

    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');

    // Direct symlinked fixed prefix: not walk-pruned under `/alias/*.ts`,
    // resolves canonically to `src/a.ts`.
    const aliasOnly = await wfs.glob('alias/*.ts');
    expect(aliasOnly).toEqual([path.join(workspace, 'src', 'a.ts')]);

    // Brace-expanded pattern mixing physical prefix and symlinked prefix.
    const mixed = await wfs.glob('{packages/core,alias}/**/*.ts');
    expect(mixed.sort()).toEqual(
      [
        path.join(workspace, 'packages', 'core', 'src', 'b.ts'),
        path.join(workspace, 'src', 'a.ts'),
      ].sort(),
    );
    expect(lstatSyncSpy).not.toHaveBeenCalled();
  });

  it('handles missing fixed-prefix directories and includeIgnored cleanly', async () => {
    const workspace = await makeWorkspace();
    await fsp.writeFile(path.join(workspace, '.gitignore'), 'dist/\n');
    await fsp.mkdir(path.join(workspace, 'packages', 'core', 'dist'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(workspace, 'packages', 'core', 'dist', 'out.ts'),
      'export const out = 1;\n',
    );

    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    const wfs = factory.forRequest({
      originatorClientId: 'client-1',
      sessionId: 'sess-1',
      route: 'TEST /glob',
    });

    expect(await wfs.glob('does-not-exist/sub/**/*.ts')).toEqual([]);
    expect(
      await wfs.glob('packages/core/**/*.ts', { includeIgnored: true }),
    ).toEqual([path.join(workspace, 'packages', 'core', 'dist', 'out.ts')]);
  });
});
