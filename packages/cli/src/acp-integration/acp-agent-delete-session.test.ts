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
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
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
import { deleteSession, type SessionDeleteHost } from './session-delete.js';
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

describe('ACP agent session lifecycle: unstable_deleteSession', () => {
  let cwd: string;
  let spies: Array<{ mockRestore(): void }> = [];

  beforeEach(async () => {
    transport.reset();
    sessionRegistry.clear();
    spies = [];
    cwd = await mkdtemp(join(tmpdir(), 'qwen-acp-delete-'));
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
      makeMockConfig(
        sessionCwd ?? cwd,
        argv.sessionId ?? '550e8400-e29b-41d4-a716-446655440010',
      ),
    );
  });

  afterEach(async () => {
    transport.close();
    for (const spy of spies) {
      spy.mockRestore();
    }
    spies = [];
    vi.clearAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  async function bootAgent(bootstrapConfig?: Config) {
    const config = bootstrapConfig ?? makeMockConfig(cwd, 'bootstrap-session');
    const settings = vi.mocked(loadSettings)(cwd);
    const agentPromise = runAcpAgent(config, settings, {} as CliArgs);
    await vi.waitFor(() => {
      expect(transport.agent).toBeDefined();
    });
    return { agent: transport.agent!, agentPromise };
  }

  it('advertises sessionCapabilities.delete in initialize', async () => {
    const { agent, agentPromise } = await bootAgent();

    const init = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.agentCapabilities?.sessionCapabilities?.delete).toEqual({});

    transport.close();
    await agentPromise;
  });

  it('closes an active session, deletes it from storage, and fires the delete hook', async () => {
    const fireSessionDeleteEvent = vi.fn().mockResolvedValue(undefined);
    const bootstrapConfig = {
      ...makeMockConfig(cwd, 'bootstrap-session'),
      getHookSystem: () => ({ fireSessionDeleteEvent }),
    } as unknown as Config;

    const sessionId = '550e8400-e29b-41d4-a716-446655440011';
    vi.mocked(loadCliConfig).mockResolvedValueOnce(
      makeMockConfig(cwd, sessionId),
    );
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    spies.push(
      vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockResolvedValue(sessionId),
      removeSpy,
    );

    const { agent, agentPromise } = await bootAgent(bootstrapConfig);
    const created = await agent.newSession({ cwd, mcpServers: [] });
    const handle = sessionRegistry.get(created.sessionId)!;

    await expect(
      agent.unstable_deleteSession!({ sessionId: created.sessionId }),
    ).resolves.toEqual({});

    expect(handle.beginClose).toHaveBeenCalledWith('user');
    expect(handle.dispose).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith(created.sessionId);
    await vi.waitFor(() =>
      expect(fireSessionDeleteEvent).toHaveBeenCalledWith(created.sessionId),
    );

    transport.close();
    await agentPromise;
  });

  it('cannot start removal until the live-session teardown completes', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440012';
    const order: string[] = [];
    let releaseTeardown!: () => void;
    const teardown = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    const sessionConfig = makeMockConfig(cwd, sessionId);
    spies.push(
      vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockImplementation(async () => {
          order.push('remove');
          return true;
        }),
    );

    const host: SessionDeleteHost = {
      config: sessionConfig,
      findLiveSession: () => ({ getConfig: () => sessionConfig }),
      closeLiveSession: async () => {
        order.push('teardown:start');
        await teardown;
        order.push('teardown:end');
      },
      runForRequest: (_cwd, operation) => operation({} as LoadedSettings),
      resolvePersistedSessionId: async () => sessionId,
    };

    const pending = deleteSession(host, { sessionId });

    await vi.waitFor(() => expect(order).toContain('teardown:start'));
    expect(order).toEqual(['teardown:start']);

    releaseTeardown();
    await expect(pending).resolves.toEqual({});
    expect(order).toEqual(['teardown:start', 'teardown:end', 'remove']);
  });

  it('is idempotent when the session is absent and rejects invalid sessionId', async () => {
    const fireSessionDeleteEvent = vi.fn().mockResolvedValue(undefined);
    const bootstrapConfig = {
      ...makeMockConfig(cwd, 'bootstrap-session'),
      getHookSystem: () => ({ fireSessionDeleteEvent }),
    } as unknown as Config;

    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(false);
    spies.push(
      vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockResolvedValue(undefined),
      removeSpy,
    );

    const { agent, agentPromise } = await bootAgent(bootstrapConfig);
    const missingId = '550e8400-e29b-41d4-a716-446655440099';

    await expect(
      agent.unstable_deleteSession!({ sessionId: missingId }),
    ).resolves.toEqual({});
    expect(removeSpy).toHaveBeenCalledWith(missingId);
    expect(fireSessionDeleteEvent).not.toHaveBeenCalled();

    await expect(
      agent.unstable_deleteSession!({ sessionId: '../escape' }),
    ).rejects.toMatchObject({ code: -32602 });

    transport.close();
    await agentPromise;
  });
});
