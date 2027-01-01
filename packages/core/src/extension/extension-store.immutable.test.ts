/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionStore,
  ExtensionStoreCorruptError,
} from './extension-store.js';

describe('immutable extension deployments', () => {
  let root: string;
  let extensionsDir: string;
  let storeDir: string;
  let statePath: string;
  let enablementPath: string;
  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-extension-store-'));
    extensionsDir = path.join(root, 'extensions');
    storeDir = path.join(root, 'extension-store');
    statePath = path.join(storeDir, 'state.json');
    enablementPath = path.join(extensionsDir, 'extension-enablement.json');
    await fsp.mkdir(extensionsDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  const makeStore = () =>
    new ExtensionStore({ extensionsDir, storeDir, enablementPath });

  function reader() {
    vi.stubEnv('QWEN_CODE_IMMUTABLE_EXTENSION_STORE', '1');
    try {
      return makeStore();
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it.each(['previous state', 'installed directory'])(
    'rejects %s without current state on every read path',
    async (kind) => {
      await fsp.mkdir(storeDir);
      if (kind === 'previous state')
        await fsp.writeFile(path.join(storeDir, 'state.previous.json'), '{}');
      else await fsp.mkdir(path.join(extensionsDir, 'published'));
      const store = reader();
      await expect(store.readSnapshot()).rejects.toThrow(/initialized state/);
      await expect(store.acquireTurnReader(0)).rejects.toThrow(
        /initialized state/,
      );
      await expect(
        store.readConsistent(async () => ({ extensions: [], value: null })),
      ).rejects.toThrow(/initialized state/);
      await expect(store.ensureInitialized([])).rejects.toThrow(
        /initialized state/,
      );
    },
  );

  it('ignores only harmless transaction files', async () => {
    const dir = path.join(storeDir, 'transactions');
    await fsp.mkdir(dir, { recursive: true });
    for (const file of ['.DS_Store', 'a'.repeat(36) + '.json.abcdef123456.tmp'])
      await fsp.writeFile(path.join(dir, file), '');
    const store = reader();
    expect((await store.readSnapshot()).generation).toBe(0);
    await fsp.writeFile(path.join(dir, 'pending.json.quarantine'), '');
    await expect(store.acquireTurnReader(0)).rejects.toThrow(/clean snapshot/);
  });

  it('keeps Agent Plugin data writable outside the published snapshot', async () => {
    const runtime = path.join(root, 'runtime');
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
    vi.stubEnv('QWEN_CODE_IMMUTABLE_EXTENSION_STORE', '1');
    try {
      const id = 'a'.repeat(64);
      const store = makeStore();
      const data = store.agentPluginDataRoot(id);
      expect(data).toBe(path.join(runtime, 'plugin-data', 'agent-plugins', id));
      await fsp.mkdir(data, { recursive: true });
      await fsp.writeFile(path.join(data, 'state'), 'ok');
      await expect(fsp.stat(storeDir)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses an empty tree without writing state or leases', async () => {
    const store = reader();
    const snap = await store.ensureInitialized([]);
    expect(snap.generation).toBe(0);
    const release = await store.acquireTurnReader(0);
    await release();
    await expect(store.createStagingDirectory()).rejects.toThrow(
      /cannot be modified/,
    );
    await expect(fsp.stat(storeDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reads a published generation and rejects writes and mismatched turns', async () => {
    const identity = { id: 'b'.repeat(64), name: 'published' };
    const state = await makeStore().ensureInitialized([identity]);
    const before = await fsp.readFile(statePath, 'utf8');
    const store = reader();
    expect(
      await store.readConsistent(async () => ({
        extensions: [identity],
        value: 'ok',
      })),
    ).toEqual({ snapshot: state, value: 'ok' });
    await expect(store.acquireTurnReader(state.generation + 1)).rejects.toThrow(
      /generation unavailable/,
    );
    await expect(
      store.setDefaultActivation(identity, 'disabled'),
    ).rejects.toThrow(/cannot be modified/);
    expect(await fsp.readFile(statePath, 'utf8')).toEqual(before);
  });

  it('leaves mismatched activation data and unpublished identities untouched', async () => {
    const identity = { id: 'b'.repeat(64), name: 'published' };
    await makeStore().ensureInitialized([identity]);
    const before = await fsp.readFile(statePath, 'utf8');
    const store = reader();
    await expect(
      store.ensureInitialized([
        identity,
        { id: 'c'.repeat(64), name: 'other' },
      ]),
    ).rejects.toThrow(/reconciliation/);
    const stale = JSON.stringify({
      published: { overrides: ['*', '!example'] },
    });
    await fsp.writeFile(enablementPath, stale);
    await fsp.utimes(enablementPath, new Date(0), new Date(0));
    await expect(store.ensureInitialized([identity])).rejects.toThrow(
      /reconciliation/,
    );
    expect(await fsp.readFile(enablementPath, 'utf8')).toBe(stale);
    expect(await fsp.readFile(statePath, 'utf8')).toBe(before);
  });

  it('refuses missing state, pending journals and corrupt snapshots without recovery', async () => {
    const store = reader();
    await expect(
      store.ensureInitialized([{ id: 'b'.repeat(64), name: 'demo' }]),
    ).rejects.toThrow(/initialized state/);
    await fsp.mkdir(path.join(storeDir, 'transactions'), { recursive: true });
    const journal = path.join(storeDir, 'transactions', 'pending.json');
    await fsp.writeFile(journal, '{}');
    await expect(store.readSnapshot()).rejects.toThrow(/clean snapshot/);
    await fsp.unlink(journal);
    await fsp.writeFile(statePath, 'bad');
    await expect(store.readSnapshot()).rejects.toThrow(
      ExtensionStoreCorruptError,
    );
  });
});
