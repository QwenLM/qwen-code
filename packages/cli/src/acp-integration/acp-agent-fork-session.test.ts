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
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionTranscriptTooLargeError } from '@qwen-code/qwen-code-core/services/session-transcript-limits.js';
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
  isTurnIdle: ReturnType<typeof vi.fn>;
  assertCanStartTurn: ReturnType<typeof vi.fn>;
  beginHistoryMutation: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

const sessionRegistry = vi.hoisted(() => new Map<string, MockSessionHandle>());

const settingsCache = vi.hoisted(() => ({ loadSettingsCached: vi.fn() }));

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
  settingsCache.loadSettingsCached.mockImplementation((cwd: string) =>
    settings.loadSettings(cwd),
  );
  return { loadSettingsCached: settingsCache.loadSettingsCached };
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
    const isTurnIdle = vi.fn().mockReturnValue(true);
    const assertCanStartTurn = vi.fn().mockResolvedValue(undefined);
    const releaseHistoryMutation = vi.fn();
    const beginHistoryMutation = vi
      .fn()
      .mockReturnValue(releaseHistoryMutation);
    const dispose = vi.fn();
    const handle: MockSessionHandle = {
      sessionId,
      config,
      isTurnIdle,
      assertCanStartTurn,
      beginHistoryMutation,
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
      isTurnIdle,
      assertCanStartTurn,
      beginHistoryMutation,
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
    getSessionService: () => new SessionService(cwd),
    getSessionRuntimeBaseDir: () => Storage.getRuntimeBaseDir(),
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
    loadPausedBackgroundAgents: vi.fn().mockResolvedValue(undefined),
    consumePendingRecoveredAgentsNotice: () => undefined,
  } as unknown as Config;
}

