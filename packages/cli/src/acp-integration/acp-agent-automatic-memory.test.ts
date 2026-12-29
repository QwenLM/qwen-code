/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AgentSideConnection } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  SESSION_AUTOMATIC_MEMORY_META_KEY,
  SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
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
    reset() {
      state.agent = undefined;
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
    dispose: vi.fn().mockResolvedValue(undefined),
  })),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));

import { runAcpAgent } from './acpAgent.js';
import { loadCliConfig } from '../config/config.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';

function makeMockConfig(
  cwd: string,
  sessionId: string,
  automaticMemory: 'default' | 'off' = 'default',
): Config {
  return {
    getSessionId: () => sessionId,
    getTargetDir: () => cwd,
    getWorkingDir: () => cwd,
    getProjectRoot: () => cwd,
    getAuthType: () => AuthType.USE_OPENAI,
    getCurrentAuthType: () => AuthType.USE_OPENAI,
    getModel: () => 'test-model',
    getCliVersion: () => '0.29.10',
    getApprovalMode: () => ApprovalMode.DEFAULT,
    getPlanExecutionMode: () => undefined,
    getAvailableModels: () => [],
    getAllConfiguredModels: () => [],
    getCurrentModelRegistryBaseUrl: () => undefined,
    getDebugMode: () => false,
    getWorkspaceContext: () => ({ getDirectories: () => [cwd] }),
    getAutomaticMemoryPolicy: () => automaticMemory,
    getEffectiveAutomaticMemory: () =>
      automaticMemory === 'off' ? 'off' : 'on',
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
    setArtifactSnapshotsEnabled: vi.fn(),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    setImageModel: vi.fn().mockResolvedValue(undefined),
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
  } as unknown as Config;
}

describe('ACP agent per-session automatic memory opt-out', () => {
  let cwd: string;

  beforeEach(async () => {
    transport.reset();
    cwd = await mkdtemp(join(tmpdir(), 'qwen-acp-auto-mem-'));
    const settings = {
      merged: {
        security: { auth: {} },
        model: {},
        experimental: {},
      },
      user: { path: join(cwd, 'user-settings.json'), settings: {} },
      isTrusted: true,
      forScope: () => ({ settings: {} }),
      getProjectHooks: () => ({}),
      getUserHooks: () => ({}),
      getSystemHooks: () => ({}),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockImplementation(
      async (
        _s,
        argv,
        sessionCwd,
        _ext,
        _hooks,
        _dis,
        _mcp,
        _watch,
        _throw,
        hostPolicy,
      ) =>
        makeMockConfig(
          sessionCwd ?? cwd,
          argv.sessionId ?? 'generated-session-id',
          hostPolicy?.automaticMemory ?? 'default',
        ),
    );
  });

  afterEach(async () => {
    transport.close();
    vi.clearAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  it('advertises opt-out capability, validates newSession _meta, and acknowledges effective policy', async () => {
    const bootstrapConfig = makeMockConfig(cwd, 'bootstrap-session');
    const settings = vi.mocked(loadSettings)(cwd);
    const agentPromise = runAcpAgent(bootstrapConfig, settings, {} as CliArgs);

    await vi.waitFor(() => {
      expect(transport.agent).toBeDefined();
    });
    const agent = transport.agent!;

    const init = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.agentCapabilities?._meta).toMatchObject({
      automaticMemory: { optOut: true },
    });

    await expect(
      agent.newSession({
        cwd,
        mcpServers: [],
        _meta: { [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'on' },
      }),
    ).rejects.toThrow(/must be "default" or "off"/);

    await expect(
      agent.newSession({
        cwd,
        mcpServers: [],
        automaticMemory: 'default',
        _meta: { [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off' },
      } as Parameters<Agent['newSession']>[0]),
    ).rejects.toThrow(/Conflicting/);

    const optedOut = await agent.newSession({
      cwd,
      mcpServers: [],
      _meta: { [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off' },
    });
    expect(optedOut._meta).toMatchObject({
      [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off',
      [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true,
    });

    const ordinary = await agent.newSession({
      cwd,
      mcpServers: [],
    });
    expect(ordinary._meta).toMatchObject({
      [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'on',
    });
    expect(ordinary._meta).not.toHaveProperty(
      SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
    );

    transport.close();
    await agentPromise;
  });
});
