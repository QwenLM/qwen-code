/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  workspaceRegistrationId,
  WorkspaceRegistrationStore,
} from '../workspace-registration-store.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import {
  createApp,
  createMockRegistry,
  makeRuntime,
  REAL_DIR,
} from './workspace-management-test-fixtures.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(REAL_DIR, 'qwen-desktop-project-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function setup() {
  const primary = join(root, 'primary');
  const path = join(root, 'New Project');
  await mkdir(primary);
  const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
  const registry = createMockRegistry([
    makeRuntime(primary, { primary: true }),
  ]);
  const { handle } = createApp({
    workspaceRegistry: registry,
    workspaceRegistrationStore: store,
  });
  const proposal = handle.previewDesktopProject({ kind: 'empty', path });
  return { path, store, registry, handle, proposal };
}

describe('Desktop project registration', () => {
  it('creates and persists the exact previewed project only after commit', async () => {
    const { path, store, registry, proposal } = await setup();
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();

    await expect(proposal.commit(() => undefined)).resolves.toEqual({
      cwd: path,
    });
    expect(await readdir(path)).toEqual([]);
    expect((await store.read()).workspaces).toEqual([path]);
    expect(registry.getByWorkspaceCwd(path)?.workspaceCwd).toBe(path);
  });

  it('does not create or publish a project if its prompt is gone', async () => {
    const { path, store, registry, proposal } = await setup();
    await expect(
      proposal.commit(() => {
        throw new Error('Prompt cancelled');
      }),
    ).resolves.toHaveProperty('error');
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });

  it('rolls back an empty created folder when registration fails mid-commit so retry succeeds', async () => {
    const { path, store, registry, handle, proposal } = await setup();
    let calls = 0;
    const failed = await proposal.commit(() => {
      calls += 1;
      if (calls >= 2) throw new Error('Prompt cancelled mid-registration');
    });
    expect(failed).toHaveProperty('error');
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();

    // Same-path create retry succeeds cleanly.
    const retry = handle.previewDesktopProject({ kind: 'empty', path });
    await expect(retry.commit(() => undefined)).resolves.toEqual({ cwd: path });
    expect((await store.read()).workspaces).toEqual([path]);
  });

  it('preserves user data and reports the residual directory if rollback cannot remove it', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Residual Project');
    await mkdir(primary);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
      createWorkspaceRuntime: async (cwd) => {
        await writeFile(join(cwd, 'user.txt'), 'keep');
        throw new Error('runtime boot failed');
      },
    });
    const proposal = handle.previewDesktopProject({
      kind: 'empty',
      path,
    });
    const result = await proposal.commit(() => undefined);
    expect('error' in result && result.error).toContain(path);
    expect('error' in result && result.error).toContain('kind "existing"');
    expect(await readdir(path)).toEqual(['user.txt']);
  });

  it('keeps the created folder and reports it when the persisted registration cannot be rolled back', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Unresolved Project');
    await mkdir(primary);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
      validateWorkspaceRuntimeForPublication: async () => {
        throw new Error('publication failed');
      },
    });
    vi.spyOn(store, 'removeById').mockRejectedValue(
      new Error('registration store offline'),
    );
    const proposal = handle.previewDesktopProject({
      kind: 'empty',
      path,
    });

    const result = await proposal.commit(() => undefined);
    // Deleting the folder here would leave a registration pointing at nothing.
    expect(await readdir(path)).toEqual([]);
    expect((await store.read()).workspaces).toEqual([path]);
    expect('error' in result && result.error).toContain(
      'could not be rolled back',
    );
    expect('error' in result && result.error).toContain(path);
    if ('error' in result) {
      const instructionIdx = result.error.indexOf('left in place');
      const pathIdx = result.error.indexOf(path);
      expect(instructionIdx).toBeGreaterThan(-1);
      expect(pathIdx).toBeGreaterThan(instructionIdx);
      expect(pathIdx).toBeLessThan(256);
    }
  });
  it('persists an optional sidebar display name when provided', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Renamed Project');
    await mkdir(primary);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
    });
    const proposal = handle.previewDesktopProject({
      kind: 'empty',
      path,
      name: 'Reading List',
    });
    await expect(proposal.commit(() => undefined)).resolves.toEqual({
      cwd: path,
      displayName: 'Reading List',
    });
    expect(registry.getByWorkspaceCwd(path)?.displayName).toBe('Reading List');
    expect(
      (await store.read()).displayNames?.[workspaceRegistrationId(path)],
    ).toBe('Reading List');
  });

  it('commits an existing folder via the Desktop route without modifying its contents', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Existing Project');
    await mkdir(primary);
    await mkdir(path);
    await writeFile(join(path, 'README.md'), 'hello');
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
    });
    const proposal = handle.previewDesktopProject({
      kind: 'existing',
      path,
      name: 'Existing Sidebar Name',
    });

    await expect(proposal.commit(() => undefined)).resolves.toEqual({
      cwd: path,
      displayName: 'Existing Sidebar Name',
    });
    expect(await readdir(path)).toEqual(['README.md']);
    expect((await store.read()).workspaces).toEqual([path]);
    expect(registry.getByWorkspaceCwd(path)?.displayName).toBe(
      'Existing Sidebar Name',
    );
  });

  it('rejects commit when an existing folder is swapped after preview', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Existing Project');
    await mkdir(primary);
    await mkdir(path);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
    });
    const proposal = handle.previewDesktopProject({ kind: 'existing', path });
    await rename(path, join(root, 'previous-project'));
    await mkdir(path);

    const result = await proposal.commit(() => undefined);
    expect(result).toEqual({
      error: 'The folder changed after the preview. Try again.',
    });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });

  it('rejects commit when an empty project parent is swapped after preview', async () => {
    const primary = join(root, 'primary');
    const parent = join(root, 'parent');
    const path = join(parent, 'New Project');
    await mkdir(primary);
    await mkdir(parent);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
    });
    const proposal = handle.previewDesktopProject({ kind: 'empty', path });
    await rename(parent, join(root, 'previous-parent'));
    await mkdir(parent);

    const result = await proposal.commit(() => undefined);
    expect(result).toEqual({
      error: 'The folder changed after the preview. Try again.',
    });
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });

  it('returns the generic availability message when an empty target appears before commit', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Appeared Project');
    await mkdir(primary);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
    });
    const proposal = handle.previewDesktopProject({ kind: 'empty', path });
    await mkdir(path);
    await writeFile(join(path, 'keep.txt'), 'keep');

    const result = await proposal.commit(() => undefined);
    expect(result).toEqual({
      error: 'The project folder is no longer available. Preview it again.',
    });
    expect(await readdir(path)).toEqual(['keep.txt']);
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });

  it('preserves the folder-changed error when an existing folder is swapped mid-commit', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Swapped Mid Commit');
    await mkdir(primary);
    await mkdir(path);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
      createWorkspaceRuntime: async (cwd) => {
        await rename(path, join(root, 'swapped-away'));
        await mkdir(path);
        return makeRuntime(cwd);
      },
    });
    const proposal = handle.previewDesktopProject({ kind: 'existing', path });

    const result = await proposal.commit(() => undefined);
    expect(result).toEqual({
      error: 'The folder changed after the preview. Try again.',
    });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });

  it('preserves the folder-changed error when an empty project folder is swapped mid-commit', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Swapped Empty');
    await mkdir(primary);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
      createWorkspaceRuntime: async (cwd) => {
        await rename(path, join(root, 'swapped-empty-away'));
        await mkdir(path);
        return makeRuntime(cwd);
      },
    });
    const proposal = handle.previewDesktopProject({ kind: 'empty', path });

    const result = await proposal.commit(() => undefined);
    expect('error' in result && result.error).toContain(
      'The folder changed after the preview. Try again.',
    );
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });

  it('preserves specific assertDesktopReady errors during mid/late commit stages without leaking internal errors', async () => {
    const { handle, proposal, store, registry, path } = await setup();

    // Prompt deactivated inside store.add lock (4th assertActive call:
    // prepare, pre-runtime, post-runtime, store.add).
    let calls = 0;
    const promptGone = await proposal.commit(() => {
      calls += 1;
      if (calls === 4) {
        throw new Error('The Desktop prompt is no longer active.');
      }
    });
    expect(promptGone).toEqual({
      error: 'The Desktop prompt is no longer active.',
    });
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();

    // Unknown error from assertActive falls back safely without leaking raw text.
    const leaked = handle.previewDesktopProject({ kind: 'empty', path });
    let leakCalls = 0;
    const sanitized = await leaked.commit(() => {
      leakCalls += 1;
      if (leakCalls === 2) {
        throw new Error('internal secret /etc/shadow');
      }
    });
    expect(sanitized).toEqual({
      error: 'The Desktop prompt is no longer active.',
    });

    // Generation-closed and runtime-changed errors are preserved.
    const genProposal = handle.previewDesktopProject({ kind: 'empty', path });
    let genCalls = 0;
    await expect(
      genProposal.commit(() => {
        genCalls += 1;
        if (genCalls === 3) throw new WorkspaceGenerationClosedError();
      }),
    ).resolves.toEqual({
      error: 'Workspace runtime generation is no longer active.',
    });

    const runtimeChangedProposal = handle.previewDesktopProject({
      kind: 'empty',
      path,
    });
    let changeCalls = 0;
    await expect(
      runtimeChangedProposal.commit(() => {
        changeCalls += 1;
        if (changeCalls === 5) {
          throw new Error('The Desktop runtime has changed.');
        }
      }),
    ).resolves.toEqual({
      error: 'The Desktop runtime has changed.',
    });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });

  it('preserves the shutdown and moved-workspace errors mid-commit while keeping generic 500 for runtime failures', async () => {
    const primary = join(root, 'primary');
    const shutdownPath = join(root, 'Shutdown Project');
    const movedPath = join(root, 'Moved Project');
    const boomPath = join(root, 'Boom Project');
    await mkdir(primary);

    // Shutdown mid-commit
    {
      const store = new WorkspaceRegistrationStore(
        primary,
        join(root, 'qwen-shutdown'),
      );
      const registry = createMockRegistry([
        makeRuntime(primary, { primary: true }),
      ]);
      let sealPromise: Promise<void> | undefined;
      const { handle } = createApp({
        workspaceRegistry: registry,
        workspaceRegistrationStore: store,
        createWorkspaceRuntime: async (cwd) => {
          sealPromise = handle.sealAndWait();
          return makeRuntime(cwd);
        },
      });
      const proposal = handle.previewDesktopProject({
        kind: 'empty',
        path: shutdownPath,
      });
      const result = await proposal.commit(() => undefined);
      await sealPromise;
      expect(result).toEqual({
        error: 'Workspace management is shutting down.',
      });
      expect((await store.read()).workspaces).toEqual([]);
      expect(registry.getByWorkspaceCwd(shutdownPath)).toBeUndefined();
    }

    // Moved workspace mid-commit
    {
      const store = new WorkspaceRegistrationStore(
        primary,
        join(root, 'qwen-moved'),
      );
      const registry = createMockRegistry([
        makeRuntime(primary, { primary: true }),
      ]);
      const { handle } = createApp({
        workspaceRegistry: registry,
        workspaceRegistrationStore: store,
        createWorkspaceRuntime: async () =>
          makeRuntime(join(root, 'somewhere-else')),
      });
      const proposal = handle.previewDesktopProject({
        kind: 'empty',
        path: movedPath,
      });
      const result = await proposal.commit(() => undefined);
      expect(result).toEqual({
        error: 'The workspace moved after the project preview.',
      });
      expect((await store.read()).workspaces).toEqual([]);
    }

    // Unexpected runtime error stays generic (no internal path/detail leak)
    {
      const store = new WorkspaceRegistrationStore(
        primary,
        join(root, 'qwen-boom'),
      );
      const registry = createMockRegistry([
        makeRuntime(primary, { primary: true }),
      ]);
      const { handle } = createApp({
        workspaceRegistry: registry,
        workspaceRegistrationStore: store,
        createWorkspaceRuntime: async () => {
          throw new Error('EACCES /internal/secret/path');
        },
      });
      const proposal = handle.previewDesktopProject({
        kind: 'empty',
        path: boomPath,
      });
      const result = await proposal.commit(() => undefined);
      expect(result).toEqual({ error: 'Failed to register workspace' });
      expect('error' in result && result.error).not.toContain('/internal/');
    }
  });

  it('places recovery instructions before the path so long paths cannot clip guidance under the 512-char hint cap', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Residual Order Project');
    await mkdir(primary);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
      createWorkspaceRuntime: async (cwd) => {
        await writeFile(join(cwd, 'user.txt'), 'keep');
        throw new Error('runtime boot failed');
      },
    });
    const proposal = handle.previewDesktopProject({ kind: 'empty', path });
    const result = await proposal.commit(() => undefined);
    expect('error' in result).toBe(true);
    if ('error' in result) {
      const instructionIdx = result.error.indexOf(
        'use create_project with kind "existing" to register it',
      );
      const pathIdx = result.error.indexOf(path);
      expect(instructionIdx).toBeGreaterThan(-1);
      expect(pathIdx).toBeGreaterThan(instructionIdx);
      expect(pathIdx).toBeLessThan(256);
    }
  });
});
