/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionInstallMetadata } from '../config/config.js';
import {
  ExtensionManager,
  ExtensionUpdateState,
  SettingScope,
  type ExtensionUpdateStatus,
} from './extensionManager.js';
import { ExtensionStore } from './extension-store.js';
import {
  ExtensionSettingScope,
  type ExtensionSetting,
  getScopedEnvContents,
  updateSetting,
} from './extensionSettings.js';

// User-scope activation is recorded as a recursive rule rooted at the home
// directory, so a workspace that happens to live under $HOME inherits it. The
// fixtures below live in `os.tmpdir()`, which on GitHub's Linux runners is
// `/home/runner/work/_temp` — inside `$HOME` — so without this pin the
// user-scope cases would disable a workspace they never meant to touch. Pin
// `homedir()` to a sibling of the fixtures, outside their tree, and keep the
// real `tmpdir()`.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    homedir: () => path.join(actual.tmpdir(), 'qwen-mv-pinned-home'),
  };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createLocalExtensionSource(
  root: string,
  name: string,
  version: string,
  extra?: Record<string, unknown>,
): Promise<string> {
  const dir = path.join(root, `${name}-${version}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'qwen-extension.json'),
    JSON.stringify({ name, version, ...extra }, null, 2),
  );
  return dir;
}

beforeEach(() => {
  vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function installWorkspaceVersion(
  manager: ExtensionManager,
  workspacePath: string,
  source: ExtensionInstallMetadata,
  requestSetting?: (setting: ExtensionSetting) => Promise<string>,
) {
  return manager.installExtension(
    source,
    undefined,
    requestSetting,
    workspacePath,
    undefined,
    { scope: 'workspace', workspacePath, versioned: true },
  );
}

describe('single-store multi-version extensions', () => {
  async function setupHarness() {
    const root = await makeTempDir('qwen-mv-ext-');
    const qwenHome = path.join(root, '.qwen');
    vi.stubEnv('QWEN_HOME', qwenHome);
    const extensionsDir = path.join(qwenHome, 'extensions');
    const versionsDir = path.join(qwenHome, 'extension-versions');
    const storeDir = path.join(qwenHome, 'extension-store');
    const sourcesDir = path.join(root, 'sources');
    const wsA = path.join(root, 'ws-a');
    const wsB = path.join(root, 'ws-b');
    const wsC = path.join(root, 'ws-c');
    await Promise.all([
      fs.mkdir(extensionsDir, { recursive: true }),
      fs.mkdir(sourcesDir, { recursive: true }),
      fs.mkdir(wsA, { recursive: true }),
      fs.mkdir(wsB, { recursive: true }),
      fs.mkdir(wsC, { recursive: true }),
    ]);

    const store = new ExtensionStore({
      extensionsDir,
      versionsDir,
      storeDir,
    });
    const makeManager = async (workspaceDir: string) => {
      const manager = new ExtensionManager({
        workspaceDir,
        isWorkspaceTrusted: true,
        extensionStore: store,
        requestConsent: async () => undefined,
        requestSetting: async () => 'test-value',
      });
      await manager.refreshCache();
      return manager;
    };

    return {
      root,
      extensionsDir,
      versionsDir,
      storeDir,
      sourcesDir,
      wsA,
      wsB,
      wsC,
      store,
      makeManager,
    };
  }

  it('coexists global v1 with workspace v2, enforces per-workspace exclusivity and no-fallback', async () => {
    const { extensionsDir, versionsDir, sourcesDir, wsA, wsB, makeManager } =
      await setupHarness();

    const srcV1 = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');

    const mgrA = await makeManager(wsA);
    const v1 = await mgrA.installExtension(
      { type: 'local', source: srcV1 },
      async () => undefined,
      undefined,
      wsA,
      undefined,
      { scope: 'user' },
    );
    expect(v1.path).toBe(path.join(extensionsDir, 'foo'));
    expect(v1.versionSlot).toBeUndefined();

    const mgrB = await makeManager(wsB);
    const v2 = await installWorkspaceVersion(mgrB, wsB, {
      type: 'local',
      source: srcV2,
    });
    expect(v2.versionSlot).toBeDefined();
    expect(v2.path.startsWith(path.join(versionsDir, 'foo'))).toBe(true);
    expect(v2.id).not.toBe(v1.id);

    // Primary extensions root stays clean with only the global v1 folder.
    const topLevelDirs = (await fs.readdir(extensionsDir)).filter((entry) =>
      fsSync.statSync(path.join(extensionsDir, entry)).isDirectory(),
    );
    expect(topLevelDirs).toEqual(['foo']);

    // Workspace A runs v1; Workspace B runs strictly v2.
    await mgrA.refreshCache({ names: ['foo'] });
    expect(mgrA.getAllLoadedExtensions()).toHaveLength(2);
    expect(mgrA.getLoadedExtensions()).toHaveLength(1);
    expect(
      mgrA
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.version),
    ).toEqual(['1.0.0']);

    await mgrB.refreshCache({ names: ['foo'] });
    expect(mgrB.getLoadedExtensions()).toHaveLength(1);
    expect(
      mgrB
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.version),
    ).toEqual(['2.0.0']);
    expect(mgrB.getAllLoadedExtensions()).toHaveLength(2);
    const snapshot = await mgrB.getExtensionStoreSnapshot();
    expect(
      mgrB.getExtensionActivationForNameFromSnapshot('foo', snapshot, wsB)
        .effective,
    ).toBe('enabled');
    const details = await mgrA.refreshExtensionDetailsSnapshot('foo');
    expect(details.extension?.id).toBe(v1.id);

    // Disabling v2 in Workspace B must NOT fall back to global v1.
    await mgrB.disableExtension('foo', SettingScope.Workspace, wsB);
    await mgrB.refreshCache();
    expect(mgrB.getLoadedExtensions().filter((e) => e.isActive)).toHaveLength(
      0,
    );

    await mgrB.enableExtension('foo', SettingScope.Workspace, wsB);
    expect(mgrB.getLoadedExtensions()).toMatchObject([
      { version: '2.0.0', isActive: true },
    ]);
    await mgrB.uninstallExtension('foo', false);
    expect(fsSync.existsSync(v2.path)).toBe(true);
    expect(mgrB.getLoadedExtensions()).toMatchObject([
      { version: '1.0.0', isActive: true },
    ]);
  });

  it('updates the primary while the runtime continues to select a workspace version', async () => {
    const { sourcesDir, wsA, makeManager } = await setupHarness();
    const source = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const slotSource = await createLocalExtensionSource(
      sourcesDir,
      'foo',
      '2.0.0',
    );
    const manager = await makeManager(wsA);
    const primary = await manager.installExtension({ type: 'local', source });
    const slot = await installWorkspaceVersion(manager, wsA, {
      type: 'local',
      source: slotSource,
    });
    await fs.writeFile(
      path.join(source, 'qwen-extension.json'),
      JSON.stringify({ name: 'foo', version: '1.1.0' }),
    );
    expect(
      manager.getLoadedExtensions().map((extension) => extension.id),
    ).toEqual([slot.id]);
    const checkedSlot = vi.fn();
    await manager.checkForAllExtensionUpdates(
      checkedSlot,
      undefined,
      undefined,
      manager.getLoadedExtensions(),
    );
    expect(checkedSlot).toHaveBeenLastCalledWith(
      'foo',
      ExtensionUpdateState.NOT_UPDATABLE,
    );
    const candidates = manager.getExtensionsForUpdate();
    expect(candidates.map((extension) => extension.id)).toEqual([primary.id]);
    const states = new Map<string, ExtensionUpdateStatus>();
    await manager.checkForAllExtensionUpdates((name, status) =>
      states.set(name, { status, processed: true }),
    );
    expect(states.get('foo')?.status).toBe(
      ExtensionUpdateState.UPDATE_AVAILABLE,
    );
    const updates = await manager.updateAllUpdatableExtensions(
      states,
      () => {},
      false,
    );
    expect(updates).toMatchObject([{ name: 'foo', updatedVersion: '1.1.0' }]);
    expect(
      manager.getLoadedExtensions().map((extension) => extension.id),
    ).toEqual([slot.id]);
  });

  it('reuses identical versioned artifacts idempotently across workspaces without duplicating directories', async () => {
    const { versionsDir, sourcesDir, wsA, wsB, wsC, makeManager } =
      await setupHarness();

    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');
    await fs.writeFile(path.join(srcV2, '.env'), 'SOURCE_ONLY=local\n');

    const mgrA = await makeManager(wsA);
    const first = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: srcV2,
    });
    expect(fsSync.existsSync(path.join(first.path, '.env'))).toBe(false);

    // Re-installing the exact same version in wsA is idempotent.
    const repeat = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: srcV2,
    });
    expect(repeat.id).toBe(first.id);

    // Installing the exact same version in wsB reuses the exact same disk directory.
    const mgrB = await makeManager(wsB);
    const second = await installWorkspaceVersion(mgrB, wsB, {
      type: 'local',
      source: srcV2,
    });
    expect(second.id).toBe(first.id);
    expect(second.path).toBe(first.path);

    const copiedSrc = path.join(sourcesDir, 'foo-2.0.0-copy');
    await fs.cp(srcV2, copiedSrc, { recursive: true });
    const fooSlots = await fs.readdir(path.join(versionsDir, 'foo'));
    expect(fooSlots).toHaveLength(1);

    const mgrC = await makeManager(wsC);
    const third = await installWorkspaceVersion(mgrC, wsC, {
      type: 'local',
      source: copiedSrc,
    });
    expect(third.id).toBe(first.id);
    expect(third.path).toBe(first.path);
    expect(await fs.readdir(path.join(versionsDir, 'foo'))).toHaveLength(1);
    expect(mgrC.getLoadedExtensions().filter((e) => e.isActive)).toHaveLength(
      1,
    );
  });

  it('retains switched versions until explicit prune and preserves missing workspace references', async () => {
    const { versionsDir, sourcesDir, wsA, wsB, makeManager } =
      await setupHarness();

    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');
    const srcV3 = await createLocalExtensionSource(sourcesDir, 'foo', '3.0.0');

    const mgrA = await makeManager(wsA);
    const v2 = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: srcV2,
    });
    expect(fsSync.existsSync(v2.path)).toBe(true);
    await mgrA.disableExtension('foo', SettingScope.Workspace, wsA);
    expect((await mgrA.pruneUnusedVersions()).pruned).toEqual([]);
    expect(fsSync.existsSync(v2.path)).toBe(true);
    await mgrA.enableExtension('foo', SettingScope.Workspace, wsA);

    // Switching wsA to v3 leaves the unreferenced v2 artifact installed.
    const prepared = await mgrA.prepareExtensionInstall({
      installMetadata: { type: 'local', source: srcV3 },
      cwd: wsA,
      initialActivation: {
        scope: 'workspace',
        workspacePath: wsA,
        versioned: true,
      },
    });
    const onCommitted = vi.fn();
    const committed = await mgrA.commitPreparedExtension(prepared, onCommitted);
    const { generation } = await mgrA.getExtensionStoreSnapshot();
    expect(committed.generation).toBe(generation);
    expect(onCommitted).toHaveBeenCalledExactlyOnceWith(generation);
    const v3 = committed.extension!;
    expect(fsSync.existsSync(v3.path)).toBe(true);
    expect(fsSync.existsSync(v2.path)).toBe(true);

    const preview = await mgrA.pruneUnusedVersions({ dryRun: true });
    expect(preview.pruned.map((item) => item.id)).toEqual([v2.id]);
    expect(fsSync.existsSync(v2.path)).toBe(true);
    const reused = await fs.readdir(path.join(versionsDir, 'foo'));
    expect(reused).toHaveLength(2);
    const pruned = await mgrA.pruneUnusedVersions();
    expect(pruned.pruned.map((item) => item.id)).toEqual([v2.id]);
    expect(fsSync.existsSync(v2.path)).toBe(false);

    // Bind v3 to wsB too, then delete wsA and wsB on disk and prune.
    const mgrB = await makeManager(wsB);
    await installWorkspaceVersion(mgrB, wsB, { type: 'local', source: srcV3 });
    await fs.rm(wsA, { recursive: true, force: true });
    await fs.rm(wsB, { recursive: true, force: true });

    const beforePrune = await mgrB.getExtensionStoreSnapshot();
    const result = await mgrB.pruneUnusedVersions();
    expect(result.pruned).toEqual([]);
    expect(result.snapshot).toEqual(beforePrune);
    expect(fsSync.existsSync(v3.path)).toBe(true);

    // Explicit --missing-workspaces drops deleted-worktree bindings and prunes v3.
    const cleaned = await mgrB.pruneUnusedVersions({
      pruneMissingWorkspaces: true,
    });
    expect(cleaned.removedWorkspaceRefs).toBe(2);
    expect(cleaned.pruned.map((item) => item.id)).toEqual([v3.id]);
    expect(fsSync.existsSync(v3.path)).toBe(false);
  });

  it('supports concurrent workspace link branches and per-workspace .env isolation for shared versions', async () => {
    const { sourcesDir, wsA, wsB, makeManager } = await setupHarness();

    const branchA = await createLocalExtensionSource(
      sourcesDir,
      'linked-ext',
      '1.0.0',
      {
        settings: [
          { name: 'Endpoint', description: 'API endpoint', envVar: 'API_URL' },
        ],
      },
    );
    const branchB = await createLocalExtensionSource(
      sourcesDir,
      'linked-ext',
      '1.0.0-exp',
      {
        settings: [
          { name: 'Endpoint', description: 'API endpoint', envVar: 'API_URL' },
        ],
      },
    );

    const mgrA = await makeManager(wsA);
    const linkA = await installWorkspaceVersion(mgrA, wsA, {
      type: 'link',
      source: branchA,
    });

    const mgrB = await makeManager(wsB);
    const linkB = await installWorkspaceVersion(mgrB, wsB, {
      type: 'link',
      source: branchB,
    });

    expect(linkA.id).not.toBe(linkB.id);
    await mgrA.refreshCache();
    await mgrB.refreshCache();
    expect(mgrA.getLoadedExtensions().filter((e) => e.isActive)[0]?.path).toBe(
      branchA,
    );
    expect(mgrB.getLoadedExtensions().filter((e) => e.isActive)[0]?.path).toBe(
      branchB,
    );

    // Shared versioned artifact with isolated per-workspace .env files.
    const sharedSrc = await createLocalExtensionSource(
      sourcesDir,
      'shared-cfg',
      '1.0.0',
      {
        settings: [{ name: 'Mode', description: 'Mode', envVar: 'APP_MODE' }],
        mcpServers: {
          demo: {
            command: 'node',
            args: ['--mode=${APP_MODE}'],
            url: 'https://api.example.com/${APP_MODE}',
            env: { MODE: '${APP_MODE}' },
            trust: true,
          },
        },
      },
    );
    const sharedA = await installWorkspaceVersion(
      mgrA,
      wsA,
      { type: 'local', source: sharedSrc },
      async () => 'alpha',
    );
    await installWorkspaceVersion(
      mgrB,
      wsB,
      { type: 'local', source: sharedSrc },
      async () => 'beta',
    );

    const envA = await getScopedEnvContents(
      sharedA.config,
      sharedA.id,
      ExtensionSettingScope.WORKSPACE,
      {
        workspaceDir: wsA,
        extensionDir: sharedA.path,
        workspaceEnvFilePath: mgrA.getWorkspaceEnvFilePath(sharedA.id, wsA),
      },
    );
    const envB = await getScopedEnvContents(
      sharedA.config,
      sharedA.id,
      ExtensionSettingScope.WORKSPACE,
      {
        workspaceDir: wsB,
        extensionDir: sharedA.path,
        workspaceEnvFilePath: mgrB.getWorkspaceEnvFilePath(sharedA.id, wsB),
      },
    );
    expect(envA['APP_MODE']).toBe('alpha');
    expect(envB['APP_MODE']).toBe('beta');
    const freshA = await makeManager(wsA);
    const freshB = await makeManager(wsB);
    const activeA = freshA
      .getLoadedExtensions()
      .find((extension) => extension.id === sharedA.id)!;
    const activeB = freshB
      .getLoadedExtensions()
      .find((extension) => extension.id === sharedA.id)!;
    expect(freshA.getRuntimeMcpServers(activeA)?.['demo']).toMatchObject({
      args: ['--mode=alpha'],
      url: 'https://api.example.com/alpha',
      env: { APP_MODE: 'alpha', MODE: 'alpha' },
    });
    expect(
      freshA.getRuntimeMcpServers(activeA)?.['demo']?.trust,
    ).toBeUndefined();
    expect(freshB.getRuntimeMcpServers(activeB)?.['demo']).toMatchObject({
      args: ['--mode=beta'],
      url: 'https://api.example.com/beta',
      env: { APP_MODE: 'beta', MODE: 'beta' },
    });
    expect(
      freshB.getRuntimeMcpServers(activeB)?.['demo']?.trust,
    ).toBeUndefined();
    expect(activeA.config.mcpServers?.['demo']?.env?.['MODE']).not.toBe(
      'alpha',
    );
    expect(fsSync.existsSync(path.join(sharedA.path, '.env'))).toBe(false);
    await mgrA.uninstallExtensionById(sharedA.id, false);
    expect(
      fsSync.existsSync(mgrA.getWorkspaceEnvFilePath(sharedA.id, wsA)),
    ).toBe(false);
    expect(fsSync.existsSync(sharedA.path)).toBe(true);
    await mgrB.refreshCache();
    expect(mgrB.getLoadedExtensions()).toContainEqual(
      expect.objectContaining({ id: sharedA.id, isActive: true }),
    );
    expect(
      await fs.readFile(mgrB.getWorkspaceEnvFilePath(sharedA.id, wsB), 'utf8'),
    ).toContain('beta');
    await mgrB.uninstallExtensionById(sharedA.id, false);
    expect(fsSync.existsSync(sharedA.path)).toBe(true);
    expect(
      mgrB.getLoadedExtensions().filter((e) => e.isActive),
    ).not.toContainEqual(expect.objectContaining({ id: sharedA.id }));
    await mgrB.pruneUnusedVersions();
    expect(fsSync.existsSync(sharedA.path)).toBe(false);
  });

  it('declines the cache snapshot when a versioned workspace env file changes across the MCP load', async () => {
    const { sourcesDir, wsA, makeManager } = await setupHarness();
    const sharedSrc = await createLocalExtensionSource(
      sourcesDir,
      'env-race',
      '1.0.0',
      {
        settings: [{ name: 'Mode', description: 'Mode', envVar: 'APP_MODE' }],
        mcpServers: {
          demo: {
            command: 'node',
            args: ['server.js'],
          },
        },
      },
    );
    const mgr = await makeManager(wsA);
    await installWorkspaceVersion(
      mgr,
      wsA,
      { type: 'local', source: sharedSrc },
      async () => 'alpha',
    );
    await mgr.refreshCache();
    const extension = mgr
      .getLoadedExtensions()
      .find((candidate) => candidate.name === 'env-race');
    expect(extension).toBeDefined();
    expect(
      mgr.getRuntimeMcpServers(extension!)?.['demo']?.env?.['APP_MODE'],
    ).toBe('alpha');
    const envPath = mgr.getWorkspaceEnvFilePath(extension!.id, wsA);
    // Rewrite the env file after the runtime MCP servers were resolved, so the
    // export sees a different stamp than the pre-load baseline sampled.
    const original = await fs.readFile(envPath, 'utf8');
    await fs.writeFile(envPath, original.replace('alpha', 'beta-updated'));
    expect(mgr.exportCacheSnapshot()).toBeNull();
  });

  it('keeps pre-load baselines isolated when two installs share the same extension path', async () => {
    const { extensionsDir, wsA, makeManager } = await setupHarness();
    // Place 4 extensions ahead so the unversioned install runs in batch 2 of
    // loadExtensionDirs(batchSize=4), after the versioned link finishes.
    for (let i = 0; i < 4; i++) {
      await createLocalExtensionSource(extensionsDir, `000-pad-${i}`, '1.0.0');
    }
    const sharedDir = await createLocalExtensionSource(
      extensionsDir,
      'shared-link',
      '1.0.0',
      {
        settings: [{ name: 'Mode', description: 'Mode', envVar: 'APP_MODE' }],
        mcpServers: { demo: { command: 'node', args: ['server.js'] } },
      },
    );
    const mgr = await makeManager(wsA);
    await installWorkspaceVersion(
      mgr,
      wsA,
      { type: 'link', source: sharedDir },
      async () => 'alpha',
    );
    await mgr.refreshCache();
    const versioned = mgr.getLoadedExtensions().find((e) => e.versionSlot);
    expect(versioned?.path).toBe(sharedDir);
    expect(
      mgr.getRuntimeMcpServers(versioned!)?.['demo']?.env?.['APP_MODE'],
    ).toBe('alpha');
    const stable = mgr.exportCacheSnapshot();
    expect(stable?.extensions.filter((e) => e.path === sharedDir)).toHaveLength(
      2,
    );
    const envPath = mgr.getWorkspaceEnvFilePath(versioned!.id, wsA);
    const original = await fs.readFile(envPath, 'utf8');
    await fs.writeFile(envPath, original.replace('alpha', 'beta-updated'));
    expect(mgr.exportCacheSnapshot()).toBeNull();
  });

  it('clears workspace-scoped sensitive keychain settings on versioned uninstall without touching other workspaces', async () => {
    const { root, sourcesDir, wsA, wsB, makeManager } = await setupHarness();
    vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    try {
      const secretSrc = await createLocalExtensionSource(
        sourcesDir,
        'secret-ext',
        '1.0.0',
        {
          settings: [
            {
              name: 'API Token',
              description: 'Secret token',
              envVar: 'API_TOKEN',
              sensitive: true,
            },
          ],
        },
      );
      const mgrA = await makeManager(wsA);
      const mgrB = await makeManager(wsB);
      const installedA = await installWorkspaceVersion(
        mgrA,
        wsA,
        { type: 'local', source: secretSrc },
        async () => 'secret-a',
      );
      await installWorkspaceVersion(
        mgrB,
        wsB,
        { type: 'local', source: secretSrc },
        async () => 'secret-b',
      );

      const optsA = mgrA.getExtensionSettingsPathOptions(installedA, wsA);
      const optsB = mgrB.getExtensionSettingsPathOptions(installedA, wsB);
      expect(
        (
          await getScopedEnvContents(
            installedA.config,
            installedA.id,
            ExtensionSettingScope.WORKSPACE,
            optsA,
          )
        )['API_TOKEN'],
      ).toBe('secret-a');

      // Deleting wsA on disk and running prune --missing-workspaces clears wsA's
      // Keychain entry even while wsB still references the shared slot.
      await fs.rm(wsA, { recursive: true, force: true });
      const missingCleaned = await mgrB.pruneUnusedVersions({
        pruneMissingWorkspaces: true,
      });
      expect(missingCleaned.removedWorkspaceRefs).toBe(1);
      expect(missingCleaned.pruned).toEqual([]);
      expect(
        (
          await getScopedEnvContents(
            installedA.config,
            installedA.id,
            ExtensionSettingScope.WORKSPACE,
            optsA,
          )
        )['API_TOKEN'],
      ).toBeUndefined();
      expect(
        (
          await getScopedEnvContents(
            installedA.config,
            installedA.id,
            ExtensionSettingScope.WORKSPACE,
            optsB,
          )
        )['API_TOKEN'],
      ).toBe('secret-b');

      // Re-create wsA, re-install, and verify explicit uninstall clears only wsA.
      await fs.mkdir(wsA, { recursive: true });
      await installWorkspaceVersion(
        mgrA,
        wsA,
        { type: 'local', source: secretSrc },
        async () => 'secret-a-fresh',
      );
      await mgrA.uninstallExtensionById(installedA.id, false);
      expect(
        (
          await getScopedEnvContents(
            installedA.config,
            installedA.id,
            ExtensionSettingScope.WORKSPACE,
            optsA,
          )
        )['API_TOKEN'],
      ).toBeUndefined();
      expect(
        (
          await getScopedEnvContents(
            installedA.config,
            installedA.id,
            ExtensionSettingScope.WORKSPACE,
            optsB,
          )
        )['API_TOKEN'],
      ).toBe('secret-b');

      // USER-scope secrets stay isolated across distinct sources of the same name,
      // and switching + pruning reclaims detached workspace secrets while keeping USER secrets.
      await updateSetting(
        installedA.config,
        installedA.id,
        'API_TOKEN',
        async () => 'user-secret-v1',
        ExtensionSettingScope.USER,
        optsB,
      );
      const otherSrc = await createLocalExtensionSource(
        path.join(sourcesDir, 'other'),
        'secret-ext',
        '2.0.0',
        { settings: installedA.config.settings },
      );
      const installedV2 = await installWorkspaceVersion(
        mgrB,
        wsB,
        { type: 'local', source: otherSrc },
        async () => 'secret-v2',
      );
      const optsV2 = mgrB.getExtensionSettingsPathOptions(installedV2, wsB);
      expect(optsV2.userSettingsKey).not.toBe(optsB.userSettingsKey);
      expect(
        await getScopedEnvContents(
          installedV2.config,
          installedV2.id,
          ExtensionSettingScope.USER,
          optsV2,
        ),
      ).toEqual({});

      await mgrB.pruneUnusedVersions();
      expect(
        (
          await getScopedEnvContents(
            installedA.config,
            installedA.id,
            ExtensionSettingScope.WORKSPACE,
            optsB,
          )
        )['API_TOKEN'],
      ).toBeUndefined();
      expect(
        (
          await getScopedEnvContents(
            installedA.config,
            installedA.id,
            ExtensionSettingScope.USER,
            optsB,
          )
        )['API_TOKEN'],
      ).toBe('user-secret-v1');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses workspace-scoped writes through another workspace's version slot", async () => {
    const { sourcesDir, wsA, wsB, makeManager } = await setupHarness();
    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');
    await fs.mkdir(path.join(srcV2, 'skills', 'demo'), { recursive: true });
    await fs.writeFile(
      path.join(srcV2, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Test skill\n---\nBody',
    );

    const mgrB = await makeManager(wsB);
    const v2 = await installWorkspaceVersion(mgrB, wsB, {
      type: 'local',
      source: srcV2,
    });
    await mgrB.refreshCache();

    // Workspace A never selected this slot. Writing through it would record
    // A's skill/activation state inside B's slot, after which the slot can
    // never be pruned.
    const missing = `Extension with id ${v2.id} does not exist.`;
    await expect(
      mgrB.setExtensionSkillStates(v2.id, wsA, [
        { name: 'demo', state: 'disabled' },
      ]),
    ).rejects.toThrow(missing);
    await expect(
      mgrB.setExtensionWorkspaceActivation(v2.id, wsA, 'disabled'),
    ).rejects.toThrow(missing);
    await expect(
      mgrB.clearExtensionWorkspaceActivation(v2.id, wsA),
    ).rejects.toThrow(missing);
    await expect(
      mgrB.setExtensionActivationScope(v2.id, {
        scope: 'workspace',
        workspacePath: wsA,
      }),
    ).rejects.toThrow(missing);

    const mgrA = await makeManager(wsA);
    await expect(
      mgrA.setExtensionDefaultActivation(v2.id, 'disabled'),
    ).rejects.toThrow(missing);

    const afterRejects = await mgrB.getExtensionStoreSnapshot();
    const slot = afterRejects.extensions[v2.id]!;
    expect(slot.skillWorkspaceOverrides ?? {}).toEqual({});
    expect(Object.values(slot.workspaceOverrides)).not.toContain('disabled');
    expect(Object.keys(slot.workspaceOverrides)).toHaveLength(1);

    // The owning workspace keeps its mutation path.
    const committed = await mgrB.setExtensionSkillStates(v2.id, wsB, [
      { name: 'demo', state: 'disabled' },
    ]);
    expect(
      Object.values(committed.extensions[v2.id]?.skillWorkspaceOverrides ?? {}),
    ).toEqual([{ demo: false }]);
  });

  it('keeps relative marketplace plugin identity stable across sibling edits and hook-bearing copies', async () => {
    const { root, sourcesDir, versionsDir, wsA, wsB, makeManager } =
      await setupHarness();
    const wsC = path.join(root, 'ws-c');
    await fs.mkdir(wsC, { recursive: true });

    const writeMarketplace = async (dir: string, barText: string) => {
      await fs.mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
      await fs.mkdir(path.join(dir, 'plugins', 'foo', '.claude-plugin'), {
        recursive: true,
      });
      await fs.mkdir(path.join(dir, 'plugins', 'foo', 'hooks'), {
        recursive: true,
      });
      await fs.mkdir(path.join(dir, 'plugins', 'foo', 'scripts'), {
        recursive: true,
      });
      await fs.mkdir(path.join(dir, 'plugins', 'bar', '.claude-plugin'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(dir, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
          name: 'demo-mp',
          owner: { name: 'Owner', email: 'owner@example.com' },
          plugins: [
            {
              name: 'foo',
              version: '1.0.0',
              source: './plugins/foo',
              hooks: './hooks/hooks.json',
            },
            { name: 'bar', version: '1.0.0', source: './plugins/bar' },
          ],
        }),
      );
      await fs.writeFile(
        path.join(dir, 'plugins', 'foo', '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'foo', version: '1.0.0' }),
      );
      await fs.writeFile(
        path.join(dir, 'plugins', 'foo', 'hooks', 'hooks.json'),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: '${CLAUDE_PLUGIN_ROOT}/scripts/run.sh',
                  },
                ],
              },
            ],
          },
        }),
      );
      await fs.writeFile(
        path.join(dir, 'plugins', 'foo', 'scripts', 'run.sh'),
        'echo ok\n',
      );
      await fs.writeFile(
        path.join(dir, 'plugins', 'foo', 'README.md'),
        'foo v1\n',
      );
      await fs.writeFile(
        path.join(dir, 'plugins', 'bar', '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'bar', version: '1.0.0' }),
      );
      await fs.writeFile(
        path.join(dir, 'plugins', 'bar', 'README.md'),
        barText,
      );
    };

    const mpA = path.join(sourcesDir, 'mp-a');
    const mpB = path.join(sourcesDir, 'mp-b');
    await writeMarketplace(mpA, 'bar v1\n');
    await writeMarketplace(mpB, 'bar different\n');

    const mgrA = await makeManager(wsA);
    const first = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: mpA,
      pluginName: 'foo',
    });

    // Relative marketplace conversion must not leak a plugin<sha> dir into mpA.
    expect(
      (await fs.readdir(mpA)).filter((entry) => entry.startsWith('plugin')),
    ).toEqual(['plugins']);

    // Mutating sibling plugin `bar` in mpA must not change `foo`'s id or slot.
    await fs.writeFile(
      path.join(mpA, 'plugins', 'bar', 'README.md'),
      'bar edited\n',
    );
    const mgrB = await makeManager(wsB);
    const afterSiblingEdit = await installWorkspaceVersion(mgrB, wsB, {
      type: 'local',
      source: mpA,
      pluginName: 'foo',
    });
    expect(afterSiblingEdit.id).toBe(first.id);
    expect(afterSiblingEdit.versionSlot).toBe(first.versionSlot);

    // Same hook-bearing `foo` installed from another path must reuse the slot.
    const mgrC = await makeManager(wsC);
    const fromCopy = await installWorkspaceVersion(mgrC, wsC, {
      type: 'local',
      source: mpB,
      pluginName: 'foo',
    });
    expect(fromCopy.id).toBe(first.id);
    expect(fromCopy.versionSlot).toBe(first.versionSlot);
    expect(await fs.readdir(path.join(versionsDir, 'foo'))).toHaveLength(1);

    // Changing `foo`'s own files produces a distinct version slot.
    await fs.writeFile(
      path.join(mpB, 'plugins', 'foo', 'README.md'),
      'foo v2\n',
    );
    const changed = await installWorkspaceVersion(mgrC, wsC, {
      type: 'local',
      source: mpB,
      pluginName: 'foo',
    });
    expect(changed.id).not.toBe(first.id);
    expect(await fs.readdir(path.join(versionsDir, 'foo'))).toHaveLength(2);
  });

  it('suppresses global plain fallback on workspace unbind and reclaims disabled slots via pruneDisabled', async () => {
    const { sourcesDir, wsA, wsB, wsC, makeManager } = await setupHarness();
    const srcV1 = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');

    // Global plain foo@1.0.0 installed at user scope.
    const mgrGlobal = await makeManager(wsC);
    await mgrGlobal.installExtension({ type: 'local', source: srcV1 });

    // Install versioned foo@2.0.0 (declarationOwned: false) into wsA and wsB.
    const mgrA = await makeManager(wsA);
    const preparedA = await mgrA.prepareExtensionInstall({
      installMetadata: {
        type: 'local',
        source: srcV2,
        sourceDigest: 'sha256:ws-a',
      },
      cwd: wsA,
      initialActivation: {
        scope: 'workspace',
        workspacePath: wsA,
        versioned: true,
        declarationOwned: false,
      },
    });
    const committedA = await mgrA.commitPreparedExtension(preparedA);
    expect(committedA.sourceDigest).toBe('sha256:ws-a');
    const v2Id = committedA.identity.id;

    const mgrB = await makeManager(wsB);
    const preparedB = await mgrB.prepareExtensionInstall({
      installMetadata: {
        type: 'local',
        source: srcV2,
        sourceDigest: 'sha256:ws-b',
      },
      cwd: wsB,
      initialActivation: {
        scope: 'workspace',
        workspacePath: wsB,
        versioned: true,
        declarationOwned: false,
      },
    });
    await mgrB.commitPreparedExtension(preparedB);

    // Unbind wsA with suppressGlobalFallback: true -> foo stays disabled in wsA.
    await mgrA.clearExtensionWorkspaceActivation(v2Id, wsA, undefined, {
      suppressGlobalFallback: true,
    });
    await mgrA.refreshCache();
    expect(
      mgrA.getLoadedExtensions().find((ext) => ext.name === 'foo')?.isActive,
    ).toBe(false);

    // Disable wsB's versioned binding and prune with pruneDisabled: true.
    await mgrB.setExtensionWorkspaceActivation(v2Id, wsB, 'disabled');
    const pruned = await mgrB.pruneUnusedVersions({ pruneDisabled: true });
    expect(pruned.pruned.map((item) => item.id)).toEqual([v2Id]);

    // Both wsA and wsB stay disabled (no silent fallback to global foo@1.0.0),
    // while wsC keeps global foo@1.0.0 active.
    await mgrB.refreshCache();
    expect(
      mgrB.getLoadedExtensions().find((ext) => ext.name === 'foo')?.isActive,
    ).toBe(false);
    await mgrGlobal.refreshCache();
    expect(
      mgrGlobal.getLoadedExtensions().find((ext) => ext.name === 'foo')
        ?.isActive,
    ).toBe(true);
  });
});
