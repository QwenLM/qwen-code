/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Config, WorkspaceContext } from '@qwen-code/core';
import { expect, it, vi } from 'vitest';
import { createMockConfig } from '../../../test-utils/mockConfig.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type { ThreadSessionInternals } from '../contract/handlerContract.js';
import {
  addDirectories,
  addWorkspaceDirectories,
  removeDirectories,
  removeWorkspaceDirectories,
} from './contextHandlers.js';

function withTempRoot(run: (root: string) => void | Promise<void>) {
  return async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-dirs-')));
    try {
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function fakeSession(
  workspace: WorkspaceContext,
  options: { loadMemory?: boolean; refreshMemory?: () => Promise<void> } = {},
) {
  let grants: string[] = [];
  const refreshRuntimeWorkspaceServices = vi.fn();
  const config = createMockConfig({
    getWorkspaceContext: () => workspace,
    permission: {
      getAdditionalDirectories: () => grants,
      setAdditionalDirectories: (dirs: string[]) => {
        grants = dirs;
      },
    } as never,
    refreshRuntimeWorkspaceServices,
    shouldLoadMemoryFromIncludeDirectories: () => options.loadMemory ?? false,
    getMemoryContextManager: () =>
      ({ refresh: options.refreshMemory ?? (async () => {}) }) as never,
  });
  const session = {
    requireConfig: () => config,
    recordWorkspaceDirectories: vi.fn(async () => true),
  };
  return {
    config,
    refreshRuntimeWorkspaceServices,
    session,
    internals: session as unknown as ThreadSessionInternals,
    grants: () => grants,
  };
}

const ctx = {} as ThreadCallContext;

it('reports canonical workspace additions but grants only accepted input paths', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-dirs-')));
  try {
    const cwd = join(root, 'project');
    const target = join(root, 'actual');
    mkdirSync(cwd);
    mkdirSync(target);
    const alias = join(cwd, 'linked');
    symlinkSync(target, alias, 'junction');
    const workspace = new WorkspaceContext(cwd);
    const setAdditionalDirectories = vi.fn();
    const config = {
      getWorkspaceContext: () => workspace,
      permission: {
        getAdditionalDirectories: () => [],
        setAdditionalDirectories,
      },
    } as unknown as Config;
    const result = addWorkspaceDirectories(config, ['linked', 'missing']);
    expect(result.added).toEqual([target]);
    expect(result.failed).toMatchObject([{ path: 'missing' }]);
    expect(setAdditionalDirectories).toHaveBeenCalledWith([alias]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it(
  'revokes grants that resolve to a removed root, including symlink aliases, but keeps sub-directory grants',
  withTempRoot((root) => {
    const cwd = join(root, 'project');
    const target = join(root, 'actual');
    const nested = join(target, 'nested');
    mkdirSync(cwd);
    mkdirSync(nested, { recursive: true });
    const alias = join(cwd, 'linked');
    symlinkSync(target, alias, 'junction');
    const workspace = new WorkspaceContext(cwd);
    const { config, grants } = fakeSession(workspace);
    addWorkspaceDirectories(config, ['linked']);
    config.permission!.setAdditionalDirectories([...grants(), target, nested]);

    const result = removeWorkspaceDirectories(config, [target, cwd]);

    expect(result.removed).toEqual([target]);
    expect(result.failed).toMatchObject([{ path: cwd }]);
    expect(result.directories).toEqual([cwd]);
    expect(grants()).toEqual([nested]);
  }),
);

it(
  'refreshes workspace services and memory and persists only when asked',
  withTempRoot(async (root) => {
    const cwd = join(root, 'project');
    const other = join(root, 'other');
    mkdirSync(cwd);
    mkdirSync(other);
    const workspace = new WorkspaceContext(cwd);
    const refreshMemory = vi.fn(async () => {});
    const { refreshRuntimeWorkspaceServices, session, internals } =
      fakeSession(workspace, { loadMemory: true, refreshMemory });

    const added = await addDirectories(internals, ctx, [other], {
      persist: true,
    });
    expect(added.warnings).toBeUndefined();
    expect(session.recordWorkspaceDirectories).toHaveBeenLastCalledWith([
      cwd,
      other,
    ]);

    const removed = await removeDirectories(internals, ctx, [other]);
    expect(removed).toEqual({ removed: [other], failed: [], directories: [cwd] });
    expect(refreshRuntimeWorkspaceServices).toHaveBeenCalledTimes(2);
    expect(refreshMemory).toHaveBeenCalledTimes(2);
    expect(session.recordWorkspaceDirectories).toHaveBeenCalledTimes(1);

    await removeDirectories(internals, ctx, [other], { persist: true });
    expect(refreshRuntimeWorkspaceServices).toHaveBeenCalledTimes(2);
    expect(session.recordWorkspaceDirectories).toHaveBeenCalledTimes(1);
  }),
);

it(
  'reports persist and memory failures as warnings after the change applies',
  withTempRoot(async (root) => {
    const cwd = join(root, 'project');
    const other = join(root, 'other');
    mkdirSync(cwd);
    mkdirSync(other);
    const workspace = new WorkspaceContext(cwd);
    workspace.addDirectory(other);
    const { session, internals } = fakeSession(workspace, {
      loadMemory: true,
      refreshMemory: async () => {
        throw new Error('memory boom');
      },
    });
    session.recordWorkspaceDirectories.mockRejectedValueOnce(
      new Error('disk boom'),
    );

    const result = await removeDirectories(internals, ctx, [other], {
      persist: true,
    });

    expect(result.directories).toEqual([cwd]);
    expect(result.warnings).toEqual([
      'failed to persist workspace directories: disk boom',
      'failed to refresh memory: memory boom',
    ]);
  }),
);

it('rejects empty or blank directory lists', async () => {
  const { internals } = fakeSession(new WorkspaceContext(tmpdir()));
  await expect(removeDirectories(internals, ctx, [])).rejects.toThrow(
    'missing or invalid directories',
  );
  await expect(removeDirectories(internals, ctx, [' '])).rejects.toThrow(
    'missing or invalid directories',
  );
});

it(
  'revokes the grant of a deleted root whose grant spelling goes through a symlinked parent',
  withTempRoot(async (root) => {
    const cwd = join(root, 'project');
    const realParent = join(root, 'real-parent');
    const proj = join(realParent, 'proj');
    mkdirSync(cwd);
    mkdirSync(proj, { recursive: true });
    const linkedParent = join(root, 'linked-parent');
    symlinkSync(realParent, linkedParent, 'junction');
    const workspace = new WorkspaceContext(cwd);
    const { config, internals, grants } = fakeSession(workspace);
    addWorkspaceDirectories(config, [join(linkedParent, 'proj')]);
    expect(grants()).toEqual([join(linkedParent, 'proj')]);
    rmSync(proj, { recursive: true });

    const result = await removeDirectories(internals, ctx, [proj]);

    expect(result.removed).toEqual([proj]);
    expect(grants()).toEqual([]);
  }),
);

it(
  'warns when persist is requested but session persistence is disabled',
  withTempRoot(async (root) => {
    const cwd = join(root, 'project');
    const other = join(root, 'other');
    mkdirSync(cwd);
    mkdirSync(other);
    const { session, internals } = fakeSession(new WorkspaceContext(cwd));
    session.recordWorkspaceDirectories.mockResolvedValueOnce(false);

    const result = await addDirectories(internals, ctx, [other], {
      persist: true,
    });

    expect(result.directories).toEqual([cwd, other]);
    expect(result.warnings).toEqual([
      'workspace directories not persisted: session persistence is disabled',
    ]);
  }),
);
