/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FSWatcher } from 'chokidar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionManagerCacheSnapshot } from '@qwen-code/qwen-code-core/extension/workspace-extension-cache.js';
import { getSharedSkillWatcherCountForTesting } from '@qwen-code/qwen-code-core/skills/shared-skill-watcher.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LoadedSettings } from '../../config/settings.js';
import {
  AcpWorkspaceSessionCache,
  reconcileSessionHooksBeforePublish,
} from './workspace-session-cache.js';

function createFakeWatcher(): FSWatcher & {
  close: ReturnType<typeof vi.fn>;
} {
  const emitter = new EventEmitter() as unknown as FSWatcher & {
    close: ReturnType<typeof vi.fn>;
  };
  emitter.close = vi.fn().mockResolvedValue(undefined);
  return emitter;
}

function makeFakeExtensionSnapshot(
  workspaceDir: string,
  tag: string,
): ExtensionManagerCacheSnapshot {
  return {
    mutationEpoch: 0,
    workspaceDir,
    configDir: '/tmp/ext',
    isWorkspaceTrusted: true,
    locale: 'en',
    enabledExtensionNamesOverride: [],
    lastSourceFingerprint: tag,
    watchedStamps: [],
    extensions: [],
    runtimeExtensionMcpServers: [],
    storeSnapshot: {
      version: 2,
      generation: 1,
      legacyProjectionHash: '',
      extensions: {},
    },
    workspaceManifest: null,
  };
}

function createRealLoadedSettings(root: string): {
  settings: LoadedSettings;
  userPath: string;
  workspacePath: string;
} {
  const systemPath = path.join(root, 'system.json');
  const systemDefaultsPath = path.join(root, 'system-defaults.json');
  const userPath = path.join(root, 'user-settings.json');
  const workspacePath = path.join(root, 'workspace-settings.json');
  const workspaceObj = {
    model: {
      preferences: {
        'qwen-oauth/qwen3-coder-plus': { contextWindow: 128000 },
      },
    },
  };
  fs.writeFileSync(userPath, JSON.stringify({ disableAllHooks: false }));
  fs.writeFileSync(workspacePath, JSON.stringify(workspaceObj));
  const settings = new LoadedSettings(
    { path: systemPath, originalSettings: {}, settings: {} },
    { path: systemDefaultsPath, originalSettings: {}, settings: {} },
    {
      path: userPath,
      originalSettings: { disableAllHooks: false },
      settings: { disableAllHooks: false },
    },
    {
      path: workspacePath,
      originalSettings: workspaceObj,
      settings: workspaceObj,
    },
    true,
    new Set(),
  );
  return { settings, userPath, workspacePath };
}

