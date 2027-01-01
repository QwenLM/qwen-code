/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACP_STANDBY_BIND_MARKER,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
  PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { initializeExtensionsWithWorkspaceCache } from '@qwen-code/qwen-code-core/config/workspace-session-cache.js';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { ExtensionStore } from '@qwen-code/qwen-code-core/extension/extension-store.js';
import { bumpExtensionMutationEpoch } from '@qwen-code/qwen-code-core/extension/workspace-extension-cache.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  consumeColdDirectBindBootstrapEnv,
  maybeAwaitAcpStandbyBind,
} from '../acp-standby-handoff.js';
import {
  createAcpCompiledIndexRuntime,
  prepareStandbyCache,
  reloadCompiledIndex,
} from './compiled-index-control.js';

const [SHA_1, SHA_2] = ['1'.repeat(64), '2'.repeat(64)];
const SETTINGS = { merged: { general: { language: 'en' } } } as LoadedSettings;

describe('ACP compiled extension index standby handoff, cache, and reload RPC', () => {
  let root: string;
  let qwenHome: string;
  let storeDir: string;
  let casRoot: string;
  let workspaceDir: string;
  let otherWorkspaceDir: string;
  let prevQwenHome: string | undefined;
  let prevRuntimeBaseDir: string;

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'acp-compiled-idx-')),
    );
    qwenHome = path.join(root, 'qwen-home');
    storeDir = path.join(qwenHome, 'extension-store');
    casRoot = path.join(qwenHome, 'extensions-cas');
    workspaceDir = path.join(root, 'ws-a');
    otherWorkspaceDir = path.join(root, 'ws-b');
    for (const d of [storeDir, casRoot, workspaceDir, otherWorkspaceDir])
      fs.mkdirSync(d, { recursive: true });
    prevQwenHome = process.env['QWEN_HOME'];
    prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevQwenHome;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeIdx = (rev: string, sha256: string, version = '1.0.0') => {
    const casDir = path.join(casRoot, sha256);
    fs.mkdirSync(casDir, { recursive: true });
    fs.writeFileSync(
      path.join(casDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'ext-one', version }),
    );
    const file = path.join(storeDir, `compiled-index.${rev}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        rev,
        generatedAt: '2026-12-26T00:00:00Z',
        extensions: [{ name: 'ext-one', version, sha256, casPath: casDir }],
      }),
    );
    const current = path.join(storeDir, 'compiled-index.current.json');
    fs.rmSync(current, { force: true });
    fs.symlinkSync(path.basename(file), current);
    return current;
  };

  it('forwards validated compiledIndexPath and extensionPins and drops malformed pin lists', async () => {
    const token = 'a'.repeat(64);
    const indexPath = path.join(storeDir, 'compiled-index.current.json');
    const pin = { name: 'ext-one', version: '1.0.0', sha256: SHA_1 };
    const runFrame = (extensionPins: unknown) => {
      const stdin = new PassThrough();
      stdin.write(
        `${JSON.stringify({
          [ACP_STANDBY_BIND_MARKER]: 1,
          token,
          cwd: workspaceDir,
          standbyOnlyLightweightBootstrap: true,
          compiledIndexPath: indexPath,
          extensionPins,
        })}\n`,
      );
      return maybeAwaitAcpStandbyBind({
        env: { [PRIVATE_ACP_STANDBY_TOKEN_ENV]: token },
        argv: ['node', 'cli', '--acp'],
        stdin,
        stdout: new PassThrough(),
        preloadModules: async () => {},
        chdir: () => {},
        resetProfiler: () => {},
        onSignal: () => () => {},
        exit: (c) => {
          throw new Error(`exit:${c}`);
        },
      });
    };
    expect(await runFrame([pin])).toEqual({
      standbyOnlyLightweightBootstrap: true,
      conversationsRuntime: false,
      compiledIndexPath: indexPath,
      extensionPins: [pin],
    });
    expect(await runFrame([pin, { bad: true }])).toEqual({
      standbyOnlyLightweightBootstrap: true,
      conversationsRuntime: false,
      compiledIndexPath: indexPath,
    });
  });

  it('serves L1 extension cache on matching pins, falls back cleanly, and reloads atomically via RPC', () => {
    const idx1 = writeIdx('rev1', SHA_1, '1.0.0');
    const warn = vi.fn();
    const rt = createAcpCompiledIndexRuntime({
      boundWorkspaceCwd: workspaceDir,
      settings: SETTINGS,
      compiledIndexPath: idx1,
      extensionPins: [{ name: 'ext-one', version: '1.0.0', sha256: SHA_1 }],
      debugLogger: { warn },
    });
    expect(warn).not.toHaveBeenCalled();

    const dims = {
      cwd: workspaceDir,
      safeMode: false,
      bareMode: false,
      runtimeBaseDir: qwenHome,
      isTrustedFolder: true,
    };
    const snap = rt.workspaceSessionCache.getExtensionSnapshot(dims);
    expect(snap?.compiledCatalog?.rev).toBe('rev1');
    const mgr = new ExtensionManager({
      workspaceDir,
      isWorkspaceTrusted: true,
    });
    expect(mgr.hydrateFromCacheSnapshot(snap!)).toBe(true);
    expect(mgr.getLoadedExtensions().map((e) => e.name)).toEqual(['ext-one']);

    for (const miss of [
      { ...dims, cwd: otherWorkspaceDir },
      { ...dims, safeMode: true },
      { ...dims, bareMode: true },
    ]) {
      expect(
        rt.workspaceSessionCache.getExtensionSnapshot(miss),
      ).toBeUndefined();
    }

    // Invalid reload fails closed with -32602 and preserves rev1.
    const fakeCfg = { getTargetDir: () => workspaceDir } as unknown as Config;
    const rpc = (
      cache: typeof rt.workspaceSessionCache,
      params: Record<string, unknown>,
    ) =>
      reloadCompiledIndex(cache, fakeCfg, SETTINGS, params, { warn: vi.fn() });
    expect(() =>
      rpc(rt.workspaceSessionCache, {
        compiledIndexPath: path.join(root, 'outside.json'),
      }),
    ).toThrow(/INDEX_CONTAINMENT_VIOLATION/);
    expect(rt.catalog.getSnapshot()?.rev).toBe('rev1');

    // Valid reload swaps to rev2 and invalidates stale cached snapshot; pin mismatch falls back.
    const idx2 = writeIdx('rev2', SHA_2, '2.0.0');
    expect(rpc(rt.workspaceSessionCache, { compiledIndexPath: idx2 })).toEqual({
      accepted: true,
      rev: 'rev2',
    });
    expect(rt.workspaceSessionCache.getExtensionSnapshot(dims)).toBeUndefined();

    // C3: restorePrevious atomically restores rev1 (and undefined on empty child) and invalidates cache.
    expect(() =>
      rpc(rt.workspaceSessionCache, {
        restorePrevious: true,
        compiledIndexPath: idx2,
      }),
    ).toThrow(/restorePrevious/);
    expect(rpc(rt.workspaceSessionCache, { restorePrevious: true })).toEqual({
      accepted: true,
      restored: true,
      rev: 'rev1',
    });
    expect(
      rt.workspaceSessionCache.getExtensionSnapshot(dims)?.compiledCatalog?.rev,
    ).toBe('rev1');
    expect(rpc(rt.workspaceSessionCache, { restorePrevious: true })).toEqual({
      accepted: true,
      restored: false,
    });

    const emptyRt = createAcpCompiledIndexRuntime({
      boundWorkspaceCwd: workspaceDir,
      settings: SETTINGS,
      debugLogger: { warn: vi.fn() },
    });
    expect(
      rpc(emptyRt.workspaceSessionCache, { compiledIndexPath: idx2 }),
    ).toEqual({ accepted: true, rev: 'rev2' });
    expect(
      rpc(emptyRt.workspaceSessionCache, { restorePrevious: true }),
    ).toEqual({ accepted: true, restored: true });
    expect(emptyRt.catalog.getSnapshot()).toBeUndefined();

    // C4: extensionMutationEpoch bump & non-empty state.json both force disk fallback.
    bumpExtensionMutationEpoch();
    rt.workspaceSessionCache.invalidateExtensions();
    expect(rt.workspaceSessionCache.getExtensionSnapshot(dims)).toBeUndefined();

    const rtState = createAcpCompiledIndexRuntime({
      boundWorkspaceCwd: workspaceDir,
      settings: SETTINGS,
      compiledIndexPath: writeIdx('rev3', SHA_1, '1.0.0'),
      extensionPins: [{ name: 'ext-one', version: '1.0.0', sha256: SHA_1 }],
      debugLogger: { warn: vi.fn() },
    });
    expect(
      rtState.workspaceSessionCache.getExtensionSnapshot(dims)?.compiledCatalog
        ?.rev,
    ).toBe('rev3');
    const stFile = path.join(storeDir, 'state.json');
    fs.writeFileSync(
      stFile,
      JSON.stringify({
        version: 2,
        generation: 2,
        extensions: {
          e1: {
            name: 'ext-one',
            defaultActivation: 'disabled',
            workspaceOverrides: {},
          },
        },
      }),
    );
    rtState.workspaceSessionCache.invalidateExtensions();
    expect(
      rtState.workspaceSessionCache.getExtensionSnapshot(dims),
    ).toBeUndefined();
    fs.rmSync(stFile, { force: true });

    // Workspace-local .qwen/extensions.json override & corrupt initial index fall back cleanly.
    fs.mkdirSync(path.join(workspaceDir, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, '.qwen', 'extensions.json'),
      JSON.stringify({ extensions: [] }),
    );
    rtState.workspaceSessionCache.invalidateExtensions();
    expect(
      rtState.workspaceSessionCache.getExtensionSnapshot(dims),
    ).toBeUndefined();

    const warnCorrupt = vi.fn();
    const fb = createAcpCompiledIndexRuntime({
      boundWorkspaceCwd: workspaceDir,
      settings: SETTINGS,
      compiledIndexPath: path.join(storeDir, 'missing.json'),
      extensionPins: [{ name: 'ext-one', version: '2.0.0', sha256: SHA_2 }],
      debugLogger: { warn: warnCorrupt },
    });
    expect(warnCorrupt).toHaveBeenCalledTimes(1);
    expect(fb.catalog.getSnapshot()).toBeUndefined();
  });

  it('consumes, scrubs, and applies cold-fallback direct-bind compiledIndexPath and extensionPins', () => {
    const idx1 = writeIdx('rev1', SHA_1, '1.0.0');
    const pin = { name: 'ext-one', version: '1.0.0', sha256: SHA_1 };
    const env: NodeJS.ProcessEnv = {
      [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]: JSON.stringify({
        standbyOnlyLightweightBootstrap: true,
        compiledIndexPath: idx1,
        extensionPins: [pin],
      }),
    };

    const parsed = consumeColdDirectBindBootstrapEnv(env, [
      'node',
      'cli',
      '--acp',
    ]);
    expect(env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();
    expect(parsed).toEqual({
      standbyOnlyLightweightBootstrap: true,
      compiledIndexPath: idx1,
      extensionPins: [pin],
    });

    const config = { getTargetDir: () => workspaceDir } as unknown as Config;
    const warn = vi.fn();
    const cache = prepareStandbyCache(config, SETTINGS, parsed, { warn });
    expect(warn).not.toHaveBeenCalled();
    const snap = cache?.getExtensionSnapshot({
      cwd: workspaceDir,
      safeMode: false,
      bareMode: false,
      runtimeBaseDir: qwenHome,
      isTrustedFolder: true,
    });
    expect(snap?.compiledCatalog?.rev).toBe('rev1');

    // Non-ACP, bare, or malformed payloads still scrub the env var and return undefined.
    const badEnv: NodeJS.ProcessEnv = {
      [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]: '{invalid',
    };
    expect(
      consumeColdDirectBindBootstrapEnv(badEnv, ['node', 'cli', '--acp']),
    ).toBeUndefined();
    expect(badEnv[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();

    const bareEnv: NodeJS.ProcessEnv = {
      [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]: JSON.stringify({
        compiledIndexPath: idx1,
      }),
    };
    expect(
      consumeColdDirectBindBootstrapEnv(bareEnv, [
        'node',
        'cli',
        '--acp',
        '--bare',
      ]),
    ).toBeUndefined();
    expect(bareEnv[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();
  });

  it('retains standby-bound compiled extension pins across new/reloaded sessions and refresh when a sibling workspace writes global state.json', async () => {
    const idx1 = writeIdx('rev-multi', SHA_1, '1.0.0');
    const pins = [{ name: 'ext-one', version: '1.0.0', sha256: SHA_1 }];
    const dimsA = {
      cwd: workspaceDir,
      safeMode: false,
      bareMode: false,
      runtimeBaseDir: qwenHome,
      isTrustedFolder: true,
    };

    const rtA = createAcpCompiledIndexRuntime({
      boundWorkspaceCwd: workspaceDir,
      settings: SETTINGS,
      compiledIndexPath: idx1,
      extensionPins: pins,
      debugLogger: { warn: vi.fn() },
    });

    // Session 1 on Workspace A hydrates ext-one from the compiled catalog.
    const session1Mgr = new ExtensionManager({
      workspaceDir,
      isWorkspaceTrusted: true,
    });
    await initializeExtensionsWithWorkspaceCache({
      extensionManager: session1Mgr,
      workspaceSessionCache: rtA.workspaceSessionCache,
      dimensions: dimsA,
    });
    expect(
      session1Mgr
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.name),
    ).toEqual(['ext-one']);

    // Sibling Workspace B installs ext-b via global ExtensionStore (simulating
    // another workspace on the same daemon writing shared state.json).
    const store = new ExtensionStore({
      extensionsDir: Storage.getUserExtensionsDir(),
      storeDir,
    });
    const stagingRoot = path.join(storeDir, 'staging');
    fs.mkdirSync(stagingRoot, { recursive: true });
    const stagingDir = fs.mkdtempSync(path.join(stagingRoot, 'stage-b-'));
    fs.writeFileSync(
      path.join(stagingDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'ext-b', version: '1.0.0' }),
    );
    await store.commitArtifact({
      operation: 'install',
      identity: {
        id: createHash('sha256').update('ext-b').digest('hex'),
        name: 'ext-b',
      },
      destinationDirectory: path.join(store.extensionsDir, 'ext-b'),
      stagingDirectory: stagingDir,
      initialActivation: {
        scope: 'workspace',
        workspacePath: otherWorkspaceDir,
      },
    });

    // Session 2 on the SAME standby runtime rebuilds the stale compiled
    // snapshot with updated state.json stamps instead of dropping ext-one.
    const session2Mgr = new ExtensionManager({
      workspaceDir,
      isWorkspaceTrusted: true,
    });
    await initializeExtensionsWithWorkspaceCache({
      extensionManager: session2Mgr,
      workspaceSessionCache: rtA.workspaceSessionCache,
      dimensions: dimsA,
    });
    expect(
      session2Mgr
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.name),
    ).toEqual(['ext-one']);

    // Session 3 on a freshly bound/reloaded runtime also retains ext-one.
    const rtAReloaded = createAcpCompiledIndexRuntime({
      boundWorkspaceCwd: workspaceDir,
      settings: SETTINGS,
      compiledIndexPath: idx1,
      extensionPins: pins,
      debugLogger: { warn: vi.fn() },
    });
    const session3Mgr = new ExtensionManager({
      workspaceDir,
      isWorkspaceTrusted: true,
    });
    await initializeExtensionsWithWorkspaceCache({
      extensionManager: session3Mgr,
      workspaceSessionCache: rtAReloaded.workspaceSessionCache,
      dimensions: dimsA,
    });
    expect(
      session3Mgr
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.name),
    ).toEqual(['ext-one']);

    // Live Session 1 also keeps ext-one on refreshCacheIfSourcesChanged().
    expect(await session1Mgr.refreshCacheIfSourcesChanged()).toBe(false);
    expect(
      session1Mgr
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.name),
    ).toEqual(['ext-one']);

    // Once Workspace A itself receives an override in global state.json,
    // both cached snapshot reuse and live refresh fall back cleanly to disk.
    await store.setWorkspaceActivation(
      {
        id: createHash('sha256').update('ext-b').digest('hex'),
        name: 'ext-b',
      },
      workspaceDir,
      'enabled',
    );
    expect(
      rtA.workspaceSessionCache.getExtensionSnapshot(dimsA),
    ).toBeUndefined();
    expect(await session1Mgr.refreshCacheIfSourcesChanged()).toBe(true);
    expect(
      session1Mgr
        .getLoadedExtensions()
        .filter((e) => e.isActive)
        .map((e) => e.name),
    ).toEqual(['ext-b']);
  });
});
