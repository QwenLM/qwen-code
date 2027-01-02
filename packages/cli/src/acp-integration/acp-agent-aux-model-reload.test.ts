/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AgentSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { ApprovalMode, AuthType, type Config } from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';

const transport = vi.hoisted(() => {
  const state = {
    agent: undefined as Agent | undefined,
    close: () => {},
    closed: Promise.resolve(),
    sessionUpdate: vi.fn().mockResolvedValue(undefined),
    extNotification: vi.fn().mockResolvedValue(undefined),
    reloadModelProvidersFromDisk: vi.fn().mockResolvedValue(undefined),
    reset() {
      state.agent = undefined;
      state.reloadModelProvidersFromDisk = vi.fn().mockResolvedValue(undefined);
      state.closed = new Promise<void>((resolve) => {
        state.close = resolve;
      });
    },
  };
  state.reset();
  return state;
});

vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentclientprotocol/sdk')>()),
  AgentSideConnection: class {
    closed = transport.closed;
    sessionUpdate = transport.sessionUpdate;
    extNotification = transport.extNotification;

    constructor(factory: (connection: AgentSideConnection) => Agent) {
      transport.agent = factory(this as unknown as AgentSideConnection);
    }
  },
}));

vi.mock('./acp-output.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./acp-output.js')>()),
  createAcpOutput: () => ({
    stream: new WritableStream<Uint8Array>(),
    close: () => Promise.resolve(),
  }),
}));

vi.mock('@qwen-code/acp-bridge/ndJsonStream', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/acp-bridge/ndJsonStream')
  >()),
  ndJsonStream: vi.fn(),
}));

vi.mock('../utils/cleanup.js', () => ({
  runExitCleanup: vi.fn().mockResolvedValue(undefined),
  registerCleanup: vi.fn(),
}));

vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: { start: vi.fn() },
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/settings/config/settings.js')
  >()),
  loadSettings: vi.fn(),
  isAllowedBaseUrlsWorkspaceOnly: vi.fn(() => false),
}));

vi.mock('../config/settings-cache.js', async () => {
  const settings = await import('@qwen-code/settings/config/settings.js');
  return {
    loadSettingsCached: (cwd: string) => settings.loadSettings(cwd),
  };
});

vi.mock(
  '@qwen-code/serve/support/config/config.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/config/config.js')
    >()),
    loadCliConfig: vi.fn(),
  }),
);

