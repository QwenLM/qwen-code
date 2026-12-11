/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QWEN_DIR } from '../utils/paths.js';
import {
  ExtensionStore,
  canonicalizeWorkspacePath,
  type ExtensionStoreSnapshot,
} from './extension-store.js';
import {
  ExtensionSettingScope,
  getEnvContents,
  getScopedEnvContents,
  updateSetting,
} from './extensionSettings.js';
import {
  ExtensionManager,
  SettingScope,
  resolveDeclaredExtensionId,
  type ExtensionConfig,
} from './extensionManager.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  WORKSPACE_MANIFEST_LOCK_FILENAME,
  adoptDeclaredWorkspaceSlots,
  buildWorkspaceExtensionDeclaration,
  commitWorkspaceInstallDeclaration,
  getWorkspaceExtensionsManifestPath,
  readWorkspaceExtensionsManifest,
  removeWorkspaceManifestDeclarationEntry,
  resolveDeclaredInstallMetadata,
  resolveWorkspaceManifestActivation,
  resolveWorkspaceManifestActivationForName,
  syncWorkspaceManifestDeclarations,
  upsertWorkspaceExtensionDeclaration,
  validateWorkspaceExtensionsManifest,
  writeWorkspaceExtensionsManifest,
  type WorkspaceExtensionsManifest,
} from './workspace-extension-manifest.js';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    homedir: () => path.join(actual.tmpdir(), 'qwen-ws-decl-pinned-home'),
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

