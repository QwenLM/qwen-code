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
  ExtensionManager,
  resolveDeclaredExtensionId,
} from './extensionManager.js';
import {
  getWorkspaceExtensionsManifestPath,
  readWorkspaceExtensionsManifest,
  resolveDeclaredInstallMetadata,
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

  it('preserves the declared versionKey when resolving a relative link source across worktrees', () => {
    const declaration = {
      source: { type: 'link' as const, source: './tools/my-ext' },
      versionKey: 'link:portable-identity',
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
    expect(main.versionKey).toBe('link:portable-identity');
    expect(worktree.versionKey).toBe('link:portable-identity');
    expect(main.source).not.toBe(worktree.source);
    expect(path.isAbsolute(main.source)).toBe(true);
    expect(path.isAbsolute(worktree.source)).toBe(true);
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
    // Two distinct declared versions must never collapse onto one id: a global
    // install of a different version must not be selected for this declaration.
    expect(v999).not.toBe(v998);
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
    return { sourcesDir, wsMain, wsWorktree, makeManager };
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
    // Version slots default to a disabled store policy; a host-local default
    // disable makes that explicit before any manifest exists.
    await mgrMain.setExtensionDefaultActivation(v2.id, 'disabled');

    await writeWorkspaceExtensionsManifest(wsWorktree, {
      version: 1,
      extensions: {
        foo: {
          source: { type: 'local', source: './ignored-by-content-id' },
          versionKey: v2.installMetadata!.versionKey!,
          // `enabled` omitted → defaults to active: the manifest is the
          // per-workspace authority and overrides the store's disabled default.
        },
      },
    });

    const mgrWorktree = await makeManager(wsWorktree, true);
    const loaded = mgrWorktree.getLoadedExtensions();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe(v2.id);
    expect(loaded[0]!.isActive).toBe(true);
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
});
