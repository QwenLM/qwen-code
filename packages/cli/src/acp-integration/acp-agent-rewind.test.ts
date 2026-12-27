/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  makeInnerConfig,
  lastSessionMock,
  type AgentSideConnectionLike,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { runAcpAgent } from './acpAgent.js';
import {
  SessionEndReason,
  MCPServerConfig,
  SessionService,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  sessionIdContext,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { McpServer } from '@agentclientprotocol/sdk';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('does not directly re-fire SessionStart for subsequent ACP sessions when LlmClient is already initialized', async () => {
    const innerConfig = await setupSessionMocks(
      'session-followup-session-start',
    );
    const fireSessionStartEvent = vi.fn().mockResolvedValue(undefined);
    const initialize = vi.fn().mockResolvedValue(undefined);
    innerConfig.getHookSystem = vi.fn().mockReturnValue({
      fireSessionStartEvent,
    });
    innerConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    innerConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
    innerConfig.getModel = vi.fn().mockReturnValue('test-model');
    innerConfig.getApprovalMode = vi.fn().mockReturnValue('default');
    innerConfig.getLlmClient = vi
      .fn()
      .mockReturnValueOnce({
        isInitialized: vi.fn().mockReturnValue(false),
        initialize,
      })
      .mockReturnValueOnce({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize,
      });
    const followupConfig = {
      ...innerConfig,
      getSessionId: vi.fn().mockReturnValue('session-followup-session-start-2'),
    };
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(innerConfig as unknown as Config)
      .mockResolvedValueOnce(followupConfig as unknown as Config);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(fireSessionStartEvent).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('fires SessionEnd for each active ACP session config on connection.closed', async () => {
    const bootstrapHookSystem = {
      fireSessionEndEvent: vi.fn().mockResolvedValue(undefined),
      fireSessionStartEvent: vi.fn().mockResolvedValue(undefined),
    };
    mockConfig.getHookSystem = vi.fn().mockReturnValue(bootstrapHookSystem);
    mockConfig.hasHooksForEvent = vi
      .fn()
      .mockImplementation((event: string) => event === 'SessionEnd');

    const innerConfigA = await setupSessionMocks('session-end-a');
    let resolveSessionEndA!: () => void;
    const sessionHookSystemA = {
      fireSessionEndEvent: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveSessionEndA = resolve;
          }),
      ),
      fireSessionStartEvent: vi.fn().mockResolvedValue(undefined),
    };
    innerConfigA.getHookSystem = vi.fn().mockReturnValue(sessionHookSystemA);
    innerConfigA.getDisableAllHooks = vi.fn().mockReturnValue(false);
    innerConfigA.hasHooksForEvent = vi
      .fn()
      .mockImplementation((event: string) => event === 'SessionEnd');
    innerConfigA.getLlmClient = vi.fn().mockReturnValue({
      isInitialized: vi.fn().mockReturnValue(false),
      initialize: vi.fn().mockResolvedValue(undefined),
    });

    const innerConfigB = makeInnerConfig();
    innerConfigB.getSessionId = vi.fn().mockReturnValue('session-end-b');
    const sessionHookSystemB = {
      fireSessionEndEvent: vi.fn().mockResolvedValue(undefined),
      fireSessionStartEvent: vi.fn().mockResolvedValue(undefined),
    };
    innerConfigB.getHookSystem = vi.fn().mockReturnValue(sessionHookSystemB);
    innerConfigB.getDisableAllHooks = vi.fn().mockReturnValue(false);
    innerConfigB.hasHooksForEvent = vi
      .fn()
      .mockImplementation((event: string) => event === 'SessionEnd');
    innerConfigB.getLlmClient = vi.fn().mockReturnValue({
      isInitialized: vi.fn().mockReturnValue(false),
      initialize: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(innerConfigA as unknown as Config)
      .mockResolvedValueOnce(innerConfigB as unknown as Config);
    vi.mocked(Session).mockImplementation((...args: unknown[]) => {
      const sessionId = args[0] as string;
      const cfg = sessionId === 'session-end-a' ? innerConfigA : innerConfigB;
      return {
        getDefaultReasoningConfig: vi.fn(),
        getId: vi.fn().mockReturnValue(sessionId),
        shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
        getConfig: vi.fn().mockReturnValue(cfg),
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        replayHistory: vi.fn().mockResolvedValue(undefined),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        dispose: vi.fn(),
        takeQueuedPeerDeliveries: () => [],
      } as unknown as InstanceType<typeof Session>;
    });
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    mockConnectionState.resolve();
    await vi.waitFor(() => {
      expect(sessionHookSystemA.fireSessionEndEvent).toHaveBeenCalled();
      expect(sessionHookSystemB.fireSessionEndEvent).toHaveBeenCalled();
    });
    resolveSessionEndA();
    await agentPromise;

    expect(bootstrapHookSystem.fireSessionEndEvent).toHaveBeenCalledWith(
      SessionEndReason.PromptInputExit,
      expect.any(AbortSignal),
    );
    expect(sessionHookSystemA.fireSessionEndEvent).toHaveBeenCalledWith(
      SessionEndReason.PromptInputExit,
      expect.any(AbortSignal),
    );
    expect(sessionHookSystemB.fireSessionEndEvent).toHaveBeenCalledWith(
      SessionEndReason.PromptInputExit,
      expect.any(AbortSignal),
    );
  });

  it('lists only identity-resolvable snapshots without renumbering their branch positions', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const promptIds = [1, 2, 3].map((turn) => `${sessionId}########${turn}`);
    const getDiffStats = vi.fn().mockResolvedValue({
      filesChanged: ['file.ts'],
      insertions: 2,
      deletions: 1,
    });
    innerConfig.getFileHistoryService = vi.fn().mockReturnValue({
      getSnapshots: vi.fn().mockReturnValue(
        promptIds.map((promptId) => ({
          promptId,
          timestamp: new Date('2026-10-09T00:00:00.000Z'),
          trackedFileBackups: {},
        })),
      ),
      getDiffStats,
    });
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.getRewindCutPoint.mockImplementation((promptId: string) =>
      promptId === promptIds[1] ? 2 : -1,
    );
    lastSessionMock!.getRewindDaemonPromptId.mockImplementation(
      (promptId: string) =>
        promptId === promptIds[1] ? 'daemon-B' : undefined,
    );

    expect(
      await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots, {
        sessionId,
      }),
    ).toEqual({
      snapshots: [
        {
          promptId: promptIds[1],
          daemonPromptId: 'daemon-B',
          turnIndex: 1,
          timestamp: '2026-10-09T00:00:00.000Z',
          diffStats: { filesChanged: 1, insertions: 2, deletions: 1 },
        },
      ],
    });
    expect(getDiffStats).toHaveBeenCalledOnce();
    expect(getDiffStats).toHaveBeenCalledWith(promptIds[1]);
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewinds while only non-turn background work remains', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getProjectRoot.mockReturnValue('/tmp/after-cd');
    let releaseFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    const recording = innerConfig.getChatRecordingService();
    recording.flush.mockReturnValue(flushGate);
    const releaseHistoryMutation = vi.fn();
    const artifactSnapshot = {
      v: 1,
      sessionId,
      sequence: 0,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    };
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          loadSession: vi.fn().mockResolvedValue({ artifactSnapshot }),
        }) as unknown as InstanceType<typeof SessionService>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.isIdle.mockReturnValue(false);
    lastSessionMock!.beginHistoryMutation.mockReturnValue(
      releaseHistoryMutation,
    );
    const beforeHistory = [{ role: 'user', parts: [{ text: 'before' }] }];
    markApiHistoryPrompt(beforeHistory[0]!, 'p1');
    lastSessionMock!.captureHistorySnapshot.mockReturnValue(beforeHistory);
    const rewind = agent.extMethod('rewindSession', {
      sessionId,
      targetTurnIndex: 1,
      cwd: '/tmp',
    });

    await vi.waitFor(() => expect(recording.flush).toHaveBeenCalledOnce());
    expect(releaseHistoryMutation).not.toHaveBeenCalled();
    releaseFlush();
    const response = await rewind;

    expect(lastSessionMock?.rewindToTurn).toHaveBeenCalledWith(1, {
      rewindFiles: true,
    });
    expect(lastSessionMock?.beginHistoryMutation).toHaveBeenCalledOnce();
    expect(releaseHistoryMutation).toHaveBeenCalledOnce();
    expect(SessionService).toHaveBeenCalledWith('/tmp');
    expect(innerConfig.getSessionService).toHaveBeenCalled();
    expect(JSON.parse(JSON.stringify(response))).toEqual({
      success: true,
      historyBeforeRewind: [
        { role: 'user', parts: [{ text: 'before' }], rewindId: 'p1' },
      ],
      targetTurnIndex: 1,
      apiTruncateIndex: 2,
      filesChanged: [],
      filesFailed: [],
      artifactSnapshot,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('marks the artifact snapshot unavailable when rewind flush fails', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const privateError =
      "EACCES: permission denied, open '/private/transcripts/session.jsonl'";
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue({
      flush: vi.fn().mockRejectedValue(new Error(privateError)),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const response = await agent.extMethod('rewindSession', {
      sessionId,
      targetTurnIndex: 1,
      cwd: '/tmp',
    });

    expect(response).toMatchObject({
      success: true,
      artifactSnapshotUnavailable: 'artifact snapshot unavailable after rewind',
    });
    expect(response).not.toHaveProperty('artifactSnapshot');
    expect(JSON.stringify(response)).not.toContain('/private/transcripts');
    expect(JSON.stringify(response)).not.toContain('EACCES');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession extension method marks artifact snapshot unavailable when session reload is missing', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          loadSession: vi.fn().mockResolvedValue(undefined),
        }) as unknown as InstanceType<typeof SessionService>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const response = await agent.extMethod('rewindSession', {
      sessionId,
      targetTurnIndex: 1,
      cwd: '/tmp',
    });

    expect(response).toMatchObject({
      success: true,
      artifactSnapshotUnavailable: 'session data unavailable after rewind',
    });
    expect(response).not.toHaveProperty('artifactSnapshot');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession extension method returns an empty artifact snapshot when reload has no artifact records', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          loadSession: vi.fn().mockResolvedValue({ conversation: {} }),
        }) as unknown as InstanceType<typeof SessionService>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const response = await agent.extMethod('rewindSession', {
      sessionId,
      targetTurnIndex: 1,
      cwd: '/tmp',
    });

    expect(response).toMatchObject({
      success: true,
      artifactSnapshot: {
        v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
        sessionId,
        sequence: 0,
        artifacts: [],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      },
    });
    expect(response).not.toHaveProperty('artifactSnapshotUnavailable');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession extension method can skip file rewind', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.extMethod('rewindSession', {
      sessionId,
      targetTurnIndex: 1,
      rewindFiles: false,
      cwd: '/tmp',
    });

    expect(lastSessionMock?.rewindToTurn).toHaveBeenCalledWith(1, {
      rewindFiles: false,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession fails fast with session_busy while a turn is active', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // Simulate an active turn (e.g. a cron/notification drain holding the
    // history-mutation gate): admission must reject instead of queueing a
    // rewind the bridge timeout cannot cancel.
    lastSessionMock!.isTurnIdle.mockReturnValue(false);

    await expect(
      agent.extMethod('rewindSession', {
        sessionId,
        targetTurnIndex: 1,
        cwd: '/tmp',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
    expect(lastSessionMock?.rewindToTurn).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession rejects at admission without waiting on a held gate', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          forkSession: vi.fn(() => forkGate),
        }) as unknown as InstanceType<typeof SessionService>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // Occupy the history-mutation gate with a branch whose fork hangs; a
    // rewind that queued behind it would only settle after the gate frees —
    // i.e., after the bridge timeout already told the client it failed.
    const branch = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
      sessionId,
      name: 'Gate holder',
      cwd: '/tmp',
    });
    await vi.waitFor(() =>
      expect(lastSessionMock?.beginHistoryMutation).toHaveBeenCalled(),
    );

    lastSessionMock!.isTurnIdle.mockReturnValue(false);
    await expect(
      agent.extMethod('rewindSession', {
        sessionId,
        targetTurnIndex: 1,
        cwd: '/tmp',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
    expect(lastSessionMock?.rewindToTurn).not.toHaveBeenCalled();

    releaseFork();
    await branch;

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession rejects malformed requests without waiting on a held gate', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          forkSession: vi.fn(() => forkGate),
        }) as unknown as InstanceType<typeof SessionService>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // Hold the gate with a hanging branch: a malformed rewind must fail
    // FORMAT synchronously with invalid_rewind_target, not queue behind the
    // mutation and surface as a timeout (which means "may have executed").
    const branch = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
      sessionId,
      name: 'Gate holder',
      cwd: '/tmp',
    });
    await vi.waitFor(() =>
      expect(lastSessionMock?.beginHistoryMutation).toHaveBeenCalled(),
    );

    for (const promptId of ['not-a-valid-prompt-id', 123, null]) {
      await expect(
        agent.extMethod('rewindSession', {
          sessionId,
          promptId,
          cwd: '/tmp',
        }),
      ).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'invalid_rewind_target' },
      });
    }
    expect(lastSessionMock?.rewindToTurn).not.toHaveBeenCalled();

    releaseFork();
    await branch;

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession rejects invalid session ids', async () => {
    await setupSessionMocks('11111111-1111-1111-1111-111111111111');

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('rewindSession', {
        sessionId: '../bad',
        targetTurnIndex: 1,
      }),
    ).rejects.toThrow('Invalid or missing sessionId');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession rejects invalid target turn indexes', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod('rewindSession', {
        sessionId,
        targetTurnIndex: -1,
      }),
    ).rejects.toThrow('Invalid or missing targetTurnIndex');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rewindSession rejects missing sessions', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('rewindSession', {
        sessionId: '22222222-2222-2222-2222-222222222222',
        targetTurnIndex: 1,
      }),
    ).rejects.toThrow('Session not found');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('restoreSessionHistory extension method restores the active session history', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const history = [{ role: 'user', parts: [{ text: 'restored' }] }];
    const response = await agent.extMethod('restoreSessionHistory', {
      sessionId,
      history,
      cwd: '/tmp',
    });

    expect(lastSessionMock?.restoreHistory).toHaveBeenCalledWith(history);
    expect(response).toEqual({ success: true });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('restoreSessionHistory rejects invalid session ids', async () => {
    await setupSessionMocks('11111111-1111-1111-1111-111111111111');

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('restoreSessionHistory', {
        sessionId: '../bad',
        history: [],
      }),
    ).rejects.toThrow('Invalid or missing sessionId');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('restoreSessionHistory rejects non-array history', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('restoreSessionHistory', {
        sessionId,
        history: { role: 'user' },
      }),
    ).rejects.toThrow('Invalid or missing history');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('restoreSessionHistory rejects missing sessions', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('restoreSessionHistory', {
        sessionId: '22222222-2222-2222-2222-222222222222',
        history: [],
      }),
    ).rejects.toThrow('Session not found');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('newSession with HTTP MCP server creates MCPServerConfig with httpUrl', async () => {
    await setupSessionMocks('session-http');

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({
      cwd: '/tmp',
      mcpServers: [
        {
          type: 'http',
          name: 'my-http-server',
          url: 'http://localhost:3002/mcp',
          headers: [],
        },
      ],
    });

    expect(MCPServerConfig).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'http://localhost:3002/mcp',
      undefined,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('per-session newSession surfaces MCP failures to stderr (round-7 fix: was silent before)', async () => {
    // Round-7 regression: `QwenAgent.initializeConfig()` (per-session ACP
    // path) reports MCP failures after readiness settles. Per-session configs
    // with failed MCP servers must not fall back to built-in tools silently.
    const innerConfig = await setupSessionMocks('session-failed-mcp');
    (
      innerConfig as unknown as { getFailedMcpServerNames: () => string[] }
    ).getFailedMcpServerNames = vi
      .fn()
      .mockReturnValue(['broken-server-a', 'broken-server-b']);
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // The warning must list both failed servers and mention "Warning:"
    // exactly like the top-level path and the other non-interactive
    // entry points (`llm.tsx`, `session.ts`).
    await vi.waitFor(() => {
      const matchingWrite = stderrWrite.mock.calls.find(
        ([msg]) =>
          typeof msg === 'string' &&
          msg.includes('Warning: MCP server(s) failed to start') &&
          msg.includes('broken-server-a') &&
          msg.includes('broken-server-b'),
      );
      expect(matchingWrite).toBeDefined();
    });

    stderrWrite.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('per-session newSession does not wait for MCP readiness', async () => {
    const innerConfig = await setupSessionMocks('session-mcp-hangs');
    innerConfig.waitForMcpReady = vi.fn(
      () => new Promise<void>(() => {}),
    ) as typeof innerConfig.waitForMcpReady;

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).resolves.toMatchObject({ sessionId: 'session-mcp-hangs' });
    expect(innerConfig.waitForMcpReady).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('per-session newSession is safe when Config lacks getFailedMcpServerNames (defensive typeof check)', async () => {
    // Tests pass stubbed Configs without `getFailedMcpServerNames` — the
    // round-7 fix uses `typeof config.getFailedMcpServerNames ===
    // 'function'` so it must not throw, and must not write to stderr.
    await setupSessionMocks('session-stubbed-config');
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).resolves.not.toThrow();
    const surfacedWarning = stderrWrite.mock.calls.find(
      ([msg]) =>
        typeof msg === 'string' &&
        msg.includes('Warning: MCP server(s) failed to start'),
    );
    expect(surfacedWarning).toBeUndefined();

    stderrWrite.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('newSession with SSE MCP server and empty headers passes undefined for headers', async () => {
    await setupSessionMocks('session-sse-noheaders');

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({
      cwd: '/tmp',
      mcpServers: [
        {
          type: 'sse',
          name: 'no-header-sse',
          url: 'http://localhost:3003/sse',
          headers: [],
        },
      ],
    });

    expect(MCPServerConfig).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      'http://localhost:3003/sse',
      undefined,
      undefined,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  // PR 14b: budget-event push channel. After codex review fix #2, the
  // callback is wired via `Config.setMcpBudgetEventCallback` BEFORE
  // `config.initialize()`, so MCP discovery (which can fire events
  // synchronously in legacy blocking mode and races with background
  // discovery in progressive mode) sees the callback wired from the
  // first pass. The Config-level shim stashes the callback and applies
  // it inside `createToolRegistry` to the freshly-constructed manager.
  it('newSession wires Config.setMcpBudgetEventCallback BEFORE initialize() (codex fix #2)', async () => {
    const sessionId = 'session-budget-events';
    const rotatedDebugSessionId = 'session-budget-events-after-clear';
    const innerConfig = await setupSessionMocks(sessionId);
    // Stub `setMcpBudgetEventCallback` on the inner Config. The
    // production path delegates the manager apply to Config; the test
    // captures the callback at the Config boundary and verifies the
    // ordering vs `initialize()`.
    let capturedCallback:
      | ((event: Record<string, unknown>) => void)
      | undefined;
    const callOrder: string[] = [];
    (innerConfig as unknown as Record<string, unknown>)[
      'setMcpBudgetEventCallback'
    ] = vi.fn((cb: (event: Record<string, unknown>) => void) => {
      callOrder.push('setMcpBudgetEventCallback');
      capturedCallback = cb;
    });
    // Wrap `initialize` to record its position in `callOrder`. The
    // critical invariant codex review fix #2 enforces: setter runs
    // BEFORE initialize.
    const originalInitialize = innerConfig.initialize;
    innerConfig.initialize = vi.fn().mockImplementation(async () => {
      callOrder.push('initialize');
      return originalInitialize();
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    // Spy connection: only `extNotification` is exercised here, but
    // the AgentSideConnection contract is wide. Stubbing only what the
    // PR 14b code path touches keeps the test focused.
    const notificationContexts: Array<string | undefined> = [];
    const extNotification = vi.fn().mockImplementation(async () => {
      notificationContexts.push(sessionIdContext.getStore());
    });
    const fakeConn = {
      get closed() {
        return mockConnectionState.promise;
      },
      extNotification,
    };
    const agent = capturedAgentFactory!(
      fakeConn as unknown as AgentSideConnectionLike,
    ) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    innerConfig.getSessionId.mockReturnValue(rotatedDebugSessionId);

    // Strict ordering invariant — codex review fix #2.
    expect(callOrder).toEqual(['setMcpBudgetEventCallback', 'initialize']);
    expect(typeof capturedCallback).toBe('function');

    // Fire a synthetic budget_warning through the captured callback —
    // the wired extNotification must receive the same shape with
    // `sessionId` inserted and `v: 1` envelope.
    const warningEvent = {
      kind: 'budget_warning' as const,
      liveCount: 4,
      reservedCount: 4,
      budget: 4,
      thresholdRatio: 0.75 as const,
      mode: 'warn' as const,
    };
    capturedCallback!(warningEvent);

    expect(notificationContexts).toEqual([rotatedDebugSessionId]);
    expect(extNotification).toHaveBeenCalledTimes(1);
    expect(extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/mcp-budget-event',
      {
        v: 1,
        sessionId,
        ...warningEvent,
      },
    );

    // Fire a refused_batch through the same callback — same routing,
    // discriminated union shape preserved verbatim.
    const refusedEvent = {
      kind: 'refused_batch' as const,
      refusedServers: [
        { name: 'b', transport: 'stdio', reason: 'budget_exhausted' },
      ],
      budget: 1,
      liveCount: 1,
      reservedCount: 1,
      mode: 'enforce' as const,
    };
    capturedCallback!(refusedEvent);

    expect(extNotification).toHaveBeenCalledTimes(2);
    expect(extNotification).toHaveBeenLastCalledWith(
      'qwen/notify/session/mcp-budget-event',
      {
        v: 1,
        sessionId,
        ...refusedEvent,
      },
    );
    expect(notificationContexts).toEqual([
      rotatedDebugSessionId,
      rotatedDebugSessionId,
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('newSession is a no-op for budget wiring when setMcpBudgetEventCallback is absent (defensive)', async () => {
    // Codex review fix #2: the wiring path now goes through
    // `Config.setMcpBudgetEventCallback`, not the manager directly.
    // Older / stubbed `Config` shapes may omit it; the `typeof check`
    // in newSessionConfig keeps the absence silent.
    const innerConfig = await setupSessionMocks('session-no-cb-setter');
    // `setupSessionMocks`/`makeInnerConfig` returns a Config without
    // `setMcpBudgetEventCallback` defined — that's the defensive case.

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const extNotification = vi.fn().mockResolvedValue(undefined);
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
      extNotification,
    } as unknown as AgentSideConnectionLike) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // No setter on Config → no wiring → no extNotification fires.
    expect(
      (innerConfig as unknown as Record<string, unknown>)[
        'setMcpBudgetEventCallback'
      ],
    ).toBeUndefined();
    expect(extNotification).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps ACP stdio MCP cwd implicit so session relocation can rebind it', async () => {
    await setupSessionMocks('session-stdio-cwd');
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({
      cwd: '/tmp',
      mcpServers: [
        {
          name: 'local',
          command: 'node',
          args: ['server.js'],
          env: [],
        } as unknown as McpServer,
      ],
    });

    const sessionMcpServers = vi.mocked(loadCliConfig).mock.calls[0]?.[6];
    const localConfig = sessionMcpServers?.['local'] as unknown as {
      _args: unknown[];
    };
    expect(localConfig._args).toEqual(['node', ['server.js'], {}]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('passes undefined (not []) as the extension override to loadCliConfig', async () => {
    await setupSessionMocks('session-ext-override');

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // [] is truthy and silently blocks all extension commands (#5216).
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[3]).toBeUndefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not override disabled chat recording for a real ACP session', async () => {
    await setupSessionMocks('session-recording-disabled');
    const settings = makeSessionSettings();
    settings.merged.general = { chatRecording: false };
    vi.mocked(loadSettings).mockReturnValue(settings);

    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const realSessionCall = vi
      .mocked(loadCliConfig)
      .mock.calls.find(([, argv]) => !('chatRecording' in argv));
    expect(realSessionCall?.[0]).toMatchObject({
      general: { chatRecording: false },
    });
    expect(realSessionCall?.[1]).not.toHaveProperty('chatRecording');

    mockConnectionState.resolve();
    await agentPromise;
  });
});