describe('AcpWorkspaceSessionCache', () => {
  let root: string;
  let workspaceA: string;
  let workspaceB: string;
  let symlinkA: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-ws-session-cache-'));
    workspaceA = path.join(root, 'wt-a');
    workspaceB = path.join(root, 'wt-b');
    symlinkA = path.join(root, 'wt-a-link');
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });
    fs.symlinkSync(workspaceA, symlinkA);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('partitions extension snapshots by canonical cwd and security-critical dimensions', () => {
    const cache = new AcpWorkspaceSessionCache();
    const baseDims = {
      cwd: workspaceA,
      safeMode: false,
      bareMode: false,
      runtimeBaseDir: path.join(root, 'runtime-1'),
      isTrustedFolder: true,
    };
    const snapA = makeFakeExtensionSnapshot(workspaceA, 'snap-a');
    cache.setExtensionSnapshot(baseDims, snapA);

    // Same workspace & symlink alias hit the exact same entry.
    expect(cache.getExtensionSnapshot(baseDims)).toBe(snapA);
    expect(cache.getExtensionSnapshot({ ...baseDims, cwd: symlinkA })).toBe(
      snapA,
    );

    // Different worktree cwd or any security dimension strictly misses.
    expect(
      cache.getExtensionSnapshot({ ...baseDims, cwd: workspaceB }),
    ).toBeUndefined();
    expect(
      cache.getExtensionSnapshot({ ...baseDims, safeMode: true }),
    ).toBeUndefined();
    expect(
      cache.getExtensionSnapshot({ ...baseDims, bareMode: true }),
    ).toBeUndefined();
    expect(
      cache.getExtensionSnapshot({
        ...baseDims,
        runtimeBaseDir: path.join(root, 'runtime-2'),
      }),
    ).toBeUndefined();
    expect(
      cache.getExtensionSnapshot({ ...baseDims, isTrustedFolder: false }),
    ).toBeUndefined();

    cache.invalidateExtensions();
    expect(cache.getExtensionSnapshot(baseDims)).toBeUndefined();
  });

  it('shares a single ref-counted skill watcher across sessions and releases on last close or dispose', () => {
    const cache = new AcpWorkspaceSessionCache();
    const skillsDir = path.join(workspaceA, '.qwen', 'skills');
    const skillsAlias = path.join(symlinkA, '.qwen', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });

    const watcher = createFakeWatcher();
    const createWatcher = vi.fn(() => watcher);
    const onChange1 = vi.fn();
    const onChange2 = vi.fn();

    const lease1 = cache.acquireSkillWatcher(
      skillsDir,
      onChange1,
      createWatcher,
    )!;
    const lease2 = cache.acquireSkillWatcher(
      skillsAlias,
      onChange2,
      createWatcher,
    )!;

    expect(createWatcher).toHaveBeenCalledTimes(1);
    expect(getSharedSkillWatcherCountForTesting()).toBe(1);
    expect(cache.getActiveSkillWatcherLeaseCount()).toBe(2);

    watcher.emit('all', 'change', path.join(skillsDir, 'demo', 'SKILL.md'));
    expect(onChange1).toHaveBeenCalledTimes(1);
    expect(onChange2).toHaveBeenCalledTimes(1);

    // Closing session 1 keeps the shared watcher alive for session 2.
    lease1.release();
    expect(cache.getActiveSkillWatcherLeaseCount()).toBe(1);
    expect(watcher.close).not.toHaveBeenCalled();

    // Disposing the cache releases the last active lease and closes the watcher.
    cache.dispose();
    expect(cache.getActiveSkillWatcherLeaseCount()).toBe(0);
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);

    // Double-release is idempotent.
    lease2.release();
    expect(watcher.close).toHaveBeenCalledTimes(1);
  });

  it('validates real LoadedSettings and .env stamps and invalidates immediately on disk edits', () => {
    const cache = new AcpWorkspaceSessionCache();
    const { settings, userPath, workspacePath } =
      createRealLoadedSettings(root);
    const revisions = {
      providerReloadRevision: 1,
      generatedUiReloadRevision: 2,
      hooksReloadRevision: 3,
      modelPreferencesReloadRevision: 4,
    };

    const snapshot = cache.captureSettingsSnapshot(
      settings,
      workspaceA,
      revisions,
    );
    expect(snapshot.settingsFilesStamp).toBeDefined();
    expect(cache.isSettingsFilesUnchanged(settings, snapshot)).toBe(true);

    // Editing user settings on disk immediately invalidates the stamp.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(userPath, JSON.stringify({ disableAllHooks: true }));
    expect(cache.isSettingsFilesUnchanged(settings, snapshot)).toBe(false);

    // Re-capture, then edit workspace settings -> invalidates.
    const snapshot2 = cache.captureSettingsSnapshot(
      settings,
      workspaceA,
      revisions,
    );
    expect(cache.isSettingsFilesUnchanged(settings, snapshot2)).toBe(true);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      workspacePath,
      JSON.stringify({ model: { preferences: { default: 'other-model' } } }),
    );
    expect(cache.isSettingsFilesUnchanged(settings, snapshot2)).toBe(false);

    // Mock plain-object settings fail closed (never treated as unchanged).
    const mockSettings = {
      merged: {},
      user: { path: userPath },
      workspace: { path: workspacePath },
    } as unknown as LoadedSettings;
    const mockSnapshot = cache.captureSettingsSnapshot(
      mockSettings,
      workspaceA,
      revisions,
    );
    expect(mockSnapshot.settingsFilesStamp).toBeUndefined();
    expect(cache.isSettingsFilesUnchanged(mockSettings, mockSnapshot)).toBe(
      false,
    );

    // Own-workspace .env stamp tracks creation & edits cleanly.
    const envPath = path.join(workspaceA, '.env');
    fs.writeFileSync(envPath, 'FOO=1\n');
    const envStamp1 = cache.computeOwnWorkspaceEnvStamp(workspaceA, settings)!;
    expect(envStamp1).toBeDefined();
    expect(cache.isOwnWorkspaceEnvApplied(workspaceA, envStamp1)).toBe(false);
    cache.markOwnWorkspaceEnvApplied(workspaceA, envStamp1);
    expect(cache.isOwnWorkspaceEnvApplied(workspaceA, envStamp1)).toBe(true);
    expect(cache.isOwnWorkspaceEnvApplied(symlinkA, envStamp1)).toBe(true);
    expect(cache.isOwnWorkspaceEnvApplied(workspaceB, envStamp1)).toBe(false);

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(envPath, 'FOO=2\n');
    const envStamp2 = cache.computeOwnWorkspaceEnvStamp(workspaceA, settings)!;
    expect(envStamp2).not.toBe(envStamp1);
    expect(cache.isOwnWorkspaceEnvApplied(workspaceA, envStamp2)).toBe(false);

    // reloadEnvironment owns one process-wide snapshot: applying a nested
    // directory's env replaces the root directory's applied stamp, so returning
    // to the root directory triggers a reload instead of reusing stale env.
    const nestedDir = path.join(workspaceA, 'packages', 'app');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, '.env'), 'FOO=sub\n');
    const nestedStamp = cache.computeOwnWorkspaceEnvStamp(nestedDir, settings)!;
    expect(nestedStamp).toBeDefined();
    expect(nestedStamp).not.toBe(envStamp2);
    cache.markOwnWorkspaceEnvApplied(workspaceA, envStamp2);
    expect(cache.isOwnWorkspaceEnvApplied(workspaceA, envStamp2)).toBe(true);
    cache.markOwnWorkspaceEnvApplied(nestedDir, nestedStamp);
    expect(cache.isOwnWorkspaceEnvApplied(nestedDir, nestedStamp)).toBe(true);
    expect(cache.isOwnWorkspaceEnvApplied(workspaceA, envStamp2)).toBe(false);
    cache.markOwnWorkspaceEnvApplied(workspaceA, envStamp2);
    expect(cache.isOwnWorkspaceEnvApplied(workspaceA, envStamp2)).toBe(true);
    expect(cache.isOwnWorkspaceEnvApplied(nestedDir, nestedStamp)).toBe(false);
    cache.invalidateOwnWorkspaceEnv();
    expect(cache.isOwnWorkspaceEnvApplied(workspaceA, envStamp2)).toBe(false);
  });
});