describe('workspace-extension-manifest', () => {
  it('validates, writes atomically, and reads back a portable manifest', async () => {
    const ws = await makeTempDir('qwen-ws-manifest-');
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        'my-ext': {
          source: {
            type: 'npm',
            source: '@acme/my-ext',
            registryUrl: 'https://registry.npmjs.org',
            releaseTag: '2.1.0',
          },
          versionKey: 'npm:https://registry.npmjs.org:my-ext@2.1.0',
          enabled: true,
          settings: { API_BASE_URL: 'https://api.example.com' },
        },
      },
    };

    const writtenPath = await writeWorkspaceExtensionsManifest(ws, manifest);
    expect(writtenPath).toBe(getWorkspaceExtensionsManifestPath(ws));

    const result = readWorkspaceExtensionsManifest(ws);
    expect(result.error).toBeUndefined();
    expect(result.manifest).toEqual(manifest);
  });

  it('removes the declaration before clearing store overrides, so a store mutation failure still removes the declaration', async () => {
    const ws = await makeTempDir('qwen-ws-uninstall-fail-');
    await writeWorkspaceExtensionsManifest(ws, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'npm', source: '@acme/foo' },
          versionKey: 'npm:default:foo@9.9.9',
        },
      },
    });

    const failingStore = {
      clearDeclarationWorkspaceOverrides: vi
        .fn()
        .mockRejectedValue(new Error('store write failed')),
    } as unknown as ExtensionStore;

    await expect(
      removeWorkspaceManifestDeclarationEntry({
        name: 'foo',
        workspacePath: ws,
        clearLocalSettings: false,
        extensionStore: failingStore,
        resolveId: (_name, _declaration, _workspacePath) =>
          'npm:default:foo@9.9.9',
      }),
    ).rejects.toThrow('store write failed');

    // The manifest write is the commit point, so a store mutation failure
    // after it does not resurrect the declaration.
    const after = readWorkspaceExtensionsManifest(ws);
    expect(after.manifest?.extensions['foo']).toBeUndefined();
  });

  it('leaves the store overrides untouched when there is no declaration to remove', async () => {
    const ws = await makeTempDir('qwen-ws-uninstall-missing-');
    await writeWorkspaceExtensionsManifest(ws, {
      version: 1,
      extensions: {},
    });

    const store = {
      clearDeclarationWorkspaceOverrides: vi.fn(),
    } as unknown as ExtensionStore;

    const result = await removeWorkspaceManifestDeclarationEntry({
      name: 'foo',
      workspacePath: ws,
      clearLocalSettings: true,
      extensionStore: store,
      resolveId: (_name, _declaration, _workspacePath) =>
        'npm:default:foo@9.9.9',
    });

    expect(result).toBeNull();
    expect(store.clearDeclarationWorkspaceOverrides).not.toHaveBeenCalled();
  });

  it('rejects embedded credentials, credentialPersistence, snapshot sources, unsupported versions, and duplicate names', () => {
    expect(() =>
      validateWorkspaceExtensionsManifest({ version: 2, extensions: {} }),
    ).toThrow(/Unsupported workspace extensions manifest version/);

    expect(() =>
      validateWorkspaceExtensionsManifest({
        version: 1,
        extensions: {
          foo: {
            source: {
              type: 'git',
              source: 'https://user:secret@github.com/org/repo.git',
            },
            versionKey: 'git:x:1',
          },
        },
      }),
    ).toThrow(/embedded URL credentials/);

    expect(() =>
      validateWorkspaceExtensionsManifest({
        version: 1,
        extensions: {
          foo: {
            source: {
              type: 'git',
              source: 'https://github.com/org/repo.git',
              credentialPersistence: 'stored',
            },
            versionKey: 'git:x:1',
          },
        },
      }),
    ).toThrow(/credential or host-local install fields/);

    expect(() =>
      validateWorkspaceExtensionsManifest({
        version: 1,
        extensions: {
          foo: {
            source: { type: 'snapshot', source: 'snapshot' },
            versionKey: 'snap:1',
          },
        },
      }),
    ).toThrow(/not supported/);

    expect(() =>
      validateWorkspaceExtensionsManifest({
        version: 1,
        extensions: {
          Foo: {
            source: { type: 'npm', source: 'foo', releaseTag: '1.0.0' },
            versionKey: 'npm:default:foo@1.0.0',
          },
          foo: {
            source: { type: 'npm', source: 'foo', releaseTag: '2.0.0' },
            versionKey: 'npm:default:foo@2.0.0',
          },
        },
      }),
    ).toThrow(/Duplicate extension declaration/);
  });

  it('rejects non-string settings values in a workspace declaration', () => {
    expect(() =>
      validateWorkspaceExtensionsManifest({
        version: 1,
        extensions: {
          foo: {
            source: { type: 'npm', source: '@acme/foo' },
            versionKey: 'npm:default:foo@1.0.0',
            settings: { API_BASE_URL: 123 },
          },
        },
      }),
    ).toThrow(/must be a string/);
  });

  it('rejects a manifest symlink that escapes the workspace root', async () => {
    const root = await makeTempDir('qwen-ws-symlink-');
    const ws = path.join(root, 'ws');
    const outside = path.join(root, 'outside.json');
    await fs.mkdir(path.join(ws, '.qwen'), { recursive: true });
    await fs.writeFile(outside, JSON.stringify({ version: 1, extensions: {} }));
    fsSync.symlinkSync(outside, getWorkspaceExtensionsManifestPath(ws));

    const readResult = readWorkspaceExtensionsManifest(ws);
    expect(readResult.manifest).toBeNull();
    expect(readResult.error).toMatch(/symlink outside the workspace/i);

    await expect(
      writeWorkspaceExtensionsManifest(ws, { version: 1, extensions: {} }),
    ).rejects.toThrow(/symlink outside the workspace/i);
  });

  it('materializes portable link keys as the exact local link identity', () => {
    const declaration = {
      source: { type: 'link' as const, source: './tools/my-ext' },
      versionKey: 'link:./tools/my-ext',
    };
    const main = resolveDeclaredInstallMetadata(
      'my-ext',
      declaration,
      '/repo/main',
    );
    const worktree = resolveDeclaredInstallMetadata(
      'my-ext',
      declaration,
      '/repo/worktree',
    );
    expect(main.versionKey).toMatch(/^link:/);
    expect(worktree.versionKey).toMatch(/^link:/);
    expect(main.versionKey).not.toBe(worktree.versionKey);
    expect(main.source).not.toBe(worktree.source);
    expect(path.isAbsolute(main.source)).toBe(true);
    expect(path.isAbsolute(worktree.source)).toBe(true);
  });

  it('canonicalizes an absolute link declaration so a symlinked source matches the installed id', async () => {
    const root = await makeTempDir('qwen-ws-decl-link-canon-');
    const real = path.join(root, 'real-ext');
    await fs.mkdir(real, { recursive: true });
    const symlink = path.join(root, 'symlink-ext');
    fsSync.symlinkSync(real, symlink);

    const resolved = resolveDeclaredInstallMetadata(
      'ext',
      {
        source: { type: 'link', source: symlink },
        versionKey: `link:${await fs.realpath(real)}`,
      },
      root,
    );
    expect(resolved.source).toBe(await fs.realpath(real));
    expect(resolved.versionKey).toBe(`link:${await fs.realpath(real)}`);
  });

  it('preserves an absolute link version pin instead of rematerializing it', async () => {
    const root = await makeTempDir('qwen-ws-decl-link-pin-');
    const real = path.join(root, 'real-ext');
    await fs.mkdir(real, { recursive: true });
    const symlink = path.join(root, 'symlink-ext');
    fsSync.symlinkSync(real, symlink);

    // An absolute source whose versionKey repeats the raw source must keep its
    // recorded identity, even though canonicalization would rematerialize the
    // key to the symlink target. Only portable relative locators rematerialize.
    const resolved = resolveDeclaredInstallMetadata(
      'ext',
      {
        source: { type: 'link', source: symlink },
        versionKey: `link:${symlink}`,
      },
      root,
    );
    expect(resolved.source).toBe(await fs.realpath(real));
    expect(resolved.versionKey).toBe(`link:${symlink}`);
  });

  it('keeps signed URLs and stored credentials host-local but permits standard SSH git locators', () => {
    const source = 'https://example.com/extension.zip?signature=fixture';
    expect(
      buildWorkspaceExtensionDeclaration(
        { type: 'archive-url', source, versionKey: 'content:foo:hash' },
        '/repo',
      ),
    ).toBeNull();
    expect(() =>
      validateWorkspaceExtensionsManifest({
        version: 1,
        extensions: {
          foo: {
            source: { type: 'archive-url', source },
            versionKey: 'content:foo:hash',
          },
        },
      }),
    ).toThrow(/embedded URL credentials/);
    const ssh = {
      type: 'git' as const,
      source: 'ssh://git@example.com/org/repo.git',
      versionKey: 'git:repo:commit',
    };
    expect(
      buildWorkspaceExtensionDeclaration(ssh, '/repo')?.source.source,
    ).toBe(ssh.source);
    expect(
      buildWorkspaceExtensionDeclaration(
        { ...ssh, credentialPersistence: 'stored' },
        '/repo',
      ),
    ).toBeNull();
  });

  it('resolves a declared non-GitHub source to a versionKey-scoped id, never the raw name hash', () => {
    const source = {
      type: 'npm' as const,
      source: '@acme/foo',
      releaseTag: '9.9.9',
    };
    const v999 = resolveDeclaredExtensionId(
      'foo',
      { source, versionKey: 'npm:default:foo@9.9.9' },
      '/repo',
    );
    const v998 = resolveDeclaredExtensionId(
      'foo',
      { source, versionKey: 'npm:default:foo@9.9.8' },
      '/repo',
    );
    expect(v999).not.toBe(v998);
  });

  it('preserves a prior enabled:false declaration when reinstalling', async () => {
    const ws = await makeTempDir('qwen-ws-upsert-enabled-');
    const source = {
      type: 'npm' as const,
      source: '@acme/foo',
      releaseTag: '1.0.0',
    };
    const versionKey = 'npm:default:foo@1.0.0';
    await writeWorkspaceExtensionsManifest(ws, {
      version: 1,
      extensions: {
        foo: { source, versionKey, enabled: false },
      },
    });

    await upsertWorkspaceExtensionDeclaration(ws, 'foo', {
      source,
      versionKey,
      enabled: true,
    });

    const manifest = readWorkspaceExtensionsManifest(ws).manifest;
    expect(manifest?.extensions['foo']?.enabled).toBe(false);
  });

  it('serializes concurrent declaration upserts so both independent changes survive', async () => {
    const ws = await makeTempDir('qwen-ws-concurrent-');
    const foo = {
      source: { type: 'npm' as const, source: '@acme/foo' },
      versionKey: 'npm:default:foo@1.0.0',
    };
    const bar = {
      source: { type: 'npm' as const, source: '@acme/bar' },
      versionKey: 'npm:default:bar@2.0.0',
    };

    await Promise.all([
      upsertWorkspaceExtensionDeclaration(ws, 'foo', foo),
      upsertWorkspaceExtensionDeclaration(ws, 'bar', bar),
    ]);

    const manifest = readWorkspaceExtensionsManifest(ws).manifest;
    expect(manifest?.extensions['foo']).toBeDefined();
    expect(manifest?.extensions['bar']).toBeDefined();
  });

  it('serializes manifest mutations through a cross-process file lock', async () => {
    const ws = await makeTempDir('qwen-ws-filelock-');
    const lockPath = path.join(ws, QWEN_DIR, WORKSPACE_MANIFEST_LOCK_FILENAME);
    await fs.mkdir(path.join(ws, QWEN_DIR), { recursive: true });
    // Hold the on-disk lock exactly as a concurrent CLI process would.
    const release = await lockfile.lock(lockPath, {
      realpath: false,
      stale: 10_000,
    });
    let settled = false;
    const upsert = upsertWorkspaceExtensionDeclaration(ws, 'foo', {
      source: { type: 'npm', source: '@acme/foo' },
      versionKey: 'npm:default:foo@1.0.0',
    }).then(() => {
      settled = true;
    });
    // The mutation must wait for the external holder to release the lock; an
    // in-memory mutex would finish immediately and fail this assertion.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settled).toBe(false);
    await release();
    await upsert;
    expect(settled).toBe(true);
  });

  it('keeps the declared workspace preference distinct from a CLI override', () => {
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: './foo' },
          versionKey: 'local:foo',
          enabled: true,
        },
      },
    };
    const result = resolveWorkspaceManifestActivation(
      manifest,
      undefined,
      { id: 'local:foo', name: 'foo' },
      {
        default: 'enabled',
        workspace: 'inherit',
        effective: 'enabled',
        source: 'default',
      },
      () => 'local:foo',
      false,
    );
    expect(result.workspace).toBe('enabled');
    expect(result.effective).toBe('disabled');
    expect(result.source).toBe('cli_override');
  });

  it('reports a declared extension inactive when its artifact is not loaded despite a retained store policy', () => {
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'npm', source: '@acme/foo' },
          versionKey: 'npm:default:foo@9.9.9',
        },
      },
    };
    const resolveId = (_name: string, _declaration: unknown) =>
      'npm:default:foo@9.9.9';
    const getByIdentity = (_identity: { id: string; name: string }) => ({
      default: 'enabled' as const,
      workspace: 'enabled' as const,
      effective: 'enabled' as const,
      source: 'workspace_override' as const,
    });

    const inactive = resolveWorkspaceManifestActivationForName(
      manifest,
      undefined,
      'foo',
      new Set<string>(),
      resolveId,
      getByIdentity,
    );
    expect(inactive?.effective).toBe('disabled');

    const active = resolveWorkspaceManifestActivationForName(
      manifest,
      undefined,
      'foo',
      new Set(['npm:default:foo@9.9.9']),
      resolveId,
      getByIdentity,
    );
    expect(active?.effective).toBe('enabled');
  });

  it('clears a lingering temporary workspace activation on a later adoption', async () => {
    const ws = await makeTempDir('qwen-ws-adopt-cleanup-');
    const workspace = canonicalizeWorkspacePath(ws);
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'npm', source: '@acme/foo' },
          versionKey: 'npm:default:foo@9.9.9',
        },
      },
    };
    const snapshot = {
      version: 2,
      generation: 1,
      legacyProjectionHash: '',
      extensions: {
        'npm:default:foo@9.9.9': {
          name: 'foo',
          versionSlot: 'npm:default:foo@9.9.9',
          declarationOwned: true,
          defaultActivation: 'enabled',
          workspaceOverrides: { [workspace]: 'enabled' },
        },
      },
    } as unknown as ExtensionStoreSnapshot;
    const markOwned = vi.fn();
    const clearActivation = vi.fn().mockResolvedValue(snapshot);
    const store = {
      markDeclarationOwned: markOwned,
      clearWorkspaceActivation: clearActivation,
    } as unknown as ExtensionStore;
    const loaded = [{ id: 'npm:default:foo@9.9.9', name: 'foo' }];

    await adoptDeclaredWorkspaceSlots({
      isWorkspaceTrusted: true,
      manifest,
      loadedExtensions: loaded,
      extensionStore: store,
      snapshot,
      workspacePath: ws,
      resolveId: () => 'npm:default:foo@9.9.9',
    });

    expect(markOwned).not.toHaveBeenCalled();
    expect(clearActivation).toHaveBeenCalledWith(loaded[0], ws);
  });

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

  it.each(['enabled', 'disabled'] as const)(
    'restores a pre-existing %s workspace activation when the declaration write fails',
    async (previousActivation) => {
      const ws = await makeTempDir('qwen-ws-rollback-');
      // A file at the workspace .qwen path makes the manifest unreadable, so
      // the declaration write fails deterministically without permission bits
      // (which root bypasses).
      await fs.writeFile(path.join(ws, '.qwen'), 'not a directory');
      const identity = { id: 'local:default:foo@1.0.0', name: 'foo' };
      const declaration = {
        source: { type: 'local' as const, source: '/tmp/foo' },
        versionKey: 'local:default:foo@1.0.0',
        enabled: true,
      };
      const snapshot = {} as ExtensionStoreSnapshot;
      const setActivation = vi.fn().mockResolvedValue(snapshot);
      const clearActivation = vi.fn().mockResolvedValue(snapshot);
      const markOwned = vi.fn().mockResolvedValue(snapshot);
      const store = {
        setWorkspaceActivation: setActivation,
        clearWorkspaceActivation: clearActivation,
        markDeclarationOwned: markOwned,
      } as unknown as ExtensionStore;

      await expect(
        commitWorkspaceInstallDeclaration({
          extensionStore: store,
          identity,
          workspacePath: ws,
          declaration,
          snapshot,
          previousActivation,
        }),
      ).rejects.toThrow(/Cannot update|ENOTDIR/i);

      expect(setActivation).toHaveBeenCalledWith(
        identity,
        ws,
        previousActivation,
      );
      expect(clearActivation).not.toHaveBeenCalled();
      expect(markOwned).not.toHaveBeenCalled();
    },
  );

  it('clears the just-committed activation when the declaration write fails without a prior selection', async () => {
    const ws = await makeTempDir('qwen-ws-rollback-clear-');
    await fs.writeFile(path.join(ws, '.qwen'), 'not a directory');
    const identity = { id: 'local:default:foo@1.0.0', name: 'foo' };
    const declaration = {
      source: { type: 'local' as const, source: '/tmp/foo' },
      versionKey: 'local:default:foo@1.0.0',
      enabled: true,
    };
    const snapshot = {} as ExtensionStoreSnapshot;
    const setActivation = vi.fn().mockResolvedValue(snapshot);
    const clearActivation = vi.fn().mockResolvedValue(snapshot);
    const markOwned = vi.fn().mockResolvedValue(snapshot);
    const store = {
      setWorkspaceActivation: setActivation,
      clearWorkspaceActivation: clearActivation,
      markDeclarationOwned: markOwned,
    } as unknown as ExtensionStore;

    await expect(
      commitWorkspaceInstallDeclaration({
        extensionStore: store,
        identity,
        workspacePath: ws,
        declaration,
        snapshot,
      }),
    ).rejects.toThrow(/Cannot update|ENOTDIR/i);

    expect(clearActivation).toHaveBeenCalledWith(identity, ws);
    expect(setActivation).not.toHaveBeenCalled();
    expect(markOwned).not.toHaveBeenCalled();
  });
});

