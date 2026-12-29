/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AgentSideConnection } from '@agentclientprotocol/sdk';
import { ApprovalMode, AuthType, type Config } from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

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

const rewindSpies = vi.hoisted(() => ({
  rewindToTurn: vi.fn().mockReturnValue({
    truncatedApiHistory: [],
    truncatedUiHistory: [],
  }),
  beginHistoryMutation: vi.fn().mockReturnValue(() => {}),
  captureHistorySnapshot: vi.fn().mockReturnValue([]),
}));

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
    modsClosed: Promise.resolve(),
    isTurnIdle: () => true,
    captureHistorySnapshot: rewindSpies.captureHistorySnapshot,
    rewindToTurn: rewindSpies.rewindToTurn,
    beginHistoryMutation: rewindSpies.beginHistoryMutation,
    beginClose: vi.fn().mockReturnValue(() => {}),
    cancelMcpAppCalls: vi.fn(),
    cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
    waitForActiveTurnsToSettle: vi.fn().mockResolvedValue(undefined),
    flushDeferredExternalRecords: vi.fn().mockResolvedValue(undefined),
    installMods: vi.fn(),
    startCronScheduler: vi.fn(),
    sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));

import * as languageUtils from '@qwen-code/serve/support/i18n/languageUtils.js';
import { runAcpAgent } from './acpAgent.js';
import { loadCliConfig } from '../config/config.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  executionSandboxPolicyBinding,
  SERVE_EXECUTION_SANDBOX_BINDING_ENV,
} from '@qwen-code/settings/config/execution-sandbox-settings.js';

function makeSandboxedMockConfig(cwd: string, sessionId: string) {
  const sandboxPolicy = {
    workspace: cwd,
    installation: '/usr/lib/qwen',
    state: '/tmp/qwen-sandbox-state',
    filesystem: 'workspace-write' as const,
    network: 'closed' as const,
    requestedBackend: 'auto' as const,
    effectiveBackend: 'bwrap' as const,
    enforcement: 'full' as const,
  };
  const setFileSystemService = vi.fn(() => {
    throw new Error(
      'Internal sandbox does not support delegated filesystem services.',
    );
  });
  const enableFileCheckpointing = vi.fn(() => {
    throw new Error(
      'File checkpointing is unavailable with tools.executionSandbox.',
    );
  });
  const setMcpTransportPool = vi.fn();
  const setMcpBudgetEventCallback = vi.fn();
  const setMcpAppHostSupported = vi.fn();
  const addRuntimeMcpServer = vi.fn();
  const config = {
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
    getAutomaticMemoryPolicy: () => 'off',
    getEffectiveAutomaticMemory: () => 'off',
    getBundledGeneratedUiStatus: () => ({ version: 1, enabled: false }),
    getExecutionEnvironment: () => undefined,
    getShellExecutionSandbox: () => sandboxPolicy,
    isRestrictiveSandbox: () => false,
    getWorkflowMode: () => false,
    isWorkflowModeSupported: () => false,
    getChatRecordingService: () => undefined,
    getSessionService: () => ({
      loadSession: vi.fn().mockResolvedValue(undefined),
    }),
    getFileSystemService: () => undefined,
    setFileSystemService,
    enableFileCheckpointing,
    setMcpTransportPool,
    setMcpBudgetEventCallback,
    setMcpAppHostSupported,
    getRuntimeMcpServers: () => ({}),
    addRuntimeMcpServer,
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
    unregisterSessionRegistry: vi.fn().mockResolvedValue(undefined),
    updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
    getMcpServers: () => ({}),
    shutdown: vi.fn().mockResolvedValue(undefined),
    getLlmClient: () => ({
      isInitialized: () => true,
      initialize: vi.fn().mockResolvedValue(undefined),
    }),
    closeSessionWriter: vi.fn().mockResolvedValue(undefined),
  } as unknown as Config;

  return {
    config,
    spies: {
      setFileSystemService,
      enableFileCheckpointing,
      setMcpTransportPool,
      setMcpBudgetEventCallback,
      setMcpAppHostSupported,
      addRuntimeMcpServer,
    },
  };
}

