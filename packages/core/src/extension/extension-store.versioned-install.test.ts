/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ExtensionStore,
  ExtensionStoreInUseError,
  canonicalizeWorkspacePath,
} from './extension-store.js';
import { createExtensionTurnReader } from './turn-readers.js';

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

  it('scopes batch workspace activations and clears to the target workspace turn-readers', async () => {
    const store = makeStore();
    const slotA = { id: 'a'.repeat(64), name: 'alpha', versionSlot: '1.0.0-a' };
    const slotB = { id: 'b'.repeat(64), name: 'beta', versionSlot: '1.0.0-b' };
    const wsA = workspacePath('a');
    const wsB = workspacePath('b');
    await store.ensureInitialized([slotA, slotB]);

    // Sibling workspace wsB holds an active turn-reader lease.
    const releaseB = await createExtensionTurnReader(
      storeDir,
      canonicalizeWorkspacePath(wsB),
    );
    try {
      const enabled = await store.setWorkspaceActivations(
        [slotA, slotB],
        wsA,
        'enabled',
      );
      expect(enabled.extensions[slotA.id]?.workspaceOverrides[wsA]).toBe(
        'enabled',
      );
      expect(enabled.extensions[slotB.id]?.workspaceOverrides[wsA]).toBe(
        'enabled',
      );

      const cleared = await store.clearWorkspaceActivations(
        [slotA, slotB],
        wsA,
      );
      expect(cleared.updated).toBe(true);
      expect(
        cleared.snapshot.extensions[slotA.id]?.workspaceOverrides[wsA],
      ).toBeUndefined();

      // Target workspace wsB itself is still blocked by its own live turn reader.
      await expect(
        store.setWorkspaceActivations([slotA], wsB, 'enabled'),
      ).rejects.toBeInstanceOf(ExtensionStoreInUseError);
      await expect(
        store.clearWorkspaceActivations([slotA], wsB),
      ).rejects.toBeInstanceOf(ExtensionStoreInUseError);
    } finally {
      await releaseB();
    }

    // Legacy unscoped turn-reader lease must still block batch workspace writes.
    const releaseLegacy = await createExtensionTurnReader(storeDir);
    try {
      await expect(
        store.setWorkspaceActivations([slotA], wsA, 'enabled'),
      ).rejects.toBeInstanceOf(ExtensionStoreInUseError);
      await expect(
        store.clearWorkspaceActivations([slotA], wsA),
      ).rejects.toBeInstanceOf(ExtensionStoreInUseError);
    } finally {
      await releaseLegacy();
    }
  });

  it('widens batch workspace writes to unscoped turn-reader checks when importing a newer legacy projection', async () => {
    const store = makeStore();
    const primary = { id: '1'.repeat(64), name: 'legacy-demo' };
    const slotA = { id: '2'.repeat(64), name: 'alpha', versionSlot: '1.0.0-a' };
    const wsA = workspacePath('a');
    const wsB = workspacePath('b');
    await store.ensureInitialized([primary, slotA]);

    // Write a newer legacy enablement projection so mutateMany imports it.
    await writeProjection({
      'legacy-demo': rules(`!${legacyWorkspaceRule(wsB)}`),
    });
    const future = new Date(Date.now() + 10_000);
    await fsp.utimes(enablementPath, future, future);

    // Sibling workspace wsB holds a live turn reader; because importing the
    // newer legacy projection mutates cross-workspace policies, the write must
    // be blocked even though wsA is the batch target.
    const releaseB = await createExtensionTurnReader(
      storeDir,
      canonicalizeWorkspacePath(wsB),
    );
    try {
      await expect(
        store.setWorkspaceActivations([slotA], wsA, 'enabled'),
      ).rejects.toBeInstanceOf(ExtensionStoreInUseError);
    } finally {
      await releaseB();
    }

    // Once the sibling reader releases, the same batch succeeds and imports the projection.
    const committed = await store.setWorkspaceActivations(
      [slotA],
      wsA,
      'enabled',
    );
    expect(committed.extensions[slotA.id]?.workspaceOverrides[wsA]).toBe(
      'enabled',
    );
    expect(
      store.getActivation(committed, primary.id, primary.name, wsB).effective,
    ).toBe('disabled');
  });

  it('atomically clears declaration metadata and suppresses same-named installed or declarationOnly globals in one transaction', async () => {
    const store = makeStore();
    const primary = { id: '3'.repeat(64), name: 'demo' };
    const slot = { id: '4'.repeat(64), name: 'demo', versionSlot: '2.0.0-d' };
    const dest = store.resolveVersionedDirectory(slot.name, slot.versionSlot);
    const wsA = workspacePath('a');
    const wsB = workspacePath('b');
    await store.ensureInitialized([primary]);

    const staging = await store.createStagingDirectory();
    await fsp.writeFile(path.join(staging, 'marker.txt'), 'ok');
    await store.commitArtifact({
      operation: 'install',
      identity: slot,
      stagingDirectory: staging,
      destinationDirectory: dest,
      versionSlot: slot.versionSlot,
      idempotent: true,
      initialActivation: { scope: 'workspace', workspacePath: wsA },
      sourceDigest: 'sha256:declared-a',
    });
    await store.setSkillWorkspaceOverrides(
      slot,
      wsA,
      { review: false },
      (await store.readSnapshot()).extensions[slot.id]!.artifactGeneration!,
    );
    await store.markDeclarationOwned(slot, wsA);
    // Simulate post-adoption state: override cleared while digest is preserved.
    const postAdoption = await store.clearWorkspaceActivation(slot, wsA, {
      preserveSourceDigest: true,
    });
    expect(
      postAdoption.extensions[slot.id]?.workspaceOverrides[wsA],
    ).toBeUndefined();
    expect(
      postAdoption.extensions[slot.id]?.workspaceSourceDigests?.[wsA],
    ).toBe('sha256:declared-a');

    // Target workspace turn reader rejects atomically before clearing digest or primary.
    const releaseA = await createExtensionTurnReader(
      storeDir,
      canonicalizeWorkspacePath(wsA),
    );
    try {
      await expect(
        store.clearDeclarationWorkspaceOverrides(slot.id, slot.name, wsA, {
          suppressGlobalFallback: true,
        }),
      ).rejects.toBeInstanceOf(ExtensionStoreInUseError);
      const untouched = await store.readSnapshot();
      expect(untouched.generation).toBe(postAdoption.generation);
      expect(untouched.extensions[slot.id]?.workspaceSourceDigests?.[wsA]).toBe(
        'sha256:declared-a',
      );
      expect(
        untouched.extensions[primary.id]?.workspaceOverrides[wsA],
      ).toBeUndefined();
    } finally {
      await releaseA();
    }

    // Sibling turn reader does not block, and all mutations land in one generation.
    const releaseB = await createExtensionTurnReader(
      storeDir,
      canonicalizeWorkspacePath(wsB),
    );
    try {
      const cleared = await store.clearDeclarationWorkspaceOverrides(
        slot.id,
        slot.name,
        wsA,
        { suppressGlobalFallback: true },
      );
      expect(cleared.generation).toBe(postAdoption.generation + 1);
      expect(
        cleared.extensions[slot.id]?.workspaceSourceDigests,
      ).toBeUndefined();
      expect(
        cleared.extensions[slot.id]?.skillWorkspaceOverrides,
      ).toBeUndefined();
      expect(cleared.extensions[primary.id]?.workspaceOverrides[wsA]).toBe(
        'disabled',
      );
    } finally {
      await releaseB();
    }

    // Same-named global declarationOnly policy must also be suppressed without
    // throwing ExtensionConflictError.
    const declOnlyId = '5'.repeat(64);
    const declSlot = {
      id: '6'.repeat(64),
      name: 'future-global',
      versionSlot: '1.0.0-f',
    };
    await store.setDefaultActivations(
      [{ id: declOnlyId, name: 'future-global' }],
      'enabled',
    );
    const declDest = store.resolveVersionedDirectory(
      declSlot.name,
      declSlot.versionSlot,
    );
    const declStaging = await store.createStagingDirectory();
    await fsp.writeFile(path.join(declStaging, 'marker.txt'), 'ok');
    await store.commitArtifact({
      operation: 'install',
      identity: declSlot,
      stagingDirectory: declStaging,
      destinationDirectory: declDest,
      versionSlot: declSlot.versionSlot,
      idempotent: true,
      initialActivation: { scope: 'workspace', workspacePath: wsA },
      sourceDigest: 'sha256:future-a',
    });
    const beforeDeclOnly = await store.clearWorkspaceActivation(declSlot, wsA, {
      preserveSourceDigest: true,
    });
    expect(beforeDeclOnly.extensions[declOnlyId]?.declarationOnly).toBe(true);

    const afterDeclOnly = await store.clearDeclarationWorkspaceOverrides(
      declSlot.id,
      declSlot.name,
      wsA,
      { suppressGlobalFallback: true },
    );
    expect(afterDeclOnly.generation).toBe(beforeDeclOnly.generation + 1);
    expect(
      afterDeclOnly.extensions[declSlot.id]?.workspaceSourceDigests,
    ).toBeUndefined();
    expect(afterDeclOnly.extensions[declOnlyId]?.workspaceOverrides[wsA]).toBe(
      'disabled',
    );
  });

  it('persists sourceDigest per workspace across idempotent slot reuse and clears it on unbind', async () => {
    const store = makeStore();
    const slot = { id: 'c'.repeat(64), name: 'demo', versionSlot: '2.0.0-c' };
    const dest = store.resolveVersionedDirectory(slot.name, slot.versionSlot);
    const wsA = workspacePath('a');
    const wsB = workspacePath('b');
    const staging = await store.createStagingDirectory();
    await fsp.writeFile(path.join(staging, 'marker.txt'), 'ok');

    const first = await store.commitArtifact({
      operation: 'install',
      identity: slot,
      stagingDirectory: staging,
      destinationDirectory: dest,
      versionSlot: slot.versionSlot,
      idempotent: true,
      initialActivation: { scope: 'workspace', workspacePath: wsA },
      sourceDigest: 'sha256:archive-a',
    });
    expect(first.extensions[slot.id]?.workspaceSourceDigests).toEqual({
      [wsA]: 'sha256:archive-a',
    });

    // Workspace B idempotently reuses the same slot with a distinct digest.
    const second = await store.commitArtifact({
      operation: 'install',
      identity: slot,
      destinationDirectory: dest,
      versionSlot: slot.versionSlot,
      idempotent: true,
      initialActivation: { scope: 'workspace', workspacePath: wsB },
      sourceDigest: 'sha256:archive-b',
    });
    expect(second.extensions[slot.id]?.workspaceSourceDigests).toEqual({
      [wsA]: 'sha256:archive-a',
      [wsB]: 'sha256:archive-b',
    });

    // Re-installing into wsA without a sourceDigest clears wsA's stale digest only.
    const third = await store.commitArtifact({
      operation: 'install',
      identity: slot,
      destinationDirectory: dest,
      versionSlot: slot.versionSlot,
      idempotent: true,
      initialActivation: { scope: 'workspace', workspacePath: wsA },
    });
    expect(third.extensions[slot.id]?.workspaceSourceDigests).toEqual({
      [wsB]: 'sha256:archive-b',
    });

    // Unbinding wsB clears wsB's sourceDigest as well.
    const cleared = await store.clearWorkspaceActivation(slot, wsB);
    expect(cleared.extensions[slot.id]?.workspaceSourceDigests).toBeUndefined();
  });

  it('suppresses fallback to a same-named global plain extension when unbinding or pruning disabled slots', async () => {
    const store = makeStore();
    const primary = { id: 'd'.repeat(64), name: 'demo' };
    const slot = { id: 'e'.repeat(64), name: 'demo', versionSlot: '2.0.0-e' };
    const slotDir = store.resolveVersionedDirectory(
      slot.name,
      slot.versionSlot,
    );
    await fsp.mkdir(slotDir, { recursive: true });
    const wsA = workspacePath('a');
    const wsB = workspacePath('b');
    const wsC = workspacePath('c');
    await store.ensureInitialized([primary, slot]);
    await store.setWorkspaceActivation(slot, wsA, 'enabled');
    await store.setWorkspaceActivation(slot, wsB, 'enabled');

    // Unbind wsA with suppressGlobalFallback: wsA stays disabled (does not revive primary),
    // while wsB keeps slot enabled and wsC still inherits primary enabled.
    const afterUnbindA = await store.clearWorkspaceActivation(slot, wsA, {
      suppressGlobalFallback: true,
    });
    expect(
      afterUnbindA.extensions[slot.id]?.workspaceOverrides[wsA],
    ).toBeUndefined();
    expect(afterUnbindA.extensions[primary.id]?.workspaceOverrides[wsA]).toBe(
      'disabled',
    );
    expect(
      store.getActivation(afterUnbindA, primary.id, primary.name, wsA)
        .effective,
    ).toBe('disabled');
    expect(
      store.getActivation(afterUnbindA, primary.id, primary.name, wsC)
        .effective,
    ).toBe('enabled');

    // Calling suppressGlobalFallback a second time is idempotent.
    const repeatUnbindA = await store.clearWorkspaceActivation(slot, wsA, {
      suppressGlobalFallback: true,
    });
    expect(repeatUnbindA.generation).toBe(afterUnbindA.generation);

    // Disable slot in wsB; default prune retains it, dryRun pruneDisabled previews it,
    // and pruneDisabled: true reclaims slot while suppressing primary fallback in wsB.
    await store.setWorkspaceActivation(slot, wsB, 'disabled');
    expect((await store.pruneUnusedVersions()).pruned).toEqual([]);

    const preview = await store.pruneUnusedVersions({
      dryRun: true,
      pruneDisabled: true,
    });
    expect(preview.removedWorkspaceRefs).toBe(1);
    expect(preview.pruned.map((item) => item.id)).toEqual([slot.id]);
    expect(
      await fsp.stat(slotDir).then(
        () => true,
        () => false,
      ),
    ).toBe(true);

    const pruned = await store.pruneUnusedVersions({ pruneDisabled: true });
    expect(pruned.removedWorkspaceRefs).toBe(1);
    expect(pruned.pruned.map((item) => item.id)).toEqual([slot.id]);
    expect(
      await fsp.stat(slotDir).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(pruned.snapshot.extensions[slot.id]).toBeUndefined();
    expect(
      pruned.snapshot.extensions[primary.id]?.workspaceOverrides[wsB],
    ).toBe('disabled');
    expect(
      store.getActivation(pruned.snapshot, primary.id, primary.name, wsB)
        .effective,
    ).toBe('disabled');
    expect(
      store.getActivation(pruned.snapshot, primary.id, primary.name, wsC)
        .effective,
    ).toBe('enabled');
  });

  it('does not prune a versioned slot under pruneDisabled when another workspace still has it enabled', async () => {
    const store = makeStore();
    const slot = { id: 'f'.repeat(64), name: 'demo', versionSlot: '3.0.0-f' };
    const slotDir = store.resolveVersionedDirectory(
      slot.name,
      slot.versionSlot,
    );
    await fsp.mkdir(slotDir, { recursive: true });
    const wsA = workspacePath('a');
    const wsB = workspacePath('b');
    await store.ensureInitialized([slot]);
    await store.setWorkspaceActivation(slot, wsA, 'enabled');
    await store.setWorkspaceActivation(slot, wsB, 'enabled');
    await store.setWorkspaceActivation(slot, wsB, 'disabled');

    const result = await store.pruneUnusedVersions({ pruneDisabled: true });
    expect(result.pruned).toEqual([]);
    expect(result.removedWorkspaceRefs).toBe(0);
    expect(result.snapshot.extensions[slot.id]?.workspaceOverrides).toEqual({
      [wsA]: 'enabled',
      [wsB]: 'disabled',
    });
  });
});