describe('ExtensionManager workspace manifest selection precedence', () => {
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

  function declaration(workspace: string) {
    return readWorkspaceExtensionsManifest(workspace).manifest?.extensions[
      'foo'
    ];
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

  it('prefers a declared slot and never falls back to global primary', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrMain = await makeManager(wsMain);
    await install(mgrMain, wsMain, srcV1, 'user');
    const v2 = await install(mgrMain, wsMain, srcV2, 'local-only');

    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: srcV2 },
          versionKey: v2.installMetadata!.versionKey!,
        },
      },
    });
    const mgrWorktree = await makeManager(wsWorktree);
    const { snapshot: before, extensions } =
      await mgrWorktree.refreshCatalogSnapshot();
    expect(extensions.map(({ id }) => id)).toEqual([v2.id]);
    const identity = { id: v2.id, name: 'foo' };
    expect(
      mgrWorktree.getExtensionActivationForIdentityFromSnapshot(
        identity,
        before,
      ),
    ).toMatchObject({
      default: 'disabled',
      effective: 'enabled',
      source: 'workspace_override',
    });

    const disabled = await mgrWorktree.setExtensionWorkspaceActivation(
      v2.id,
      wsWorktree,
      'disabled',
    );
    expect(declaration(wsWorktree)?.enabled).toBe(false);
    expect(
      mgrWorktree.getExtensionActivationForIdentityFromSnapshot(
        identity,
        disabled,
      ),
    ).toMatchObject({ workspace: 'disabled', effective: 'disabled' });
    expect(mgrWorktree.getLoadedExtensions()).toMatchObject([
      { id: v2.id, isActive: false },
    ]);

    const missingDecl = {
      source: {
        type: 'npm' as const,
        source: '@acme/foo',
        releaseTag: '9.9.9',
      },
      versionKey: 'npm:default:foo@9.9.9',
      enabled: true,
    };
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: { foo: missingDecl },
    });
    expect(await mgrWorktree.refreshCacheIfSourcesChanged()).toBe(true);
    expect(mgrWorktree.getLoadedExtensions()).toEqual([]);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([
      expect.objectContaining({
        kind: 'missing',
        name: 'foo',
        expectedExtensionId: resolveDeclaredExtensionId(
          'foo',
          missingDecl,
          wsWorktree,
        ),
        versionKey: 'npm:default:foo@9.9.9',
      }),
    ]);

    // A declared-but-missing extension must never read back as effectively
    // enabled: the declared intent stays in `workspace`, availability is off.
    const snapshot = await mgrWorktree.getExtensionStoreSnapshot();
    expect(
      mgrWorktree.getExtensionActivationForNameFromSnapshot(
        'foo',
        snapshot,
        wsWorktree,
      ),
    ).toMatchObject({
      workspace: 'enabled',
      effective: 'disabled',
      source: 'workspace_override',
    });
  });

  it('ignores .qwen/extensions.json completely in untrusted workspaces (fail-closed)', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrMain = await makeManager(wsMain);
    const v1 = await install(mgrMain, wsMain, srcV1, 'user');
    const v2 = await install(mgrMain, wsMain, srcV2, 'local-only');

    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: srcV2 },
          versionKey: v2.installMetadata!.versionKey!,
          enabled: true,
        },
      },
    });

    const mgrUntrusted = await makeManager(wsWorktree, false);
    expect(mgrUntrusted.getWorkspaceExtensionManifest()).toBeNull();
    expect(mgrUntrusted.getWorkspaceExtensionDiagnostics()).toEqual([]);
    expect(mgrUntrusted.getLoadedExtensions()).toHaveLength(1);
    expect(mgrUntrusted.getLoadedExtensions()[0]!.id).toBe(v1.id);
  });

  it('does not expose declared settings for a foreign workspace directory', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const src = await createLocalSource(sourcesDir, 'foo', '1.0.0');

    const mgr = await makeManager(wsMain);
    const installed = await install(mgr, wsMain, src);

    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: src },
          versionKey: installed.installMetadata!.versionKey!,
          enabled: true,
          settings: { API_BASE_URL: 'https://project.example.com' },
        },
      },
    });
    await mgr.refreshCache();

    const ext = mgr.getLoadedExtensions()[0]!;
    // The trusted, current workspace reads back its declared defaults.
    expect(
      mgr.getExtensionSettingsPathOptions(ext, wsMain).projectDefaults,
    ).toEqual({ API_BASE_URL: 'https://project.example.com' });
    // A foreign workspace directory must not read back those defaults even
    // though the manager's cached manifest still carries them.
    expect(
      mgr.getExtensionSettingsPathOptions(ext, wsWorktree).projectDefaults,
    ).toBeUndefined();
  });

  it('fails closed on an invalid manifest instead of falling back to the global primary', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');

    const mgrMain = await makeManager(wsMain);
    await install(mgrMain, wsMain, srcV1, 'user');

    await fs.mkdir(path.join(wsWorktree, '.qwen'), { recursive: true });
    await fs.writeFile(
      getWorkspaceExtensionsManifestPath(wsWorktree),
      JSON.stringify({ version: 2, extensions: {} }),
    );

    const mgrWorktree = await makeManager(wsWorktree);
    expect(mgrWorktree.getLoadedExtensions()).toEqual([]);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([
      expect.objectContaining({ kind: 'invalid_manifest' }),
    ]);

    const catalog = await mgrWorktree.refreshCatalogSnapshot();
    expect(catalog.extensions).toEqual([]);
  });

  it.each(['name', 'slot'])('manages declarations by %s', async (method) => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgr = await makeManager(wsMain);
    const installed = await install(mgr, wsMain, srcV2);

    const snapshot = await mgr.getExtensionStoreSnapshot();
    expect(snapshot.extensions[installed.id]).toMatchObject({
      declarationOwned: true,
      workspaceOverrides: {},
    });
    expect(declaration(wsMain)).toMatchObject({
      versionKey: installed.installMetadata?.versionKey,
      enabled: true,
    });

    await mgr.disableExtension('foo', SettingScope.Workspace, wsMain);
    expect(declaration(wsMain)?.enabled).toBe(false);
    expect(mgr.getLoadedExtensions()[0]!.isActive).toBe(false);

    await mgr.enableExtension('foo', SettingScope.Workspace, wsMain);
    expect(declaration(wsMain)?.enabled).toBe(true);
    expect(mgr.getLoadedExtensions()[0]!.isActive).toBe(true);

    if (method === 'slot') {
      await mgr.uninstallExtensionById(installed.id, false, wsMain);
    } else {
      await mgr.uninstallExtension('foo', false, wsMain);
    }
    expect(declaration(wsMain)).toBeUndefined();
    expect(
      (await mgr.getExtensionStoreSnapshot()).extensions[installed.id],
    ).toBeDefined();

    await expect(
      mgr.uninstallExtensionById(installed.id, false, wsMain),
    ).rejects.toThrow(/version is retained for workspace declarations/);

    const other = await makeManager(wsWorktree);
    expect((await other.pruneUnusedVersions()).pruned).toEqual([]);
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'preserves the previous declaration and leaves a failed replacement reclaimable',
    async () => {
      const { sourcesDir, wsMain, makeManager } = await setupHarness();
      const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
      const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');
      const mgr = await makeManager(wsMain);
      const v1 = await install(mgr, wsMain, srcV1);

      const qwenDir = path.join(wsMain, '.qwen');
      await fs.chmod(qwenDir, 0o555);
      try {
        await expect(install(mgr, wsMain, srcV2)).rejects.toThrow(
          /EACCES|permission denied/i,
        );

        expect(declaration(wsMain)?.versionKey).toBe(
          v1.installMetadata?.versionKey,
        );
        expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);

        // The failed declaration write must not leave the committed v2 slot
        // declaration-owned: only v1 stays owned, and prune reclaims v2.
        const ownedAfterFailure = Object.entries(
          (await mgr.getExtensionStoreSnapshot()).extensions,
        )
          .filter(([, policy]) => policy.declarationOwned)
          .map(([id]) => id);
        expect(ownedAfterFailure).toEqual([v1.id]);

        const pruneResult = await mgr.pruneUnusedVersions();
        expect(pruneResult.pruned).toHaveLength(1);
        expect(
          Object.keys((await mgr.getExtensionStoreSnapshot()).extensions),
        ).toEqual([v1.id]);
      } finally {
        await fs.chmod(qwenDir, 0o755);
      }
    },
  );

  it('preserves an existing declaration when a prepared replacement commit fails', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');
    const mgr = await makeManager(wsMain);
    const v1 = await install(mgr, wsMain, srcV1);
    const v1Key = v1.installMetadata!.versionKey!;

    const prepared = await mgr.prepareExtensionInstall({
      installMetadata: { type: 'local', source: srcV2 },
      cwd: wsMain,
      initialActivation: {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
        declarationOwned: true,
      },
    });

    const commitSpy = vi
      .spyOn(ExtensionStore.prototype, 'commitArtifact')
      .mockRejectedValueOnce(new Error('simulated artifact commit failure'));
    try {
      await expect(mgr.commitPreparedExtension(prepared)).rejects.toThrow(
        /simulated artifact commit failure/,
      );

      // The failed commit must not have replaced the working v1 selection.
      expect(declaration(wsMain)?.versionKey).toBe(v1Key);
      expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);
    } finally {
      commitSpy.mockRestore();
      await mgr.disposePreparedExtension(prepared);
    }
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'preserves a host-local selection when adopting it into a declaration whose write fails',
    async () => {
      const { sourcesDir, wsMain, makeManager } = await setupHarness();
      const src = await createLocalSource(sourcesDir, 'foo', '1.0.0');
      const mgr = await makeManager(wsMain);

      // Install the same version host-local first, so the store already holds
      // a workspace selection that the later declaration adoption must not
      // drop.
      const local = await install(mgr, wsMain, src, 'local-only');
      const localId = local.id;
      const workspace = canonicalizeWorkspacePath(wsMain);
      expect(
        (await mgr.getExtensionStoreSnapshot()).extensions[localId]
          .workspaceOverrides[workspace],
      ).toBe('enabled');

      const qwenDir = path.join(wsMain, '.qwen');
      await fs.mkdir(qwenDir, { recursive: true });
      await fs.chmod(qwenDir, 0o555);
      try {
        await expect(install(mgr, wsMain, src)).rejects.toThrow(
          /EACCES|permission denied/i,
        );

        // The failed declaration write must preserve the pre-existing
        // host-local selection instead of clearing it.
        const after = await mgr.getExtensionStoreSnapshot();
        expect(after.extensions[localId].workspaceOverrides[workspace]).toBe(
          'enabled',
        );
      } finally {
        await fs.chmod(qwenDir, 0o755);
      }
    },
  );

  it('toggles a declared extension whose artifact is not installed', async () => {
    const { wsMain, makeManager } = await setupHarness();
    const missingDecl = {
      source: {
        type: 'npm' as const,
        source: '@acme/foo',
        releaseTag: '9.9.9',
      },
      versionKey: 'npm:default:foo@9.9.9',
      enabled: true,
    };
    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: { foo: missingDecl },
    });

    const mgr = await makeManager(wsMain);
    expect(mgr.getLoadedExtensions()).toEqual([]);
    expect(mgr.getWorkspaceExtensionDiagnostics()).toEqual([
      expect.objectContaining({ kind: 'missing', name: 'foo' }),
    ]);

    await mgr.disableExtension('foo', SettingScope.Workspace, wsMain);
    expect(declaration(wsMain)?.enabled).toBe(false);
    expect(await mgr.syncWorkspaceExtensions()).toEqual({
      installed: [],
      alreadyPresent: [],
      disabledCount: 1,
    });

    await mgr.enableExtension('foo', SettingScope.Workspace, wsMain);
    expect(declaration(wsMain)?.enabled).toBe(true);
  });

  it('rejects declaration-owned installation writes in untrusted workspaces', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrUntrusted = await makeManager(wsMain, false);
    await expect(install(mgrUntrusted, wsMain, srcV2)).rejects.toThrow(
      /untrusted/i,
    );
    expect(readWorkspaceExtensionsManifest(wsMain).manifest).toBeNull();
  });

  it('syncs a linked declaration from a different checkout without selecting the original checkout link', async () => {
    const { wsMain, wsWorktree, makeManager } = await setupHarness();
    const srcMain = await createLocalSource(wsMain, 'linky', '1.2.3');
    const srcWorktree = await createLocalSource(wsWorktree, 'linky', '1.2.3');
    const mgrMain = await makeManager(wsMain);
    const installed = await install(
      mgrMain,
      wsMain,
      srcMain,
      'declared',
      'link',
    );
    const manifest = readWorkspaceExtensionsManifest(wsMain).manifest!;
    expect(manifest.extensions['linky']).toMatchObject({
      source: { type: 'link', source: './linky-1.2.3' },
      versionKey: 'link:./linky-1.2.3',
    });
    expect(mgrMain.getLoadedExtensions()[0]?.id).toBe(installed.id);
    await writeWorkspaceExtensionsManifest(wsWorktree, manifest);
    const mgrWorktree = await makeManager(wsWorktree);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toHaveLength(1);
    const synced = await mgrWorktree.syncWorkspaceExtensions();
    expect(synced.installed).toHaveLength(1);
    expect(synced.installed[0]!.id).not.toBe(installed.id);
    expect(mgrWorktree.getLoadedExtensions()[0]?.id).toBe(
      synced.installed[0]!.id,
    );
    expect(await fs.realpath(synced.installed[0]!.path)).toBe(
      await fs.realpath(srcWorktree),
    );
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([]);
    expect(readWorkspaceExtensionsManifest(wsWorktree).manifest).toEqual(
      manifest,
    );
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

  it('syncWorkspaceExtensions installs missing declarations with integrity verification and rejects untrusted workspaces', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    // Compute exact versionKey by installing once in wsMain (non-declaration
    // owned so explicit prune can reclaim it), then pruning so the shared store
    // no longer has the artifact before wsWorktree runs sync.
    const mgrMain = await makeManager(wsMain);
    const installed = await install(mgrMain, wsMain, srcV2, 'local-only');
    const versionKey = installed.installMetadata!.versionKey!;
    await mgrMain.uninstallExtension('foo', false, wsMain);
    await mgrMain.pruneUnusedVersions();

    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: srcV2 },
          versionKey,
          enabled: true,
        },
      },
    });

    // Fail closed when untrusted.
    const mgrUntrusted = await makeManager(wsWorktree, false);
    await expect(mgrUntrusted.syncWorkspaceExtensions()).rejects.toThrow(
      /untrusted workspace/i,
    );

    // Sync installs missing artifact without rewriting .qwen/extensions.json.
    const mgrWorktree = await makeManager(wsWorktree);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toHaveLength(1);
    const synced = await mgrWorktree.syncWorkspaceExtensions();
    expect(synced.installed.map((ext) => ext.id)).toEqual([installed.id]);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([]);
    expect(mgrWorktree.getLoadedExtensions()[0]!.id).toBe(installed.id);
    // A successful sync must leave the manifest as the sole selection
    // authority: the slot is declaration-owned with no host-local workspace
    // reference recorded in the global store.
    const syncedPolicy = (await mgrWorktree.getExtensionStoreSnapshot())
      .extensions[installed.id];
    expect(syncedPolicy?.declarationOwned).toBe(true);
    expect(syncedPolicy?.workspaceOverrides).toEqual({});

    // Tampering with source content causes integrity mismatch on sync: the
    // declaration pins the untampered content key, so the tampered artifact's
    // digest no longer matches.
    const srcTamper = await createLocalSource(sourcesDir, 'bar', '1.0.0');
    const tamperInstall = await install(
      mgrMain,
      wsMain,
      srcTamper,
      'local-only',
    );
    const untamperedVersionKey = tamperInstall.installMetadata!.versionKey!;
    await mgrMain.uninstallExtension('bar', false, wsMain);
    await mgrMain.pruneUnusedVersions();
    await fs.writeFile(path.join(srcTamper, 'tampered.txt'), 'changed');
    await createLocalSource(wsWorktree, 'baz', '1.0.0');
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        bar: {
          source: { type: 'local', source: srcTamper },
          versionKey: untamperedVersionKey,
          enabled: true,
        },
        baz: {
          source: { type: 'link', source: './baz-1.0.0' },
          versionKey: 'link:./baz-1.0.0',
        },
      },
    });
    await expect(mgrWorktree.syncWorkspaceExtensions()).rejects.toThrow(
      /Integrity mismatch for "bar"/,
    );
    const policies = Object.values(
      (await mgrWorktree.getExtensionStoreSnapshot()).extensions,
    );
    // Roll back the mismatched install, but still sync later declarations.
    const tampered = policies.find(({ name }) => name === 'bar');
    expect(tampered?.workspaceOverrides).toEqual({});
    expect(tampered?.declarationOwned).toBeUndefined();
    expect(policies.find(({ name }) => name === 'baz')?.declarationOwned).toBe(
      true,
    );
  });

  it.each(['enabled', 'disabled'] as const)(
    'restores a pre-existing %s workspace binding when a sync install mismatches the declaration',
    async (previousActivation) => {
      const ws = await makeTempDir('qwen-ws-sync-mismatch-');
      const workspace = canonicalizeWorkspacePath(ws);
      const manifest: WorkspaceExtensionsManifest = {
        version: 1,
        extensions: {
          foo: {
            source: { type: 'npm', source: '@acme/foo' },
            versionKey: 'npm:default:foo@9.9.9',
            enabled: true,
          },
        },
      };
      const mismatched = { id: 'npm:default:foo@1.0.0', name: 'foo' };
      const snapshot = {
        version: 2,
        generation: 1,
        legacyProjectionHash: '',
        extensions: {
          [mismatched.id]: {
            name: 'foo',
            versionSlot: mismatched.id,
            defaultActivation: 'disabled',
            workspaceOverrides: { [workspace]: previousActivation },
          },
        },
      } as unknown as ExtensionStoreSnapshot;
      const setActivation = vi.fn().mockResolvedValue(snapshot);
      const clearActivation = vi.fn().mockResolvedValue(snapshot);
      const store = {
        readSnapshot: vi.fn().mockResolvedValue(snapshot),
        setWorkspaceActivation: setActivation,
        clearWorkspaceActivation: clearActivation,
        markDeclarationOwned: vi.fn().mockResolvedValue(snapshot),
      } as unknown as ExtensionStore;

      await expect(
        syncWorkspaceManifestDeclarations({
          manifest,
          manifestError: undefined,
          workspaceDir: ws,
          extensionStore: store,
          getAllLoadedExtensions: () => [],
          resolveExpectedId: () => 'npm:default:foo@9.9.9',
          install: async () => mismatched,
          extractCommittedWarnings: () => undefined,
        }),
      ).rejects.toThrow(/Integrity mismatch/);

      expect(setActivation).toHaveBeenCalledWith(
        mismatched,
        ws,
        previousActivation,
      );
      expect(clearActivation).not.toHaveBeenCalled();
    },
  );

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

  it('clears the just-committed binding when a sync mismatch has no prior workspace selection', async () => {
    const ws = await makeTempDir('qwen-ws-sync-mismatch-clear-');
    const manifest: WorkspaceExtensionsManifest = {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'npm', source: '@acme/foo' },
          versionKey: 'npm:default:foo@9.9.9',
          enabled: true,
        },
      },
    };
    const mismatched = { id: 'npm:default:foo@1.0.0', name: 'foo' };
    const snapshot = {
      version: 2,
      generation: 1,
      legacyProjectionHash: '',
      extensions: {
        [mismatched.id]: {
          name: 'foo',
          versionSlot: mismatched.id,
          defaultActivation: 'disabled',
          workspaceOverrides: {},
        },
      },
    } as unknown as ExtensionStoreSnapshot;
    const setActivation = vi.fn().mockResolvedValue(snapshot);
    const clearActivation = vi.fn().mockResolvedValue(snapshot);
    const store = {
      readSnapshot: vi.fn().mockResolvedValue(snapshot),
      setWorkspaceActivation: setActivation,
      clearWorkspaceActivation: clearActivation,
      markDeclarationOwned: vi.fn().mockResolvedValue(snapshot),
    } as unknown as ExtensionStore;

    await expect(
      syncWorkspaceManifestDeclarations({
        manifest,
        manifestError: undefined,
        workspaceDir: ws,
        extensionStore: store,
        getAllLoadedExtensions: () => [],
        resolveExpectedId: () => 'npm:default:foo@9.9.9',
        install: async () => mismatched,
        extractCommittedWarnings: () => undefined,
      }),
    ).rejects.toThrow(/Integrity mismatch/);

    expect(clearActivation).toHaveBeenCalledWith(mismatched, ws);
    expect(setActivation).not.toHaveBeenCalled();
  });

  it('keeps synchronizing after adopting an install committed with warnings', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const mgrMain = await makeManager(wsMain);
    const extensions: WorkspaceExtensionsManifest['extensions'] = {};
    for (const name of ['foo', 'bar']) {
      const source = await createLocalSource(sourcesDir, name, '1.0.0');
      const installed = await install(mgrMain, wsMain, source, 'local-only');
      extensions[name] = {
        source: { type: 'local', source },
        versionKey: installed.installMetadata!.versionKey!,
      };
      await mgrMain.uninstallExtension(name, false, wsMain);
    }
    await mgrMain.pruneUnusedVersions();
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions,
    });
    const mgrWorktree = await makeManager(wsWorktree);
    const warnings = [
      { code: 'extension_reload_failed', error: 'simulated reload failure' },
    ];
    const realInstall = mgrWorktree.installExtension.bind(mgrWorktree);
    const spy = vi
      .spyOn(mgrWorktree, 'installExtension')
      .mockImplementation(async (...args) => {
        const extension = await realInstall(...args);
        if (extension.name !== 'foo') return extension;
        throw Object.assign(new Error('Committed with warnings'), {
          code: 'extension_committed_with_warnings',
          committed: true,
          identity: { id: extension.id, name: extension.name },
          warnings,
        });
      });

    try {
      const synced = await mgrWorktree.syncWorkspaceExtensions();
      expect(synced.installed.map(({ name }) => name)).toEqual(['foo', 'bar']);
      expect(synced.warnings).toEqual(warnings);
      const { extensions } = await mgrWorktree.getExtensionStoreSnapshot();
      const policies = Object.values(extensions);
      expect(policies.find(({ name }) => name === 'foo')).toMatchObject({
        declarationOwned: true,
        workspaceOverrides: {},
      });
      expect(
        policies.find(({ name }) => name === 'bar')?.declarationOwned,
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('records every committed-with-warnings extension in the installed result', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const mgrMain = await makeManager(wsMain);
    const extensions: WorkspaceExtensionsManifest['extensions'] = {};
    for (const name of ['foo', 'bar']) {
      const source = await createLocalSource(sourcesDir, name, '1.0.0');
      const installed = await install(mgrMain, wsMain, source, 'local-only');
      extensions[name] = {
        source: { type: 'local', source },
        versionKey: installed.installMetadata!.versionKey!,
      };
      await mgrMain.uninstallExtension(name, false, wsMain);
    }
    await mgrMain.pruneUnusedVersions();
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions,
    });
    const mgrWorktree = await makeManager(wsWorktree);
    const realInstall = mgrWorktree.installExtension.bind(mgrWorktree);
    const spy = vi
      .spyOn(mgrWorktree, 'installExtension')
      .mockImplementation(async (...args) => {
        const extension = await realInstall(...args);
        throw Object.assign(new Error('Committed with warnings'), {
          code: 'extension_committed_with_warnings',
          committed: true,
          identity: { id: extension.id, name: extension.name },
          warnings: [
            {
              code: 'extension_runtime_refresh_failed',
              error: `simulated failure for ${extension.name}`,
            },
          ],
        });
      });

    try {
      const synced = await mgrWorktree.syncWorkspaceExtensions();
      expect(synced.installed.map(({ name }) => name)).toEqual(['foo', 'bar']);
      expect(synced.alreadyPresent).toEqual([]);
      expect(synced.warnings).toEqual([
        {
          code: 'extension_runtime_refresh_failed',
          error: 'simulated failure for foo',
        },
        {
          code: 'extension_runtime_refresh_failed',
          error: 'simulated failure for bar',
        },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('fails closed on a malformed manifest instead of reporting nothing declared', async () => {
    const { wsMain, makeManager } = await setupHarness();
    const manifestPath = getWorkspaceExtensionsManifestPath(wsMain);
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(manifestPath, JSON.stringify({ version: 99 }));
    const manager = await makeManager(wsMain);
    await expect(manager.syncWorkspaceExtensions()).rejects.toThrow(
      /Unsupported workspace extensions manifest version/,
    );
  });

  it('marks an adopted cached slot declaration-owned on refresh, before any sync', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    // Install a versioned slot host-locally (not declaration-owned), then
    // uninstall it to detach the workspace reference while keeping the artifact.
    const mgrMain = await makeManager(wsMain);
    const installed = await install(mgrMain, wsMain, srcV2, 'local-only');
    expect(
      (await mgrMain.getExtensionStoreSnapshot()).extensions[installed.id]
        ?.declarationOwned,
    ).toBeUndefined();
    await mgrMain.uninstallExtension('foo', false, wsMain);

    // A second workspace adopts the already-cached slot through a copied
    // declaration. Merely loading it must mark the slot declaration-owned so a
    // prune from any other workspace cannot reclaim it.
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: srcV2 },
          versionKey: installed.installMetadata!.versionKey!,
          enabled: true,
        },
      },
    });
    const mgrWorktree = await makeManager(wsWorktree);
    expect(
      (await mgrWorktree.getExtensionStoreSnapshot()).extensions[installed.id]
        ?.declarationOwned,
    ).toBe(true);
    const synced = await mgrWorktree.syncWorkspaceExtensions();
    expect(synced.installed).toEqual([]);
    expect(synced.alreadyPresent).toEqual(['foo']);

    // Pruning from wsMain (which no longer declares foo) must not reclaim it.
    const pruned = await mgrMain.pruneUnusedVersions();
    expect(pruned.pruned).toEqual([]);
    expect(
      (await mgrMain.getExtensionStoreSnapshot()).extensions[installed.id],
    ).toBeDefined();
  });

  it('uninstalls a host-local extension even when .qwen/extensions.json is invalid', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const src = await createLocalSource(sourcesDir, 'bar', '1.0.0');

    const mgr = await makeManager(wsMain);
    const installed = await install(mgr, wsMain, src, 'user');

    const manifestPath = getWorkspaceExtensionsManifestPath(wsMain);
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(manifestPath, '{ not valid json', 'utf-8');

    await expect(
      mgr.uninstallExtension('bar', false, wsMain),
    ).resolves.toBeDefined();
    expect(
      (await mgr.getExtensionStoreSnapshot()).extensions[installed.id],
    ).toBeUndefined();
  });

  it('layers non-sensitive .qwen/extensions.json settings between user and host workspace overrides while ignoring sensitive keys', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const src = path.join(sourcesDir, 'cfg-ext');
    await fs.mkdir(src, { recursive: true });
    await fs.writeFile(
      path.join(src, 'qwen-extension.json'),
      JSON.stringify({
        name: 'cfg-ext',
        version: '1.0.0',
        settings: [
          {
            name: 'Base URL',
            description: 'API base',
            envVar: 'API_BASE_URL',
            sensitive: false,
          },
          {
            name: 'Mode',
            description: 'Mode',
            envVar: 'MODE',
            sensitive: false,
          },
          {
            name: 'Region',
            description: 'Region',
            envVar: 'REGION',
            sensitive: false,
          },
          {
            name: 'Secret',
            description: 'Token',
            envVar: 'API_TOKEN',
            sensitive: true,
          },
        ],
      }),
    );

    const mgr = await makeManager(wsMain, true);
    const installed = await mgr.installExtension(
      { type: 'local', source: src },
      undefined,
      async (setting) => `prompted-${setting.envVar}`,
      wsMain,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
        declarationOwned: true,
      },
    );

    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: {
        'cfg-ext': {
          source: { type: 'local', source: src },
          versionKey: installed.installMetadata!.versionKey!,
          enabled: true,
          settings: {
            API_BASE_URL: 'https://project.example.com',
            MODE: 'project-mode',
            API_TOKEN: 'leaked-in-repo',
          },
        },
      },
    });
    await mgr.refreshCache();
    const ext = mgr.getLoadedExtensions()[0]!;
    const pathOpts = mgr.getExtensionSettingsPathOptions(ext, wsMain);

    // Clear workspace env from initial install prompt so we observe pure layering.
    if (pathOpts.workspaceEnvFilePath) {
      await fs.rm(pathOpts.workspaceEnvFilePath, { force: true });
    }
    await updateSetting(
      ext.config,
      ext.id,
      'API_BASE_URL',
      async () => 'https://user.example.com',
      ExtensionSettingScope.USER,
      pathOpts,
    );
    await updateSetting(
      ext.config,
      ext.id,
      'MODE',
      async () => 'host-workspace-override',
      ExtensionSettingScope.WORKSPACE,
      pathOpts,
    );
    await updateSetting(
      ext.config,
      ext.id,
      'REGION',
      async () => 'eu-west',
      ExtensionSettingScope.USER,
      pathOpts,
    );

    const env = await getEnvContents(ext.config, ext.id, pathOpts);
    // Project default beats user setting.
    expect(env['API_BASE_URL']).toBe('https://project.example.com');
    // Host-local workspace override beats project default.
    expect(env['MODE']).toBe('host-workspace-override');
    // A user-scope setting without a declared default survives alongside the
    // declared defaults: dropping the user layer from the merge would lose it.
    expect(env['REGION']).toBe('eu-west');
    // Sensitive key declared in .qwen/extensions.json is never applied.
    expect(env['API_TOKEN']).not.toBe('leaked-in-repo');
  });

  it('ignores sensitive keys declared in project defaults', async () => {
    const ws = await makeTempDir('qwen-ws-decl-sensitive-');
    const config: ExtensionConfig = {
      name: 'decl-defaults',
      version: '1.0.0',
      settings: [
        {
          name: 'Plain',
          description: 'plain',
          envVar: 'PLAIN',
          sensitive: false,
        },
        {
          name: 'Secret',
          description: 'secret',
          envVar: 'SECRET',
          sensitive: true,
        },
      ],
    };
    const env = await getEnvContents(config, 'decl-defaults-id', {
      workspaceDir: ws,
      extensionDir: ws,
      userSettingsDir: ws,
      workspaceEnvFilePath: path.join(ws, 'ws.env'),
      projectDefaults: { PLAIN: 'declared', SECRET: 'leaked-in-repo' },
    });
    expect(env['PLAIN']).toBe('declared');
    // The sensitive declared default is skipped, never leaked into runtime
    // settings even when no host-local value shadows it.
    expect(Object.hasOwn(env, 'SECRET')).toBe(false);
  });

  it('does not inject undefined for settings without a declared default', async () => {
    const ws = await makeTempDir('qwen-ws-decl-undeclared-');
    const config: ExtensionConfig = {
      name: 'decl-defaults',
      version: '1.0.0',
      settings: [
        {
          name: 'Declared',
          description: 'declared',
          envVar: 'DECLARED',
          sensitive: false,
        },
        {
          name: 'Undeclared',
          description: 'undeclared',
          envVar: 'UNDECLARED',
          sensitive: false,
        },
      ],
    };
    const env = await getEnvContents(config, 'decl-defaults-id', {
      workspaceDir: ws,
      extensionDir: ws,
      userSettingsDir: ws,
      workspaceEnvFilePath: path.join(ws, 'ws.env'),
      projectDefaults: { DECLARED: 'declared' },
    });
    expect(env['DECLARED']).toBe('declared');
    // A setting without a declared default is left untouched, not overridden
    // with `undefined` in the merged result.
    expect(Object.hasOwn(env, 'UNDECLARED')).toBe(false);
  });

  it('hydrates MCP runtime settings from declaration defaults on the first refresh', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const src = path.join(sourcesDir, 'mcp-ext');
    await fs.mkdir(src, { recursive: true });
    await fs.writeFile(
      path.join(src, 'qwen-extension.json'),
      JSON.stringify({
        name: 'mcp-ext',
        version: '1.0.0',
        settings: [
          {
            name: 'Base URL',
            description: 'API base',
            envVar: 'API_BASE_URL',
            sensitive: false,
          },
        ],
        mcpServers: { primary: { url: '${API_BASE_URL}/v1' } },
      }),
    );

    const seed = await makeManager(wsMain, true);
    const installed = await seed.installExtension(
      { type: 'local', source: src },
      undefined,
      async (setting) => `prompted-${setting.envVar}`,
      wsMain,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
        declarationOwned: true,
      },
    );

    // Drop the host-local workspace override written at install time so only
    // the declaration default can supply the value on the cold refresh.
    const seedExt = seed.getLoadedExtensions()[0]!;
    const seedPathOpts = seed.getExtensionSettingsPathOptions(seedExt, wsMain);
    if (seedPathOpts.workspaceEnvFilePath) {
      await fs.rm(seedPathOpts.workspaceEnvFilePath, { force: true });
    }

    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: {
        'mcp-ext': {
          source: { type: 'local', source: src },
          versionKey: installed.installMetadata!.versionKey!,
          enabled: true,
          settings: { API_BASE_URL: 'https://declared.example.com' },
        },
      },
    });

    // A cold manager's first refresh must hydrate MCP servers from the newly
    // read declaration, not the pre-load (empty) manifest.
    const cold = await makeManager(wsMain, true);
    const ext = cold.getLoadedExtensions()[0]!;
    expect(ext.id).toBe(installed.id);
    expect(cold.getRuntimeMcpServers(ext)?.['primary']?.url).toBe(
      'https://declared.example.com/v1',
    );
  });

  it('hydrates the details snapshot from a declaration that appears after the last refresh', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const src = path.join(sourcesDir, 'mcp-detail-ext');
    await fs.mkdir(src, { recursive: true });
    await fs.writeFile(
      path.join(src, 'qwen-extension.json'),
      JSON.stringify({
        name: 'mcp-detail-ext',
        version: '1.0.0',
        settings: [
          {
            name: 'Base URL',
            description: 'API base',
            envVar: 'API_BASE_URL',
            sensitive: false,
          },
        ],
        mcpServers: { primary: { url: '${API_BASE_URL}/v1' } },
      }),
    );

    const seed = await makeManager(wsMain, true);
    const installed = await seed.installExtension(
      { type: 'local', source: src },
      undefined,
      async (setting) => `prompted-${setting.envVar}`,
      wsMain,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
        declarationOwned: true,
      },
    );

    // Drop the host-local workspace override written at install time so only
    // the declaration default can supply the value on the details refresh.
    const seedExt = seed.getLoadedExtensions()[0]!;
    const seedPathOpts = seed.getExtensionSettingsPathOptions(seedExt, wsMain);
    if (seedPathOpts.workspaceEnvFilePath) {
      await fs.rm(seedPathOpts.workspaceEnvFilePath, { force: true });
    }

    // A declaration with settings appears after the manager's last cache
    // refresh. The details refresh must hydrate from the freshly read
    // declaration, not the manager's stale cached manifest.
    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: {
        'mcp-detail-ext': {
          source: { type: 'local', source: src },
          versionKey: installed.installMetadata!.versionKey!,
          enabled: true,
          settings: { API_BASE_URL: 'https://declared.example.com' },
        },
      },
    });

    const { extension } =
      await seed.refreshExtensionDetailsSnapshot('mcp-detail-ext');
    expect(seed.getRuntimeMcpServers(extension!)?.['primary']?.url).toBe(
      'https://declared.example.com/v1',
    );
  });

  it('keeps the current activation until the workspace turn lease is released', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const source = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const installer = await makeManager(wsMain);
    const installed = await install(installer, wsMain, source);
    const manager = await makeManager(wsMain);
    const { generation } = await manager.getExtensionStoreSnapshot();
    const release = await manager.acquireTurnExtensionLease(generation);
    try {
      await writeWorkspaceExtensionsManifest(wsMain, {
        version: 1,
        extensions: {
          foo: {
            source: { type: 'local', source },
            versionKey: installed.installMetadata!.versionKey!,
            enabled: false,
          },
        },
      });
      await manager.refreshCacheIfSourcesChanged();
      expect(manager.getLoadedExtensions()[0]?.isActive).toBe(true);
    } finally {
      await release();
    }
    await manager.refreshCacheIfSourcesChanged();
    expect(manager.getLoadedExtensions()[0]?.isActive).toBe(false);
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

  it('rejects a host-local workspace install for an already-declared name instead of silently leaving the old version selected', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgr = await makeManager(wsMain);
    const v1 = await install(mgr, wsMain, srcV1);
    expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);

    await expect(install(mgr, wsMain, srcV2, 'local-only')).rejects.toThrow(
      /already declared/i,
    );

    // The declaration still selects v1 and v2 was never installed.
    expect(declaration(wsMain)?.versionKey).toBe(
      v1.installMetadata!.versionKey,
    );
    expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);
  });

  it.each([true, false])(
    'clears sibling workspace bindings on uninstall (installed: %s)',
    async (installed) => {
      const { sourcesDir, wsMain, makeManager } = await setupHarness();
      const mgr = await makeManager(wsMain);
      const legacy = await createLocalSource(sourcesDir, 'foo', '1.0.0');
      await install(mgr, wsMain, legacy, 'local-only');
      if (installed) {
        const source = await createLocalSource(sourcesDir, 'foo', '2.0.0');
        await install(mgr, wsMain, source);
      } else {
        await writeWorkspaceExtensionsManifest(wsMain, {
          version: 1,
          extensions: {
            foo: {
              source: { type: 'npm', source: '@acme/foo' },
              versionKey: 'npm:default:foo@9.9.9',
            },
          },
        });
        await mgr.refreshCache();
      }

      await mgr.uninstallExtension('foo', false, wsMain);
      expect(declaration(wsMain)).toBeUndefined();
      expect(mgr.getLoadedExtensions()).toEqual([]);
    },
  );

  it('clears skill-level workspace overrides when a declaration is uninstalled so a reinstall cannot inherit a stale disable', async () => {
    const { sourcesDir, wsMain, store, makeManager } = await setupHarness();
    const mgr = await makeManager(wsMain);
    const src = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const installed = await install(mgr, wsMain, src);

    // Serve skill-state PUT writes a workspace-scoped skill disable without a
    // workspace activation override on the same policy.
    const generation =
      (await mgr.getExtensionStoreSnapshot()).extensions[installed.id]
        ?.artifactGeneration ?? 0;
    await store.setSkillWorkspaceOverrides(
      { id: installed.id, name: 'foo' },
      wsMain,
      { review: false },
      generation,
    );
    expect(
      store.getSkillWorkspaceOverride(
        await mgr.getExtensionStoreSnapshot(),
        installed.id,
        wsMain,
        'review',
      ),
    ).toBe(false);

    await mgr.uninstallExtension('foo', false, wsMain);

    const after = await mgr.getExtensionStoreSnapshot();
    expect(after.extensions[installed.id]).toBeDefined();
    expect(
      store.getSkillWorkspaceOverride(after, installed.id, wsMain, 'review'),
    ).toBeNull();
  });

  it('rejects an escaping manifest before committing the artifact', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const source = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const mgr = await makeManager(wsMain);
    const manifestPath = getWorkspaceExtensionsManifestPath(wsMain);
    const outside = path.join(path.dirname(wsMain), 'outside-decl.json');
    await fs.writeFile(outside, JSON.stringify({ version: 1, extensions: {} }));
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    fsSync.symlinkSync(outside, manifestPath);

    await expect(install(mgr, wsMain, source)).rejects.toThrow(
      /Cannot update.*symlink/i,
    );
    expect((await mgr.getExtensionStoreSnapshot()).extensions).toEqual({});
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

  it('does not re-prompt a declared default on reinstall but still prompts for an unsupplied setting', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV1 = path.join(sourcesDir, 'prompt-ext-v1');
    const srcV2 = path.join(sourcesDir, 'prompt-ext-v2');
    for (const [dir, version] of [
      [srcV1, '1.0.0'],
      [srcV2, '2.0.0'],
    ] as const) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'qwen-extension.json'),
        JSON.stringify({
          name: 'prompt-ext',
          version,
          settings: [
            {
              name: 'Base URL',
              description: 'API base',
              envVar: 'API_BASE_URL',
              sensitive: false,
            },
            {
              name: 'Mode',
              description: 'Runtime mode',
              envVar: 'MODE',
              sensitive: false,
            },
          ],
        }),
      );
    }

    const mgr = await makeManager(wsMain);
    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: {
        'prompt-ext': {
          source: { type: 'local', source: srcV1 },
          versionKey: 'local:placeholder-v1',
          enabled: true,
          settings: { API_BASE_URL: 'https://declared.example.com' },
        },
      },
    });

    const requestSetting = vi.fn().mockResolvedValue('prompted-override');
    const v2 = await mgr.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      requestSetting,
      wsMain,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
        declarationOwned: true,
      },
    );

    expect(requestSetting).toHaveBeenCalledTimes(1);
    expect(requestSetting).toHaveBeenCalledWith(
      expect.objectContaining({ envVar: 'MODE' }),
    );
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['prompt-ext']
        ?.settings,
    ).toEqual({ API_BASE_URL: 'https://declared.example.com' });
    const workspaceOnly = await getScopedEnvContents(
      v2.config,
      v2.id,
      ExtensionSettingScope.WORKSPACE,
      mgr.getExtensionSettingsPathOptions(v2),
    );
    expect(workspaceOnly['API_BASE_URL']).toBeUndefined();
    expect(workspaceOnly['MODE']).toBe('prompted-override');
  });
});