describe('ACP agent session lifecycle: unstable_forkSession', () => {
  let cwd: string;
  let spies: Array<{ mockRestore(): void }> = [];

  beforeEach(async () => {
    transport.reset();
    sessionRegistry.clear();
    spies = [];
    cwd = await mkdtemp(join(tmpdir(), 'qwen-acp-fork-'));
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
        (typeof argv.resume === 'string' ? argv.resume : undefined) ??
          argv.sessionId ??
          'session-1',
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

  async function bootAgent() {
    const bootstrapConfig = makeMockConfig(cwd, 'bootstrap-session');
    const settings = vi.mocked(loadSettings)(cwd);
    const agentPromise = runAcpAgent(bootstrapConfig, settings, {} as CliArgs);
    await vi.waitFor(() => {
      expect(transport.agent).toBeDefined();
    });
    return { agent: transport.agent!, agentPromise };
  }

  it('advertises sessionCapabilities.fork in initialize', async () => {
    const { agent, agentPromise } = await bootAgent();

    const init = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.agentCapabilities?.sessionCapabilities?.fork).toEqual({});

    transport.close();
    await agentPromise;
  });

  it('forks a persisted session and resumes the forked session', async () => {
    const sourceSessionId = '550e8400-e29b-41d4-a716-446655440001';
    const createdIds = new Set<string>([sourceSessionId]);
    const forkSpy = vi
      .spyOn(SessionService.prototype, 'forkSession')
      .mockImplementation(async (_src, targetId) => {
        createdIds.add(targetId);
        return { filePath: join(cwd, `${targetId}.jsonl`), copiedCount: 2 };
      });
    spies.push(
      forkSpy,
      vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (id) =>
          createdIds.has(id) ? id : undefined,
        ),
      vi
        .spyOn(SessionService.prototype, 'getSessionDisplayName')
        .mockResolvedValue('Original title'),
      vi
        .spyOn(SessionService.prototype, 'findSessionTitlesByPrefix')
        .mockResolvedValue([]),
    );

    const { agent, agentPromise } = await bootAgent();
    const forked = await agent.unstable_forkSession!({
      sessionId: sourceSessionId,
      cwd,
      mcpServers: [],
    });

    expect(forked.sessionId).toBeTruthy();
    expect(forked.sessionId).not.toBe(sourceSessionId);
    expect(forkSpy).toHaveBeenCalledWith(
      sourceSessionId,
      forked.sessionId,
      expect.objectContaining({ title: 'Original title(1)' }),
    );
    expect(sessionRegistry.has(forked.sessionId)).toBe(true);

    transport.close();
    await agentPromise;
  });

  it('forks an idle live session through its write barrier without disturbing it', async () => {
    const liveIds = new Set<string>();
    const barrierOrder: string[] = [];
    const forkSpy = vi
      .spyOn(SessionService.prototype, 'forkSession')
      .mockImplementation(async (_src, targetId) => {
        barrierOrder.push('fork');
        liveIds.add(targetId);
        return { filePath: join(cwd, `${targetId}.jsonl`), copiedCount: 3 };
      });
    spies.push(
      forkSpy,
      vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (id) => (liveIds.has(id) ? id : undefined)),
      vi
        .spyOn(SessionService.prototype, 'getSessionDisplayName')
        .mockResolvedValue('Live session'),
      vi
        .spyOn(SessionService.prototype, 'findSessionTitlesByPrefix')
        .mockResolvedValue([]),
    );

    const { agent, agentPromise } = await bootAgent();
    const created = await agent.newSession({ cwd, mcpServers: [] });
    liveIds.add(created.sessionId);

    const runWithWriteBarrier = vi.fn(
      async (operation: () => Promise<unknown>) => {
        barrierOrder.push('barrier-enter');
        const result = await operation();
        barrierOrder.push('barrier-exit');
        return result;
      },
    );
    // The source session records, so its fork must run inside its own barrier.
    const sourceHandle = sessionRegistry.get(created.sessionId)!;
    const recordingHost = sourceHandle.config as unknown as {
      getChatRecordingService: () => unknown;
    };
    const recording = {
      runWithWriteBarrier,
      getCurrentCustomTitle: () => undefined,
      flush: vi.fn().mockResolvedValue(undefined),
    };
    recordingHost.getChatRecordingService = () => recording;

    const forked = await agent.unstable_forkSession!({
      sessionId: created.sessionId,
      cwd,
      mcpServers: [],
    });

    expect(forked.sessionId).not.toBe(created.sessionId);
    expect(forkSpy).toHaveBeenCalledWith(
      created.sessionId,
      forked.sessionId,
      expect.objectContaining({ title: 'Live session(1)' }),
    );
    expect(runWithWriteBarrier).toHaveBeenCalledTimes(1);
    expect(barrierOrder).toEqual(['barrier-enter', 'fork', 'barrier-exit']);
    expect(sourceHandle.assertCanStartTurn).toHaveBeenCalledTimes(1);
    expect(sourceHandle.beginHistoryMutation).toHaveBeenCalledTimes(1);
    expect(sessionRegistry.has(forked.sessionId)).toBe(true);

    transport.close();
    await agentPromise;
  });

  it('never publishes a foreign workspace .env while forking', async () => {
    const foreignCwd = await mkdtemp(join(tmpdir(), 'qwen-acp-foreign-'));
    const sourceSessionId = '550e8400-e29b-41d4-a716-446655440003';
    const knownIds = new Set<string>([sourceSessionId]);
    const forkSpy = vi
      .spyOn(SessionService.prototype, 'forkSession')
      .mockImplementation(async (_src, targetId) => {
        knownIds.add(targetId);
        return {
          filePath: join(foreignCwd, `${targetId}.jsonl`),
          copiedCount: 1,
        };
      });
    spies.push(
      forkSpy,
      vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (id) => (knownIds.has(id) ? id : undefined)),
      vi
        .spyOn(SessionService.prototype, 'getSessionDisplayName')
        .mockResolvedValue('Foreign title'),
      vi
        .spyOn(SessionService.prototype, 'findSessionTitlesByPrefix')
        .mockResolvedValue([]),
    );

    const { agent, agentPromise } = await bootAgent();
    const forked = await agent.unstable_forkSession!({
      sessionId: sourceSessionId,
      cwd: foreignCwd,
      mcpServers: [],
    });

    expect(forkSpy).toHaveBeenCalledWith(
      sourceSessionId,
      forked.sessionId,
      expect.objectContaining({ title: 'Foreign title(1)' }),
    );
    const foreignLoads = (
      settingsCache.loadSettingsCached.mock.calls as Array<
        [string, { skipLoadEnvironment?: boolean }?]
      >
    ).filter(([dir]) => dir === foreignCwd);
    expect(foreignLoads.length).toBeGreaterThan(0);
    for (const load of foreignLoads) {
      expect(load[1]).toEqual({ skipLoadEnvironment: true });
    }

    transport.close();
    await agentPromise;
    await rm(foreignCwd, { recursive: true, force: true });
  });

  it('reports a structured size error when the fork needs partial history', async () => {
    const { agent, agentPromise } = await bootAgent();
    const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
    spies.push(
      vi
        .spyOn(SessionService.prototype, 'forkSession')
        .mockRejectedValue(
          new SessionTranscriptTooLargeError(sessionId, 300, 200),
        ),
    );
    await expect(
      agent.unstable_forkSession!({ sessionId, cwd, mcpServers: [] }),
    ).rejects.toMatchObject({
      code: -32011,
      data: {
        errorKind: 'transcript_too_large',
        sessionId,
        snapshotSize: 300,
        maxBytes: 200,
      },
    });
    transport.close();
    await agentPromise;
  });

  it('rejects forking a busy live session and returns resource not found for missing sessions', async () => {
    spies.push(
      vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockResolvedValue(undefined),
    );

    const { agent, agentPromise } = await bootAgent();
    await expect(
      agent.unstable_forkSession!({
        sessionId: '550e8400-e29b-41d4-a716-446655440099',
        cwd,
        mcpServers: [],
      }),
    ).rejects.toMatchObject({ code: -32002 });

    const created = await agent.newSession({ cwd, mcpServers: [] });
    sessionRegistry.get(created.sessionId)!.isTurnIdle.mockReturnValue(false);
    await expect(
      agent.unstable_forkSession!({
        sessionId: created.sessionId,
        cwd,
        mcpServers: [],
      }),
    ).rejects.toMatchObject({ code: -32602 });

    transport.close();
    await agentPromise;
  });

  it('cleans up the forked transcript if resuming the forked session fails', async () => {
    const sourceSessionId = '550e8400-e29b-41d4-a716-446655440002';
    let forkedId: string | undefined;
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    spies.push(
      vi
        .spyOn(SessionService.prototype, 'forkSession')
        .mockImplementation(async (_src, targetId) => {
          forkedId = targetId;
          return { filePath: join(cwd, `${targetId}.jsonl`), copiedCount: 1 };
        }),
      vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (id) =>
          id === sourceSessionId || id === forkedId ? id : undefined,
        ),
      vi
        .spyOn(SessionService.prototype, 'getSessionDisplayName')
        .mockResolvedValue(undefined),
      vi
        .spyOn(SessionService.prototype, 'findSessionTitlesByPrefix')
        .mockResolvedValue([]),
      removeSpy,
    );
    vi.mocked(loadCliConfig).mockRejectedValueOnce(new Error('resume boom'));

    const { agent, agentPromise } = await bootAgent();
    await expect(
      agent.unstable_forkSession!({
        sessionId: sourceSessionId,
        cwd,
        mcpServers: [],
      }),
    ).rejects.toThrow('resume boom');

    expect(forkedId).toBeDefined();
    expect(removeSpy).toHaveBeenCalledWith(forkedId);

    transport.close();
    await agentPromise;
  });
});
