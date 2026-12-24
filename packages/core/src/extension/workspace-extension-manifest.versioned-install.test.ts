/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionStore,
  canonicalizeWorkspacePath,
  type ExtensionStoreSnapshot,
} from './extension-store.js';
import { prepareTurnSkillSnapshot } from '../skills/turn-skill-snapshot.js';
import { ExtensionManager } from './extensionManager.js';
import {
  adoptDeclaredWorkspaceSlots,
  readWorkspaceExtensionsManifest,
  syncWorkspaceManifestDeclarations,
  writeWorkspaceExtensionsManifest,
  type WorkspaceExtensionsManifest,
} from './workspace-extension-manifest.js';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    homedir: () => path.join(actual.tmpdir(), 'qwen-ws-decl-ver-pinned-home'),
  };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createLocalSource(
  root: string,
  name: string,
  version: string,
): Promise<string> {
  const dir = path.join(root, `${name}-${version}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'qwen-extension.json'),
    JSON.stringify({ name, version }, null, 2),
  );
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('workspace-extension-manifest versioned install and adoption', () => {
  it('does not adopt a declared slot whose resolved id belongs to a differently named extension', async () => {
    const ws = await makeTempDir('qwen-ws-adopt-mismatch-');
    const workspace = canonicalizeWorkspacePath(ws);
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        'declared-bar': {
          source: { type: 'npm', source: '@acme/bar' },
          versionKey: 'npm:default:bar@1.0.0',
        },
      },
    };
    const snapshot = {
      version: 2,
      generation: 1,
      legacyProjectionHash: '',
      extensions: {
        'npm:default:bar@1.0.0': {
          name: 'actual-foo',
          versionSlot: 'npm:default:bar@1.0.0',
          declarationOwned: false,
          defaultActivation: 'disabled',
          workspaceOverrides: { [workspace]: 'disabled' },
        },
      },
    } as unknown as ExtensionStoreSnapshot;
    const markOwned = vi.fn().mockResolvedValue(snapshot);
    const clearActivation = vi.fn().mockResolvedValue(snapshot);
    const store = {
      markDeclarationOwned: markOwned,
      clearWorkspaceActivation: clearActivation,
    } as unknown as ExtensionStore;
    const loaded = [{ id: 'npm:default:bar@1.0.0', name: 'actual-foo' }];

    await adoptDeclaredWorkspaceSlots({
      isWorkspaceTrusted: true,
      manifest,
      loadedExtensions: loaded,
      extensionStore: store,
      snapshot,
      workspacePath: ws,
      resolveId: () => 'npm:default:bar@1.0.0',
    });

    // The declaration "declared-bar" resolves to the id of a differently named
    // "actual-foo" artifact, so adoption must skip it entirely: neither the
    // declaration-owned flag nor the host-local "disabled" selection changes.
    expect(markOwned).not.toHaveBeenCalled();
    expect(clearActivation).not.toHaveBeenCalled();
  });

  it('adopts a declared slot whose resolved artifact name differs only by case', async () => {
    const ws = await makeTempDir('qwen-ws-adopt-case-');
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        FOO: {
          source: { type: 'npm', source: '@acme/foo' },
          versionKey: 'npm:default:foo@1.0.0',
        },
      },
    };
    const snapshot = {
      version: 2,
      generation: 1,
      legacyProjectionHash: '',
      extensions: {
        'npm:default:foo@1.0.0': {
          name: 'foo',
          versionSlot: 'npm:default:foo@1.0.0',
          declarationOwned: false,
          defaultActivation: 'disabled',
          workspaceOverrides: {},
        },
      },
    } as unknown as ExtensionStoreSnapshot;
    const markOwned = vi.fn().mockResolvedValue(snapshot);
    const clearActivation = vi.fn().mockResolvedValue(snapshot);
    const store = {
      markDeclarationOwned: markOwned,
      clearWorkspaceActivation: clearActivation,
    } as unknown as ExtensionStore;
    const loaded = [{ id: 'npm:default:foo@1.0.0', name: 'foo' }];

    await adoptDeclaredWorkspaceSlots({
      isWorkspaceTrusted: true,
      manifest,
      loadedExtensions: loaded,
      extensionStore: store,
      snapshot,
      workspacePath: ws,
      resolveId: () => 'npm:default:foo@1.0.0',
    });

    // The declaration "FOO" differs from the resolved artifact name "foo" only
    // by case, so the case-insensitive name check must still adopt the slot.
    expect(markOwned).toHaveBeenCalledWith(loaded[0], ws);
    expect(clearActivation).not.toHaveBeenCalled();
  });
});

describe('ExtensionManager workspace manifest versioned install and lease scoping', () => {
  function install(
    manager: ExtensionManager,
    workspacePath: string,
    source: string,
    mode: 'declared' | 'local-only' | 'user' = 'declared',
    type: 'local' | 'link' = 'local',
  ) {
    return manager.installExtension(
      { type, source },
      undefined,
      undefined,
      workspacePath,
      undefined,
      mode === 'user'
        ? { scope: 'user' }
        : {
            scope: 'workspace',
            workspacePath,
            versioned: true,
            declarationOwned: mode === 'declared',
          },
    );
  }

  async function setupHarness() {
    const root = await makeTempDir('qwen-ws-decl-mgr-');
    const qwenHome = path.join(root, '.qwen');
    const extensionsDir = path.join(qwenHome, 'extensions');
    const versionsDir = path.join(qwenHome, 'extension-versions');
    const storeDir = path.join(qwenHome, 'extension-store');
    const sourcesDir = path.join(root, 'sources');
    const wsMain = path.join(root, 'ws-main');
    const wsWorktree = path.join(root, 'ws-worktree');
    await Promise.all(
      [
        extensionsDir,
        versionsDir,
        storeDir,
        sourcesDir,
        wsMain,
        wsWorktree,
      ].map((dir) => fs.mkdir(dir, { recursive: true })),
    );
    const store = new ExtensionStore({ extensionsDir, storeDir, versionsDir });
    const makeManager = async (workspaceDir: string, trusted = true) => {
      const manager = new ExtensionManager({
        workspaceDir,
        isWorkspaceTrusted: trusted,
        extensionStore: store,
        requestConsent: async () => {},
      });
      await manager.refreshCache();
      return manager;
    };
    return { sourcesDir, versionsDir, wsMain, wsWorktree, store, makeManager };
  }

  it('pins the selected library while a second workspace installs another version', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const addVersion = async (version: string, workspace: string) => {
      const dir = await createLocalSource(sourcesDir, 'report', version);
      await fs.mkdir(path.join(dir, 'skills', 'read'), { recursive: true });
      await fs.writeFile(
        path.join(dir, 'skills', 'read', 'SKILL.md'),
        '---\nname: read\ndescription: Test\n---\nRead',
      );
      await fs.mkdir(path.join(dir, 'lib'));
      await fs.writeFile(path.join(dir, 'lib', 'value'), version);
      await install(await makeManager(workspace), workspace, dir);
      return makeManager(workspace);
    };
    const a = await addVersion('1.0.0', wsMain);
    const release = await a.acquireTurnExtensionLease(
      (await a.getExtensionStoreSnapshot()).generation,
    );
    const capture = async (manager: ExtensionManager) => {
      const active = manager
        .getLoadedExtensions()
        .filter((ext) => ext.isActive);
      expect(active).toHaveLength(1);
      const lease = await prepareTurnSkillSnapshot(active[0]!.skills!);
      try {
        const skill = lease.snapshot.skills[0]!;
        return await fs.readFile(
          path.resolve(path.dirname(skill.filePath), '../../lib/value'),
          'utf8',
        );
      } finally {
        await lease.dispose();
      }
    };
    try {
      const b = await addVersion('2.0.0', wsWorktree);
      expect(await capture(b)).toBe('2.0.0');
      expect(await capture(a)).toBe('1.0.0');
    } finally {
      await release();
    }
  });

  it('scopes the sync declaration-ownership write to the target workspace while another workspace holds a turn lease', async () => {
    const { wsMain, wsWorktree, makeManager } = await setupHarness();
    await createLocalSource(wsWorktree, 'linky', '1.2.3');
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        linky: {
          source: { type: 'link', source: './linky-1.2.3' },
          versionKey: 'link:./linky-1.2.3',
        },
      },
    });

    // Workspace A holds a turn lease while B's sync installs and declares an
    // uncached slot. The declaration-ownership write must stay scoped to B, or
    // the unscoped lock sees A's reader and the sync rejects.
    const mgrA = await makeManager(wsMain);
    const snapshotA = await mgrA.getExtensionStoreSnapshot();
    const releaseA = await mgrA.acquireTurnExtensionLease(snapshotA.generation);
    try {
      const mgrB = await makeManager(wsWorktree);
      const synced = await mgrB.syncWorkspaceExtensions();
      expect(synced.installed).toHaveLength(1);
      const after = await mgrB.getExtensionStoreSnapshot();
      expect(after.extensions[synced.installed[0]!.id]?.declarationOwned).toBe(
        true,
      );
    } finally {
      await releaseA();
    }
  });

  it('rejects a loaded name mismatch without adopting the resolved artifact', async () => {
    const ws = await makeTempDir('qwen-ws-sync-name-mismatch-loaded-');
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        'declared-bar': {
          source: { type: 'npm', source: '@acme/bar' },
          versionKey: 'npm:default:bar@1.0.0',
          enabled: true,
        },
      },
    };
    const actualFoo = {
      id: 'npm:default:bar@1.0.0',
      name: 'actual-foo',
    };
    const snapshot = {
      version: 2,
      generation: 1,
      legacyProjectionHash: '',
      extensions: {},
    } as unknown as ExtensionStoreSnapshot;
    const markDeclarationOwned = vi.fn().mockResolvedValue(snapshot);
    const store = {
      readSnapshot: vi.fn().mockResolvedValue(snapshot),
      markDeclarationOwned,
      clearWorkspaceActivation: vi.fn().mockResolvedValue(snapshot),
      setWorkspaceActivation: vi.fn().mockResolvedValue(snapshot),
    } as unknown as ExtensionStore;

    await expect(
      syncWorkspaceManifestDeclarations({
        manifest,
        manifestError: undefined,
        workspaceDir: ws,
        extensionStore: store,
        getAllLoadedExtensions: () => [actualFoo],
        resolveExpectedId: () => 'npm:default:bar@1.0.0',
        install: async () => actualFoo,
        extractCommittedWarnings: () => undefined,
      }),
    ).rejects.toThrow(/Integrity mismatch for "declared-bar"/);

    expect(markDeclarationOwned).not.toHaveBeenCalled();
  });

  it('rejects a committed-with-warnings name mismatch without adopting the artifact', async () => {
    const ws = await makeTempDir('qwen-ws-sync-name-mismatch-committed-');
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        'declared-bar': {
          source: { type: 'npm', source: '@acme/bar' },
          versionKey: 'npm:default:bar@1.0.0',
          enabled: true,
        },
      },
    };
    const actualFoo = {
      id: 'npm:default:bar@1.0.0',
      name: 'actual-foo',
    };
    const snapshot = {
      version: 2,
      generation: 1,
      legacyProjectionHash: '',
      extensions: {
        'npm:default:bar@1.0.0': {
          name: 'actual-foo',
          versionSlot: 'npm:default:bar@1.0.0',
          defaultActivation: 'disabled',
          workspaceOverrides: {},
        },
      },
    } as unknown as ExtensionStoreSnapshot;
    const markDeclarationOwned = vi.fn().mockResolvedValue(snapshot);
    const clearWorkspaceActivation = vi.fn().mockResolvedValue(snapshot);
    const store = {
      readSnapshot: vi.fn().mockResolvedValue(snapshot),
      markDeclarationOwned,
      clearWorkspaceActivation,
      setWorkspaceActivation: vi.fn().mockResolvedValue(snapshot),
    } as unknown as ExtensionStore;

    await expect(
      syncWorkspaceManifestDeclarations({
        manifest,
        manifestError: undefined,
        workspaceDir: ws,
        extensionStore: store,
        getAllLoadedExtensions: () => [],
        resolveExpectedId: () => 'npm:default:bar@1.0.0',
        install: async () => {
          throw new Error('committed with warnings');
        },
        extractCommittedWarnings: () => ({
          identity: actualFoo,
          warnings: [{ code: 'extension_reload_failed', error: 'boom' }],
        }),
      }),
    ).rejects.toThrow(/Integrity mismatch for "declared-bar"/);

    expect(markDeclarationOwned).not.toHaveBeenCalled();
  });

  it('allows workspace B to bind cached v2 and install uncached v3 while workspace A holds a turn lease, preserves binding on prepare failure, and protects declaration-owned slots from cross-workspace prune', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const root = path.dirname(wsMain);
    const wsThird = path.join(root, 'ws-third');
    await fs.mkdir(wsThird, { recursive: true });
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');
    const srcV3 = await createLocalSource(sourcesDir, 'foo', '3.0.0');

    const mgrA = await makeManager(wsMain, true);
    const v1 = await mgrA.installExtension(
      { type: 'local', source: srcV1 },
      undefined,
      undefined,
      wsMain,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
        declarationOwned: true,
      },
    );
    // Pre-cache v2 in the shared store via wsThird as a host-local (non-declared)
    // install before A begins its turn, so B's adoption must mark it declaration-owned.
    const mgrThird = await makeManager(wsThird, true);
    const v2 = await mgrThird.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsThird,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsThird,
        versioned: true,
        declarationOwned: false,
      },
    );
    const canonicalWsWorktree = canonicalizeWorkspacePath(wsWorktree);
    const canonicalWsThird = canonicalizeWorkspacePath(wsThird);
    expect(
      (await mgrThird.getExtensionStoreSnapshot()).extensions[v2.id]
        ?.declarationOwned,
    ).toBeUndefined();

    const mgrALive = await makeManager(wsMain, true);
    const snapshotA = await mgrALive.getExtensionStoreSnapshot();
    const releaseA = await mgrALive.acquireTurnExtensionLease(
      snapshotA.generation,
    );
    let installedV3Id = '';
    try {
      const mgrB = await makeManager(wsWorktree, true);
      // 1. Workspace B binds already-cached v2 while A holds a turn lease.
      const boundV2 = await mgrB.installExtension(
        { type: 'local', source: srcV2 },
        undefined,
        undefined,
        wsWorktree,
        undefined,
        {
          scope: 'workspace',
          workspacePath: wsWorktree,
          versioned: true,
          declarationOwned: true,
        },
      );
      expect(boundV2.id).toBe(v2.id);
      expect(mgrB.getLoadedExtensions()[0]!.isActive).toBe(true);
      const afterV2 = await mgrB.getExtensionStoreSnapshot();
      expect(afterV2.extensions[boundV2.id]?.declarationOwned).toBe(true);
      expect(
        afterV2.extensions[boundV2.id]?.workspaceOverrides[canonicalWsWorktree],
      ).toBeUndefined();
      expect(
        afterV2.extensions[boundV2.id]?.workspaceOverrides[canonicalWsThird],
      ).toBe('enabled');

      // 2. Workspace B installs brand-new uncached v3 while A still holds its lease.
      const installedV3 = await mgrB.installExtension(
        { type: 'local', source: srcV3 },
        undefined,
        undefined,
        wsWorktree,
        undefined,
        {
          scope: 'workspace',
          workspacePath: wsWorktree,
          versioned: true,
          declarationOwned: true,
        },
      );
      expect(installedV3.version).toBe('3.0.0');
      installedV3Id = installedV3.id;
      expect(mgrB.getLoadedExtensions().map((ext) => ext.id)).toEqual([
        installedV3.id,
      ]);
      const afterV3 = await mgrB.getExtensionStoreSnapshot();
      expect(afterV3.extensions[installedV3.id]?.declarationOwned).toBe(true);
      expect(
        afterV3.extensions[installedV3.id]?.workspaceOverrides[
          canonicalWsWorktree
        ],
      ).toBeUndefined();

      // 3. A failed prepare preserves workspace B's existing valid v3 binding.
      await expect(
        mgrB.prepareExtensionInstall({
          installMetadata: {
            type: 'local',
            source: path.join(sourcesDir, 'does-not-exist'),
          },
          cwd: wsWorktree,
          initialActivation: {
            scope: 'workspace',
            workspacePath: wsWorktree,
            versioned: true,
            declarationOwned: true,
          },
        }),
      ).rejects.toThrow();
      expect(
        readWorkspaceExtensionsManifest(wsWorktree).manifest?.extensions['foo']
          ?.versionKey,
      ).toBe(installedV3.installMetadata!.versionKey);

      // Workspace A's own turn lease still blocks versioned installs targeting A.
      await expect(
        mgrALive.installExtension(
          { type: 'local', source: srcV3 },
          undefined,
          undefined,
          wsMain,
          undefined,
          {
            scope: 'workspace',
            workspacePath: wsMain,
            versioned: true,
            declarationOwned: true,
          },
        ),
      ).rejects.toThrow(/extension_store_in_use/i);

      // Workspace A still runs v1 untouched during its turn.
      expect(mgrALive.getLoadedExtensions().map((ext) => ext.id)).toEqual([
        v1.id,
      ]);
      expect(mgrALive.getLoadedExtensions()[0]!.isActive).toBe(true);
      // A's store-level selection must also be untouched: `getLoadedExtensions`
      // reads the manager's cached snapshot, so a scoped write that clobbers
      // A's workspace override would stay masked unless we re-read the store.
      expect(
        (await mgrALive.getExtensionStoreSnapshot()).extensions[v1.id]
          ?.workspaceOverrides,
      ).toEqual(snapshotA.extensions[v1.id]?.workspaceOverrides);
    } finally {
      await releaseA();
    }

    // 4. Pruning from an unrelated empty workspace must not delete declaration-owned slots.
    const wsEmpty = path.join(root, 'ws-empty');
    await fs.mkdir(wsEmpty, { recursive: true });
    const mgrEmpty = await makeManager(wsEmpty, true);
    const pruneResult = await mgrEmpty.pruneUnusedVersions();
    expect(pruneResult.pruned).toEqual([]);
    const finalSnapshot = await mgrEmpty.getExtensionStoreSnapshot();
    expect(finalSnapshot.extensions[v1.id]?.declarationOwned).toBe(true);
    expect(finalSnapshot.extensions[v2.id]?.declarationOwned).toBe(true);
    expect(finalSnapshot.extensions[installedV3Id]?.declarationOwned).toBe(
      true,
    );
    expect(finalSnapshot.extensions[installedV3Id]?.workspaceOverrides).toEqual(
      {},
    );
  });

  it('keeps an idempotent sync read-only on the store even while a turn lease is active', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const src = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const mgr = await makeManager(wsMain);
    await install(mgr, wsMain, src);

    const before = await mgr.getExtensionStoreSnapshot();
    const release = await mgr.acquireTurnExtensionLease(before.generation);
    try {
      const result = await mgr.syncWorkspaceExtensions();
      expect(result.installed).toEqual([]);
      expect(result.alreadyPresent).toEqual(['foo']);
    } finally {
      await release();
    }
    const after = await mgr.getExtensionStoreSnapshot();
    expect(after.generation).toBe(before.generation);
  });

  it('rejects a differently named link without replacing the existing workspace slot', async () => {
    const { sourcesDir, wsMain, store, makeManager } = await setupHarness();
    const mgr = await makeManager(wsMain);
    const src = await createLocalSource(sourcesDir, 'actual-foo', '1.0.0');
    const existing = await install(mgr, wsMain, src, 'local-only');
    const installed = await store.readSnapshot();
    const before = await store.setSkillWorkspaceOverrides(
      existing,
      wsMain,
      { review: false },
      installed.extensions[existing.id]?.artifactGeneration ?? 0,
    );
    const extDir = path.join(wsMain, 'plugins', 'actual-foo');
    await fs.mkdir(extDir, { recursive: true });
    await fs.writeFile(
      path.join(extDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'actual-foo', version: '2.0.0' }),
    );
    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: {
        'declared-bar': {
          source: { type: 'link', source: './plugins/actual-foo' },
          versionKey: 'link:./plugins/actual-foo',
        },
      },
    });

    await expect(mgr.syncWorkspaceExtensions()).rejects.toThrow(
      /Integrity mismatch for "declared-bar"/i,
    );
    const after = await store.readSnapshot();
    expect(after.extensions).toEqual(before.extensions);
    expect(after.generation).toBe(before.generation);
  });
});
