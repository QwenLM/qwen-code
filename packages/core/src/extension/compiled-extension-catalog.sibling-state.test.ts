/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { SharedCompiledExtensionCatalog } from './compiled-extension-catalog.js';
import { ExtensionManager } from './extensionManager.js';
import { ExtensionStore } from './extension-store.js';
import { Override } from './override.js';

const SHA_A = 'a'.repeat(64);
const TS = '2026-12-30T00:00:00Z';

describe('SharedCompiledExtensionCatalog workspace-scoped state.json isolation', () => {
  let root = '';
  let qwenHome = '';
  let storeDir = '';
  let casRoot = '';
  let wsA = '';
  let wsB = '';
  let prevHome: string | undefined;
  let prevBase = '';

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'compiled-ext-sibling-')),
    );
    qwenHome = path.join(root, 'qwen-home');
    storeDir = path.join(qwenHome, 'extension-store');
    casRoot = path.join(qwenHome, 'extensions-cas');
    wsA = path.join(root, 'ws-a');
    wsB = path.join(root, 'ws-b');
    for (const dir of [storeDir, casRoot, wsA, wsB]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    prevHome = process.env['QWEN_HOME'];
    prevBase = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevBase);
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const setupCompiledCatalog = (extName = 'ext-a') => {
    const casDir = path.join(casRoot, SHA_A);
    fs.mkdirSync(path.join(casDir, 'skills', `${extName}-skill`), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(casDir, 'qwen-extension.json'),
      JSON.stringify({ name: extName, version: '1.0.0' }),
    );
    fs.writeFileSync(
      path.join(casDir, 'skills', `${extName}-skill`, 'SKILL.md'),
      `---\nname: ${extName}-skill\ndescription: demo\n---\nbody\n`,
    );
    const revFile = path.join(storeDir, 'compiled-index.rev1.json');
    fs.writeFileSync(
      revFile,
      JSON.stringify({
        schemaVersion: 1,
        rev: 'rev1',
        generatedAt: TS,
        extensions: [
          { name: extName, version: '1.0.0', sha256: SHA_A, casPath: casDir },
        ],
      }),
    );
    const currentPath = path.join(storeDir, 'compiled-index.current.json');
    fs.rmSync(currentPath, { force: true });
    fs.symlinkSync('compiled-index.rev1.json', currentPath);

    const catalog = new SharedCompiledExtensionCatalog();
    const snapshot = catalog.reload(currentPath);
    const matched = catalog.matchPins([
      { name: extName, version: '1.0.0', sha256: SHA_A },
    ])!;
    const buildFor = (workspaceDir: string) =>
      catalog.buildExtensionCacheSnapshot({
        matched,
        snapshot,
        workspaceDir,
        isWorkspaceTrusted: true,
      });
    return { catalog, snapshot, matched, buildFor };
  };

  const commitSiblingInstall = async (params: {
    name: string;
    workspacePath: string;
    versionSlot?: string;
    scope?: 'workspace' | 'user';
  }) => {
    const store = new ExtensionStore({
      extensionsDir: Storage.getUserExtensionsDir(),
      storeDir,
    });
    const stagingRoot = path.join(storeDir, 'staging');
    fs.mkdirSync(stagingRoot, { recursive: true });
    const stagingDir = fs.mkdtempSync(path.join(stagingRoot, 'stage-'));
    fs.writeFileSync(
      path.join(stagingDir, 'qwen-extension.json'),
      JSON.stringify({ name: params.name, version: '1.0.0' }),
    );
    const id = createHash('sha256')
      .update(
        params.versionSlot
          ? `${params.name}@${params.versionSlot}`
          : params.name,
      )
      .digest('hex');
    const destinationDirectory = params.versionSlot
      ? path.join(store.versionsDir, params.name, params.versionSlot)
      : path.join(store.extensionsDir, params.name);
    await store.commitArtifact({
      operation: 'install',
      identity: {
        id,
        name: params.name,
        ...(params.versionSlot ? { versionSlot: params.versionSlot } : {}),
      },
      destinationDirectory,
      stagingDirectory: stagingDir,
      ...(params.versionSlot ? { versionSlot: params.versionSlot } : {}),
      initialActivation:
        params.scope === 'user'
          ? { scope: 'user' }
          : { scope: 'workspace', workspacePath: params.workspacePath },
    });
  };

  it('preserves Workspace A compiled snapshot and live session when sibling Workspace B installs a workspace-scoped extension', async () => {
    const { buildFor } = setupCompiledCatalog('ext-a');
    const initialSnap = buildFor(wsA);
    expect(initialSnap).not.toBeNull();

    const liveMgr = new ExtensionManager({
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(liveMgr.hydrateFromCacheSnapshot(initialSnap!)).toBe(true);
    expect(liveMgr.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);

    // Sibling Workspace B installs ext-b (non-versioned workspace scope),
    // populating global state.json, extension-enablement.json, and extensions/ext-b.
    await commitSiblingInstall({ name: 'ext-b', workspacePath: wsB });

    const rebuiltSnap = buildFor(wsA);
    expect(rebuiltSnap).not.toBeNull();
    const stateWatch = rebuiltSnap!.watchedStamps.find(
      ([p]) => p === path.join(storeDir, 'state.json'),
    );
    expect(stateWatch?.[1]).toMatch(/^f:/);

    const newMgr = new ExtensionManager({
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(newMgr.hydrateFromCacheSnapshot(rebuiltSnap!)).toBe(true);
    expect(newMgr.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);

    // Live session on Workspace A must stay intact across refreshCacheIfSourcesChanged.
    expect(await liveMgr.refreshCacheIfSourcesChanged()).toBe(false);
    expect(liveMgr.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);

    // Sibling Workspace B installing the same extension name (ext-a) scoped to
    // ws-b only also leaves Workspace A's compiled pin intact.
    await commitSiblingInstall({ name: 'ext-a', workspacePath: wsB });
    expect(buildFor(wsA)).not.toBeNull();
    expect(await liveMgr.refreshCacheIfSourcesChanged()).toBe(false);
    expect(liveMgr.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);
  });

  it('preserves Workspace A compiled snapshot when sibling Workspace B installs a versioned workspace-scoped extension', async () => {
    const { buildFor } = setupCompiledCatalog('ext-a');
    const initialSnap = buildFor(wsA)!;
    const liveMgr = new ExtensionManager({
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(liveMgr.hydrateFromCacheSnapshot(initialSnap)).toBe(true);

    await commitSiblingInstall({
      name: 'ext-b',
      workspacePath: wsB,
      versionSlot: 'slot-1',
    });

    // With extensionsDir present, computeExtensionDirFingerprint emits `ver:ext-b/slot-1:...`.
    fs.mkdirSync(Storage.getUserExtensionsDir(), { recursive: true });
    expect(buildFor(wsA)).not.toBeNull();
    expect(await liveMgr.refreshCacheIfSourcesChanged()).toBe(false);
    expect(liveMgr.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);

    // Remove extensions dir so computeExtensionDirFingerprint returns 'dir:-'
    // and exercises the versionsDir fallback path in isExtensionSourcesUnchanged.
    fs.rmSync(Storage.getUserExtensionsDir(), { recursive: true, force: true });

    expect(buildFor(wsA)).not.toBeNull();
    expect(await liveMgr.refreshCacheIfSourcesChanged()).toBe(false);
    expect(liveMgr.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);

    // An unregistered versioned slot on disk still invalidates refreshCacheIfSourcesChanged.
    const rogueSlot = path.join(
      qwenHome,
      'extension-versions',
      'ext-b',
      'unregistered-slot',
    );
    fs.mkdirSync(rogueSlot, { recursive: true });
    fs.writeFileSync(
      path.join(rogueSlot, 'qwen-extension.json'),
      JSON.stringify({ name: 'ext-b', version: '2.0.0' }),
    );
    expect(await liveMgr.refreshCacheIfSourcesChanged()).toBe(true);
  });

  it('bails out when state.json or enablement affects Workspace A, is malformed, or an unregistered disk extension appears', async () => {
    const { buildFor } = setupCompiledCatalog('ext-a');
    const stFile = path.join(storeDir, 'state.json');
    const enFile = path.join(
      Storage.getUserExtensionsDir(),
      'extension-enablement.json',
    );
    const idB = 'b'.repeat(64);

    // 1. User-scoped extension (defaultActivation: 'enabled') affects Workspace A.
    const liveMgr = new ExtensionManager({
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(liveMgr.hydrateFromCacheSnapshot(buildFor(wsA)!)).toBe(true);
    await commitSiblingInstall({
      name: 'ext-user',
      workspacePath: wsB,
      scope: 'user',
    });
    expect(buildFor(wsA)).toBeNull();
    expect(await liveMgr.refreshCacheIfSourcesChanged()).toBe(true);
    expect(liveMgr.getLoadedExtensions().map((e) => e.name)).toEqual([
      'ext-user',
    ]);

    // Reset store for targeted state.json boundary checks.
    fs.rmSync(Storage.getUserExtensionsDir(), { recursive: true, force: true });
    fs.rmSync(stFile, { force: true });

    // 2. workspaceOverrides targeting ws-a (enabled, disabled, inherit, or symlink alias).
    const wsALink = path.join(root, 'ws-a-link');
    fs.symlinkSync(wsA, wsALink);
    for (const [overrideKey, overrideVal] of [
      [wsA, 'enabled'],
      [wsA, 'disabled'],
      [wsA, 'inherit'],
      [wsALink, 'enabled'],
    ] as const) {
      fs.writeFileSync(
        stFile,
        JSON.stringify({
          version: 2,
          generation: 1,
          extensions: {
            [idB]: {
              name: 'ext-b',
              defaultActivation: 'disabled',
              workspaceOverrides: { [overrideKey]: overrideVal },
            },
          },
        }),
      );
      expect(buildFor(wsA)).toBeNull();
    }

    // 3. skillWorkspaceOverrides targeting ws-a.
    fs.writeFileSync(
      stFile,
      JSON.stringify({
        version: 2,
        generation: 1,
        extensions: {
          [idB]: {
            name: 'ext-b',
            defaultActivation: 'disabled',
            workspaceOverrides: { [wsB]: 'enabled' },
            skillWorkspaceOverrides: { [wsA]: { 'some-skill': false } },
          },
        },
      }),
    );
    expect(buildFor(wsA)).toBeNull();

    // 4. legacyPathRules: sibling rule allowed; rule matching ws-a bails out.
    fs.writeFileSync(
      stFile,
      JSON.stringify({
        version: 2,
        generation: 1,
        extensions: {
          [idB]: {
            name: 'ext-b',
            defaultActivation: 'disabled',
            workspaceOverrides: {},
            legacyPathRules: [Override.fromInput(wsB, true).output()],
          },
        },
      }),
    );
    expect(buildFor(wsA)).not.toBeNull();

    fs.writeFileSync(
      stFile,
      JSON.stringify({
        version: 2,
        generation: 1,
        extensions: {
          [idB]: {
            name: 'ext-b',
            defaultActivation: 'disabled',
            workspaceOverrides: {},
            legacyPathRules: [Override.fromInput(root, true).output()],
          },
        },
      }),
    );
    expect(buildFor(wsA)).toBeNull();

    // 5. Primary disabled entry for pinned ext-a with no sibling 'enabled' overrides bails out.
    fs.writeFileSync(
      stFile,
      JSON.stringify({
        version: 2,
        generation: 1,
        extensions: {
          [idB]: {
            name: 'ext-a',
            defaultActivation: 'disabled',
            workspaceOverrides: { [wsB]: 'disabled' },
          },
        },
      }),
    );
    expect(buildFor(wsA)).toBeNull();

    // 6. Corrupt JSON, unsupported schema version, or symlinked state.json fails closed.
    fs.writeFileSync(stFile, '{not-json');
    expect(buildFor(wsA)).toBeNull();
    fs.writeFileSync(
      stFile,
      JSON.stringify({ version: 3, generation: 0, extensions: {} }),
    );
    expect(buildFor(wsA)).toBeNull();
    const externalState = path.join(root, 'external-state.json');
    fs.writeFileSync(
      externalState,
      JSON.stringify({ version: 2, generation: 0, extensions: {} }),
    );
    fs.rmSync(stFile, { force: true });
    fs.symlinkSync(externalState, stFile);
    expect(buildFor(wsA)).toBeNull();
    fs.rmSync(stFile, { force: true });

    // 7. Manually edited extension-enablement.json enabling ext-b on ws-a or
    // containing duplicate case-insensitive keys bails out.
    fs.mkdirSync(path.dirname(enFile), { recursive: true });
    fs.writeFileSync(
      enFile,
      JSON.stringify({
        'ext-b': {
          overrides: ['!/*', Override.fromInput(wsA, false).output()],
        },
      }),
    );
    expect(buildFor(wsA)).toBeNull();
    fs.writeFileSync(
      enFile,
      JSON.stringify({
        'ext-b': {
          overrides: ['!/*', Override.fromInput(wsB, false).output()],
        },
        'EXT-B': {
          overrides: ['!/*', Override.fromInput(wsB, false).output()],
        },
      }),
    );
    expect(buildFor(wsA)).toBeNull();
    fs.rmSync(enFile, { force: true });

    // 8. Unregistered extension directory on disk still invalidates refreshCacheIfSourcesChanged.
    await commitSiblingInstall({ name: 'ext-b', workspacePath: wsB });
    const mgr2 = new ExtensionManager({
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(mgr2.hydrateFromCacheSnapshot(buildFor(wsA)!)).toBe(true);
    expect(await mgr2.refreshCacheIfSourcesChanged()).toBe(false);

    const rogueDir = path.join(Storage.getUserExtensionsDir(), 'rogue-ext');
    fs.mkdirSync(rogueDir, { recursive: true });
    fs.writeFileSync(
      path.join(rogueDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'rogue-ext', version: '1.0.0' }),
    );
    expect(await mgr2.refreshCacheIfSourcesChanged()).toBe(true);
    expect(
      mgr2
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.name),
    ).toEqual(['rogue-ext']);
  });
});
