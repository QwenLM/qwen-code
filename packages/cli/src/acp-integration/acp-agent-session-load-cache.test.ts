/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  bindRestoreMocks,
  makeRestoreInnerConfig,
  spawnAgent,
  mockConfig,
} from './__tests__/acp-restore-fixture.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LoadedSettings,
  loadSettings,
  reloadEnvironment,
  type Settings,
} from '@qwen-code/settings/config/settings.js';
import type {
  Config,
  ConfigInitializeOptions,
} from '@qwen-code/qwen-code-core';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { loadCliConfig } from '../config/config.js';
import { Session } from './session/Session.js';

function createRealDiskSettings(
  root: string,
  options: {
    disableAllHooks?: boolean;
    modelKey?: string;
    contextWindow?: number;
    visionModel?: string;
    fastModel?: string;
    workspaceDir?: string;
  } = {},
): {
  settings: LoadedSettings;
  userPath: string;
  workspacePath: string;
} {
  const systemPath = path.join(root, 'system.json');
  const systemDefaultsPath = path.join(root, 'system-defaults.json');
  const userPath = path.join(root, 'user-settings.json');
  fs.mkdirSync(root, { recursive: true });
  const workspaceRoot = options.workspaceDir ?? root;
  const workspaceQwenDir = path.join(workspaceRoot, '.qwen');
  fs.mkdirSync(workspaceQwenDir, { recursive: true });
  const workspacePath = path.join(workspaceQwenDir, 'settings.json');
  const userObj = {
    disableAllHooks: options.disableAllHooks ?? false,
    ...(options.visionModel ? { visionModel: options.visionModel } : {}),
  };
  const modelSettings = {
    model: {
      preferences: {
        [options.modelKey ?? 'qwen-oauth/qwen3-coder-plus']: {
          contextWindow: options.contextWindow ?? 128000,
        },
      },
    },
  };
  const workspaceObj = (
    options.fastModel
      ? { ...modelSettings, fastModel: options.fastModel }
      : modelSettings
  ) as Settings;
  fs.writeFileSync(userPath, JSON.stringify(userObj));
  fs.writeFileSync(workspacePath, JSON.stringify(workspaceObj));

  const settings = new LoadedSettings(
    { path: systemPath, originalSettings: {}, settings: {} },
    { path: systemDefaultsPath, originalSettings: {}, settings: {} },
    { path: userPath, originalSettings: userObj, settings: { ...userObj } },
    {
      path: workspacePath,
      originalSettings: workspaceObj,
      settings: { ...workspaceObj },
    },
    true,
    new Set(),
  );
  return { settings, userPath, workspacePath };
}