describe('ACP agent under tools.executionSandbox', () => {
  let cwd: string;
  let bootstrap: ReturnType<typeof makeSandboxedMockConfig>;
  let sessionMock: ReturnType<typeof makeSandboxedMockConfig>;
  let settings: LoadedSettings;

  beforeEach(async () => {
    transport.reset();
    vi.clearAllMocks();
    cwd = await mkdtemp(join(tmpdir(), 'qwen-acp-sandbox-'));
    bootstrap = makeSandboxedMockConfig(cwd, 'bootstrap-session');
    sessionMock = makeSandboxedMockConfig(
      cwd,
      '11111111-1111-4111-8111-111111111111',
    );
    settings = {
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
    vi.mocked(loadCliConfig).mockResolvedValue(sessionMock.config);
  });

  afterEach(async () => {
    transport.close();
    await rm(cwd, { recursive: true, force: true });
  });

  it('admits direct ACP sessions without delegating fs, checkpointing, or MCP', async () => {
    const argv = { acp: true } as unknown as CliArgs;
    const runPromise = runAcpAgent(bootstrap.config, settings, argv);
    await vi.waitFor(() => expect(transport.agent).toBeDefined());
    const agent = transport.agent!;

    const init = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        _meta: { 'qwen.mcpAppHost': true },
      },
    });
    expect(init.agentCapabilities?.mcpCapabilities).toEqual({
      sse: false,
      http: false,
    });

    const created = await agent.newSession({ cwd, mcpServers: [] });
    expect(created.sessionId).toBe('11111111-1111-4111-8111-111111111111');
    expect(
      vi.mocked(loadCliConfig).mock.calls[0]?.[0]?.tools?.executionSandbox,
    ).toEqual({
      backend: 'auto',
      filesystem: 'workspace-write',
      network: 'closed',
    });
    expect(sessionMock.spies.setFileSystemService).not.toHaveBeenCalled();
    expect(sessionMock.spies.enableFileCheckpointing).not.toHaveBeenCalled();
    expect(sessionMock.spies.setMcpTransportPool).not.toHaveBeenCalled();
    expect(sessionMock.spies.setMcpBudgetEventCallback).not.toHaveBeenCalled();
    expect(sessionMock.spies.setMcpAppHostSupported).not.toHaveBeenCalled();

    // Fail closed if loadCliConfig ever returns an unsandboxed session Config.
    vi.mocked(loadCliConfig).mockResolvedValueOnce({
      ...sessionMock.config,
      getShellExecutionSandbox: () => undefined,
    } as unknown as Config);
    await expect(
      agent.newSession({ cwd, mcpServers: [] }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'unsupported_operation' },
    });

    transport.close();
    await runPromise;
  });

  it('switches UI language without writing user settings or output files', async () => {
    const write = vi
      .spyOn(languageUtils, 'writeOutputLanguageAndRegisterPath')
      .mockImplementation(() => {});
    try {
      const run = runAcpAgent(bootstrap.config, settings, {
        acp: true,
      } as CliArgs);
      await vi.waitFor(() => expect(transport.agent).toBeDefined());
      const agent = transport.agent!;
      await agent.initialize({ protocolVersion: 1 });
      const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
      vi.mocked(settings.setValue).mockClear();
      await expect(
        agent.extMethod!(SERVE_CONTROL_EXT_METHODS.sessionLanguage, {
          sessionId,
          language: 'en',
          syncOutputLanguage: true,
        }),
      ).resolves.toMatchObject({
        language: 'en',
        outputLanguage: null,
        refreshed: false,
      });
      expect(settings.setValue).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      transport.close();
      await run;
    } finally {
      write.mockRestore();
    }
  });

  it('rejects session MCP servers, blocked ext-methods, and file rewind while permitting conversation-only rewind', async () => {
    const argv = { acp: true } as unknown as CliArgs;
    const runPromise = runAcpAgent(bootstrap.config, settings, argv);
    await vi.waitFor(() => expect(transport.agent).toBeDefined());
    const agent = transport.agent!;

    await agent.initialize({ protocolVersion: 1 });

    await expect(
      agent.newSession({
        cwd,
        mcpServers: [
          {
            name: 'local-mcp',
            command: 'node',
            args: ['server.js'],
            env: [],
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'unsupported_operation' },
    });

    const created = await agent.newSession({ cwd, mcpServers: [] });

    for (const method of [
      SERVE_CONTROL_EXT_METHODS.sessionCd,
      SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
      'qwen/settings/setHook',
      'qwen/skills/install',
    ]) {
      await expect(
        agent.extMethod!(method, { sessionId: created.sessionId }),
      ).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'unsupported_operation' },
      });
    }

    await expect(
      agent.extMethod!('rewindSession', {
        sessionId: created.sessionId,
        targetTurnIndex: 0,
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'unsupported_operation' },
    });

    await expect(
      agent.extMethod!('rewindSession', {
        sessionId: created.sessionId,
        targetTurnIndex: 0,
        rewindFiles: false,
      }),
    ).resolves.toMatchObject({
      filesChanged: [],
      filesFailed: [],
    });
    expect(rewindSpies.rewindToTurn).toHaveBeenCalledWith(0, {
      rewindFiles: false,
    });

    transport.close();
    await runPromise;
  });

  it('rejects externalToolGuardRequired combined with tools.executionSandbox before transport setup', async () => {
    const argv = { acp: true } as unknown as CliArgs;
    await expect(
      runAcpAgent(bootstrap.config, settings, argv, {
        privateParentCapability: 'secret-cap',
        externalToolGuardRequired: true,
      }),
    ).rejects.toThrow('does not support managed ACP runtime');
  });

  it.each([{}, { backend: 'auto' as const }])(
    'initializes when the daemon pins %j and the ACP child resolves auto',
    async (backend) => {
      const argv = { acp: true } as unknown as CliArgs;
      process.env[SERVE_EXECUTION_SANDBOX_BINDING_ENV] =
        executionSandboxPolicyBinding({
          ...backend,
          filesystem: 'workspace-write',
          network: 'closed',
        });
      try {
        const runPromise = runAcpAgent(bootstrap.config, settings, argv);
        await vi.waitFor(() => expect(transport.agent).toBeDefined());
        await expect(
          transport.agent!.initialize({ protocolVersion: 1 }),
        ).resolves.toMatchObject({
          agentCapabilities: { mcpCapabilities: { sse: false, http: false } },
        });
        transport.close();
        await runPromise;
      } finally {
        delete process.env[SERVE_EXECUTION_SANDBOX_BINDING_ENV];
      }
    },
  );

  it('refuses initialize when the operator policy drifted after the daemon pinned it', async () => {
    const argv = { acp: true } as unknown as CliArgs;
    process.env[SERVE_EXECUTION_SANDBOX_BINDING_ENV] =
      executionSandboxPolicyBinding({
        backend: 'auto',
        filesystem: 'read-only',
        network: 'closed',
      });
    try {
      const runPromise = runAcpAgent(bootstrap.config, settings, argv);
      await vi.waitFor(() => expect(transport.agent).toBeDefined());
      await expect(
        transport.agent!.initialize({ protocolVersion: 1 }),
      ).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'unsupported_operation' },
      });
      expect(vi.mocked(loadCliConfig)).not.toHaveBeenCalled();
      transport.close();
      await runPromise;
    } finally {
      delete process.env[SERVE_EXECUTION_SANDBOX_BINDING_ENV];
    }
  });
});
