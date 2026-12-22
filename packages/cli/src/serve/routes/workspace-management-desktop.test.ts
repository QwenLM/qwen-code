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

  it('restores effective displayName and rejects conflicting names for a previously persisted inactive workspace', async () => {
    const primary = join(root, 'primary');
    const path = join(root, 'Recovered Project');
    await mkdir(primary);
    await mkdir(path);
    const store = new WorkspaceRegistrationStore(primary, join(root, 'qwen'));
    // Simulate a workspace persisted before startup that was skipped because the folder was unavailable.
    await store.add(path, 'Saved Name');
    const registry = createMockRegistry([
      makeRuntime(primary, { primary: true }),
    ]);
    const { handle } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
    });

    // Conflicting requested name must not falsely claim success or overwrite/delete the persisted entry.
    const conflictProposal = handle.previewDesktopProject({
      kind: 'existing',
      path,
      name: 'Different Name',
    });
    const conflictResult = await conflictProposal.commit(() => undefined);
    expect('error' in conflictResult && conflictResult.error).toContain(
      'Saved Name',
    );
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
    expect(
      (await store.read()).displayNames?.[workspaceRegistrationId(path)],
    ).toBe('Saved Name');

    // Recovering without a conflicting name succeeds and reports the restored effective displayName.
    const recoverProposal = handle.previewDesktopProject({
      kind: 'existing',
      path,
    });
    await expect(recoverProposal.commit(() => undefined)).resolves.toEqual({
      cwd: path,
      displayName: 'Saved Name',
    });
    expect(registry.getByWorkspaceCwd(path)?.displayName).toBe('Saved Name');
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
    expect('error' in result && result.error).toContain(
      'The project folder is no longer available. Preview it again.',
    );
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
    expect('error' in result && result.error).toContain(
      'The project folder is no longer available. Preview it again.',
    );
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.read()).workspaces).toEqual([]);
    expect(registry.getByWorkspaceCwd(path)).toBeUndefined();
  });
});