vi.mock('./session/Session.js', () => ({
  Session: vi.fn().mockImplementation((sessionId: string, config: Config) => ({
    getId: () => sessionId,
    getConfig: () => config,
    getDefaultReasoningConfig: () => undefined,
    getBackgroundTurn: () => undefined,
    hasRunningBackgroundTasks: () => false,
    shouldHintAskUserQuestionRestore: () => false,
    takeQueuedPeerDeliveries: () => [],
    installMods: vi.fn(),
    startCronScheduler: vi.fn(),
    sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
    reloadModelProvidersFromDisk: transport.reloadModelProvidersFromDisk,
    dispose: vi.fn().mockResolvedValue(undefined),
  })),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));

import { runAcpAgent } from './acpAgent.js';
import { loadCliConfig } from '@qwen-code/serve/support/config/config.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';

function makeMockConfig(cwd: string, sessionId: string) {
  return {
    getSessionId: () => sessionId,
    getTargetDir: () => cwd,
    getWorkingDir: () => cwd,
    getProjectRoot: () => cwd,
    getAuthType: () => AuthType.USE_OPENAI,
    getCurrentAuthType: () => AuthType.USE_OPENAI,
    getModel: () => 'test-model',
    getCliVersion: () => '0.30.6',
    getApprovalMode: () => ApprovalMode.DEFAULT,
    getPlanExecutionMode: () => undefined,
    getAvailableModels: () => [],
    getAllConfiguredModels: () => [],
    getCurrentModelRegistryBaseUrl: () => undefined,
    getDebugMode: () => false,
    getWorkspaceContext: () => ({ getDirectories: () => [cwd] }),
    getAutomaticMemoryPolicy: () => 'default',
    getEffectiveAutomaticMemory: () => 'on',
    getBundledGeneratedUiStatus: () => ({ version: 1, enabled: false }),
    getExecutionEnvironment: () => undefined,
    getWorkflowMode: () => false,
    isWorkflowModeSupported: () => false,
    getChatRecordingService: () => undefined,
    getFileSystemService: () => undefined,
    setFileSystemService: vi.fn(),
    initialize: vi.fn().mockResolvedValue(undefined),
    refreshAuth: vi.fn().mockResolvedValue(undefined),
    getContentGenerator: () => ({}),
    getContentGeneratorConfig: () => ({}),
    getModelsConfig: () => ({
      getCurrentAuthType: () => AuthType.USE_OPENAI,
    }),
    reloadModelProvidersConfig: vi.fn(),
    setArtifactSnapshotsEnabled: vi.fn(),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    setImageModel: vi.fn().mockResolvedValue(undefined),
    setFastModel: vi.fn(),
    setCompactionModel: vi.fn(),
    setVisionModel: vi.fn(),
    getHookSystem: () => undefined,
    getDisableAllHooks: () => true,
    hasHooksForEvent: () => false,
    storage: { getProjectRoot: () => cwd },
    trackSessionRegistration: vi.fn(),
    updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
    getMcpServers: () => ({}),
    setMcpBudgetEventCallback: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    getLlmClient: () => ({
      isInitialized: () => true,
      initialize: vi.fn().mockResolvedValue(undefined),
    }),
    closeSessionWriter: vi.fn().mockResolvedValue(undefined),
  };
}

describe('AcpAgent workspaceModelProvidersReload auxiliary model sync', () => {
  let cwd: string;

  beforeEach(async () => {
    transport.reset();
    cwd = await mkdtemp(join(tmpdir(), 'qwen-acp-aux-reload-'));
  });

  afterEach(async () => {
    transport.close();
    vi.clearAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  it('syncs fastModel and compactionModel on bootstrap config and triggers live session reload', async () => {
    const settingsRecord = {
      merged: {
        security: { auth: {} },
        model: {},
        experimental: {},
      } as Record<string, unknown>,
      user: { path: join(cwd, 'user-settings.json'), settings: {} },
      isTrusted: true,
      forScope: () => ({ settings: {} }),
      getProjectHooks: () => ({}),
      getUserHooks: () => ({}),
      getSystemHooks: () => ({}),
      setValue: vi.fn(),
      reloadScopesFromDiskAtomically: vi.fn(() => {
        settingsRecord.merged = {
          security: { auth: {} },
          model: {},
          experimental: {},
          fastModel: 'openai:qwen3-coder-flash',
          compactionModel: 'openai:qwen-plus',
          visionModel: 'openai:qwen-vl',
        };
        return true;
      }),
    };
    const initialSettings = settingsRecord as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(initialSettings);

    const bootstrapConfig = makeMockConfig(cwd, 'bootstrap');
    const sessionConfig = makeMockConfig(cwd, 'sess-1');
    vi.mocked(loadCliConfig).mockResolvedValue(
      sessionConfig as unknown as Config,
    );

    const agentPromise = runAcpAgent(
      bootstrapConfig as unknown as Config,
      initialSettings,
      {} as CliArgs,
    );

    await vi.waitFor(() => {
      expect(transport.agent).toBeDefined();
    });
    const agent = transport.agent!;
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.newSession({ cwd, mcpServers: [] });

    expect(sessionConfig.setFastModel).toHaveBeenCalledWith(
      'openai:qwen3-coder-flash',
    );
    expect(sessionConfig.setCompactionModel).toHaveBeenCalledWith(
      'openai:qwen-plus',
    );
    expect(sessionConfig.setVisionModel).toHaveBeenCalledWith('openai:qwen-vl');

    bootstrapConfig.setFastModel.mockClear();
    bootstrapConfig.setCompactionModel.mockClear();
    bootstrapConfig.setVisionModel.mockClear();

    const reloadResult = await agent.extMethod!(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      {},
    );
    expect(reloadResult).toMatchObject({
      configsRefreshed: 2,
      configsFailed: 0,
    });
    expect(bootstrapConfig.setFastModel).toHaveBeenCalledWith(
      'openai:qwen3-coder-flash',
    );
    expect(bootstrapConfig.setCompactionModel).toHaveBeenCalledWith(
      'openai:qwen-plus',
    );
    expect(bootstrapConfig.setVisionModel).toHaveBeenCalledWith(
      'openai:qwen-vl',
    );
    expect(transport.reloadModelProvidersFromDisk).toHaveBeenCalledOnce();

    transport.close();
    await agentPromise;
  });

  it('passes undefined to the session config aux setters when the creation reload clears them', async () => {
    const settingsRecord = {
      merged: {
        security: { auth: {} },
        model: {},
        experimental: {},
        fastModel: 'openai:stale-flash',
        compactionModel: 'openai:stale-plus',
        visionModel: 'openai:stale-vl',
      } as Record<string, unknown>,
      user: { path: join(cwd, 'user-settings.json'), settings: {} },
      isTrusted: true,
      forScope: () => ({ settings: {} }),
      getProjectHooks: () => ({}),
      getUserHooks: () => ({}),
      getSystemHooks: () => ({}),
      setValue: vi.fn(),
      reloadScopesFromDiskAtomically: vi.fn(() => {
        settingsRecord.merged = {
          security: { auth: {} },
          model: {},
          experimental: {},
        };
        return true;
      }),
    };
    const initialSettings = settingsRecord as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(initialSettings);

    const bootstrapConfig = makeMockConfig(cwd, 'bootstrap');
    const sessionConfig = makeMockConfig(cwd, 'sess-2');
    vi.mocked(loadCliConfig).mockResolvedValue(
      sessionConfig as unknown as Config,
    );

    const agentPromise = runAcpAgent(
      bootstrapConfig as unknown as Config,
      initialSettings,
      {} as CliArgs,
    );

    await vi.waitFor(() => {
      expect(transport.agent).toBeDefined();
    });
    const agent = transport.agent!;
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.newSession({ cwd, mcpServers: [] });

    expect(sessionConfig.setFastModel).toHaveBeenCalledWith(undefined);
    expect(sessionConfig.setCompactionModel).toHaveBeenCalledWith(undefined);
    expect(sessionConfig.setVisionModel).toHaveBeenCalledWith(undefined);

    transport.close();
    await agentPromise;
  });
});
