/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExtensionStore } from './extension-store.js';

describe('ExtensionStore versioned install ownership and idempotent clear', () => {
  let root: string;
  let extensionsDir: string;
  let storeDir: string;
  let enablementPath: string;
  const workspacePath = (...segments: string[]) =>
    path.resolve('/workspace', ...segments);
  const legacyWorkspaceRule = (workspace: string) =>
    `/${workspace.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/`;
  const rules = (...overrides: string[]) => ({ overrides });

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-extension-store-'));
    extensionsDir = path.join(root, 'extensions');
    storeDir = path.join(root, 'extension-store');
    enablementPath = path.join(extensionsDir, 'extension-enablement.json');
    await fsp.mkdir(extensionsDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  const makeStore = () =>
    new ExtensionStore({ extensionsDir, storeDir, enablementPath });

  const initStore = async (id: string, name = 'demo') => {
    const store = makeStore();
    const identity = { id, name };
    const initial = await store.ensureInitialized([identity]);
    return { store, identity, initial };
  };

  const writeProjection = (projection: unknown) =>
    fsp.writeFile(enablementPath, JSON.stringify(projection));

  it('rejects scoped declaration ownership for non-versioned slots', async () => {
    const { store, identity } = await initStore('a'.repeat(64));
    const ws = workspacePath('a');
    await expect(store.markDeclarationOwned(identity, ws)).rejects.toThrow(
      'Cannot scope declaration ownership of non-versioned extension',
    );
    // Unscoped marking still succeeds and persists the flag.
    await store.markDeclarationOwned(identity);
    expect(
      (await store.readSnapshot()).extensions[identity.id]?.declarationOwned,
    ).toBe(true);
    // A store that already carries the unscoped flag still rejects scoping.
    await expect(store.markDeclarationOwned(identity, ws)).rejects.toThrow(
      'Cannot scope declaration ownership of non-versioned extension',
    );
  });

  it('leaves the store generation unchanged when clearing an already-cleared plain binding', async () => {
    const { store, identity } = await initStore('a'.repeat(64));
    const ws = workspacePath('a');
    await store.setWorkspaceActivation(identity, ws, 'enabled');
    const once = await store.clearWorkspaceActivation(identity, ws);
    expect(store.getActivation(once, identity.id, 'demo', ws).workspace).toBe(
      'inherit',
    );
    const twice = await store.clearWorkspaceActivation(identity, ws);
    expect(twice.generation).toBe(once.generation);
  });

  it('leaves the store generation unchanged when clearing an inherit mask twice', async () => {
    await writeProjection({
      demo: rules(`!${legacyWorkspaceRule(workspacePath())}*`),
    });
    const { store, identity } = await initStore('b'.repeat(64));
    const ws = workspacePath('a');
    const once = await store.clearWorkspaceActivation(identity, ws);
    expect(once.extensions[identity.id]?.workspaceOverrides).toEqual({
      [ws]: 'inherit',
    });
    const twice = await store.clearWorkspaceActivation(identity, ws);
    expect(twice.generation).toBe(once.generation);
  });
});
