/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockDebugLogger,
} from './__tests__/acp-agent-mocks.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '../config/config.js';
import {
  BranchPointInvalidError,
  SessionForkSourceUnavailableError,
  SessionService,
  sessionIdContext,
  type Config,
} from '@qwen-code/qwen-code-core';
import { AgentSideConnection, RequestError } from '@agentclientprotocol/sdk';
import {
  loadSettings,
  reloadEnvironment,
} from '@qwen-code/settings/config/settings.js';
import { runWithAcpRuntimeOutputDir } from './runtimeOutputDirContext.js';
import { loadCliConfig } from '../config/config.js';
import { Session } from './session/Session.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('QwenAgent session-management routing (rename / delete / list / branch / close)', () => {
  type AgentSideConnectionLike = { closed: Promise<void> };
  type AgentLike = {
    initialize: (args: Record<string, unknown>) => Promise<unknown>;
    newSession: (args: Record<string, unknown>) => Promise<unknown>;
    extMethod: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  };

  let capturedAgentFactory:
    | ((conn: AgentSideConnectionLike) => AgentLike)
    | undefined;
  let mockConfig: Config;
  let liveCancelPendingPrompt: ReturnType<typeof vi.fn>;
  let liveWaitForActiveTurnsToSettle: ReturnType<typeof vi.fn>;
  let liveBeginCloseIfAvailable: ReturnType<typeof vi.fn>;
  let liveWaitForCloseGateToRelease: ReturnType<typeof vi.fn>;
  let liveReleaseCloseGate: ReturnType<typeof vi.fn>;
  let liveBeginClose: ReturnType<typeof vi.fn>;
  let liveIsIdle: ReturnType<typeof vi.fn>;
  let liveIsTurnIdle: ReturnType<typeof vi.fn>;
  let liveAssertCanStartTurn: ReturnType<typeof vi.fn>;
  let liveBeginHistoryMutation: ReturnType<typeof vi.fn>;
  let liveReleaseHistoryMutation: ReturnType<typeof vi.fn>;

  // Live session sessionId is whatever `getSessionId()` on the inner config
  // returns; matches the existing test scaffolding.
  const liveSessionId = '550e8400-e29b-41d4-a716-446655440000';

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnectionState.reset();
    capturedAgentFactory = undefined;
    liveCancelPendingPrompt = vi.fn().mockResolvedValue(undefined);
    liveWaitForActiveTurnsToSettle = vi.fn().mockResolvedValue(undefined);
    liveBeginCloseIfAvailable = vi.fn(() => liveBeginClose());
    liveWaitForCloseGateToRelease = vi.fn().mockResolvedValue(undefined);
    liveReleaseCloseGate = vi.fn();
    liveBeginClose = vi.fn().mockReturnValue(liveReleaseCloseGate);
    liveIsIdle = vi.fn().mockReturnValue(true);
    liveIsTurnIdle = vi.fn().mockReturnValue(true);
    liveAssertCanStartTurn = vi.fn().mockResolvedValue(undefined);
    liveReleaseHistoryMutation = vi.fn();
    liveBeginHistoryMutation = vi
      .fn()
      .mockReturnValue(liveReleaseHistoryMutation);

    vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
      capturedAgentFactory = factory as typeof capturedAgentFactory;
      return {
        get closed() {
          return mockConnectionState.promise;
        },
      } as unknown as InstanceType<typeof AgentSideConnection>;
    });

    mockConfig = {
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
        getProjectDir: vi.fn().mockReturnValue('/tmp'),
      },
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('test-model'),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getWorkspaceContext: vi.fn().mockReturnValue({}),
      getDebugMode: vi.fn().mockReturnValue(false),
    } as unknown as Config;
  });

  function makeRecordingService() {
    return {
      recordCustomTitle: vi.fn().mockResolvedValue(true),
      recordUserTextElements: vi.fn().mockResolvedValue(undefined),
      getCurrentCustomTitle: vi.fn().mockReturnValue('Source session'),
      flush: vi.fn().mockResolvedValue(undefined),
      runWithWriteBarrier: vi.fn(
        async <T>(operation: () => Promise<T>): Promise<T> => operation(),
      ),
      finalize: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      hasWriteOwnership: vi.fn().mockReturnValue(false),
    };
  }

  function makeLiveSessionInnerConfig(
    recording: ReturnType<typeof makeRecordingService> | null,
  ) {
    const reg = { abortAll: vi.fn(), settlePendingExits: vi.fn() };
    return {
      getModelProvidersConfig: vi.fn(),
      getProviderProtocolConfig: vi.fn().mockReturnValue({}),
      setImageModel: vi.fn(),
      setArtifactSnapshotsEnabled: vi.fn(),
      initialize: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue('m'),
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
      },
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getAvailableModels: vi.fn().mockReturnValue([]),
      getModes: vi.fn().mockReturnValue([]),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getSessionId: vi.fn().mockReturnValue(liveSessionId),
      getAuthType: vi.fn().mockReturnValue('api-key'),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      }),
      getFileSystemService: vi.fn().mockReturnValue(undefined),
      setFileSystemService: vi.fn(),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(true),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue(undefined),
      getChatRecordingService: vi.fn().mockReturnValue(recording),
      hasSessionWriteOwnership: vi
        .fn()
        .mockImplementation(() => recording?.hasWriteOwnership() === true),
      getSessionRuntimeBaseDir: vi.fn().mockReturnValue('/runtime-a'),
      getSessionService: vi.fn(() => new SessionService('/tmp')),
      getBackgroundShellRegistry: vi.fn(() => reg),
    };
  }

  function makeAcpSettings() {
    return {
      // Messaging is on by default, and on it registers every new session
      // through a config these tests do not stage; this suite is about
      // session routing, so it turns the switch off.
      merged: { mcpServers: {}, agents: { crossSessionMessaging: false } },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
  }

  async function bootAgent(
    innerConfig: ReturnType<typeof makeLiveSessionInnerConfig>,
  ) {
    vi.mocked(loadSettings).mockReturnValue(makeAcpSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    const shells = innerConfig.getBackgroundShellRegistry();
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue(liveSessionId),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(innerConfig),
          cancelMcpAppCalls: vi.fn(),
          collectActiveWorkHolds: vi.fn().mockReturnValue([]),
          cancelPendingPrompt: liveCancelPendingPrompt,
          cancelPromptAdmission: vi.fn(
            (controller: AbortController, reason: string) =>
              controller.abort(reason),
          ),
          beginClose: liveBeginClose,
          beginCloseIfAvailable: liveBeginCloseIfAvailable,
          waitForCloseGateToRelease: liveWaitForCloseGateToRelease,
          waitForActiveTurnsToSettle: liveWaitForActiveTurnsToSettle,
          isIdle: liveIsIdle,
          isTurnIdle: liveIsTurnIdle,
          recoverMessageDeletionContext: vi.fn().mockResolvedValue(undefined),
          assertCanStartTurn: liveAssertCanStartTurn,
          assertHistoryContextAvailable: vi.fn(),
          beginHistoryMutation: liveBeginHistoryMutation,
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(() => shells.abortAll?.('session_dispose')),
          takeQueuedPeerDeliveries: vi.fn().mockReturnValue([]),
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeAcpSettings(),
      {} as CliArgs,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    return { agent, agentPromise };
  }

  it('refuses a recap before reading unrecovered deleted history', async () => {
    const innerConfig = makeLiveSessionInnerConfig(makeRecordingService());
    const { agent, agentPromise } = await bootAgent(innerConfig);
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const live = vi.mocked(Session).mock.results.at(-1)!
        .value as InstanceType<typeof Session>;
      vi.mocked(live.assertHistoryContextAvailable).mockImplementation(() => {
        throw new Error('session_history_context_unavailable');
      });
      innerConfig.getLlmClient.mockClear();
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionRecap, {
          sessionId: liveSessionId,
        }),
      ).rejects.toThrow('session_history_context_unavailable');
      expect(innerConfig.getLlmClient).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('does not bind an unvalidated dead session id to debug context', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const { agent, agentPromise } = await bootAgent(innerConfig);
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionRecap, {
          sessionId: '../../escape',
        }),
      ).rejects.toThrow();
      expect(runSpy).not.toHaveBeenCalled();
    } finally {
      runSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('routes through ChatRecordingService.recordCustomTitle when the target session is live', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    // Populate `this.sessions` so the rename target is "live".
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const result = await agent.extMethod('renameSession', {
      cwd: '/tmp',
      sessionId: liveSessionId,
      title: 'New Title',
    });

    expect(recording.recordCustomTitle).toHaveBeenCalledWith(
      'New Title',
      'manual',
    );
    // The strict title promise itself is the durability boundary. A later,
    // unrelated queued record must not be allowed to change this result.
    expect(recording.flush).not.toHaveBeenCalled();
    // The disk-only fallback must NOT fire when a live session exists,
    // otherwise we'd double-write (and the second writer would be the
    // SessionService that lacks the in-memory cache update).
    expect(SessionService).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('validates and records live user text elements', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod('qwen/session/recordTextElements', {
        sessionId: liveSessionId,
        content: 42,
        textElements: [],
      }),
    ).rejects.toThrow('Invalid user text elements payload');

    const payload = {
      sessionId: liveSessionId,
      content: 'hello',
      textElements: [{ text: 'hello', start: 0, end: 5 }],
    };
    await expect(
      agent.extMethod('qwen/session/recordTextElements', payload),
    ).resolves.toEqual({ sessionId: liveSessionId, persisted: true });
    expect(recording.recordUserTextElements).toHaveBeenCalledWith({
      content: payload.content,
      textElements: payload.textElements,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects registering a second session with the same id', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).rejects.toThrow(`Session ${liveSessionId} is already active.`);
    expect(Session).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loads live transcript updates through the owner barrier and pinned session service', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionRuntimeBaseDir.mockReturnValue(
      '/tmp/qwen-runtime-test',
    );
    const loadSession = vi.fn().mockResolvedValue({
      conversation: {
        messages: [],
        startTime: 'start',
        lastUpdated: 'end',
      },
    });
    innerConfig.getSessionService = vi.fn(
      () =>
        ({
          loadSession,
        }) as unknown as InstanceType<typeof SessionService>,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod('qwen/session/loadUpdates', {
        cwd: '/tmp',
        sessionId: liveSessionId,
      }),
    ).resolves.toMatchObject({ startTime: 'start', lastUpdated: 'end' });

    expect(recording.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(innerConfig.getSessionService).toHaveBeenCalledOnce();
    expect(loadSession).toHaveBeenCalledWith(liveSessionId);
    expect(SessionService).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('falls back to SessionService.renameSession when no live session matches the sessionId', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    let renameContext: string | undefined;
    const renameSpy = vi.fn().mockImplementation(async () => {
      renameContext = sessionIdContext.getStore();
      return true;
    });
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          renameSession: renameSpy,
        }) as unknown as InstanceType<typeof SessionService>,
    );

    const deadSessionId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const result = await agent.extMethod('renameSession', {
      cwd: '/tmp',
      sessionId: deadSessionId,
      title: 'Renamed Offline',
    });

    expect(SessionService).toHaveBeenCalledWith('/tmp');
    expect(renameSpy).toHaveBeenCalledWith(deadSessionId, 'Renamed Offline');
    expect(renameContext).toBe(deadSessionId);
    // The live recording belongs to a *different* sessionId; it must
    // be left untouched, otherwise we'd corrupt an unrelated session's
    // title cache.
    expect(recording.recordCustomTitle).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('fires SessionDelete after an offline session is removed', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    let deleteHookContext: string | undefined;
    const sessionDeleteHook = vi.fn().mockImplementation(async () => {
      deleteHookContext = sessionIdContext.getStore();
    });
    mockConfig.getHookSystem = vi.fn().mockReturnValue({
      fireSessionDeleteEvent: sessionDeleteHook,
    });
    const { agent, agentPromise } = await bootAgent(innerConfig);

    let removeSessionContext: string | undefined;
    const removeSession = vi.fn().mockImplementation(async () => {
      removeSessionContext = sessionIdContext.getStore();
      return true;
    });
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({ removeSession }) as unknown as InstanceType<typeof SessionService>,
    );

    const deletedSessionId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    await expect(
      agent.extMethod('deleteSession', {
        cwd: '/tmp',
        sessionId: deletedSessionId,
      }),
    ).resolves.toEqual({ success: true });

    expect(removeSession).toHaveBeenCalledWith(deletedSessionId);
    expect(removeSessionContext).toBe(deletedSessionId);
    await vi.waitFor(() =>
      expect(sessionDeleteHook).toHaveBeenCalledWith(deletedSessionId),
    );
    expect(deleteHookContext).toBe(deletedSessionId);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not fire SessionDelete when offline session removal fails', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const sessionDeleteHook = vi.fn().mockResolvedValue(undefined);
    mockConfig.getHookSystem = vi.fn().mockReturnValue({
      fireSessionDeleteEvent: sessionDeleteHook,
    });
    const { agent, agentPromise } = await bootAgent(innerConfig);

    const removeSession = vi.fn().mockResolvedValue(false);
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({ removeSession }) as unknown as InstanceType<typeof SessionService>,
    );

    const deletedSessionId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    await expect(
      agent.extMethod('deleteSession', {
        cwd: '/tmp',
        sessionId: deletedSessionId,
      }),
    ).resolves.toEqual({ success: false });

    expect(removeSession).toHaveBeenCalledWith(deletedSessionId);
    expect(sessionDeleteHook).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns success when SessionDelete rejects after offline session removal', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const sessionDeleteHook = vi.fn().mockRejectedValue(new Error('failed'));
    mockConfig.getHookSystem = vi.fn().mockReturnValue({
      fireSessionDeleteEvent: sessionDeleteHook,
    });
    const { agent, agentPromise } = await bootAgent(innerConfig);

    const removeSession = vi.fn().mockResolvedValue(true);
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({ removeSession }) as unknown as InstanceType<typeof SessionService>,
    );

    const deletedSessionId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    await expect(
      agent.extMethod('deleteSession', {
        cwd: '/tmp',
        sessionId: deletedSessionId,
      }),
    ).resolves.toEqual({ success: true });

    await vi.waitFor(() =>
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        'SessionDelete hook failed for 6ba7b810-9dad-11d1-80b4-00c04fd430c8: failed',
      ),
    );
    expect(sessionDeleteHook).toHaveBeenCalledWith(deletedSessionId);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resolves deleteSession settings per request, not from the this.settings cache', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    // Multi-workspace daemon shape: this.settings holds the boot workspace's
    // settings; the delete targets a cwd whose own settings (and therefore
    // advanced.runtimeOutputDir) resolve differently. Routing through the
    // stale cache would scan the wrong runtime root.
    const perRequestSettings = makeAcpSettings();
    vi.mocked(loadSettings).mockReturnValue(perRequestSettings);
    const removeSession = vi.fn().mockResolvedValue(true);
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({ removeSession }) as unknown as InstanceType<typeof SessionService>,
    );
    vi.mocked(runWithAcpRuntimeOutputDir).mockClear();

    await agent.extMethod('deleteSession', {
      cwd: '/work/workspace-a',
      sessionId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    });

    expect(runWithAcpRuntimeOutputDir).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![0]).toBe(
      perRequestSettings,
    );
    // Pin the per-request cwd too: settings must be resolved FROM the
    // request's directory and routing must target it — not the boot
    // workspace's dir.
    expect(loadSettings).toHaveBeenCalledWith('/work/workspace-a', {
      skipLoadEnvironment: true,
    });
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![1]).toBe(
      '/work/workspace-a',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resolves dead-session renameSession settings per request, not from the this.settings cache', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    const perRequestSettings = makeAcpSettings();
    vi.mocked(loadSettings).mockReturnValue(perRequestSettings);
    const renameSession = vi.fn().mockResolvedValue(true);
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({ renameSession }) as unknown as InstanceType<typeof SessionService>,
    );
    vi.mocked(runWithAcpRuntimeOutputDir).mockClear();

    // No newSession: the target is not live in this process, so the rename
    // takes the disk-only SessionService path.
    await agent.extMethod('renameSession', {
      cwd: '/work/workspace-a',
      sessionId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
      title: 'renamed elsewhere',
    });

    expect(renameSession).toHaveBeenCalledWith(
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
      'renamed elsewhere',
    );
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![0]).toBe(
      perRequestSettings,
    );
    expect(loadSettings).toHaveBeenCalledWith('/work/workspace-a', {
      skipLoadEnvironment: true,
    });
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![1]).toBe(
      '/work/workspace-a',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resolves listSessions settings per request, not from the this.settings cache', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    const perRequestSettings = makeAcpSettings();
    vi.mocked(loadSettings).mockReturnValue(perRequestSettings);
    const listSessions = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: undefined });
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({ listSessions }) as unknown as InstanceType<typeof SessionService>,
    );
    vi.mocked(runWithAcpRuntimeOutputDir).mockClear();

    await (
      agent as unknown as {
        listSessions: (p: Record<string, unknown>) => Promise<unknown>;
      }
    ).listSessions({ cwd: '/work/workspace-a' });

    expect(listSessions).toHaveBeenCalled();
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![0]).toBe(
      perRequestSettings,
    );
    expect(loadSettings).toHaveBeenCalledWith('/work/workspace-a', {
      skipLoadEnvironment: true,
    });
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![1]).toBe(
      '/work/workspace-a',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a live-session loadUpdates from a foreign cwd without publishing its env', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    vi.mocked(loadSettings).mockClear();
    vi.mocked(reloadEnvironment).mockClear();

    await expect(
      agent.extMethod('qwen/session/loadUpdates', {
        cwd: '/work/foreign-live-replay',
        sessionId: liveSessionId,
      }),
    ).rejects.toThrow('The live session belongs to another workspace.');

    // The scope check resolves settings for the REQUEST cwd before it can
    // reject, so that read must skip env: a refused foreign request still
    // touched the loader, and the pre-fix shape published its `.env` here.
    expect(loadSettings).toHaveBeenCalledWith('/work/foreign-live-replay', {
      skipLoadEnvironment: true,
    });
    expect(reloadEnvironment).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resolves non-live qwen/session/loadUpdates settings per request, not from the this.settings cache', async () => {
    const innerConfig = makeLiveSessionInnerConfig(null);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    // No newSession: the target is not live in this process, so loadUpdates
    // takes the disk-only SessionService branch. `this.settings` holds the
    // boot workspace's settings; the request names another cwd whose own
    // settings must pin the read.
    const perRequestSettings = makeAcpSettings();
    vi.mocked(loadSettings).mockReturnValue(perRequestSettings);
    const loadSession = vi.fn().mockResolvedValue(null);
    vi.mocked(SessionService).mockImplementation(
      () => ({ loadSession }) as unknown as InstanceType<typeof SessionService>,
    );
    vi.mocked(runWithAcpRuntimeOutputDir).mockClear();

    await expect(
      agent.extMethod('qwen/session/loadUpdates', {
        cwd: '/work/workspace-a',
        sessionId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
      }),
    ).resolves.toEqual({ updates: [] });

    expect(SessionService).toHaveBeenCalledWith('/work/workspace-a');
    expect(loadSession).toHaveBeenCalledWith(
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    );
    expect(loadSettings).toHaveBeenCalledWith('/work/workspace-a', {
      skipLoadEnvironment: true,
    });
    expect(runWithAcpRuntimeOutputDir).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![0]).toBe(
      perRequestSettings,
    );
    expect(vi.mocked(runWithAcpRuntimeOutputDir).mock.calls[0]![1]).toBe(
      '/work/workspace-a',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns success=false when the live ChatRecordingService rejects the title (I/O error)', async () => {
    const recording = makeRecordingService();
    recording.recordCustomTitle.mockResolvedValue(false);
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const result = await agent.extMethod('renameSession', {
      cwd: '/tmp',
      sessionId: liveSessionId,
      title: 'New Title',
    });

    expect(recording.flush).not.toHaveBeenCalled();
    expect(result).toEqual({ success: false });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('waits for the live title write itself and ignores unrelated flush state', async () => {
    const recording = makeRecordingService();
    let resolveTitle!: (value: boolean) => void;
    recording.recordCustomTitle.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveTitle = resolve;
        }),
    );
    recording.flush.mockRejectedValue(new Error('flush failed'));
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    let settled = false;
    const renamePromise = agent
      .extMethod('renameSession', {
        cwd: '/tmp',
        sessionId: liveSessionId,
        title: 'New Title',
      })
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() =>
      expect(recording.recordCustomTitle).toHaveBeenCalled(),
    );
    expect(settled).toBe(false);
    resolveTitle(true);
    await expect(renamePromise).resolves.toEqual({ success: true });
    expect(recording.recordCustomTitle).toHaveBeenCalledWith(
      'New Title',
      'manual',
    );
    expect(recording.flush).not.toHaveBeenCalled();
    expect(SessionService).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns the durable result from qwen/control/session/title without an extra flush', async () => {
    const recording = makeRecordingService();
    recording.recordCustomTitle.mockResolvedValue(false);
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTitle,
      {
        sessionId: liveSessionId,
        displayName: 'Remote Title',
        titleSource: 'auto',
      },
    );

    expect(recording.recordCustomTitle).toHaveBeenCalledWith(
      'Remote Title',
      'auto',
    );
    expect(recording.flush).not.toHaveBeenCalled();
    expect(result).toEqual({
      sessionId: liveSessionId,
      displayName: 'Remote Title',
      titleSource: 'auto',
      persisted: false,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('accepts a 200-code-point title with astral characters on both ACP gates', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // 200 code points but 300 UTF-16 units: the old `.length` gates rejected
    // this, the code-point gates must accept it.
    const astralTitle = 'a'.repeat(100) + '\u{1F600}'.repeat(100);

    const renameResult = await agent.extMethod('renameSession', {
      cwd: '/tmp',
      sessionId: liveSessionId,
      title: astralTitle,
    });
    expect(renameResult).toEqual({ success: true });

    const titleResult = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTitle,
      {
        sessionId: liveSessionId,
        displayName: astralTitle,
        titleSource: 'auto',
      },
    );
    expect(titleResult).toMatchObject({
      sessionId: liveSessionId,
      displayName: astralTitle,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a 201-code-point title on both ACP gates', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const tooLongTitle = 'a'.repeat(101) + '\u{1F600}'.repeat(100);

    await expect(
      agent.extMethod('renameSession', {
        cwd: '/tmp',
        sessionId: liveSessionId,
        title: tooLongTitle,
      }),
    ).rejects.toThrow('Title too long');

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
        sessionId: liveSessionId,
        displayName: tooLongTitle,
        titleSource: 'auto',
      }),
    ).rejects.toThrow('Title too long');

    expect(recording.recordCustomTitle).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not branch a live session when its write barrier fails', async () => {
    const recording = makeRecordingService();
    recording.runWithWriteBarrier.mockRejectedValue(
      new Error('write barrier failed'),
    );
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        cwd: '/tmp',
        sessionId: liveSessionId,
      }),
    ).rejects.toThrow('write barrier failed');
    expect(sessionService.forkSession).not.toHaveBeenCalled();
    expect(SessionService).not.toHaveBeenCalled();
    expect(liveBeginHistoryMutation).toHaveBeenCalledOnce();
    expect(liveReleaseHistoryMutation).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a branch at the agent gate when assertCanStartTurn fails', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    liveAssertCanStartTurn.mockRejectedValueOnce(
      new Error('Session is closing'),
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        cwd: '/tmp',
        sessionId: liveSessionId,
      }),
    ).rejects.toThrow('Session is closing');
    expect(liveAssertCanStartTurn).toHaveBeenCalledOnce();
    expect(sessionService.forkSession).not.toHaveBeenCalled();
    // Ordering invariant: beginHistoryMutation must run only AFTER a passing
    // assertCanStartTurn, so a failing assert never leaves the busy latch set
    // with no wired release.
    expect(liveBeginHistoryMutation).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a branch before queueing while an automatic turn is active', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    liveIsTurnIdle.mockReturnValue(false);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        cwd: '/tmp',
        sessionId: liveSessionId,
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
    expect(liveAssertCanStartTurn).not.toHaveBeenCalled();
    expect(liveBeginHistoryMutation).not.toHaveBeenCalled();
    expect(sessionService.forkSession).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('surfaces session_busy errorKind when a branch hits a busy session', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    // Mirrors Session.beginHistoryMutation()'s busy throw: the branch
    // handler must let errorKind reach the caller (the rewind endpoint
    // already maps the same condition to session_busy).
    liveBeginHistoryMutation.mockImplementation(() => {
      throw new RequestError(-32602, 'Session is busy processing a turn', {
        errorKind: 'session_busy',
      });
    });
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        cwd: '/tmp',
        sessionId: liveSessionId,
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
    expect(sessionService.forkSession).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('branches through its pinned SessionService while only non-turn work remains', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
      renameSession: vi.fn().mockResolvedValue(true),
      removeSession: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionRuntimeBaseDir.mockReturnValue('/runtime-source');
    innerConfig.storage.getProjectRoot.mockReturnValue('/workspace-source');
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/workspace-source', mcpServers: [] });
    liveIsIdle.mockReturnValue(false);
    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionBranch,
      {
        cwd: '/workspace-other',
        sessionId: liveSessionId,
        name: '创建 MR 描述生成 Skill',
      },
    );

    expect(recording.flush).not.toHaveBeenCalled();
    expect(recording.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(liveBeginHistoryMutation).toHaveBeenCalledOnce();
    expect(liveReleaseHistoryMutation).toHaveBeenCalledOnce();
    expect(innerConfig.getSessionService).toHaveBeenCalledOnce();
    expect(SessionService).not.toHaveBeenCalled();
    expect(sessionService.forkSession).toHaveBeenCalledWith(
      liveSessionId,
      expect.any(String),
      { title: '创建 MR 描述生成 Skill(1)' },
    );
    expect(sessionService.renameSession).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      title: '创建 MR 描述生成 Skill(1)',
      displayName: '创建 MR 描述生成 Skill(1)',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses a daemon-reserved target session id for branch publication', async () => {
    const targetSessionId = '11111111-1111-4111-8111-111111111111';
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionBranch,
      {
        cwd: '/tmp',
        sessionId: liveSessionId,
        targetSessionId,
      },
    );

    expect(sessionService.forkSession).toHaveBeenCalledWith(
      liveSessionId,
      targetSessionId,
      { title: 'Source session(1)' },
    );
    expect(result).toMatchObject({ newSessionId: targetSessionId });
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects an invalid daemon-reserved branch target id', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        cwd: '/tmp',
        sessionId: liveSessionId,
        targetSessionId: 'a'.repeat(32),
      }),
    ).rejects.toThrow('Invalid targetSessionId');
    expect(sessionService.forkSession).not.toHaveBeenCalled();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    {
      sourceTitle: 'Source session(2)',
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: 'Source session(1)',
    },
    {
      sourceTitle: 'Source session(2)',
      name: 'Source session(2)',
      atRecordId: 'checkpoint-1',
      persistedDisplayName: undefined,
      expectedTitle: 'Source session(2)(1)',
    },
    {
      sourceTitle: 'Recorder title',
      name: 'Picker title(2)',
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: 'Picker title(2)(1)',
    },
    {
      sourceTitle: 'Recorder title',
      name: 'Roadmap (2026)',
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: 'Roadmap (2026)(1)',
    },
    {
      sourceTitle: 'Source session (Branch)',
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: 'Source session(1)',
    },
    {
      sourceTitle: 'Source session (Branch 2)',
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: 'Source session(1)',
    },
    {
      sourceTitle: '(Branch)',
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: '550e8400(1)',
    },
    {
      sourceTitle: '(Branch 2)',
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: '550e8400(1)',
    },
    {
      sourceTitle: undefined,
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: 'Prompt session',
      expectedTitle: 'Prompt session(1)',
    },
    {
      sourceTitle: undefined,
      name: 'Sprint (2)',
      atRecordId: 'checkpoint-2',
      persistedDisplayName: 'Sprint (2)',
      expectedTitle: 'Sprint (2)(1)',
    },
    {
      sourceTitle: undefined,
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: '550e8400(1)',
    },
    {
      sourceTitle: '',
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: undefined,
      expectedTitle: '550e8400(1)',
    },
    {
      sourceTitle: undefined,
      name: undefined,
      atRecordId: undefined,
      persistedDisplayName: '   ',
      expectedTitle: '550e8400(1)',
    },
  ])(
    'derives the branch title from $sourceTitle',
    async ({
      sourceTitle,
      name,
      atRecordId,
      persistedDisplayName,
      expectedTitle,
    }) => {
      const recording = makeRecordingService();
      recording.getCurrentCustomTitle.mockReturnValue(sourceTitle);
      const sessionService = {
        forkSession: vi.fn().mockResolvedValue(undefined),
        findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
        getSessionDisplayName: vi.fn().mockResolvedValue(persistedDisplayName),
        renameSession: vi.fn().mockResolvedValue(true),
        removeSession: vi.fn().mockResolvedValue(undefined),
      };
      const innerConfig = makeLiveSessionInnerConfig(recording);
      innerConfig.getSessionService.mockReturnValue(
        sessionService as unknown as SessionService,
      );
      const { agent, agentPromise } = await bootAgent(innerConfig);

      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const result = await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionBranch,
        {
          cwd: '/tmp',
          sessionId: liveSessionId,
          ...(name !== undefined ? { name } : {}),
          ...(atRecordId !== undefined ? { atRecordId } : {}),
        },
      );

      expect(sessionService.forkSession).toHaveBeenCalledWith(
        liveSessionId,
        expect.any(String),
        {
          title: expectedTitle,
          ...(atRecordId !== undefined ? { atRecordId } : {}),
        },
      );
      expect(result).toMatchObject({
        title: expectedTitle,
        displayName: expectedTitle,
      });
      expect(sessionService.getSessionDisplayName).toHaveBeenCalledTimes(
        sourceTitle === undefined && name === undefined ? 1 : 0,
      );

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('creates a side task with source metadata and no branch suffix', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      renameSession: vi.fn().mockResolvedValue(true),
      removeSession: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionSideTask,
      {
        cwd: '/tmp',
        sessionId: liveSessionId,
        name: 'Side task(2)',
      },
    );

    expect(sessionService.forkSession).toHaveBeenCalledWith(
      liveSessionId,
      expect.any(String),
      {
        source: {
          sourceType: 'side_task',
          sourceId: liveSessionId,
        },
        title: 'Side task(2)',
      },
    );
    expect(recording.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(sessionService.renameSession).not.toHaveBeenCalled();
    expect(sessionService.removeSession).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      title: 'Side task(2)',
      displayName: 'Side task(2)',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('falls back to the session id for an empty normalized side-task title', async () => {
    const recording = makeRecordingService();
    recording.getCurrentCustomTitle.mockReturnValue('(Branch)');
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionSideTask,
      {
        cwd: '/tmp',
        sessionId: liveSessionId,
      },
    );

    expect(sessionService.forkSession).toHaveBeenCalledWith(
      liveSessionId,
      expect.any(String),
      expect.objectContaining({ title: '550e8400' }),
    );
    expect(result).toMatchObject({
      title: '550e8400',
      displayName: '550e8400',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('normalizes the source custom title for a nameless side task', async () => {
    const recording = makeRecordingService();
    recording.getCurrentCustomTitle.mockReturnValue('My Project(2)');
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionSideTask,
      {
        cwd: '/tmp',
        sessionId: liveSessionId,
      },
    );

    expect(sessionService.forkSession).toHaveBeenCalledWith(
      liveSessionId,
      expect.any(String),
      expect.objectContaining({ title: 'My Project' }),
    );
    expect(result).toMatchObject({
      title: 'My Project',
      displayName: 'My Project',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects atRecordId on a side task instead of silently discarding it', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      renameSession: vi.fn().mockResolvedValue(true),
      removeSession: vi.fn().mockResolvedValue(undefined),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSideTask, {
        cwd: '/tmp',
        sessionId: liveSessionId,
        name: 'Side task',
        atRecordId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toThrow('atRecordId is not supported for side tasks');
    expect(sessionService.forkSession).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('maps an inactive durable checkpoint to branch_point_invalid', async () => {
    const checkpoint = '11111111-1111-4111-8111-111111111111';
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi
        .fn()
        .mockRejectedValue(new BranchPointInvalidError(checkpoint)),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        cwd: '/tmp',
        sessionId: liveSessionId,
        atRecordId: checkpoint,
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'branch_point_invalid', recordId: checkpoint },
    });
    expect(sessionService.forkSession).toHaveBeenCalledWith(
      liveSessionId,
      expect.any(String),
      { title: 'Source session(1)', atRecordId: checkpoint },
    );
    expect(liveBeginHistoryMutation).toHaveBeenCalledOnce();
    expect(liveReleaseHistoryMutation).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('maps an empty fork source to session_not_found', async () => {
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi
        .fn()
        .mockRejectedValue(
          new SessionForkSourceUnavailableError(liveSessionId),
        ),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        cwd: '/tmp',
        sessionId: liveSessionId,
      }),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'session_not_found', sessionId: liveSessionId },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('acknowledges only an actual strict retirement and keeps ordinary close idempotent', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);
    const request = {
      sessionId: liveSessionId,
      retirementOperationId: '648dff9c-7fc2-4f15-9e57-3291c3d9d935',
      requireFlush: true,
      onlyIfUnheld: true,
    };
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, request),
      ).rejects.toThrow('requires a live native session');
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      innerConfig.getChatRecordingService.mockReturnValueOnce(null);
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, request),
      ).resolves.toMatchObject({
        closed: false,
        retirementOperationId: request.retirementOperationId,
        retirementUnavailable: true,
      });
      recording.flush.mockRejectedValueOnce(new Error('recorder flush failed'));
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, request),
      ).resolves.toMatchObject({
        closed: false,
        retirementOperationId: request.retirementOperationId,
        retirementUnavailable: true,
      });
      expect(recording.close).not.toHaveBeenCalled();
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, request),
      ).resolves.toEqual({
        sessionId: liveSessionId,
        closed: true,
        retirementOperationId: request.retirementOperationId,
      });
      expect(recording.flush).toHaveBeenCalled();
      expect(recording.close).toHaveBeenCalled();
      const shells = innerConfig.getBackgroundShellRegistry();
      expect(shells.abortAll).toHaveBeenCalledWith('session_dispose');
      expect(shells.settlePendingExits).toHaveBeenCalled();
      expect(
        shells.settlePendingExits.mock.invocationCallOrder[0],
      ).toBeLessThan(recording.close.mock.invocationCallOrder[0]);
      expect(recording.close.mock.invocationCallOrder[0]).toBeLessThan(
        shells.abortAll.mock.invocationCallOrder[0],
      );
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
          sessionId: liveSessionId,
        }),
      ).resolves.toEqual({ sessionId: liveSessionId, closed: true });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('does not finalize the source recorder while a branch mutation is active', async () => {
    let releaseFork!: () => void;
    let markForkStarted!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    const forkStarted = new Promise<void>((resolve) => {
      markForkStarted = resolve;
    });
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn(async () => {
        markForkStarted();
        await forkGate;
      }),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const branch = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
      cwd: '/tmp',
      sessionId: liveSessionId,
    });
    await forkStarted;
    const close = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
      sessionId: liveSessionId,
    });
    // Advance the close to the mutation queue before asserting: without the
    // gate it would reach recorder.finalize() on its own, which is what
    // makes the not-called assertion discriminate.
    await vi.waitFor(() =>
      expect(liveWaitForActiveTurnsToSettle).toHaveBeenCalled(),
    );
    for (let tick = 0; tick < 20; tick++) {
      await Promise.resolve();
    }

    expect(recording.finalize).not.toHaveBeenCalled();
    releaseFork();
    await branch;
    await close;
    expect(recording.finalize).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('times out close while a branch holds the history mutation gate', async () => {
    let releaseBranchAdmission!: () => void;
    const branchAdmission = new Promise<void>((resolve) => {
      releaseBranchAdmission = resolve;
    });
    liveAssertCanStartTurn.mockReturnValueOnce(branchAdmission);
    const recording = makeRecordingService();
    const sessionService = {
      forkSession: vi.fn().mockResolvedValue(undefined),
      findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    };
    const innerConfig = makeLiveSessionInnerConfig(recording);
    innerConfig.getSessionService.mockReturnValue(
      sessionService as unknown as SessionService,
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const branch = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
      cwd: '/tmp',
      sessionId: liveSessionId,
    });
    await vi.waitFor(() =>
      expect(liveAssertCanStartTurn).toHaveBeenCalledOnce(),
    );

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: liveSessionId,
        drainTimeoutMs: 5,
      }),
    ).rejects.toThrow('Session close timed out');
    expect(liveReleaseCloseGate).toHaveBeenCalledOnce();
    expect(recording.finalize).not.toHaveBeenCalled();
    expect(
      (
        agent as unknown as {
          getActiveSessions: () => Array<{ getId: () => string }>;
        }
      )
        .getActiveSessions()
        .map((session) => session.getId()),
    ).toContain(liveSessionId);

    releaseBranchAdmission();
    await branch;

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps the live session open when strict session close flush fails', async () => {
    const recording = makeRecordingService();
    recording.flush.mockRejectedValue(new Error('flush failed'));
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod('qwen/control/session/close', {
        sessionId: liveSessionId,
        requireFlush: true,
      }),
    ).rejects.toThrow('flush failed');
    expect(
      (
        agent as unknown as {
          getActiveSessions: () => Array<{ getId: () => string }>;
        }
      )
        .getActiveSessions()
        .map((session) => session.getId()),
    ).toContain(liveSessionId);
    expect(recording.flush).toHaveBeenCalledOnce();
    expect(liveCancelPendingPrompt).not.toHaveBeenCalled();
    expect(innerConfig.shutdown).not.toHaveBeenCalled();

    await expect(
      agent.extMethod('qwen/control/session/close', {
        sessionId: liveSessionId,
        requireFlush: true,
      }),
    ).rejects.toThrow('flush failed');
    expect(recording.flush).toHaveBeenCalledTimes(2);
    expect(liveCancelPendingPrompt).not.toHaveBeenCalled();
    expect(innerConfig.shutdown).not.toHaveBeenCalled();

    await expect(
      agent.extMethod('qwen/control/session/close', {
        sessionId: liveSessionId,
        requireFlush: false,
      }),
    ).resolves.toEqual({ sessionId: liveSessionId, closed: true });
    expect(recording.flush).toHaveBeenCalledTimes(3);
    expect(liveCancelPendingPrompt).toHaveBeenCalledOnce();
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();
    expect(
      (
        agent as unknown as {
          getActiveSessions: () => Array<{ getId: () => string }>;
        }
      )
        .getActiveSessions()
        .map((session) => session.getId()),
    ).not.toContain(liveSessionId);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([false, true])(
    'flushes and closes the recorder (skipTitleReanchor=%s)',
    async (skipTitleReanchor) => {
      const recording = makeRecordingService();
      const { agent, agentPromise } = await bootAgent(
        makeLiveSessionInnerConfig(recording),
      );
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
            sessionId: liveSessionId,
            requireFlush: true,
            onlyIfUnheld: true,
            ...(skipTitleReanchor ? { skipTitleReanchor: true } : {}),
          }),
        ).resolves.toEqual({ sessionId: liveSessionId, closed: true });
        expect(recording.flush).toHaveBeenCalledTimes(2);
        expect(recording.close).toHaveBeenCalledOnce();
        expect(recording.finalize).toHaveBeenCalledTimes(
          skipTitleReanchor ? 0 : 1,
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('passes explicit client close intent through the close gate', async () => {
    const recording = makeRecordingService();
    const { agent, agentPromise } = await bootAgent(
      makeLiveSessionInnerConfig(recording),
    );
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const admission = new AbortController();
    (
      agent as unknown as {
        activePromptCalls: Map<string, Set<{ controller: AbortController }>>;
      }
    ).activePromptCalls.set(
      liveSessionId,
      new Set([{ controller: admission }]),
    );
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: liveSessionId,
        cancelReason: 'user',
      }),
    ).resolves.toEqual({ sessionId: liveSessionId, closed: true });
    expect(liveBeginClose).toHaveBeenCalledWith('user');
    expect(admission.signal.reason).toBe('qwen:user-cancel');
    expect(liveCancelPendingPrompt).toHaveBeenCalledOnce();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not abort an active generation when the close gate is unavailable', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const controller = new AbortController();
    const abort = vi.spyOn(controller, 'abort');
    (
      agent as unknown as {
        generationControllers: Map<
          string,
          { sessionId: string; controller: AbortController }
        >;
      }
    ).generationControllers.set('active-generation', {
      sessionId: liveSessionId,
      controller,
    });
    liveBeginClose.mockImplementationOnce(() => {
      throw new Error('close gate unavailable');
    });

    await expect(
      agent.extMethod('qwen/control/session/close', {
        sessionId: liveSessionId,
      }),
    ).rejects.toThrow('close gate unavailable');
    expect(abort).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('waits for a held close gate before disposing the live writer', async () => {
    let gateHeld = true;
    let releaseHeldGate!: () => void;
    liveBeginCloseIfAvailable.mockImplementation(() =>
      gateHeld ? null : liveBeginClose(),
    );
    liveWaitForCloseGateToRelease.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseHeldGate = () => {
          gateHeld = false;
          resolve();
        };
      }),
    );
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    let settled = false;
    const disposing = (
      agent as unknown as { disposeSessions: () => Promise<void> }
    )
      .disposeSessions()
      .finally(() => {
        settled = true;
      });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(recording.close).not.toHaveBeenCalled();

    releaseHeldGate();
    await disposing;
    expect(recording.close).toHaveBeenCalledOnce();
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not let a memory flush size the disposal drain', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    // A flush that never settles stands in for a forked extraction: nothing
    // bounds the disposal drain from outside, so awaiting it here would hold
    // process exit — and every session MCP subprocess — open for the whole
    // SESSION_DRAIN_TIMEOUT_MS.
    const flushPendingExtract = vi
      .fn()
      .mockReturnValue(new Promise<boolean>(() => {}));
    (
      innerConfig as unknown as { getMemoryManager: () => unknown }
    ).getMemoryManager = vi.fn().mockReturnValue({ flushPendingExtract });
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const settled = await Promise.race([
      (agent as unknown as { disposeSessions: () => Promise<void> })
        .disposeSessions()
        .then(() => 'disposed' as const),
      new Promise<'timeout'>((resolve) => {
        setTimeout(() => resolve('timeout'), 2_000);
      }),
    ]);

    expect(settled).toBe('disposed');
    expect(flushPendingExtract).not.toHaveBeenCalled();
    // The close still ran to completion — only the flush was skipped.
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('runs the close memory flush with the remaining close budget', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const flushPendingExtract = vi.fn().mockResolvedValue(true);
    (
      innerConfig as unknown as { getMemoryManager: () => unknown }
    ).getMemoryManager = vi.fn().mockReturnValue({
      flushPendingExtract,
      pendingExtractTurns: vi.fn().mockReturnValue(0),
    });
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
      sessionId: liveSessionId,
    });

    expect(flushPendingExtract).toHaveBeenCalledOnce();
    const [sessionId, budget] = flushPendingExtract.mock.calls[0] as [
      string,
      number,
    ];
    expect(sessionId).toBe(liveSessionId);
    expect(budget).toBeGreaterThan(0);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reports the dropped close memory flush when the close budget is exhausted', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const flushPendingExtract = vi.fn().mockResolvedValue(true);
    const pendingExtractTurns = vi.fn().mockReturnValue(3);
    (
      innerConfig as unknown as { getMemoryManager: () => unknown }
    ).getMemoryManager = vi.fn().mockReturnValue({
      flushPendingExtract,
      pendingExtractTurns,
    });
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // The settle phase consumes the whole close budget before the flush is
    // sized, so the residue is non-positive and the flush is dropped.
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      liveWaitForActiveTurnsToSettle.mockImplementation(async () => {
        now += 60;
      });
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: liveSessionId,
        drainTimeoutMs: 50,
      });
    } finally {
      clock.mockRestore();
    }

    expect(flushPendingExtract).not.toHaveBeenCalled();
    expect(pendingExtractTurns).toHaveBeenCalledWith(liveSessionId);
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('dropped the close auto-memory flush'),
      expect.objectContaining({
        sessionId: liveSessionId,
        reason: 'close_budget_exhausted',
        owedTurns: 3,
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('times out a stuck close drain without releasing the live writer', async () => {
    const recording = makeRecordingService();
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const { agent, agentPromise } = await bootAgent(innerConfig);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    liveWaitForActiveTurnsToSettle.mockReturnValueOnce(
      new Promise<void>(() => {}),
    );

    await expect(
      agent.extMethod('qwen/control/session/close', {
        sessionId: liveSessionId,
        drainTimeoutMs: 5,
      }),
    ).rejects.toThrow('Session close timed out');
    expect(recording.close).not.toHaveBeenCalled();
    expect(liveReleaseCloseGate).toHaveBeenCalledOnce();
    expect(
      (
        agent as unknown as {
          getActiveSessions: () => Array<{ getId: () => string }>;
        }
      )
        .getActiveSessions()
        .map((session) => session.getId()),
    ).toContain(liveSessionId);

    await expect(
      agent.extMethod('qwen/control/session/close', {
        sessionId: liveSessionId,
        drainTimeoutMs: 50,
      }),
    ).resolves.toEqual({ sessionId: liveSessionId, closed: true });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('retries cleanup for an unreturned fresh session before the next creation', async () => {
    const recording = makeRecordingService();
    recording.hasWriteOwnership.mockReturnValue(true);
    const innerConfig = makeLiveSessionInnerConfig(recording);
    const nonOwnerConfig = makeLiveSessionInnerConfig(makeRecordingService());
    innerConfig.getSessionRuntimeBaseDir.mockReturnValue(
      '/tmp/qwen-runtime-test',
    );
    nonOwnerConfig.getSessionRuntimeBaseDir.mockReturnValue(
      '/tmp/qwen-runtime-test',
    );
    const { agent, agentPromise } = await bootAgent(innerConfig);
    const cleanup = agent as unknown as {
      cleanupUnstoredConfig(config: Config): Promise<void>;
      retryPendingConfigCleanup(
        runtimeBaseDir: string,
        sessionId: string,
      ): Promise<void>;
    };

    await expect(
      cleanup.cleanupUnstoredConfig(innerConfig as unknown as Config),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();

    await expect(
      cleanup.cleanupUnstoredConfig(nonOwnerConfig as unknown as Config),
    ).resolves.toBeUndefined();
    expect(nonOwnerConfig.shutdown).toHaveBeenCalledOnce();

    recording.hasWriteOwnership.mockReturnValue(false);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(innerConfig.shutdown).toHaveBeenCalledTimes(2);
    await cleanup.retryPendingConfigCleanup(
      '/tmp/qwen-runtime-test',
      liveSessionId,
    );
    expect(innerConfig.shutdown).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('stops the session lsp client when an unstored config is cleaned up (#14751)', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    const { Config: RealConfig } = await import('@qwen-code/qwen-code-core');
    const realConfig = new RealConfig({
      targetDir: '/tmp',
      cwd: '/tmp',
      debugMode: false,
      model: 'test-model',
      chatRecording: false,
      lspClient: { stop } as never,
    });
    await realConfig.initialize({
      skipLlmInitialization: true,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipSkillManager: true,
      skipFileCheckpointing: true,
      // SkillTool's constructor requires the SkillManager this Config
      // deliberately skips; warm the registry leniently so it is logged and
      // skipped instead of aborting initialize().
      lenientToolWarmup: true,
    });

    const { agent, agentPromise } = await bootAgent(
      makeLiveSessionInnerConfig(makeRecordingService()),
    );
    const cleanup = agent as unknown as {
      cleanupUnstoredConfig(config: Config): Promise<void>;
    };
    await cleanup.cleanupUnstoredConfig(realConfig);
    expect(stop).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });
});
