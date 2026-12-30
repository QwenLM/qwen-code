/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { maybeRunAutoSkillCuratorMock, cleanupStaleAgentWorktreesMock } =
  vi.hoisted(() => ({
    maybeRunAutoSkillCuratorMock: vi
      .fn()
      .mockResolvedValue({ status: 'skipped' }),
    cleanupStaleAgentWorktreesMock: vi.fn().mockResolvedValue(0),
  }));

vi.mock('../skills/skill-curator.js', () => ({
  maybeRunAutoSkillCurator: maybeRunAutoSkillCuratorMock,
}));

vi.mock('../services/worktreeCleanup.js', () => ({
  cleanupStaleAgentWorktrees: cleanupStaleAgentWorktreesMock,
}));

import { Config } from './config.js';
import { enableDeferredConfigWatchers } from './deferred-watchers.js';
import { AuthType } from '../core/contentGenerator.js';
import { HookSystem } from '../hooks/hookSystem.js';
import { SkillManager } from '../skills/skill-manager.js';

describe('deferred config watchers & setTools dedup', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-watchers-'));
    maybeRunAutoSkillCuratorMock.mockClear();
    cleanupStaleAgentWorktreesMock.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defers SkillManager watchers, curator, and stale worktree sweep until enableDeferredConfigWatchers()', async () => {
    const worktreesDir = path.join(tmpDir, '.qwen', 'worktrees');
    fs.mkdirSync(worktreesDir, { recursive: true });
    const startWatchingSpy = vi
      .spyOn(SkillManager.prototype, 'startWatching')
      .mockResolvedValue();
    const refreshCacheSpy = vi.spyOn(SkillManager.prototype, 'refreshCache');
    const armWatchersSpy = vi
      .spyOn(SkillManager.prototype, 'armWatchersIfCached')
      .mockResolvedValue();
    const enableHookWatchingSpy = vi
      .spyOn(HookSystem.prototype, 'enableFileWatching')
      .mockResolvedValue();

    const config = new Config({
      sessionId: 'deferred-session-1',
      targetDir: tmpDir,
      cwd: tmpDir,
      debugMode: false,
      model: 'qwen3-coder-plus',
      trustedFolder: true,
      enableAutoSkill: true,
    });

    await config.initialize({
      skipLlmInitialization: true,
      skipMcpDiscovery: true,
      skipFileWatching: true,
      deferSkillWatching: true,
      deferBackgroundScans: true,
    });

    expect(startWatchingSpy).not.toHaveBeenCalled();
    expect(refreshCacheSpy).toHaveBeenCalledTimes(1);
    expect(maybeRunAutoSkillCuratorMock).not.toHaveBeenCalled();
    expect(cleanupStaleAgentWorktreesMock).not.toHaveBeenCalled();

    await enableDeferredConfigWatchers(config);
    await vi.waitFor(() => {
      expect(cleanupStaleAgentWorktreesMock).toHaveBeenCalledTimes(1);
    });
    expect(armWatchersSpy).toHaveBeenCalledTimes(1);
    expect(enableHookWatchingSpy).toHaveBeenCalledTimes(1);
    expect(maybeRunAutoSkillCuratorMock).toHaveBeenCalledTimes(1);

    // Second call must not re-run one-shot background scans.
    await enableDeferredConfigWatchers(config);
    expect(maybeRunAutoSkillCuratorMock).toHaveBeenCalledTimes(1);
    expect(cleanupStaleAgentWorktreesMock).toHaveBeenCalledTimes(1);
  });

  it('SkillManager.armWatchersIfCached arms watchers and reconciles with reuseDiscovery once', async () => {
    const skillsDir = path.join(tmpDir, '.qwen', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    const acquireWatcher = vi.fn(() => ({ release: vi.fn() }));
    const configShim = {
      isSafeMode: () => false,
      getBareMode: () => false,
      getProjectRoot: () => tmpDir,
      getActiveExtensions: () => [],
      getDisabledSkillLevels: () => new Set(),
      getShellExecutionSandbox: () => undefined,
      isSkillEnabled: () => true,
    } as unknown as Config;

    const manager = new SkillManager(configShim, acquireWatcher);
    await manager.refreshCache();
    expect(acquireWatcher).not.toHaveBeenCalled();

    const refreshSpy = vi.spyOn(manager, 'refreshCache');
    await manager.armWatchersIfCached();
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).toHaveBeenCalledWith({
      reuseDiscovery: true,
      preserveActivations: true,
    });
    expect(acquireWatcher).toHaveBeenCalled();

    const callCount = acquireWatcher.mock.calls.length;
    await manager.armWatchersIfCached();
    expect(acquireWatcher).toHaveBeenCalledTimes(callCount);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    manager.stopWatching();
  });

  it('skips redundant llmClient.setTools() on initial refreshAuth when web_search registration is unchanged', async () => {
    const config = new Config({
      sessionId: 'dedup-tools-session',
      targetDir: tmpDir,
      cwd: tmpDir,
      debugMode: false,
      model: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      generationConfig: {
        apiKey: 'test-key',
        baseUrl: 'https://example.invalid/v1',
      },
      trustedFolder: true,
      webSearch: { enabled: false },
      excludeTools: ['agent'],
    });
    await config.initialize({
      skipLlmInitialization: true,
      skipMcpDiscovery: true,
      skipHooks: true,
      skipSkillManager: true,
      lenientToolWarmup: true,
      deferBackgroundScans: true,
    });
    const setTools = vi.fn().mockResolvedValue(undefined);
    let toolsSet = true;
    (config as unknown as { llmClient: unknown }).llmClient = {
      setTools,
      hasSetTools: () => toolsSet,
    };

    await config.refreshAuth(AuthType.USE_OPENAI, true);
    expect(setTools).not.toHaveBeenCalled();

    // Non-initial auth refresh still updates tools.
    await config.refreshAuth(AuthType.USE_OPENAI, false);
    expect(setTools).toHaveBeenCalledTimes(1);

    // Initial auth refresh with hasSetTools() === false also updates tools.
    toolsSet = false;
    await config.refreshAuth(AuthType.USE_OPENAI, true);
    expect(setTools).toHaveBeenCalledTimes(2);
  });

  it('anchors runAutoSkillCuratorForConfig to workspace storage root for subdirectory sessions but keeps worktrees isolated', async () => {
    const wsRoot = fs.realpathSync(tmpDir);
    const subdir = path.join(wsRoot, 'sessions', 's1');
    const worktree = path.join(wsRoot, '.qwen', 'worktrees', 'wt-1');
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });

    const subdirConfig = new Config({
      sessionId: 'curator-subdir',
      targetDir: subdir,
      storageTargetDir: wsRoot,
      cwd: subdir,
      debugMode: false,
      model: 'qwen3-coder-plus',
      trustedFolder: true,
      enableAutoSkill: true,
    });
    await subdirConfig.initialize({
      skipLlmInitialization: true,
      skipMcpDiscovery: true,
      skipFileWatching: true,
      deferSkillWatching: true,
      deferBackgroundScans: true,
    });
    await enableDeferredConfigWatchers(subdirConfig);
    expect(maybeRunAutoSkillCuratorMock).toHaveBeenCalledWith(wsRoot);

    maybeRunAutoSkillCuratorMock.mockClear();

    const wtConfig = new Config({
      sessionId: 'curator-wt',
      targetDir: worktree,
      storageTargetDir: wsRoot,
      cwd: worktree,
      debugMode: false,
      model: 'qwen3-coder-plus',
      trustedFolder: true,
      enableAutoSkill: true,
    });
    await wtConfig.initialize({
      skipLlmInitialization: true,
      skipMcpDiscovery: true,
      skipFileWatching: true,
      deferSkillWatching: true,
      deferBackgroundScans: true,
    });
    await enableDeferredConfigWatchers(wtConfig);
    expect(maybeRunAutoSkillCuratorMock).toHaveBeenCalledWith(worktree);
  });
});