describe('workspace session cache review regressions', () => {
  let root: string;
  let workspace: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-cache-review-'));
    workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, '.env'), 'FOO=root\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function settingsWith(user: Record<string, unknown>, workspaceObj: unknown) {
    const userPath = path.join(root, 'user.json');
    const workspacePath = path.join(workspace, '.qwen', 'settings.json');
    fs.mkdirSync(path.dirname(workspacePath), { recursive: true });
    fs.writeFileSync(userPath, JSON.stringify(user));
    fs.writeFileSync(workspacePath, JSON.stringify(workspaceObj));
    return new LoadedSettings(
      {
        path: path.join(root, 'system.json'),
        originalSettings: {},
        settings: {},
      },
      {
        path: path.join(root, 'defaults.json'),
        originalSettings: {},
        settings: {},
      },
      { path: userPath, originalSettings: user, settings: user },
      {
        path: workspacePath,
        originalSettings: workspaceObj as never,
        settings: workspaceObj as never,
      },
      true,
      new Set(),
    );
  }

  it('changes the env stamp when advanced.excludedEnvVars changes', () => {
    const cache = new AcpWorkspaceSessionCache();
    const before = settingsWith({}, {});
    const stampBefore = cache.computeOwnWorkspaceEnvStamp(workspace, before)!;
    expect(stampBefore).toBeDefined();

    const after = settingsWith({ advanced: { excludedEnvVars: ['FOO'] } }, {});
    const stampAfter = cache.computeOwnWorkspaceEnvStamp(workspace, after)!;
    // reloadEnvironment() filters .env keys through this list, so the applied
    // environment changes without any env file changing.
    expect(stampAfter).not.toBe(stampBefore);
  });

  it('re-reads model preferences when their revision advances during hook reload', async () => {
    const cache = new AcpWorkspaceSessionCache();
    const prefs = (contextWindow: number) => ({
      model: {
        preferences: { 'qwen-oauth/qwen3-coder-plus': { contextWindow } },
      },
    });
    const settings = settingsWith({ disableAllHooks: false }, prefs(128000));
    const snapshot = cache.captureSettingsSnapshot(settings, workspace, {
      providerReloadRevision: 0,
      generatedUiReloadRevision: 0,
      hooksReloadRevision: 0,
      modelPreferencesReloadRevision: 0,
    });

    let preferencesRevision = 0;
    const config = {
      storage: { getProjectRoot: () => workspace },
      getHookSystem: () => undefined,
      isHookSystemInitializing: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      getTopTierMcpServers: () => ({}),
      setHooksFromSettings: vi.fn(),
      setProjectHooksApproval: vi.fn(),
      getDisableAllHooks: () => false,
      // The preference edit lands while the hook reload is still awaited.
      setDisableAllHooks: vi.fn(async () => {
        fs.writeFileSync(
          path.join(workspace, '.qwen', 'settings.json'),
          JSON.stringify(prefs(256000)),
        );
        preferencesRevision += 1;
      }),
      usesWorkspaceModelPreferences: () => true,
    } as unknown as Config;

    const handle = await reconcileSessionHooksBeforePublish({
      config,
      settings,
      workspaceSessionCache: cache,
      settingsSnapshot: snapshot,
      // A revision mismatch forces the slow path so the memo is populated.
      currentHooksReloadRevision: 1,
      getModelPreferencesReloadRevision: () => preferencesRevision,
    });

    const applied: number[] = [];
    handle.applyModelPreferences((model) => {
      applied.push(
        model?.preferences?.['qwen-oauth/qwen3-coder-plus']?.contextWindow ?? 0,
      );
    });
    expect(applied).toEqual([256000]);
  });

  it('rechecks settings file stamps across the awaited hook reload without a revision bump', async () => {
    const cache = new AcpWorkspaceSessionCache();
    const prefs = (contextWindow: number) => ({
      model: {
        preferences: { 'qwen-oauth/qwen3-coder-plus': { contextWindow } },
      },
    });
    const settings = settingsWith({ disableAllHooks: false }, prefs(128000));
    const snapshot = cache.captureSettingsSnapshot(settings, workspace, {
      providerReloadRevision: 0,
      generatedUiReloadRevision: 0,
      hooksReloadRevision: 0,
      modelPreferencesReloadRevision: 0,
    });

    const config = {
      storage: { getProjectRoot: () => workspace },
      getHookSystem: () => undefined,
      isHookSystemInitializing: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      getTopTierMcpServers: () => ({}),
      setHooksFromSettings: vi.fn(),
      setProjectHooksApproval: vi.fn(),
      getDisableAllHooks: () => false,
      // Direct file save while the hook reload is awaited; no revision bump.
      setDisableAllHooks: vi.fn(async () => {
        fs.writeFileSync(
          path.join(workspace, '.qwen', 'settings.json'),
          JSON.stringify(prefs(256000)),
        );
      }),
      usesWorkspaceModelPreferences: () => true,
    } as unknown as Config;

    const handle = await reconcileSessionHooksBeforePublish({
      config,
      settings,
      workspaceSessionCache: cache,
      settingsSnapshot: snapshot,
      currentHooksReloadRevision: 1,
      getModelPreferencesReloadRevision: () => 0,
    });

    const applied: number[] = [];
    handle.applyModelPreferences((model) => {
      applied.push(
        model?.preferences?.['qwen-oauth/qwen3-coder-plus']?.contextWindow ?? 0,
      );
    });
    expect(applied).toEqual([256000]);
  });
});