describe('QwenAgent session_register deduplication and workspace cache wiring', () => {
  let tempRoot: string;
  let workspaceDir: string;
  let worktreeDir: string;

  beforeEach(() => {
    vi.mocked(loadCliConfig).mockReset();
    bindRestoreMocks({ sessionExists: true });
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-load-cache-'));
    workspaceDir = path.join(tempRoot, 'repo');
    worktreeDir = path.join(tempRoot, 'wt-2');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(worktreeDir, { recursive: true });
    vi.mocked(mockConfig.getTargetDir).mockReturnValue(workspaceDir);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function makeSessionConfig(
    sessionId: string,
    cwd: string,
    overrides: Partial<Record<string, unknown>> = {},
  ): {
    config: Config;
    initialize: ReturnType<typeof vi.fn>;
    setDisableAllHooks: ReturnType<typeof vi.fn>;
    setImageModel: ReturnType<typeof vi.fn>;
    setVisionModel: ReturnType<typeof vi.fn>;
    setFastModel: ReturnType<typeof vi.fn>;
    hookReload: ReturnType<typeof vi.fn>;
  } {
    const initialize = vi.fn().mockResolvedValue(undefined);
    const setDisableAllHooks = vi.fn().mockResolvedValue(undefined);
    const setImageModel = vi.fn().mockResolvedValue(undefined);
    const setVisionModel = vi.fn();
    const setFastModel = vi.fn();
    const hookReload = vi.fn().mockResolvedValue(undefined);
    const baseConfig = makeRestoreInnerConfig({});
    const config = {
      ...baseConfig,
      getSessionId: vi.fn().mockReturnValue(sessionId),
      getTargetDir: vi.fn().mockReturnValue(cwd),
      storage: { getProjectRoot: vi.fn().mockReturnValue(cwd) },
      initialize,
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      setDisableAllHooks,
      setHooksFromSettings: vi.fn(),
      setProjectHooksApproval: vi.fn(),
      getHookSystem: vi.fn().mockReturnValue({ reload: hookReload }),
      isHookSystemInitializing: vi.fn().mockReturnValue(false),
      setImageModel,
      reloadModelProvidersConfig: vi.fn(),
      setFastModel,
      setCompactionModel: vi.fn(),
      setVisionModel,
      usesWorkspaceModelPreferences: vi.fn().mockReturnValue(true),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      getShellExecutionSandbox: vi.fn().mockReturnValue(undefined),
      ...overrides,
    } as unknown as Config;
    return {
      config,
      initialize,
      setDisableAllHooks,
      setImageModel,
      setVisionModel,
      setFastModel,
      hookReload,
    };
  }

  it('skips redundant settings reload, env reload, and duplicate hook reload on unchanged disk state', async () => {
    const { settings } = createRealDiskSettings(tempRoot, {
      workspaceDir,
      modelKey: 'qwen-oauth/qwen3-coder-plus',
      contextWindow: 128000,
    });
    const atomicReloadSpy = vi.spyOn(
      settings,
      'reloadScopesFromDiskAtomically',
    );
    vi.mocked(loadSettings).mockReturnValue(settings);

    const s1 = makeSessionConfig('sess-1', workspaceDir);
    const s2 = makeSessionConfig('sess-2', workspaceDir);
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(s1.config)
      .mockResolvedValueOnce(s2.config);

    const reloadWorkspaceModelPreferencesSpy = vi.fn();
    vi.mocked(Session).mockImplementation(
      (_id, cfg) =>
        ({
          getId: vi.fn().mockReturnValue(cfg.getSessionId()),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          getDefaultReasoningConfig: vi.fn(),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          reloadWorkspaceModelPreferences: reloadWorkspaceModelPreferencesSpy,
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.loadSession({
        sessionId: 'sess-1',
        cwd: workspaceDir,
        mcpServers: [],
      });

      // config.initialize receives the agent's workspaceSessionCache.
      const initOpts1 = s1.initialize.mock.calls[0]?.[0] as
        | ConfigInitializeOptions
        | undefined;
      expect(initOpts1?.workspaceSessionCache).toBeDefined();

      // Zero redundant disk reloads / duplicate hook reloads / image-model resets.
      expect(atomicReloadSpy).not.toHaveBeenCalled();
      expect(s1.setDisableAllHooks).not.toHaveBeenCalled();
      expect(s1.hookReload).not.toHaveBeenCalled();
      expect(s1.setImageModel).not.toHaveBeenCalled();
      // Only the initial settings_load called loadSettings — zero loadRequestSettings calls.
      expect(loadSettings).toHaveBeenCalledTimes(1);
      expect(reloadEnvironment).toHaveBeenCalledTimes(1);
      expect(reloadWorkspaceModelPreferencesSpy).toHaveBeenCalledWith({
        preferences: {
          'qwen-oauth/qwen3-coder-plus': { contextWindow: 128000 },
        },
      });

      // Second loadSession in the same workspace shares the same cache instance
      // AND skips reloadEnvironment because .env + settings.env did not change.
      await agent.loadSession({
        sessionId: 'sess-2',
        cwd: workspaceDir,
        mcpServers: [],
      });
      const initOpts2 = s2.initialize.mock.calls[0]?.[0] as
        | ConfigInitializeOptions
        | undefined;
      expect(initOpts2?.workspaceSessionCache).toBe(
        initOpts1?.workspaceSessionCache,
      );
      expect(atomicReloadSpy).not.toHaveBeenCalled();
      expect(s2.setDisableAllHooks).not.toHaveBeenCalled();
      expect(s2.hookReload).not.toHaveBeenCalled();
      expect(loadSettings).toHaveBeenCalledTimes(2);
      expect(reloadEnvironment).toHaveBeenCalledTimes(1);

      // Editing .env on disk invalidates the applied env stamp for the next session.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      fs.writeFileSync(path.join(workspaceDir, '.env'), 'DEMO_KEY=next\n');
      const s3 = makeSessionConfig('sess-3', workspaceDir);
      vi.mocked(loadCliConfig).mockResolvedValueOnce(s3.config);
      await agent.loadSession({
        sessionId: 'sess-3',
        cwd: workspaceDir,
        mcpServers: [],
      });
      expect(reloadEnvironment).toHaveBeenCalledTimes(2);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reloads settings and applies hook + model preference changes when settings.json edits land mid-request', async () => {
    const { settings, userPath, workspacePath } = createRealDiskSettings(
      tempRoot,
      {
        workspaceDir,
        disableAllHooks: false,
        modelKey: 'qwen-oauth/old-model',
        contextWindow: 64000,
        visionModel: 'openai:vision-a',
      },
    );
    const atomicReloadSpy = vi.spyOn(
      settings,
      'reloadScopesFromDiskAtomically',
    );

    const freshAfterEdit = createRealDiskSettings(tempRoot, {
      workspaceDir: path.join(tempRoot, 'updated-snapshot'),
      disableAllHooks: true,
      modelKey: 'qwen-oauth/new-model',
      contextWindow: 256000,
    }).settings;

    vi.mocked(loadSettings)
      .mockReturnValueOnce(settings) // initial settings_load
      .mockReturnValue(freshAfterEdit); // post-config loadRequestSettings

    const setVideoModel = vi.fn().mockResolvedValue(undefined);
    const s1 = makeSessionConfig('sess-edit', workspaceDir, { setVideoModel });
    s1.initialize.mockImplementation(async () => {
      // Simulate user editing settings.json on disk while config_setup runs.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      fs.writeFileSync(
        userPath,
        JSON.stringify({
          disableAllHooks: true,
          visionModel: 'openai:vision-b',
          videoModel: 'openai:video-b',
        }),
      );
      fs.writeFileSync(
        workspacePath,
        JSON.stringify({
          model: {
            preferences: {
              'qwen-oauth/new-model': { contextWindow: 256000 },
            },
          },
        }),
      );
    });
    vi.mocked(loadCliConfig).mockResolvedValueOnce(s1.config);

    const reloadWorkspaceModelPreferencesSpy = vi.fn();
    vi.mocked(Session).mockImplementation(
      (_id, cfg) =>
        ({
          getId: vi.fn().mockReturnValue(cfg.getSessionId()),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          getDefaultReasoningConfig: vi.fn(),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          reloadWorkspaceModelPreferences: reloadWorkspaceModelPreferencesSpy,
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.loadSession({
        sessionId: 'sess-edit',
        cwd: workspaceDir,
        mcpServers: [],
      });

      // Disk edit invalidated the snapshot -> atomic reload + hook reload ran.
      expect(atomicReloadSpy).toHaveBeenCalledTimes(1);
      expect(s1.setDisableAllHooks).toHaveBeenCalledWith(true);
      // The moved reconcile loop must keep applying the auxiliary model setters.
      expect(s1.setVisionModel).toHaveBeenCalledWith('openai:vision-b');
      expect(setVideoModel).toHaveBeenCalledWith('openai:video-b');
      expect(reloadWorkspaceModelPreferencesSpy).toHaveBeenCalledWith({
        preferences: { 'qwen-oauth/new-model': { contextWindow: 256000 } },
      });
      // Hooks & model preferences shared ONE loadRequestSettings read (2 total with initial settings_load).
      expect(loadSettings).toHaveBeenCalledTimes(2);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reuses settings referencing environment variables until workspace env changes', async () => {
    const { settings } = createRealDiskSettings(tempRoot, {
      workspaceDir,
      modelKey: 'qwen-oauth/qwen3-coder-plus',
      contextWindow: 64000,
      fastModel: '$S4_FAST_MODEL',
    });
    const atomicReloadSpy = vi.spyOn(
      settings,
      'reloadScopesFromDiskAtomically',
    );
    const prevEnvFastModel = process.env['S4_FAST_MODEL'];

    const s1 = makeSessionConfig('sess-env-ref', workspaceDir);
    const s2 = makeSessionConfig('sess-env-ref-2', workspaceDir);
    const s3 = makeSessionConfig('sess-env-ref-3', workspaceDir);
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(s1.config)
      .mockResolvedValueOnce(s2.config)
      .mockResolvedValueOnce(s3.config);
    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(Session).mockImplementation(
      (_id, cfg) =>
        ({
          getId: vi.fn().mockReturnValue(cfg.getSessionId()),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          getDefaultReasoningConfig: vi.fn(),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          reloadWorkspaceModelPreferences: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.loadSession({
        sessionId: 'sess-env-ref',
        cwd: workspaceDir,
        mcpServers: [],
      });

      // With no workspace env pending and unchanged environment generation,
      // request settings are reused without re-reading scopes from disk.
      expect(atomicReloadSpy).toHaveBeenCalledTimes(0);
      expect(s1.setFastModel).not.toHaveBeenCalled();

      // Reload with the variable still unset keeps the literal placeholder passthrough.
      const envPath = path.join(workspaceDir, '.env');
      fs.writeFileSync(envPath, 'S4_EXTRA_ENV_FLAG=1\n');
      await agent.loadSession({
        sessionId: 'sess-env-ref-2',
        cwd: workspaceDir,
        mcpServers: [],
      });

      expect(atomicReloadSpy).toHaveBeenCalledTimes(1);
      expect(s2.setFastModel).toHaveBeenCalledWith('$S4_FAST_MODEL');

      // Once S4_FAST_MODEL resolves, real scope reload expands and forwards the new value.
      process.env['S4_FAST_MODEL'] = 'override-model';
      fs.writeFileSync(envPath, 'S4_EXTRA_ENV_FLAG=2\n');
      const later = new Date(Date.now() + 10_000);
      fs.utimesSync(envPath, later, later);
      await agent.loadSession({
        sessionId: 'sess-env-ref-3',
        cwd: workspaceDir,
        mcpServers: [],
      });

      expect(atomicReloadSpy).toHaveBeenCalledTimes(2);
      expect(s3.setFastModel).toHaveBeenCalledWith('override-model');
    } finally {
      if (prevEnvFastModel === undefined) {
        delete process.env['S4_FAST_MODEL'];
      } else {
        process.env['S4_FAST_MODEL'] = prevEnvFastModel;
      }
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('re-reads fallback settings when the file changes while hook reload is pending', async () => {
    const settings0 = createRealDiskSettings(tempRoot, {
      workspaceDir,
      disableAllHooks: false,
      modelKey: 'qwen-oauth/model',
      contextWindow: 64000,
    });
    const json0 = {
      user: fs.readFileSync(settings0.userPath, 'utf8'),
      workspace: fs.readFileSync(settings0.workspacePath, 'utf8'),
    };
    const settings128 = createRealDiskSettings(tempRoot, {
      workspaceDir,
      disableAllHooks: true,
      modelKey: 'qwen-oauth/model',
      contextWindow: 128000,
    });
    const json128 = {
      user: fs.readFileSync(settings128.userPath, 'utf8'),
      workspace: fs.readFileSync(settings128.workspacePath, 'utf8'),
    };
    const settings256 = createRealDiskSettings(tempRoot, {
      workspaceDir,
      disableAllHooks: true,
      modelKey: 'qwen-oauth/model',
      contextWindow: 256000,
    });
    const json256 = {
      user: fs.readFileSync(settings256.userPath, 'utf8'),
      workspace: fs.readFileSync(settings256.workspacePath, 'utf8'),
    };
    fs.writeFileSync(settings0.userPath, json0.user);
    fs.writeFileSync(settings0.workspacePath, json0.workspace);

    vi.mocked(loadSettings)
      .mockReturnValueOnce(settings0.settings)
      .mockReturnValueOnce(settings128.settings)
      .mockReturnValueOnce(settings256.settings);

    const s1 = makeSessionConfig('sess-fallback', workspaceDir);
    s1.initialize.mockImplementation(async () => {
      // A save before reconciliation makes the snapshot unusable for the rest
      // of the request, so every later read goes through the fallback path.
      fs.writeFileSync(settings128.userPath, json128.user);
      fs.writeFileSync(settings128.workspacePath, json128.workspace);
    });
    s1.setDisableAllHooks.mockImplementation(async () => {
      // A second save while the hook reload is awaited must reach publication.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      fs.writeFileSync(settings256.userPath, json256.user);
      fs.writeFileSync(settings256.workspacePath, json256.workspace);
    });
    vi.mocked(loadCliConfig).mockResolvedValueOnce(s1.config);

    const reloadWorkspaceModelPreferencesSpy = vi.fn();
    vi.mocked(Session).mockImplementation(
      (_id, cfg) =>
        ({
          getId: vi.fn().mockReturnValue(cfg.getSessionId()),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          getDefaultReasoningConfig: vi.fn(),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          reloadWorkspaceModelPreferences: reloadWorkspaceModelPreferencesSpy,
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.loadSession({
        sessionId: 'sess-fallback',
        cwd: workspaceDir,
        mcpServers: [],
      });

      expect(reloadWorkspaceModelPreferencesSpy).toHaveBeenCalledWith({
        preferences: { 'qwen-oauth/model': { contextWindow: 256000 } },
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('does not reuse params.cwd settings when sessionWorkspaceRoot differs (relocated worktree)', async () => {
    const { settings: rootSettings } = createRealDiskSettings(tempRoot, {
      workspaceDir,
      disableAllHooks: false,
      modelKey: 'qwen-oauth/root-model',
      contextWindow: 64000,
    });
    const { settings: wtSettings } = createRealDiskSettings(
      path.join(tempRoot, 'wt-settings-holder'),
      {
        workspaceDir: worktreeDir,
        disableAllHooks: true,
        modelKey: 'qwen-oauth/worktree-model',
        contextWindow: 200000,
      },
    );
    vi.mocked(loadSettings)
      .mockReturnValueOnce(rootSettings)
      .mockReturnValue(wtSettings);

    // Config's admission root is worktreeDir while params.cwd is workspaceDir.
    const sWt = makeSessionConfig('sess-wt', worktreeDir);
    vi.mocked(loadCliConfig).mockResolvedValueOnce(sWt.config);

    const reloadWorkspaceModelPreferencesSpy = vi.fn();
    vi.mocked(Session).mockImplementation(
      (_id, cfg) =>
        ({
          getId: vi.fn().mockReturnValue(cfg.getSessionId()),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          getDefaultReasoningConfig: vi.fn(),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          reloadWorkspaceModelPreferences: reloadWorkspaceModelPreferencesSpy,
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.loadSession({
        sessionId: 'sess-wt',
        cwd: workspaceDir,
        mcpServers: [],
      });

      // Because sessionWorkspaceRoot(config) !== params.cwd, post-config reload
      // read worktreeDir's settings (once) and applied worktree's hooks + model.
      expect(sWt.setDisableAllHooks).toHaveBeenCalledWith(true);
      expect(reloadWorkspaceModelPreferencesSpy).toHaveBeenCalledWith({
        preferences: {
          'qwen-oauth/worktree-model': { contextWindow: 200000 },
        },
      });
      expect(loadSettings).toHaveBeenCalledTimes(2);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reloads env when returning to the root directory after a nested own-workspace directory applied its own env', async () => {
    const { settings } = createRealDiskSettings(tempRoot, { workspaceDir });
    fs.writeFileSync(
      path.join(workspaceDir, '.env'),
      'AB_ENV_KEY=root-value\n',
    );
    const nestedDir = path.join(workspaceDir, 'work', 'sub');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, '.env'), 'AB_ENV_KEY=sub-value\n');
    vi.mocked(loadSettings).mockReturnValue(settings);

    const sRoot1 = makeSessionConfig('sess-root-1', workspaceDir);
    const sNested = makeSessionConfig('sess-nested', nestedDir);
    const sRoot2 = makeSessionConfig('sess-root-2', workspaceDir);
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(sRoot1.config)
      .mockResolvedValueOnce(sNested.config)
      .mockResolvedValueOnce(sRoot2.config);

    vi.mocked(Session).mockImplementation(
      (_id, cfg) =>
        ({
          getId: vi.fn().mockReturnValue(cfg.getSessionId()),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          getDefaultReasoningConfig: vi.fn(),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          reloadWorkspaceModelPreferences: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const { agent, agentPromise } = await spawnAgent();
    try {
      await agent.loadSession({
        sessionId: 'sess-root-1',
        cwd: workspaceDir,
        mcpServers: [],
      });
      expect(reloadEnvironment).toHaveBeenCalledTimes(1);

      await agent.loadSession({
        sessionId: 'sess-nested',
        cwd: nestedDir,
        mcpServers: [],
      });
      expect(reloadEnvironment).toHaveBeenCalledTimes(2);

      await agent.loadSession({
        sessionId: 'sess-root-2',
        cwd: workspaceDir,
        mcpServers: [],
      });
      expect(reloadEnvironment).toHaveBeenCalledTimes(3);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('clears the applied env stamp when a provider reload rewrites process env', async () => {
    const { settings } = createRealDiskSettings(tempRoot, { workspaceDir });
    fs.writeFileSync(path.join(workspaceDir, '.env'), 'AB_ENV_KEY=root\n');
    const nestedDir = path.join(workspaceDir, 'work', 'sub');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, '.env'), 'AB_ENV_KEY=nested\n');
    vi.mocked(loadSettings).mockReturnValue(settings);

    const sNested1 = makeSessionConfig('sess-nested-1', nestedDir);
    const sNested2 = makeSessionConfig('sess-nested-2', nestedDir);
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(sNested1.config)
      .mockResolvedValueOnce(sNested2.config);

    vi.mocked(Session).mockImplementation(
      (_id, cfg) =>
        ({
          getId: vi.fn().mockReturnValue(cfg.getSessionId()),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          getDefaultReasoningConfig: vi.fn(),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          reloadWorkspaceModelPreferences: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const { agent, agentPromise } = await spawnAgent();
    try {
      // The daemon-owned settings are a real LoadedSettings in production.
      (agent as unknown as { settings: LoadedSettings }).settings = settings;
      await agent.loadSession({
        sessionId: 'sess-nested-1',
        cwd: nestedDir,
        mcpServers: [],
      });
      const afterFirst = vi.mocked(reloadEnvironment).mock.calls.length;

      await (
        agent as unknown as {
          extMethod: (
            method: string,
            params: Record<string, unknown>,
          ) => Promise<unknown>;
        }
      ).extMethod(SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload, {
        cwd: workspaceDir,
      });
      const afterReload = vi.mocked(reloadEnvironment).mock.calls.length;
      expect(afterReload).toBeGreaterThan(afterFirst);

      // The provider reload replaced the process-wide env, so the nested
      // stamp must not survive it.
      await agent.loadSession({
        sessionId: 'sess-nested-2',
        cwd: nestedDir,
        mcpServers: [],
      });
      expect(vi.mocked(reloadEnvironment).mock.calls.length).toBeGreaterThan(
        afterReload,
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
