/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExtensionStore } from './extension-store.js';
import {
  ExtensionSettingScope,
  getEnvContents,
  updateSetting,
} from './extensionSettings.js';
import {
  ExtensionManager,
  SettingScope,
  resolveDeclaredExtensionId,
} from './extensionManager.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  buildWorkspaceExtensionDeclaration,
  getWorkspaceExtensionsManifestPath,
  readWorkspaceExtensionsManifest,
  resolveDeclaredInstallMetadata,
  resolveWorkspaceManifestActivation,
  syncDeclaredWorkspaceExtensions,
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
});

describe('ExtensionManager workspace manifest selection precedence', () => {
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
    const makeManager = async (workspaceDir: string, trusted = true) => {
      const store = new ExtensionStore({
        extensionsDir,
        storeDir,
        versionsDir,
      });
      const manager = new ExtensionManager({
        workspaceDir,
        isWorkspaceTrusted: trusted,
        extensionStore: store,
        requestConsent: async () => {},
      });
      await manager.refreshCache();
      return manager;
    };
    return { sourcesDir, versionsDir, wsMain, wsWorktree, makeManager };
  }

  it('inherits a declared versioned slot in a new Git worktree without global registration and overrides global primary', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrMain = await makeManager(wsMain);
    // Global primary v1
    await mgrMain.installExtension(
      { type: 'local', source: srcV1 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'user' },
    );
    // Versioned v2 installed once into shared host store from wsMain
    const v2 = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );
    expect(v2.installMetadata?.versionKey).toBeDefined();

    // wsWorktree has NO entry in global state.json — only .qwen/extensions.json
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: './ignored-by-content-id' },
          versionKey: v2.installMetadata!.versionKey!,
          enabled: true,
        },
      },
    });

    const mgrWorktree = await makeManager(wsWorktree, true);
    const loaded = mgrWorktree.getLoadedExtensions();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe(v2.id);
    expect(loaded[0]!.version).toBe('2.0.0');
    expect(loaded[0]!.isActive).toBe(true);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([]);

    // Catalog snapshot (stateless) must observe the same declared selection.
    const catalog = await mgrWorktree.refreshCatalogSnapshot();
    expect(catalog.extensions).toHaveLength(1);
    expect(catalog.extensions[0]!.id).toBe(v2.id);
  });

  it('does not fall back to global primary when a declared extension is disabled or missing locally', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrMain = await makeManager(wsMain);
    await mgrMain.installExtension(
      { type: 'local', source: srcV1 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'user' },
    );
    const v2 = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );

    // 1. Disabled in .qwen/extensions.json -> v2 stays inactive, no fallback to v1.
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: srcV2 },
          versionKey: v2.installMetadata!.versionKey!,
          enabled: false,
        },
      },
    });
    const mgrWorktree = await makeManager(wsWorktree, true);
    expect(mgrWorktree.getLoadedExtensions()).toHaveLength(1);
    expect(mgrWorktree.getLoadedExtensions()[0]!.id).toBe(v2.id);
    expect(mgrWorktree.getLoadedExtensions()[0]!.isActive).toBe(false);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([]);

    // 2. Missing artifact (uninstalled versionKey) -> no fallback to v1, surfaces missing diagnostic.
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

    const mgrMain = await makeManager(wsMain, true);
    const v1 = await mgrMain.installExtension(
      { type: 'local', source: srcV1 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'user' },
    );
    const v2 = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );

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

  it('declares a version slot active by default even when its store default is disabled', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrMain = await makeManager(wsMain);
    const v2 = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );
    await mgrMain.setExtensionDefaultActivation(v2.id, 'disabled');

    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: './ignored-by-content-id' },
          versionKey: v2.installMetadata!.versionKey!,
        },
      },
    });

    const mgrWorktree = await makeManager(wsWorktree, true);
    const loaded = mgrWorktree.getLoadedExtensions();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe(v2.id);
    expect(loaded[0]!.isActive).toBe(true);
  });

  it('fails closed on an invalid manifest instead of falling back to the global primary', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');

    const mgrMain = await makeManager(wsMain);
    await mgrMain.installExtension(
      { type: 'local', source: srcV1 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'user' },
    );

    await fs.mkdir(path.join(wsWorktree, '.qwen'), { recursive: true });
    await fs.writeFile(
      getWorkspaceExtensionsManifestPath(wsWorktree),
      JSON.stringify({ version: 2, extensions: {} }),
    );

    const mgrWorktree = await makeManager(wsWorktree, true);
    expect(mgrWorktree.getLoadedExtensions()).toEqual([]);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([
      expect.objectContaining({ kind: 'invalid_manifest' }),
    ]);

    const catalog = await mgrWorktree.refreshCatalogSnapshot();
    expect(catalog.extensions).toEqual([]);
  });

  it.each(['name', 'slot'])('manages declarations by %s', async (method) => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgr = await makeManager(wsMain, true);
    const installed = await mgr.installExtension(
      { type: 'local', source: srcV2 },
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

    // Artifact committed into shared store with empty global workspaceOverrides.
    const snapshot = await mgr.getExtensionStoreSnapshot();
    expect(snapshot.extensions[installed.id]?.versionSlot).toBeDefined();
    expect(snapshot.extensions[installed.id]?.workspaceOverrides).toEqual({});
    expect(snapshot.extensions[installed.id]?.declarationOwned).toBe(true);

    // Declaration landed in .qwen/extensions.json.
    const manifest = readWorkspaceExtensionsManifest(wsMain).manifest;
    expect(manifest?.extensions['foo']?.versionKey).toBe(
      installed.installMetadata?.versionKey,
    );
    expect(manifest?.extensions['foo']?.enabled).toBe(true);

    // Prune protects slots referenced by current workspace's .qwen/extensions.json.
    const pruneProtected = await mgr.pruneUnusedVersions({ dryRun: true });
    expect(pruneProtected.pruned).toEqual([]);

    // Disable & re-enable update .qwen/extensions.json directly.
    await mgr.disableExtension('foo', SettingScope.Workspace, wsMain);
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
        ?.enabled,
    ).toBe(false);
    expect(mgr.getLoadedExtensions()[0]!.isActive).toBe(false);

    await mgr.enableExtension('foo', SettingScope.Workspace, wsMain);
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
        ?.enabled,
    ).toBe(true);
    expect(mgr.getLoadedExtensions()[0]!.isActive).toBe(true);

    // Uninstall removes only the workspace declaration, retaining the shared artifact.
    if (method === 'slot') {
      await mgr.uninstallExtensionById(installed.id, false, wsMain);
    } else {
      await mgr.uninstallExtension('foo', false, wsMain);
    }
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo'],
    ).toBeUndefined();
    expect(
      (await mgr.getExtensionStoreSnapshot()).extensions[installed.id],
    ).toBeDefined();

    // Reference-based prune never reclaims a declaration-owned slot, even after
    // the current workspace's declaration is removed: without a global registry,
    // prune cannot know whether another workspace still references it.
    const pruneAfterUninstall = await mgr.pruneUnusedVersions();
    expect(pruneAfterUninstall.pruned).toEqual([]);
    expect(
      (await mgr.getExtensionStoreSnapshot()).extensions[installed.id],
    ).toBeDefined();
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'preserves an existing declaration when a replacement declaration write fails',
    async () => {
      const { sourcesDir, wsMain, makeManager } = await setupHarness();
      const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
      const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');
      const mgr = await makeManager(wsMain, true);
      const v1 = await mgr.installExtension(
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
      const v1Key = v1.installMetadata!.versionKey!;

      const qwenDir = path.join(wsMain, '.qwen');
      await fs.chmod(qwenDir, 0o555);
      try {
        await expect(
          mgr.installExtension(
            { type: 'local', source: srcV2 },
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
        ).rejects.toThrow(/EACCES|permission denied/i);

        // The previous working selection survives the failed write instead of
        // being replaced by the uncommitted v2 declaration.
        expect(
          readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
            ?.versionKey,
        ).toBe(v1Key);
        expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);
      } finally {
        await fs.chmod(qwenDir, 0o755);
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'reclaims the committed slot instead of leaving a declaration-owned orphan when a replacement declaration write fails',
    async () => {
      const { sourcesDir, wsMain, makeManager } = await setupHarness();
      const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
      const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');
      const mgr = await makeManager(wsMain, true);
      const v1 = await mgr.installExtension(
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

      const qwenDir = path.join(wsMain, '.qwen');
      await fs.chmod(qwenDir, 0o555);
      try {
        await expect(
          mgr.installExtension(
            { type: 'local', source: srcV2 },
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
        ).rejects.toThrow(/EACCES|permission denied/i);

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

  it('preserves an existing declaration when a replacement artifact commit fails', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');
    const mgr = await makeManager(wsMain, true);
    const v1 = await mgr.installExtension(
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
    const v1Key = v1.installMetadata!.versionKey!;

    const commitSpy = vi
      .spyOn(ExtensionStore.prototype, 'commitArtifact')
      .mockRejectedValueOnce(new Error('simulated artifact commit failure'));
    try {
      await expect(
        mgr.installExtension(
          { type: 'local', source: srcV2 },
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
      ).rejects.toThrow(/simulated artifact commit failure/);

      // The failed commit must not have replaced the working v1 selection.
      expect(
        readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
          ?.versionKey,
      ).toBe(v1Key);
      expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);
    } finally {
      commitSpy.mockRestore();
    }
  });

  it('preserves an existing declaration when a prepared replacement commit fails', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');
    const mgr = await makeManager(wsMain, true);
    const v1 = await mgr.installExtension(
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
      expect(
        readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
          ?.versionKey,
      ).toBe(v1Key);
      expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);
    } finally {
      commitSpy.mockRestore();
    }
  });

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

    const mgr = await makeManager(wsMain, true);
    expect(mgr.getLoadedExtensions()).toEqual([]);
    expect(mgr.getWorkspaceExtensionDiagnostics()).toEqual([
      expect.objectContaining({ kind: 'missing', name: 'foo' }),
    ]);

    // Toggling a missing declaration updates .qwen/extensions.json directly
    // instead of requiring a resolved installed artifact.
    await mgr.disableExtension('foo', SettingScope.Workspace, wsMain);
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
        ?.enabled,
    ).toBe(false);

    await mgr.enableExtension('foo', SettingScope.Workspace, wsMain);
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
        ?.enabled,
    ).toBe(true);
  });

  it('does not reclaim a declaration-owned slot when pruning from a different workspace', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrMain = await makeManager(wsMain, true);
    const installed = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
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
    expect(
      (await mgrMain.getExtensionStoreSnapshot()).extensions[installed.id]
        ?.declarationOwned,
    ).toBe(true);

    // A different workspace with no declaration must not reclaim the slot: its
    // ownership lives in wsMain's `.qwen/extensions.json`, which prune cannot see.
    const mgrOther = await makeManager(wsWorktree, true);
    const pruned = await mgrOther.pruneUnusedVersions();
    expect(pruned.pruned).toEqual([]);
    expect(
      (await mgrOther.getExtensionStoreSnapshot()).extensions[installed.id],
    ).toBeDefined();
  });

  it('rejects declaration-owned installation writes in untrusted workspaces', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrUntrusted = await makeManager(wsMain, false);
    await expect(
      mgrUntrusted.installExtension(
        { type: 'local', source: srcV2 },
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
    ).rejects.toThrow(/untrusted/i);
    expect(readWorkspaceExtensionsManifest(wsMain).manifest).toBeNull();
  });

  it('syncs a linked declaration from a different checkout without selecting the original checkout link', async () => {
    const { wsMain, wsWorktree, makeManager } = await setupHarness();
    const srcMain = await createLocalSource(wsMain, 'linky', '1.2.3');
    const srcWorktree = await createLocalSource(wsWorktree, 'linky', '1.2.3');
    const mgrMain = await makeManager(wsMain);
    const installed = await mgrMain.installExtension(
      { type: 'link', source: srcMain },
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

  it('syncWorkspaceExtensions installs missing declarations with integrity verification and rejects untrusted workspaces', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    // Compute exact versionKey by installing once in wsMain (non-declaration
    // owned so explicit prune can reclaim it), then pruning so the shared store
    // no longer has the artifact before wsWorktree runs sync.
    const mgrMain = await makeManager(wsMain, true);
    const installed = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsMain,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
      },
    );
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
    const mgrWorktree = await makeManager(wsWorktree, true);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toHaveLength(1);
    const synced = await mgrWorktree.syncWorkspaceExtensions();
    expect(synced.installed.map((ext) => ext.id)).toEqual([installed.id]);
    expect(mgrWorktree.getWorkspaceExtensionDiagnostics()).toEqual([]);
    expect(mgrWorktree.getLoadedExtensions()[0]!.id).toBe(installed.id);

    // Tampering with source content causes integrity mismatch on sync: the
    // declaration pins the untampered content key, so the tampered artifact's
    // digest no longer matches.
    const srcTamper = await createLocalSource(sourcesDir, 'bar', '1.0.0');
    const tamperInstall = await mgrMain.installExtension(
      { type: 'local', source: srcTamper },
      undefined,
      undefined,
      wsMain,
      undefined,
      {
        scope: 'workspace',
        workspacePath: wsMain,
        versioned: true,
      },
    );
    const untamperedVersionKey = tamperInstall.installMetadata!.versionKey!;
    await mgrMain.uninstallExtension('bar', false, wsMain);
    await mgrMain.pruneUnusedVersions();
    await fs.writeFile(path.join(srcTamper, 'tampered.txt'), 'changed');
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        bar: {
          source: { type: 'local', source: srcTamper },
          versionKey: untamperedVersionKey,
          enabled: true,
        },
      },
    });
    await expect(mgrWorktree.syncWorkspaceExtensions()).rejects.toThrow(
      /Integrity mismatch/,
    );
  });

  it('fails closed on a malformed manifest instead of reporting nothing declared', async () => {
    await expect(
      syncDeclaredWorkspaceExtensions({
        manifest: null,
        manifestError: 'Cannot parse .qwen/extensions.json',
        diagnostics: [],
        workspaceDir: '/tmp/ws',
        loadedExtensions: [],
        resolveId: () => 'id',
        markDeclarationOwned: async () => {},
        install: async () => ({ id: 'id', name: 'foo' }),
      }),
    ).rejects.toThrow(/Cannot parse/);
  });

  it('rolls back a mismatched install and keeps syncing later declarations', async () => {
    const installNames: string[] = [];
    const rollbackNames: string[] = [];
    const ownedNames: string[] = [];
    const installResults = [
      { id: 'mismatched-foo', name: 'foo' },
      { id: 'expected-baz', name: 'baz' },
    ];
    await expect(
      syncDeclaredWorkspaceExtensions({
        manifest: {
          version: 1,
          extensions: {
            foo: {
              source: { type: 'npm' as const, source: '@acme/foo' },
              versionKey: 'npm:foo@1.0.0',
              enabled: true,
            },
            baz: {
              source: { type: 'npm' as const, source: '@acme/baz' },
              versionKey: 'npm:baz@1.0.0',
              enabled: true,
            },
          },
        },
        manifestError: undefined,
        diagnostics: [
          {
            kind: 'missing',
            name: 'foo',
            expectedExtensionId: 'expected-foo',
            message: 'missing',
          },
          {
            kind: 'missing',
            name: 'baz',
            expectedExtensionId: 'expected-baz',
            message: 'missing',
          },
        ],
        workspaceDir: '/tmp/ws',
        loadedExtensions: [],
        resolveId: (name) => `expected-${name}`,
        markDeclarationOwned: async ({ name }) => {
          ownedNames.push(name);
        },
        install: async () => {
          const result = installResults.shift()!;
          installNames.push(result.name);
          return result;
        },
        rollback: async (extension) => {
          rollbackNames.push(extension.name);
        },
      }),
    ).rejects.toThrow(/Integrity mismatch for "foo"/);

    expect(installNames).toEqual(['foo', 'baz']);
    expect(rollbackNames).toEqual(['foo']);
    expect(ownedNames).toEqual(['baz']);
  });

  it('reports disabled-only declarations as a no-op sync instead of empty', async () => {
    const { wsWorktree, makeManager } = await setupHarness();
    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'npm' as const, source: '@acme/foo' },
          versionKey: 'npm:default:foo@1.0.0',
          enabled: false,
        },
      },
    });
    const mgrWorktree = await makeManager(wsWorktree, true);
    const synced = await mgrWorktree.syncWorkspaceExtensions();
    expect(synced.installed).toEqual([]);
    expect(synced.alreadyPresent).toEqual([]);
    expect(synced.disabledCount).toBe(1);
  });

  it('marks an already-cached artifact declaration-owned when sync adopts it', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgrMain = await makeManager(wsMain, true);
    const installed = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );
    expect(
      (await mgrMain.getExtensionStoreSnapshot()).extensions[installed.id]
        ?.declarationOwned,
    ).toBeUndefined();

    // A second workspace declares the already-cached version; sync must adopt
    // it and mark the slot declaration-owned so prune cannot reclaim it.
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
    const mgrWorktree = await makeManager(wsWorktree, true);
    const synced = await mgrWorktree.syncWorkspaceExtensions();
    expect(synced.installed).toEqual([]);
    expect(synced.alreadyPresent).toEqual(['foo']);
    expect(
      (await mgrWorktree.getExtensionStoreSnapshot()).extensions[installed.id]
        ?.declarationOwned,
    ).toBe(true);
  });

  it('marks an adopted cached slot declaration-owned on refresh, before any sync', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    // Install a versioned slot host-locally (not declaration-owned), then
    // uninstall it to detach the workspace reference while keeping the artifact.
    const mgrMain = await makeManager(wsMain, true);
    const installed = await mgrMain.installExtension(
      { type: 'local', source: srcV2 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );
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
    const mgrWorktree = await makeManager(wsWorktree, true);
    expect(
      (await mgrWorktree.getExtensionStoreSnapshot()).extensions[installed.id]
        ?.declarationOwned,
    ).toBe(true);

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

    const mgr = await makeManager(wsMain, true);
    const installed = await mgr.installExtension(
      { type: 'local', source: src },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'user' },
    );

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

    const env = await getEnvContents(ext.config, ext.id, pathOpts);
    // Project default beats user setting.
    expect(env['API_BASE_URL']).toBe('https://project.example.com');
    // Host-local workspace override beats project default.
    expect(env['MODE']).toBe('host-workspace-override');
    // Sensitive key declared in .qwen/extensions.json is never applied.
    expect(env['API_TOKEN']).not.toBe('leaked-in-repo');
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

  it('reports and mutates manifest-backed workspace activation consistently across catalog and store reads', async () => {
    const { sourcesDir, wsMain, wsWorktree, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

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
    const mgrB = await makeManager(wsWorktree, true);
    const v2 = await mgrB.installExtension(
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

    const catalogB = await mgrB.refreshCatalogSnapshot();
    expect(catalogB.extensions.map((ext) => ext.id)).toEqual([v2.id]);
    const actBefore = mgrB.getExtensionActivationForIdentityFromSnapshot(
      { id: v2.id, name: 'foo' },
      catalogB.snapshot,
      wsWorktree,
    );
    expect(actBefore.default).toBe('disabled');
    expect(actBefore.workspace).toBe('enabled');
    expect(actBefore.effective).toBe('enabled');
    expect(actBefore.source).toBe('workspace_override');

    await mgrB.setExtensionWorkspaceActivation(v2.id, wsWorktree, 'disabled');
    expect(
      readWorkspaceExtensionsManifest(wsWorktree).manifest?.extensions['foo']
        ?.enabled,
    ).toBe(false);
    const catalogBAfter = await mgrB.refreshCatalogSnapshot();
    const actAfter = mgrB.getExtensionActivationForIdentityFromSnapshot(
      { id: v2.id, name: 'foo' },
      catalogBAfter.snapshot,
      wsWorktree,
    );
    expect(actAfter.effective).toBe('disabled');

    // Workspace A remains untouched on v1.
    await mgrA.refreshCache();
    expect(mgrA.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);
    expect(mgrA.getLoadedExtensions()[0]!.isActive).toBe(true);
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
    // Pre-cache v2 in the shared store via wsThird before A begins its turn.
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
        declarationOwned: true,
      },
    );

    const mgrALive = await makeManager(wsMain, true);
    const snapshotA = await mgrALive.getExtensionStoreSnapshot();
    const releaseA = await mgrALive.acquireTurnExtensionLease(
      snapshotA.generation,
    );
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
      expect(mgrB.getLoadedExtensions().map((ext) => ext.id)).toEqual([
        installedV3.id,
      ]);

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

      // Workspace A still runs v1 untouched during its turn.
      expect(mgrALive.getLoadedExtensions().map((ext) => ext.id)).toEqual([
        v1.id,
      ]);
      expect(mgrALive.getLoadedExtensions()[0]!.isActive).toBe(true);
    } finally {
      await releaseA();
    }

    // 4. Pruning from an unrelated empty workspace must not delete declaration-owned slots.
    const wsEmpty = path.join(root, 'ws-empty');
    await fs.mkdir(wsEmpty, { recursive: true });
    const mgrEmpty = await makeManager(wsEmpty, true);
    const pruneResult = await mgrEmpty.pruneUnusedVersions();
    expect(pruneResult.pruned).toEqual([]);
  });

  it('rejects a host-local workspace install for an already-declared name instead of silently leaving the old version selected', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgr = await makeManager(wsMain, true);
    const v1 = await mgr.installExtension(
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
    expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);

    await expect(
      mgr.installExtension(
        { type: 'local', source: srcV2 },
        undefined,
        undefined,
        wsMain,
        undefined,
        {
          scope: 'workspace',
          workspacePath: wsMain,
          versioned: true,
          declarationOwned: false,
        },
      ),
    ).rejects.toThrow(/already declared/i);

    // The declaration still selects v1 and v2 was never installed.
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo']
        ?.versionKey,
    ).toBe(v1.installMetadata!.versionKey);
    expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);
  });

  it('clears a stale host-local workspace binding when a declaration is uninstalled so it cannot resurrect', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV0 = await createLocalSource(sourcesDir, 'foo', '0.0.0');
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');

    const mgr = await makeManager(wsMain, true);
    // Pre-declaration host-local workspace binding (the legacy model).
    await mgr.installExtension(
      { type: 'local', source: srcV0 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );
    // Transition to declarations.
    const v1 = await mgr.installExtension(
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
    expect(mgr.getLoadedExtensions().map((ext) => ext.id)).toEqual([v1.id]);

    // Uninstall the declaration; the old v0 host-local binding must not resurrect.
    await mgr.uninstallExtension('foo', false, wsMain);
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo'],
    ).toBeUndefined();
    expect(mgr.getLoadedExtensions()).toEqual([]);
  });

  it('clears a host-local sibling binding when a declaration whose artifact is missing is uninstalled', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV0 = await createLocalSource(sourcesDir, 'foo', '0.0.0');

    const mgr = await makeManager(wsMain, true);
    // Legacy host-local workspace binding for v0.
    await mgr.installExtension(
      { type: 'local', source: srcV0 },
      undefined,
      undefined,
      wsMain,
      undefined,
      { scope: 'workspace', workspacePath: wsMain, versioned: true },
    );
    expect(mgr.getLoadedExtensions().map((ext) => ext.name)).toEqual(['foo']);

    // A declaration for a version that is not installed shadows v0.
    await writeWorkspaceExtensionsManifest(wsMain, {
      version: 1,
      extensions: {
        foo: {
          source: {
            type: 'npm' as const,
            source: '@acme/foo',
            releaseTag: '9.9.9',
          },
          versionKey: 'npm:default:foo@9.9.9',
          enabled: true,
        },
      },
    });
    await mgr.refreshCache();
    expect(mgr.getLoadedExtensions()).toEqual([]);

    // Uninstalling the missing declaration must not resurrect v0's binding.
    await mgr.uninstallExtension('foo', false, wsMain);
    expect(
      readWorkspaceExtensionsManifest(wsMain).manifest?.extensions['foo'],
    ).toBeUndefined();
    expect(mgr.getLoadedExtensions()).toEqual([]);
  });

  it('clears skill-level workspace overrides when a declaration is uninstalled so a reinstall cannot inherit a stale disable', async () => {
    const root = await makeTempDir('qwen-ws-decl-skill-');
    const qwenHome = path.join(root, '.qwen');
    const extensionsDir = path.join(qwenHome, 'extensions');
    const versionsDir = path.join(qwenHome, 'extension-versions');
    const storeDir = path.join(qwenHome, 'extension-store');
    const sourcesDir = path.join(root, 'sources');
    const wsMain = path.join(root, 'ws-main');
    await Promise.all(
      [extensionsDir, versionsDir, storeDir, sourcesDir, wsMain].map((dir) =>
        fs.mkdir(dir, { recursive: true }),
      ),
    );

    const store = new ExtensionStore({ extensionsDir, storeDir, versionsDir });
    const mgr = new ExtensionManager({
      workspaceDir: wsMain,
      isWorkspaceTrusted: true,
      extensionStore: store,
      requestConsent: async () => {},
    });
    await mgr.refreshCache();

    const src = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const installed = await mgr.installExtension(
      { type: 'local', source: src },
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

  it('fails closed when a declaration write fails, surfacing the error instead of silently succeeding', async () => {
    const { sourcesDir, wsMain, makeManager } = await setupHarness();
    const srcV1 = await createLocalSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalSource(sourcesDir, 'foo', '2.0.0');

    const mgr = await makeManager(wsMain, true);
    await mgr.installExtension(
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
    const before = Object.keys(
      (await mgr.getExtensionStoreSnapshot()).extensions,
    );

    // A symlink escaping the workspace makes the next declaration write fail
    // closed; the install must surface that instead of reporting success.
    const manifestPath = getWorkspaceExtensionsManifestPath(wsMain);
    const outside = path.join(path.dirname(wsMain), 'outside-decl.json');
    await fs.writeFile(outside, JSON.stringify({ version: 1, extensions: {} }));
    await fs.rm(manifestPath);
    fsSync.symlinkSync(outside, manifestPath);

    await expect(
      mgr.installExtension(
        { type: 'local', source: srcV2 },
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
    ).rejects.toThrow(/Cannot update|symlink/i);
    expect(
      Object.keys((await mgr.getExtensionStoreSnapshot()).extensions),
    ).toEqual(before);
  });
});
