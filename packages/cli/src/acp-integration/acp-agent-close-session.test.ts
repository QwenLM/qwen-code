/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import type { Agent, AgentSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { SessionEndReason } from '@qwen-code/qwen-code-core/hooks/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { sessionIdContext } from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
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

interface MockSessionHandle {
  sessionId: string;
  config: Config;
  beginClose: ReturnType<typeof vi.fn>;
  cancelMcpAppCalls: ReturnType<typeof vi.fn>;
  cancelPendingPrompt: ReturnType<typeof vi.fn>;
  waitForActiveTurnsToSettle: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

const sessionRegistry = vi.hoisted(() => new Map<string, MockSessionHandle>());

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
  Session: vi.fn().mockImplementation((sessionId: string, config: Config) => {
    const cancelClose = vi.fn();
    const beginClose = vi.fn().mockReturnValue(cancelClose);
    const cancelMcpAppCalls = vi.fn();
    const cancelPendingPrompt = vi.fn().mockResolvedValue(undefined);
    const waitForActiveTurnsToSettle = vi.fn().mockResolvedValue(undefined);
    const dispose = vi.fn();
    const handle: MockSessionHandle = {
      sessionId,
      config,
      beginClose,
      cancelMcpAppCalls,
      cancelPendingPrompt,
      waitForActiveTurnsToSettle,
      dispose,
    };
    sessionRegistry.set(sessionId, handle);
    return {
      getId: () => sessionId,
      getConfig: () => config,
      getDefaultReasoningConfig: () => undefined,
      getBackgroundTurn: () => undefined,
      collectActiveWorkHolds: () => [],
      hasRunningBackgroundTasks: () => false,
      shouldHintAskUserQuestionRestore: () => false,
      takeQueuedPeerDeliveries: () => [],
      modsClosed: Promise.resolve(),
      beginClose,
      cancelMcpAppCalls,
      cancelPendingPrompt,
      waitForActiveTurnsToSettle,
      flushDeferredExternalRecords: vi.fn().mockResolvedValue(undefined),
      installMods: vi.fn(),
      startCronScheduler: vi.fn(),
      sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
      dispose,
    };
  }),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));

import { runAcpAgent } from './acpAgent.js';
import { loadCliConfig } from '../config/config.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';

function makeMockConfig(cwd: string, sessionId: string): Config {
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
    setMcpBudgetEventCallback: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    getLlmClient: () => ({
      isInitialized: () => true,
      initialize: vi.fn().mockResolvedValue(undefined),
    }),
    closeSessionWriter: vi.fn().mockResolvedValue(undefined),
  } as unknown as Config;
}

