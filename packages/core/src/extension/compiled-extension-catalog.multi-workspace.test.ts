/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { SharedCompiledExtensionCatalog } from './compiled-extension-catalog.js';
import { canonicalizeWorkspacePath } from './extension-store.js';
import { ExtensionManager } from './extensionManager.js';
import { verifyExtensionWatchedStamps } from './workspace-extension-cache.js';

const SHA_A = 'a'.repeat(64);
const EXT_B_ID = 'b'.repeat(64);
const EXT_A_VER_ID = 'c'.repeat(64);
const TS = '2026-12-30T00:00:00Z';

describe('SharedCompiledExtensionCatalog multi-workspace store isolation', () => {
  let root: string;
  let qwenHome: string;
  let storeDir: string;
  let casRoot: string;
  let wsA: string;
  let wsB: string;
  let prevQwenHome: string | undefined;
  let prevRuntimeBase = '';

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'compiled-catalog-multi-ws-')),
    );
    qwenHome = path.join(root, 'qwen-home');
    storeDir = path.join(qwenHome, 'extension-store');
    casRoot = path.join(qwenHome, 'extensions-cas');
    wsA = path.join(root, 'workspaces', 'ws-a');
    wsB = path.join(root, 'workspaces', 'ws-b');
    for (const dir of [storeDir, casRoot, wsA, wsB]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    prevQwenHome = process.env['QWEN_HOME'];
    prevRuntimeBase = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBase);
    if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevQwenHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function setupCatalogWithExtA() {
    const casA = path.join(casRoot, SHA_A);
    fs.mkdirSync(path.join(casA, 'skills', 'pin-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(casA, 'qwen-extension.json'),
      JSON.stringify({ name: 'ext-a', version: '1.0.0' }),
    );
    fs.writeFileSync(
      path.join(casA, 'skills', 'pin-skill', 'SKILL.md'),
      '---\nname: pin-skill\ndescription: Pinned skill\n---\nPinned body\n',
    );
    const indexFile = path.join(storeDir, 'compiled-index.r1.json');
    fs.writeFileSync(
      indexFile,
      JSON.stringify({
        schemaVersion: 1,
        rev: 'r1',
        generatedAt: TS,
        extensions: [
          { name: 'ext-a', version: '1.0.0', sha256: SHA_A, casPath: casA },
        ],
      }),
    );
    const catalog = new SharedCompiledExtensionCatalog();
    const snapshot = catalog.reload(indexFile);
    const matched = catalog.matchPins([
      { name: 'ext-a', version: '1.0.0', sha256: SHA_A },
    ])!;
    return { catalog, snapshot, matched };
  }

  function writeGlobalState(
    state: Record<string, unknown>,
    enablement?: Record<string, unknown>,
  ) {
    const extDir = Storage.getUserExtensionsDir();
    fs.mkdirSync(storeDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(storeDir, 'state.json'), JSON.stringify(state));
    if (enablement !== undefined) {
      fs.writeFileSync(
        path.join(extDir, 'extension-enablement.json'),
        JSON.stringify(enablement),
      );
    }
  }

  it('preserves compiled pins for workspace A after a sibling workspace installs a workspace-scoped extension via ExtensionManager', async () => {
    const { catalog, snapshot, matched } = setupCatalogWithExtA();

    // Workspace B installs ext-b scoped strictly to wsB through the real ExtensionManager/ExtensionStore API.
    const extBSrc = path.join(root, 'src-ext-b');
    fs.mkdirSync(extBSrc, { recursive: true });
    fs.writeFileSync(
      path.join(extBSrc, 'qwen-extension.json'),
      JSON.stringify({ name: 'ext-b', version: '1.0.0' }),
    );
    const mgrB = new ExtensionManager({
      workspaceDir: wsB,
      isWorkspaceTrusted: true,
    });
    await mgrB.refreshCache();
    const prepared = await mgrB.prepareExtensionInstall({
      installMetadata: { source: extBSrc, type: 'local' },
      initialActivation: { scope: 'workspace', workspacePath: wsB },
      requestConsent: async () => {},
    });
    await mgrB.commitPreparedExtension(prepared);

    expect(fs.existsSync(path.join(storeDir, 'state.json'))).toBe(true);
    expect(
      fs.existsSync(
        path.join(Storage.getUserExtensionsDir(), 'extension-enablement.json'),
      ),
    ).toBe(true);

    // Workspace A starts/reloads a session: compiled pin ext-a must survive intact.
    const cacheSnap = catalog.buildExtensionCacheSnapshot({
      matched,
      snapshot,
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(cacheSnap).not.toBeNull();
    expect(verifyExtensionWatchedStamps(cacheSnap!.watchedStamps)).toBe(true);

    const mgrA = new ExtensionManager({
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(mgrA.hydrateFromCacheSnapshot(cacheSnap!)).toBe(true);
    expect(mgrA.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);
    expect(mgrA.getLoadedExtensions()[0]?.skills?.map((s) => s.name)).toEqual([
      'pin-skill',
    ]);

    // Source revalidation must also preserve ext-a when only sibling wsB's
    // tracked extension exists on disk, while a new untracked disk extension
    // invalidates revalidation.
    expect(await mgrA.refreshCacheIfSourcesChanged()).toBe(false);
    expect(mgrA.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-a']);

    const untrackedDir = path.join(
      Storage.getUserExtensionsDir(),
      'untracked-ext',
    );
    fs.mkdirSync(untrackedDir, { recursive: true });
    fs.writeFileSync(
      path.join(untrackedDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'untracked-ext', version: '1.0.0' }),
    );
    expect(await mgrA.refreshCacheIfSourcesChanged()).toBe(true);
  });

  it('preserves compiled pins across sibling versioned/remainder entries and still invalidates watchedStamps when state.json later changes', () => {
    const { catalog, snapshot, matched } = setupCatalogWithExtA();
    const canonicalWsB = canonicalizeWorkspacePath(wsB);

    writeGlobalState(
      {
        version: 2,
        generation: 1,
        legacyProjectionHash: '0'.repeat(64),
        extensions: {
          [EXT_B_ID]: {
            name: 'ext-b',
            defaultActivation: 'disabled',
            workspaceOverrides: { [canonicalWsB]: 'enabled' },
          },
        },
        versionedExtensions: {
          [EXT_A_VER_ID]: {
            name: 'ext-a',
            versionSlot: '2.0.0',
            defaultActivation: 'disabled',
            workspaceOverrides: { [canonicalWsB]: 'enabled' },
          },
        },
        legacyProjectionRemainder: {
          'ext-legacy-b': {
            overrides: ['!/*', `${canonicalWsB.replace(/\\/g, '/')}/`],
          },
        },
      },
      {
        'ext-b': {
          overrides: ['!/*', `${canonicalWsB.replace(/\\/g, '/')}/`],
        },
      },
    );

    const cacheSnap = catalog.buildExtensionCacheSnapshot({
      matched,
      snapshot,
      workspaceDir: wsA,
      isWorkspaceTrusted: true,
    });
    expect(cacheSnap).not.toBeNull();
    expect(verifyExtensionWatchedStamps(cacheSnap!.watchedStamps)).toBe(true);

    // Subsequent edits to state.json still invalidate recorded watchedStamps.
    writeGlobalState({
      version: 2,
      generation: 2,
      legacyProjectionHash: '1'.repeat(64),
      extensions: {
        [EXT_B_ID]: {
          name: 'ext-b',
          defaultActivation: 'enabled',
          workspaceOverrides: { [canonicalWsB]: 'enabled' },
        },
      },
    });
    expect(verifyExtensionWatchedStamps(cacheSnap!.watchedStamps)).toBe(false);
    expect(
      catalog.buildExtensionCacheSnapshot({
        matched,
        snapshot,
        workspaceDir: wsA,
        isWorkspaceTrusted: true,
      }),
    ).toBeNull();
  });

  it('bails out fail-closed when state.json or extension-enablement.json affects workspace A directly, via symlink alias, via parent wildcard, or via pinned extension override', () => {
    const { catalog, snapshot, matched } = setupCatalogWithExtA();
    const canonicalWsA = canonicalizeWorkspacePath(wsA);
    const wsALink = path.join(root, 'ws-a-link');
    fs.symlinkSync(wsA, wsALink, 'junction');
    const parentWildcard = `${path.dirname(canonicalWsA).replace(/\\/g, '/')}/*`;

    const conflictingCases: Array<{
      label: string;
      state: Record<string, unknown>;
      enablement: Record<string, unknown>;
    }> = [
      {
        label: 'global defaultActivation enabled',
        state: {
          version: 2,
          generation: 1,
          extensions: {
            [EXT_B_ID]: {
              name: 'ext-b',
              defaultActivation: 'enabled',
              workspaceOverrides: {},
            },
          },
        },
        enablement: {},
      },
      {
        label: 'workspaceOverrides targets wsA directly',
        state: {
          version: 2,
          generation: 1,
          extensions: {
            [EXT_B_ID]: {
              name: 'ext-b',
              defaultActivation: 'disabled',
              workspaceOverrides: { [canonicalWsA]: 'enabled' },
            },
          },
        },
        enablement: {},
      },
      {
        label: 'workspaceOverrides targets symlink alias of wsA',
        state: {
          version: 2,
          generation: 1,
          extensions: {
            [EXT_B_ID]: {
              name: 'ext-b',
              defaultActivation: 'disabled',
              workspaceOverrides: { [wsALink]: 'enabled' },
            },
          },
        },
        enablement: {},
      },
      {
        label: 'versionedExtensions targets wsA',
        state: {
          version: 2,
          generation: 1,
          extensions: {},
          versionedExtensions: {
            [EXT_A_VER_ID]: {
              name: 'ext-a',
              versionSlot: '2.0.0',
              defaultActivation: 'disabled',
              workspaceOverrides: { [canonicalWsA]: 'enabled' },
            },
          },
        },
        enablement: {},
      },
      {
        label: 'skillWorkspaceOverrides targets wsA',
        state: {
          version: 2,
          generation: 1,
          extensions: {
            [EXT_B_ID]: {
              name: 'ext-b',
              defaultActivation: 'disabled',
              workspaceOverrides: {},
              skillWorkspaceOverrides: { [canonicalWsA]: { s1: false } },
            },
          },
        },
        enablement: {},
      },
      {
        label: 'legacyPathRules parent wildcard matches wsA',
        state: {
          version: 2,
          generation: 1,
          extensions: {
            [EXT_B_ID]: {
              name: 'ext-b',
              defaultActivation: 'disabled',
              workspaceOverrides: {},
              legacyPathRules: [parentWildcard],
            },
          },
        },
        enablement: {},
      },
      {
        label: 'primary policy matches pinned extension name',
        state: {
          version: 2,
          generation: 1,
          extensions: {
            [EXT_B_ID]: {
              name: 'ext-a',
              defaultActivation: 'disabled',
              workspaceOverrides: {},
            },
          },
        },
        enablement: {},
      },
      {
        label: 'extension-enablement enables ext-b on wsA',
        state: { version: 2, generation: 1, extensions: {} },
        enablement: {
          'ext-b': {
            overrides: ['!/*', `${canonicalWsA.replace(/\\/g, '/')}/`],
          },
        },
      },
      {
        label: 'extension-enablement disables pinned ext-a',
        state: { version: 2, generation: 1, extensions: {} },
        enablement: {
          'ext-a': {
            overrides: ['!*'],
          },
        },
      },
      {
        label: 'extension-enablement enables ext-b via parent wildcard',
        state: { version: 2, generation: 1, extensions: {} },
        enablement: {
          'ext-b': {
            overrides: ['!/*', parentWildcard],
          },
        },
      },
      {
        label: 'malformed policy fails closed',
        state: {
          version: 2,
          generation: 1,
          extensions: {
            [EXT_B_ID]: {
              name: 'ext-b',
              defaultActivation: 'disabled',
              workspaceOverrides: { [wsB]: 'bogus' },
            },
          },
        },
        enablement: {},
      },
      {
        label: 'unsupported state version fails closed',
        state: {
          version: 3,
          generation: 1,
          extensions: {},
        },
        enablement: {},
      },
    ];

    for (const tc of conflictingCases) {
      writeGlobalState(tc.state, tc.enablement);
      const res = catalog.buildExtensionCacheSnapshot({
        matched,
        snapshot,
        workspaceDir: wsA,
        isWorkspaceTrusted: true,
      });
      expect({ label: tc.label, res }).toEqual({ label: tc.label, res: null });
    }
  });
});
