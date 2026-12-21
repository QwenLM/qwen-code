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
import { LoadedSettings } from '../../config/settings.js';
import { AcpWorkspaceSessionCache } from './workspace-session-cache.js';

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