describe('ACP agent session lifecycle: closeSession', () => {
  let cwd: string;

  beforeEach(async () => {
    transport.reset();
    sessionRegistry.clear();
    cwd = await mkdtemp(join(tmpdir(), 'qwen-acp-close-'));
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
    vi.mocked(loadCliConfig).mockImplementation(async (_s, argv, sessionCwd) =>
      makeMockConfig(sessionCwd ?? cwd, argv.sessionId ?? 'session-1'),
    );
    // The mock transport never consumes stdin or releases its listeners.
    const stdin = vi
      .spyOn(Readable, 'toWeb')
      .mockReturnValue(new ReadableStream());
    return () => stdin.mockRestore();
  });

  afterEach(async () => {
    transport.close();
    vi.clearAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  async function bootAgent() {
    const bootstrapConfig = makeMockConfig(cwd, 'bootstrap-session');
    const settings = vi.mocked(loadSettings)(cwd);
    const agentPromise = runAcpAgent(bootstrapConfig, settings, {} as CliArgs);
    await vi.waitFor(() => {
      expect(transport.agent).toBeDefined();
    });
    return { agent: transport.agent!, agentPromise, bootstrapConfig };
  }

  function enableEndHook(config: Config) {
    const fireSessionEndEvent = vi.fn().mockResolvedValue(undefined);
    Object.assign(config, {
      getHookSystem: () => ({ fireSessionEndEvent }),
      getDisableAllHooks: () => false,
      hasHooksForEvent: (event: string) => event === 'SessionEnd',
    });
    return fireSessionEndEvent;
  }

  async function openSessionWithEndHook() {
    const running = await bootAgent();
    const { sessionId } = await running.agent.newSession({
      cwd,
      mcpServers: [],
    });
    const { config } = sessionRegistry.get(sessionId)!;
    return {
      ...running,
      sessionId,
      config,
      fireSessionEndEvent: enableEndHook(config),
    };
  }

  it('fires SessionEnd once in the closing session before disposing it', async () => {
    const {
      agent,
      agentPromise,
      sessionId,
      config,
      fireSessionEndEvent,
      bootstrapConfig,
    } = await openSessionWithEndHook();
    const onDisconnect = enableEndHook(bootstrapConfig);
    let observedId: string | undefined;
    fireSessionEndEvent.mockImplementation(async () => {
      observedId = sessionIdContext.getStore();
    });

    await agent.closeSession!({ sessionId });
    expect(observedId).toBe(sessionId);
    expect(fireSessionEndEvent).toHaveBeenCalledWith(
      SessionEndReason.Other,
      expect.any(AbortSignal),
    );
    expect(fireSessionEndEvent).toHaveBeenCalledBefore(
      vi.mocked(config.shutdown),
    );

    await agent.closeSession!({ sessionId });
    expect(onDisconnect).not.toHaveBeenCalled();
    transport.close();
    await agentPromise;
    expect(fireSessionEndEvent).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledWith(
      SessionEndReason.PromptInputExit,
      expect.any(AbortSignal),
    );
  });

  it.each([
    ['channel', {}],
    ['daemon', { cancelReason: 'user', drainTimeoutMs: 5000 }],
    [
      'idle-only user',
      { cancelReason: 'user', onlyIfUnheld: true, drainTimeoutMs: 5000 },
    ],
  ] as const)(
    'fires SessionEnd once before shutdown on explicit %s close',
    async (_source, params) => {
      const { agent, agentPromise, sessionId, config, fireSessionEndEvent } =
        await openSessionWithEndHook();
      await expect(
        agent.extMethod!(SERVE_CONTROL_EXT_METHODS.sessionClose, {
          sessionId,
          ...params,
        }),
      ).resolves.toMatchObject({ closed: true });
      expect(fireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.Other,
        expect.any(AbortSignal),
      );
      expect(fireSessionEndEvent).toHaveBeenCalledBefore(
        vi.mocked(config.shutdown),
      );
      transport.close();
      await agentPromise;
      expect(fireSessionEndEvent).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['idle cleanup', { onlyIfUnheld: true }],
    ['abandoned session cleanup', { drainTimeoutMs: 5000 }],
    ['deletion', { requireFlush: true, drainTimeoutMs: 5000 }],
  ] as const)('skips SessionEnd on %s', async (_source, params) => {
    const { agent, agentPromise, sessionId, fireSessionEndEvent } =
      await openSessionWithEndHook();
    await expect(
      agent.extMethod!(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId,
        ...params,
      }),
    ).resolves.toMatchObject({ closed: true });
    transport.close();
    await agentPromise;
    expect(fireSessionEndEvent).not.toHaveBeenCalled();
  });

  it('shares the pending SessionEnd with a concurrent disconnect', async () => {
    const { agent, agentPromise, sessionId, config, fireSessionEndEvent } =
      await openSessionWithEndHook();
    let finish!: () => void;
    fireSessionEndEvent.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );

    const exited = vi.fn();
    const close = agent.closeSession!({ sessionId });
    try {
      await vi.waitFor(() => expect(fireSessionEndEvent).toHaveBeenCalled());
      void agentPromise.then(exited);
      transport.close();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(exited).not.toHaveBeenCalled();
      expect(config.shutdown).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    await Promise.all([close, agentPromise]);
    expect(fireSessionEndEvent).toHaveBeenCalledTimes(1);
  });

  it('still releases the session if SessionEnd fails', async () => {
    const { agent, agentPromise, sessionId, config, fireSessionEndEvent } =
      await openSessionWithEndHook();
    fireSessionEndEvent.mockRejectedValue(new Error('hook failed'));

    await expect(agent.closeSession!({ sessionId })).resolves.toEqual({});
    expect(fireSessionEndEvent).toHaveBeenCalledTimes(1);
    expect(config.shutdown).toHaveBeenCalledTimes(1);
    transport.close();
    await agentPromise;
  });

  it('bounds close even when a SessionEnd hook ignores cancellation', async () => {
    const { agent, agentPromise, sessionId, config, fireSessionEndEvent } =
      await openSessionWithEndHook();
    fireSessionEndEvent.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const close = agent.closeSession!({ sessionId });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(config.shutdown).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await close;
      expect(fireSessionEndEvent.mock.calls[0][1].aborted).toBe(true);
      expect(config.shutdown).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      transport.close();
      await agentPromise;
    }
  });

  it.each(['disabled', 'unregistered'])(
    'skips a %s SessionEnd hook',
    async (state) => {
      const { agent, agentPromise, sessionId, config, fireSessionEndEvent } =
        await openSessionWithEndHook();
      if (state === 'disabled') {
        vi.spyOn(config, 'getDisableAllHooks').mockReturnValue(true);
      } else {
        vi.spyOn(config, 'hasHooksForEvent').mockReturnValue(false);
      }

      await agent.closeSession!({ sessionId });
      transport.close();
      await agentPromise;
      expect(fireSessionEndEvent).not.toHaveBeenCalled();
    },
  );

  it('advertises sessionCapabilities.close in initialize', async () => {
    const { agent, agentPromise } = await bootAgent();

    const init = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.agentCapabilities?.sessionCapabilities?.close).toEqual({});

    transport.close();
    await agentPromise;
  });

  it('closes an active session, cancels ongoing work, and frees resources', async () => {
    const { agent, agentPromise } = await bootAgent();
    const created = await agent.newSession({ cwd, mcpServers: [] });
    const handle = sessionRegistry.get(created.sessionId);
    expect(handle).toBeDefined();

    await expect(
      agent.closeSession!({ sessionId: created.sessionId }),
    ).resolves.toEqual({});

    expect(handle!.beginClose).toHaveBeenCalledWith('user');
    expect(handle!.cancelMcpAppCalls).toHaveBeenCalledTimes(1);
    expect(handle!.cancelPendingPrompt).toHaveBeenCalledTimes(1);
    expect(handle!.waitForActiveTurnsToSettle).toHaveBeenCalledTimes(1);
    expect(handle!.dispose).toHaveBeenCalledTimes(1);
    expect(handle!.config.unregisterSessionRegistry).toHaveBeenCalledTimes(1);
    expect(handle!.config.shutdown).toHaveBeenCalledWith({
      shutdownTelemetry: false,
    });

    await expect(
      agent.setSessionMode!({
        sessionId: created.sessionId,
        modeId: 'default',
      }),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      agent.closeSession!({ sessionId: created.sessionId }),
    ).resolves.toEqual({});

    transport.close();
    await agentPromise;
  });

  it('returns an empty response for an unknown session and rejects empty sessionId', async () => {
    const { agent, agentPromise } = await bootAgent();

    await expect(
      agent.closeSession!({
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
      }),
    ).resolves.toEqual({});

    await expect(
      agent.closeSession!({ sessionId: '   ' }),
    ).rejects.toMatchObject({ code: -32602 });

    transport.close();
    await agentPromise;
  });
});
