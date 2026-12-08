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
import type { ExtensionInstallMetadata } from '../config/config.js';
import {
  ExtensionManager,
  ExtensionUpdateState,
  SettingScope,
  type ExtensionUpdateStatus,
} from './extensionManager.js';
import {
  canonicalizeWorkspacePath,
  ExtensionStore,
} from './extension-store.js';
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

afterEach(async () => {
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

  it('does not pin the invoking workspace during a user-scope activation', async () => {
    const { sourcesDir, wsA, wsB, store, makeManager } = await setupHarness();
    const source = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const slotSource = await createLocalExtensionSource(
      sourcesDir,
      'foo',
      '2.0.0',
    );
    const a = await makeManager(wsA);
    const installed = await a.installExtension({ type: 'local', source });
    const slot = await installWorkspaceVersion(a, wsA, {
      type: 'local',
      source: slotSource,
    });
    const global = await a.setExtensionDefaultActivations(['foo'], 'enabled');
    expect(global.extensions[installed.id]?.defaultActivation).toBe('enabled');
    await a.enableExtension('foo', SettingScope.User, wsB);
    const canonicalB = canonicalizeWorkspacePath(wsB);
    let snapshot = await store.readSnapshot();
    expect(
      snapshot.extensions[installed.id]?.workspaceOverrides[canonicalB],
    ).toBeUndefined();
    await a.disableExtension('foo', SettingScope.User, wsB);
    snapshot = await store.readSnapshot();
    expect(
      snapshot.extensions[installed.id]?.workspaceOverrides[canonicalB],
    ).toBeUndefined();
    expect(store.getWorkspaceExtensionId(snapshot, installed.name, wsA)).toBe(
      slot.id,
    );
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
    const checked = vi.fn();
    await manager.checkForAllExtensionUpdates(checked);
    expect(checked).toHaveBeenLastCalledWith(
      'foo',
      ExtensionUpdateState.NOT_UPDATABLE,
    );
    const candidates = manager.getExtensionsForUpdate();
    expect(candidates.map((extension) => extension.id)).toEqual([primary.id]);
    const states = new Map<string, ExtensionUpdateStatus>();
    await manager.checkForAllExtensionUpdates(
      (name, status) => states.set(name, { status, processed: true }),
      undefined,
      undefined,
      candidates,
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

  it('keeps user settings when replacing and pruning a versioned artifact', async () => {
    const { sourcesDir, wsA, makeManager } = await setupHarness();
    const settings = [
      { name: 'Mode', description: 'Mode', envVar: 'APP_MODE' },
    ];
    const firstSource = await createLocalExtensionSource(
      sourcesDir,
      'foo',
      '1.0.0',
      { settings },
    );
    const nextSource = await createLocalExtensionSource(
      sourcesDir,
      'foo',
      '2.0.0',
      { settings },
    );
    const manager = await makeManager(wsA);
    const first = await installWorkspaceVersion(manager, wsA, {
      type: 'local',
      source: firstSource,
    });
    const options = {
      userSettingsDir: manager.getUserSettingsDirectory('foo'),
    };
    await updateSetting(
      first.config,
      first.id,
      'APP_MODE',
      async () => 'shared-user',
      ExtensionSettingScope.USER,
      options,
    );
    const prompt = vi.fn(async () => 'unexpected-workspace-override');
    const next = await installWorkspaceVersion(
      manager,
      wsA,
      { type: 'local', source: nextSource },
      prompt,
    );
    expect(prompt).not.toHaveBeenCalled();
    expect(fsSync.existsSync(first.installDir ?? first.path)).toBe(true);
    expect(
      await getScopedEnvContents(
        next.config,
        next.id,
        ExtensionSettingScope.USER,
        options,
      ),
    ).toEqual({ APP_MODE: 'shared-user' });
    await manager.uninstallExtensionById(next.id, false);
    expect(fsSync.existsSync(next.installDir ?? next.path)).toBe(true);
    await manager.pruneUnusedVersions();
    expect(fsSync.existsSync(first.installDir ?? first.path)).toBe(false);
    expect(fsSync.existsSync(next.installDir ?? next.path)).toBe(false);
    expect(
      await getScopedEnvContents(
        next.config,
        next.id,
        ExtensionSettingScope.USER,
        options,
      ),
    ).toEqual({ APP_MODE: 'shared-user' });
  });

  it('does not prompt again for a user secret when upgrading from the same source', async () => {
    const { root, sourcesDir, wsA, makeManager } = await setupHarness();
    vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    try {
      const manifest = {
        name: 'secret-ext',
        version: '1.0.0',
        settings: [
          {
            name: 'API Token',
            description: 'Secret token',
            envVar: 'API_TOKEN',
            sensitive: true,
          },
        ],
      };
      const source = await createLocalExtensionSource(
        sourcesDir,
        manifest.name,
        manifest.version,
        { settings: manifest.settings },
      );
      const metadata = { type: 'local' as const, source };
      const manager = await makeManager(wsA);
      const first = await installWorkspaceVersion(manager, wsA, metadata);
      await updateSetting(
        first.config,
        first.id,
        'API_TOKEN',
        async () => 'user-value',
        ExtensionSettingScope.USER,
        manager.getExtensionSettingsPathOptions(first, wsA),
      );

      await fs.writeFile(
        path.join(source, 'qwen-extension.json'),
        JSON.stringify({ ...manifest, version: '2.0.0' }),
      );
      const prompt = vi.fn(async () => 'unexpected-workspace-value');
      const next = await installWorkspaceVersion(
        manager,
        wsA,
        metadata,
        prompt,
      );
      expect(next.id).not.toBe(first.id);
      expect(prompt).not.toHaveBeenCalled();
      expect(
        await getScopedEnvContents(
          next.config,
          next.id,
          ExtensionSettingScope.USER,
          manager.getExtensionSettingsPathOptions(next, wsA),
        ),
      ).toEqual({ API_TOKEN: 'user-value' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('derives distinct user-scope keys for same-named extensions from different install sources', async () => {
    const { sourcesDir, wsA, wsB, makeManager } = await setupHarness();
    const settings = [
      {
        name: 'API Token',
        description: 'Secret token',
        envVar: 'API_TOKEN',
        sensitive: true,
      },
    ];
    const sourceA = await createLocalExtensionSource(
      path.join(sourcesDir, 'a'),
      'secret-ext',
      '1.0.0',
      { settings },
    );
    const sourceB = await createLocalExtensionSource(
      path.join(sourcesDir, 'b'),
      'secret-ext',
      '2.0.0',
      { settings },
    );
    const mgrA = await makeManager(wsA);
    const mgrB = await makeManager(wsB);
    const installedA = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: sourceA,
    });
    const installedB = await installWorkspaceVersion(mgrB, wsB, {
      type: 'local',
      source: sourceB,
    });

    const optsA = mgrA.getExtensionSettingsPathOptions(installedA, wsA);
    const optsB = mgrB.getExtensionSettingsPathOptions(installedB, wsB);
    expect(optsA.userSettingsKey).toBeDefined();
    expect(optsA.userSettingsKey).not.toBe(optsB.userSettingsKey);

    await updateSetting(
      installedA.config,
      installedA.id,
      'API_TOKEN',
      async () => 'secret-a',
      ExtensionSettingScope.USER,
      optsA,
    );
    expect(
      await getScopedEnvContents(
        installedB.config,
        installedB.id,
        ExtensionSettingScope.USER,
        optsB,
      ),
    ).toEqual({});
    expect(
      await getScopedEnvContents(
        installedA.config,
        installedA.id,
        ExtensionSettingScope.USER,
        optsA,
      ),
    ).toEqual({ API_TOKEN: 'secret-a' });
  });

  it('rejects an unqualified uninstall from a workspace that selected neither version', async () => {
    const { sourcesDir, wsA, wsB, wsC, makeManager } = await setupHarness();
    const first = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const second = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');
    const a = await makeManager(wsA);
    const b = await makeManager(wsB);
    const v1 = await installWorkspaceVersion(a, wsA, {
      type: 'local',
      source: first,
    });
    const v2 = await installWorkspaceVersion(b, wsB, {
      type: 'local',
      source: second,
    });
    const c = await makeManager(wsC);

    await expect(c.uninstallExtension('foo', false)).rejects.toThrow(
      'Use uninstall --slot',
    );
    expect(fsSync.existsSync(v1.path)).toBe(true);
    expect(fsSync.existsSync(v2.path)).toBe(true);
  });

  it('uninstalls the primary by name when a retained same-name slot exists', async () => {
    const { extensionsDir, sourcesDir, wsA, wsB, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');

    // Global primary v1.
    const installer = await makeManager(wsA);
    await installer.installExtension(
      { type: 'local', source: srcV1 },
      async () => undefined,
      undefined,
      wsA,
      undefined,
      { scope: 'user' },
    );

    // A retained, unreferenced v2 slot: installed in wsB, then detached there.
    const b = await makeManager(wsB);
    const v2 = await installWorkspaceVersion(b, wsB, {
      type: 'local',
      source: srcV2,
    });
    await b.uninstallExtension('foo', false);

    // A fresh manager sees both the primary and the retained sibling.
    const a = await makeManager(wsA);
    expect(a.getAllLoadedExtensions()).toHaveLength(2);

    // wsA selects no workspace version, so ordinary name-based uninstall must
    // target the primary rather than fail on the retained sibling.
    await expect(a.uninstallExtension('foo', false)).resolves.toBeDefined();
    expect(fsSync.existsSync(path.join(extensionsDir, 'foo'))).toBe(false);
    expect(fsSync.existsSync(v2.path)).toBe(true);
  });

  it('does not report an uninstall commit for a parked version', async () => {
    const { sourcesDir, wsA, wsB, makeManager } = await setupHarness();
    const source = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const a = await makeManager(wsA);
    const slot = await installWorkspaceVersion(a, wsA, {
      type: 'local',
      source,
    });
    await a.uninstallExtension('foo', false);
    const b = await makeManager(wsB);
    const onCommitted = vi.fn();

    await expect(
      b.uninstallExtension('foo', false, wsB, onCommitted),
    ).rejects.toThrow('not installed in this workspace');
    expect(onCommitted).not.toHaveBeenCalled();
    expect(fsSync.existsSync(slot.path)).toBe(true);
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

  it('resolves the retained user-settings identity when reusing an artifact from another source', async () => {
    const { root, sourcesDir, wsA, wsB, makeManager } = await setupHarness();
    vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    try {
      const settings = [
        {
          name: 'API Token',
          description: 'Secret token',
          envVar: 'API_TOKEN',
          sensitive: true,
        },
      ];
      const srcA = await createLocalExtensionSource(
        path.join(sourcesDir, 'a'),
        'secret-ext',
        '1.0.0',
        { settings },
      );
      const srcB = await createLocalExtensionSource(
        path.join(sourcesDir, 'b'),
        'secret-ext',
        '1.0.0',
        { settings },
      );

      const mgrA = await makeManager(wsA);
      const first = await installWorkspaceVersion(
        mgrA,
        wsA,
        { type: 'local', source: srcA },
        async () => 'secret-a',
      );
      await updateSetting(
        first.config,
        first.id,
        'API_TOKEN',
        async () => 'user-value',
        ExtensionSettingScope.USER,
        mgrA.getExtensionSettingsPathOptions(first, wsA),
      );

      const mgrB = await makeManager(wsB);
      const prompt = vi.fn(async () => 'unexpected');
      const second = await installWorkspaceVersion(
        mgrB,
        wsB,
        { type: 'local', source: srcB },
        prompt,
      );

      expect(second.id).toBe(first.id);
      expect(prompt).not.toHaveBeenCalled();
      expect(
        mgrB.getExtensionSettingsPathOptions(second, wsB).userSettingsKey,
      ).toBe(mgrA.getExtensionSettingsPathOptions(first, wsA).userSettingsKey);
    } finally {
      vi.unstubAllEnvs();
    }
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
        mcpServers: { demo: { command: 'node', env: { MODE: '${APP_MODE}' } } },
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
    expect(freshA.getRuntimeMcpServers(activeA)?.['demo']?.env).toEqual({
      APP_MODE: 'alpha',
      MODE: 'alpha',
    });
    expect(freshB.getRuntimeMcpServers(activeB)?.['demo']?.env).toEqual({
      APP_MODE: 'beta',
      MODE: 'beta',
    });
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

  it('keeps primary activation intact when detaching workspace versions', async () => {
    const { sourcesDir, wsA, wsB, wsC, store, makeManager } =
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

    const mgrB = await makeManager(wsB);
    const v2A = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: srcV2,
    });
    await installWorkspaceVersion(mgrB, wsB, { type: 'local', source: srcV2 });
    const mgrC = await makeManager(wsC);
    await installWorkspaceVersion(mgrC, wsC, { type: 'local', source: srcV2 });
    await store.setWorkspaceActivation(v1, wsC, 'disabled');

    // Detaching wsA from the shared v2 slot restores global v1 in wsA only.
    await mgrA.uninstallExtension('foo', false);
    expect(fsSync.existsSync(v2A.path)).toBe(true);
    expect(
      mgrA
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.version),
    ).toEqual(['1.0.0']);
    await mgrB.refreshCache();
    expect(
      mgrB
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.version),
    ).toEqual(['2.0.0']);

    // Removing an active version cannot erase the user's explicit primary disable.
    await mgrC.uninstallExtensionById(v2A.id, false);
    expect(mgrC.getLoadedExtensions().filter((e) => e.isActive)).toEqual([]);
    expect(fsSync.existsSync(v2A.path)).toBe(true);

    // Disabling the slot does not fall back. Uninstalling it restores the
    // automatically displaced primary even when this is the last reference.
    await mgrB.disableExtension('foo', SettingScope.Workspace, wsB);
    expect(mgrB.getLoadedExtensions().filter((e) => e.isActive)).toEqual([]);
    await mgrB.uninstallExtension('foo', false);
    expect(fsSync.existsSync(v2A.path)).toBe(true);
    expect(
      mgrB
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.version),
    ).toEqual(['1.0.0']);
    const afterRestore = await store.readSnapshot();
    expect(afterRestore.extensions[v1.id]?.workspaceOverrides).toEqual({
      [fsSync.realpathSync.native(wsC)]: 'disabled',
    });
  });

  it('aligns catalog snapshot, scope map, batch defaults, concurrent reuse, and unselected workspace enable', async () => {
    const { versionsDir, sourcesDir, wsA, wsB, wsC, store, makeManager } =
      await setupHarness();

    const srcV1 = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');
    const srcV10 = await createLocalExtensionSource(
      sourcesDir,
      'foo',
      '10.0.0',
    );

    // Concurrent idempotent installs of the same deterministic archive both
    // succeed and converge onto a single versioned slot directory.
    const mgrA = await makeManager(wsA);
    const mgrB = await makeManager(wsB);
    const [concurrentA, concurrentB] = await Promise.all([
      installWorkspaceVersion(mgrA, wsA, { type: 'local', source: srcV2 }),
      installWorkspaceVersion(mgrB, wsB, { type: 'local', source: srcV2 }),
    ]);
    expect(concurrentA.id).toBe(concurrentB.id);
    expect(concurrentA.path).toBe(concurrentB.path);
    expect(await fs.readdir(path.join(versionsDir, 'foo'))).toHaveLength(1);

    // Batch default activation for a name installed only as a workspace slot
    // does not throw or mutate the versioned slot's defaultActivation.
    const batchDisable = await mgrA.setExtensionDefaultActivations(
      ['foo'],
      'disabled',
    );
    expect(batchDisable.extensions[concurrentA.id]?.defaultActivation).toBe(
      'disabled',
    );
    const batchEnable = await mgrA.setExtensionDefaultActivations(
      ['foo'],
      'enabled',
    );
    expect(batchEnable.extensions[concurrentA.id]?.defaultActivation).toBe(
      'disabled',
    );

    // With two slots (2.0.0 in wsA, 10.0.0 in wsB) and no primary, wsC
    // (which never selected foo) must not silently bind an arbitrary slot.
    await installWorkspaceVersion(mgrB, wsB, { type: 'local', source: srcV10 });
    const mgrC = await makeManager(wsC);
    await expect(
      mgrC.enableExtension('foo', SettingScope.Workspace, wsC),
    ).rejects.toThrow();
    expect(
      store.getWorkspaceExtensionId(await store.readSnapshot(), 'foo', wsC),
    ).toBeUndefined();
    // The rejection is only honest if wsC's own view also has no foo: the
    // extension list, catalog, and scope APIs read the same selection.
    expect(
      mgrC.getLoadedExtensions().filter((ext) => ext.name === 'foo'),
    ).toEqual([]);

    // Install global primary v1: catalog snapshot agrees with getLoadedExtensions(),
    // and getExtensionScopes() matches getExtensionScope() for workspace slots.
    const primary = await mgrC.installExtension(
      { type: 'local', source: srcV1 },
      async () => undefined,
      undefined,
      wsC,
      undefined,
      { scope: 'user' },
    );
    await mgrA.refreshCache();
    expect(mgrA.getExtensionScope('foo')).toBe('project');
    expect(mgrA.getExtensionScopes()['foo']).toBe('project');

    const catalogA = await mgrA.refreshCatalogSnapshot();
    expect(catalogA.extensions.map((ext) => ext.id)).toEqual([concurrentA.id]);
    const catalogC = await mgrC.refreshCatalogSnapshot();
    expect(catalogC.extensions.map((ext) => ext.id)).toEqual([primary.id]);

    // A selected slot whose artifact disappeared yields nothing for that
    // name: the global primary must not silently replace the version wsC
    // explicitly chose.
    const selectedC = await installWorkspaceVersion(mgrC, wsC, {
      type: 'local',
      source: srcV2,
    });
    await mgrC.refreshCache();
    expect(mgrC.getLoadedExtensions().map((ext) => ext.id)).toEqual([
      selectedC.id,
    ]);
    await fs.rm(selectedC.path, { recursive: true, force: true });
    await mgrC.refreshCache();
    expect(mgrC.getLoadedExtensions()).toEqual([]);
  });

  it('fails closed on `uninstall <name>` when the selected slot artifact is gone', async () => {
    const { extensionsDir, sourcesDir, wsA, makeManager } =
      await setupHarness();
    const srcV1 = await createLocalExtensionSource(sourcesDir, 'foo', '1.0.0');
    const srcV2 = await createLocalExtensionSource(sourcesDir, 'foo', '2.0.0');
    const mgr = await makeManager(wsA);
    const primary = await mgr.installExtension(
      { type: 'local', source: srcV1 },
      async () => undefined,
      undefined,
      wsA,
      undefined,
      { scope: 'user' },
    );
    const selected = await installWorkspaceVersion(mgr, wsA, {
      type: 'local',
      source: srcV2,
    });
    await fs.rm(selected.path, { recursive: true, force: true });
    await mgr.refreshCache();

    // The workspace still selects the vanished slot, so its own view is empty;
    // the global primary is only reachable through the management view.
    expect(mgr.getLoadedExtensions()).toEqual([]);
    expect(mgr.getAllLoadedExtensions().map((ext) => ext.id)).toEqual([
      primary.id,
    ]);

    await expect(mgr.uninstallExtension('foo', false, wsA)).rejects.toThrow(
      'Extension not found',
    );
    expect(fsSync.existsSync(path.join(extensionsDir, 'foo'))).toBe(true);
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
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('clears workspace-scoped sensitive keychain settings after switching and pruning, keeping user secrets', async () => {
    const { root, sourcesDir, wsA, makeManager } = await setupHarness();
    vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    try {
      const settings = [
        {
          name: 'API Token',
          description: 'Secret token',
          envVar: 'API_TOKEN',
          sensitive: true,
        },
      ];
      const srcV1 = await createLocalExtensionSource(
        sourcesDir,
        'secret-ext',
        '1.0.0',
        { settings },
      );
      const srcV2 = await createLocalExtensionSource(
        sourcesDir,
        'secret-ext',
        '2.0.0',
        { settings },
      );
      const manager = await makeManager(wsA);

      const first = await installWorkspaceVersion(
        manager,
        wsA,
        { type: 'local', source: srcV1 },
        async () => 'secret-v1',
      );
      await updateSetting(
        first.config,
        first.id,
        'API_TOKEN',
        async () => 'user-value',
        ExtensionSettingScope.USER,
        manager.getExtensionSettingsPathOptions(first, wsA),
      );
      const firstOpts = manager.getExtensionSettingsPathOptions(first, wsA);
      expect(
        (
          await getScopedEnvContents(
            first.config,
            first.id,
            ExtensionSettingScope.WORKSPACE,
            firstOpts,
          )
        )['API_TOKEN'],
      ).toBe('secret-v1');

      // Switching wsA to v2 displaces v1's slot; pruning then reclaims it.
      const second = await installWorkspaceVersion(
        manager,
        wsA,
        { type: 'local', source: srcV2 },
        async () => 'secret-v2',
      );
      expect(second.id).not.toBe(first.id);
      await manager.pruneUnusedVersions();

      expect(
        (
          await getScopedEnvContents(
            first.config,
            first.id,
            ExtensionSettingScope.WORKSPACE,
            firstOpts,
          )
        )['API_TOKEN'],
      ).toBeUndefined();
      expect(
        (
          await getScopedEnvContents(
            first.config,
            first.id,
            ExtensionSettingScope.USER,
            firstOpts,
          )
        )['API_TOKEN'],
      ).toBe('user-value');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('clears workspace secrets when pruning an unloadable detached slot', async () => {
    const { root, sourcesDir, wsA, makeManager } = await setupHarness();
    vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    try {
      const settings = [
        {
          name: 'API Token',
          description: 'Secret token',
          envVar: 'API_TOKEN',
          sensitive: true,
        },
      ];
      const srcV1 = await createLocalExtensionSource(
        sourcesDir,
        'secret-ext',
        '1.0.0',
        { settings },
      );
      const srcV2 = await createLocalExtensionSource(
        sourcesDir,
        'secret-ext',
        '2.0.0',
        { settings },
      );
      const manager = await makeManager(wsA);

      const first = await installWorkspaceVersion(
        manager,
        wsA,
        { type: 'local', source: srcV1 },
        async () => 'secret-v1',
      );
      const firstOpts = manager.getExtensionSettingsPathOptions(first, wsA);
      expect(
        (
          await getScopedEnvContents(
            first.config,
            first.id,
            ExtensionSettingScope.WORKSPACE,
            firstOpts,
          )
        )['API_TOKEN'],
      ).toBe('secret-v1');

      // Switching wsA to v2 detaches v1's slot, leaving its workspace secret
      // behind. Delete v1's artifact so its manifest can no longer be loaded
      // when the manager prunes the slot.
      await installWorkspaceVersion(
        manager,
        wsA,
        { type: 'local', source: srcV2 },
        async () => 'secret-v2',
      );
      await fs.rm(first.path, { recursive: true, force: true });
      await manager.refreshCache();

      await manager.pruneUnusedVersions();

      expect(
        (
          await getScopedEnvContents(
            first.config,
            first.id,
            ExtensionSettingScope.WORKSPACE,
            firstOpts,
          )
        )['API_TOKEN'],
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reuses one versioned slot for byte-identical hooked Claude plugins installed from different paths', async () => {
    const { versionsDir, sourcesDir, wsA, wsB, makeManager } =
      await setupHarness();

    const makeHookedClaudePlugin = async (dirName: string) => {
      const dir = path.join(sourcesDir, dirName);
      await fs.mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
      await fs.mkdir(path.join(dir, 'hooks'), { recursive: true });
      await fs.writeFile(
        path.join(dir, '.claude-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'claude-hooked',
          version: '1.0.0',
          hooks: './hooks/hooks.json',
        }),
      );
      await fs.writeFile(
        path.join(dir, 'hooks', 'hooks.json'),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: 'test',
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
      return dir;
    };

    const copyA = await makeHookedClaudePlugin('claude-copy-a');
    const copyB = await makeHookedClaudePlugin('claude-copy-b');

    const mgrA = await makeManager(wsA);
    const mgrB = await makeManager(wsB);
    const first = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: copyA,
    });
    const second = await installWorkspaceVersion(mgrB, wsB, {
      type: 'local',
      source: copyB,
    });

    expect(second.id).toBe(first.id);
    expect(second.versionSlot).toBe(first.versionSlot);
    expect(second.path).toBe(first.path);
    expect(await fs.readdir(path.join(versionsDir, 'claude-hooked'))).toEqual([
      first.versionSlot,
    ]);
  });

  it('reuses one versioned slot for the same hooked Claude marketplace plugin from two copies', async () => {
    const { versionsDir, sourcesDir, wsA, wsB, makeManager } =
      await setupHarness();

    const makeMarketplaceCopy = async (dirName: string) => {
      const dir = path.join(sourcesDir, dirName);
      await fs.mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
      await fs.mkdir(path.join(dir, 'plugin', 'hooks'), { recursive: true });
      await fs.mkdir(path.join(dir, 'plugin', 'scripts'), { recursive: true });
      await fs.writeFile(
        path.join(dir, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
          name: 'example-market',
          owner: { name: 'Test Owner' },
          plugins: [
            {
              name: 'market-hooked',
              version: '1.0.0',
              source: './plugin',
              hooks: './hooks/hooks.json',
            },
          ],
        }),
      );
      await fs.writeFile(
        path.join(dir, 'plugin', 'hooks', 'hooks.json'),
        JSON.stringify({
          hooks: {
            PostToolUse: [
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
        path.join(dir, 'plugin', 'scripts', 'run.sh'),
        '#!/bin/sh\necho hooked\n',
      );
      return dir;
    };

    const copyA = await makeMarketplaceCopy('market-copy-a');
    const copyB = await makeMarketplaceCopy('market-copy-b');
    const mgrA = await makeManager(wsA);
    const mgrB = await makeManager(wsB);
    const first = await installWorkspaceVersion(mgrA, wsA, {
      type: 'local',
      source: copyA,
      pluginName: 'market-hooked',
    });
    const second = await installWorkspaceVersion(mgrB, wsB, {
      type: 'local',
      source: copyB,
      pluginName: 'market-hooked',
    });

    expect(second.id).toBe(first.id);
    expect(second.versionSlot).toBe(first.versionSlot);
    expect(second.path).toBe(first.path);
    expect(await fs.readdir(path.join(versionsDir, 'market-hooked'))).toEqual([
      first.versionSlot,
    ]);
  });

  it('substitutes the plugin root against the committed slot when the predicted slot is occupied on disk', async () => {
    const makeClaudePluginWithMarkdown = async (root: string) => {
      const dir = path.join(root, 'probe-claude');
      await fs.mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
      await fs.writeFile(
        path.join(dir, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'probe-claude', version: '1.0.0' }),
      );
      await fs.writeFile(
        path.join(dir, 'SKILL.md'),
        'Run ${CLAUDE_PLUGIN_ROOT}/scripts/hello.sh\n',
      );
      return dir;
    };

    // First store: learn the deterministic slot this source predicts on a
    // policy-free disk (a local install predicts `<version>-<id8>`).
    const first = await setupHarness();
    const source = await makeClaudePluginWithMarkdown(first.sourcesDir);
    const probeMgr = await first.makeManager(first.wsA);
    const probe = await installWorkspaceVersion(probeMgr, first.wsA, {
      type: 'local',
      source,
    });
    const predictedSlot = probe.versionSlot!;
    expect(predictedSlot).toMatch(/^1\.0\.0-[0-9a-f]{8}$/);

    // Second store: occupy the predicted slot with a policy-less leftover
    // directory. The manager still predicts the same slot (it consults only
    // policies), so the store must re-allocate on commit.
    const second = await setupHarness();
    await fs.mkdir(
      path.join(second.versionsDir, 'probe-claude', predictedSlot),
      {
        recursive: true,
      },
    );

    const mgr = await second.makeManager(second.wsA);
    const installed = await installWorkspaceVersion(mgr, second.wsA, {
      type: 'local',
      source,
    });

    expect(installed.versionSlot).toBe(
      `${predictedSlot}-${predictedSlot.slice(-8)}`,
    );

    const snapshot = await second.store.readSnapshot();
    const finalPath = second.store.resolveArtifactDirectory(
      snapshot!.extensions[installed.id]!,
    );
    expect(finalPath.endsWith(installed.versionSlot!)).toBe(true);

    const markdown = await fs.readFile(
      path.join(finalPath, 'SKILL.md'),
      'utf8',
    );
    expect(markdown).toContain(`${finalPath}/scripts/hello.sh`);
    expect(markdown).not.toContain(
      `${path.join(second.versionsDir, 'probe-claude', predictedSlot)}/scripts/hello.sh`,
    );
  });
});
