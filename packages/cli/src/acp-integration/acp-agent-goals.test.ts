/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  goalSnapshot,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  lastSessionMock,
  makeInnerConfig,
  VALID_SESSION_ID,
  bootCoreSettingsAgent,
  makeCoreSettings,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import {
  MCPServerConfig,
  SessionTranscriptReader,
  SessionTranscriptTooLargeError,
  GoalPersistenceUnavailableError,
  GoalConflictError,
  GoalInvalidTransitionError,
  type Config,
} from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { runWithAcpRuntimeOutputDir } from './runtimeOutputDirContext.js';
import { loadCliConfig } from '../config/config.js';
import { Session } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('wires history-deletion liveness across every sibling session registry', async () => {
    const sessionIdA = 'aaaaaaaa-1111-1111-1111-111111111111';
    const sessionIdB = 'bbbbbbbb-2222-2222-2222-222222222222';
    const innerConfigA = await setupSessionMocks(sessionIdA);
    const registryA = {
      get: vi.fn().mockReturnValue({ runId: 'wf_shared', status: 'running' }),
      getHandle: vi.fn().mockReturnValue(undefined),
      removeTerminal: vi.fn().mockReturnValue(true),
    };
    Object.assign(innerConfigA, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registryA),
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
    const sessionMockA = lastSessionMock!;

    // Every session in this child shares the workflow store but keeps a
    // private registry; the second session must see the first's runs.
    const innerConfigB = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue(sessionIdB),
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
        getHandle: vi.fn().mockReturnValue(undefined),
        removeTerminal: vi.fn().mockReturnValue(false),
      }),
    };
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfigB as unknown as Config,
    );
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const sessionCalls = vi.mocked(Session).mock.calls;
    expect(sessionCalls).toHaveLength(2);
    const predicateA = sessionCalls[0][7] as (runId: string) => boolean;
    const predicateB = sessionCalls[1][7] as (runId: string) => boolean;

    // Session A still runs wf_shared: B's deletion view must refuse it.
    expect(predicateB('wf_shared')).toBe(true);
    expect(registryA.get).toHaveBeenCalledWith('wf_shared');
    // A's own registry is consulted by Session itself, never by its
    // sibling predicate.
    expect(predicateA('wf_shared')).toBe(false);
    // Once A's run settles terminal, B may delete.
    registryA.get.mockReturnValue({ runId: 'wf_shared', status: 'failed' });
    expect(predicateB('wf_shared')).toBe(false);
    // A handle that outlives the terminal transition (snapshot write in
    // flight) still blocks the sibling deletion.
    registryA.getHandle.mockReturnValue({ completion: Promise.resolve() });
    expect(predicateB('wf_shared')).toBe(true);

    // Once session B's deletion succeeds, the sibling registries lose the
    // terminal entry too — or a retry from the sibling would resurrect
    // the deleted run.
    registryA.getHandle.mockReturnValue(undefined);
    registryA.get.mockReturnValue({ runId: 'wf_shared', status: 'failed' });
    lastSessionMock!.deleteWorkflowHistory.mockResolvedValueOnce(true);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId: sessionIdB,
        taskId: 'wf_shared',
        action: 'delete-history',
      }),
    ).resolves.toEqual({ changed: true });
    expect(lastSessionMock!.deleteWorkflowHistory).toHaveBeenCalledWith(
      'wf_shared',
    );
    expect(registryA.removeTerminal).toHaveBeenCalledWith('wf_shared');
    // ...and the deletion is marked in the sibling's history, so a refresh
    // of A's that had already read the directory cannot republish it.
    expect(sessionMockA.noteExternalWorkflowDeletion).toHaveBeenCalledWith(
      'wf_shared',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns not_running for stopped task cancellation', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const requestCancel = vi.fn();
    Object.assign(innerConfig, {
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({
          id: 'shell-1',
          kind: 'shell',
          status: 'completed',
        }),
        requestCancel,
      }),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'shell-1',
        taskKind: 'shell',
      }),
    ).resolves.toEqual({
      cancelled: false,
      reason: 'not_running',
      status: 'completed',
    });
    expect(requestCancel).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('clears an active session goal', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const before = goalSnapshot({ objective: 'ship it', turnCount: 1 });
    const after = { v: 2 as const, activity: 'idle' as const, goal: null };
    const dispatch = vi.fn().mockResolvedValue({ snapshot: after });
    Object.assign(innerConfig, {
      getGoalRuntimeReady: vi.fn().mockResolvedValue({
        getSnapshot: () => before,
        dispatch,
      }),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalClear, {
        sessionId,
      }),
    ).resolves.toEqual({
      cleared: true,
      condition: 'ship it',
      snapshot: after,
    });
    expect(dispatch).toHaveBeenCalledWith({
      action: 'clear',
      expectedGoalId: 'goal-1',
      expectedRevision: 1,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('allows reducing Goal work in an untrusted workspace but rejects starting it', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const snapshot = goalSnapshot({ objective: 'ship it', turnCount: 1 });
    const dispatch = vi.fn().mockResolvedValue({ snapshot });
    Object.assign(innerConfig, {
      isTrustedFolder: vi.fn().mockReturnValue(false),
      getGoalRuntimeReady: vi.fn().mockResolvedValue({
        getSnapshot: () => snapshot,
        dispatch,
      }),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalControl, {
        sessionId,
        request: {
          action: 'pause',
          expectedGoalId: 'goal-1',
          expectedRevision: 1,
        },
      }),
    ).resolves.toEqual({ snapshot });
    // Every action that starts or expands Goal work is gated, not just create:
    // dropping any one of them restarts work in an untrusted workspace.
    for (const request of [
      { action: 'create' as const, objective: 'new work' },
      {
        action: 'replace' as const,
        objective: 'new work',
        expectedGoalId: 'goal-1',
        expectedRevision: 1,
      },
      {
        action: 'edit' as const,
        objective: 'revised work',
        expectedGoalId: 'goal-1',
        expectedRevision: 1,
      },
      {
        action: 'resume' as const,
        expectedGoalId: 'goal-1',
        expectedRevision: 1,
      },
    ]) {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalControl, {
          sessionId,
          request,
        }),
      ).rejects.toMatchObject({
        code: -32003,
        data: { errorKind: 'untrusted_workspace', httpStatus: 403 },
      });
    }
    expect(dispatch).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('maps a Goal control dispatch failure onto its wire contract', async () => {
    // The client's 409 resync reads `data.errorKind` and `data.current`: a
    // refactor that drops `current`, swaps the `instanceof` order, or changes
    // the code breaks resync silently. The only other coverage here is the
    // success path and the untrusted gate, and the gate throws before this
    // mapping is reachable.
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const current = goalSnapshot({ objective: 'ship it', revision: 4 });
    const persistFallback = goalSnapshot({ objective: 'from the runtime' });
    const dispatch = vi.fn();
    Object.assign(innerConfig, {
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getGoalRuntime: vi.fn().mockReturnValue({
        getSnapshot: () => persistFallback,
        dispatch,
      }),
      getGoalRuntimeReady: vi.fn().mockResolvedValue({
        getSnapshot: () => persistFallback,
        dispatch,
      }),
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

    const control = (request: Record<string, unknown>) =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalControl, {
        sessionId,
        request,
      });
    const pause = {
      action: 'pause',
      expectedGoalId: 'goal-1',
      expectedRevision: 1,
    };

    // A CAS miss carries the daemon's own snapshot so the client can resync
    // against it rather than re-reading.
    dispatch.mockRejectedValueOnce(new GoalConflictError(current));
    await expect(control(pause)).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'goal_conflict', current },
    });

    // Same code, different kind: the two are distinguished only by errorKind.
    dispatch.mockRejectedValueOnce(
      new GoalInvalidTransitionError('cannot pause a completed goal', current),
    );
    await expect(control(pause)).rejects.toMatchObject({
      code: -32009,
      message: 'cannot pause a completed goal',
      data: { errorKind: 'goal_invalid_transition', current },
    });

    // Anything else is a persistence failure, and its `current` comes from the
    // runtime — the failure carries no snapshot of its own.
    dispatch.mockRejectedValueOnce(new Error('disk full'));
    await expect(control(pause)).rejects.toMatchObject({
      code: -32603,
      message: 'disk full',
      data: { errorKind: 'goal_persist_failed', current: persistFallback },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns cleared false when no session goal is active', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const snapshot = { v: 2 as const, activity: 'idle' as const, goal: null };
    const dispatch = vi.fn();
    Object.assign(innerConfig, {
      getGoalRuntimeReady: vi.fn().mockResolvedValue({
        getSnapshot: () => snapshot,
        dispatch,
      }),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalClear, {
        sessionId,
      }),
    ).resolves.toEqual({
      cleared: false,
      condition: undefined,
      snapshot,
    });
    expect(dispatch).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reads a live session goal, including the judge verdict', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const snapshot = goalSnapshot({
      objective: 'ship it',
      turnCount: 2,
      createdAt: 123,
      lastReason: 'one test still fails',
    });
    Object.assign(innerConfig, {
      getGoalRuntimeReady: vi.fn().mockResolvedValue({
        getSnapshot: () => snapshot,
      }),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalGet, { sessionId }),
    ).resolves.toEqual({
      snapshot,
      active: {
        condition: 'ship it',
        iterations: 2,
        setAt: 123,
        lastReason: 'one test still fails',
      },
    });
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('answers goal get with an empty snapshot when persistence is unavailable', async () => {
    // `general.chatRecording: false`, or a sticky recoveryError from a
    // malformed transcript record, makes `getGoalRuntimeReady()` reject --
    // permanently, in the latter case. Rejecting the request would make
    // `GET /goals` drop this session on every poll and report it as
    // unreachable, which reads as a wedged child rather than a config state.
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getGoalRuntimeReady: vi
        .fn()
        .mockRejectedValue(new GoalPersistenceUnavailableError()),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalGet, { sessionId }),
    ).resolves.toEqual({
      snapshot: { v: 2, activity: 'idle', goal: null },
      active: null,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('answers goal clear with cleared=false when persistence is unavailable', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getGoalRuntimeReady: vi
        .fn()
        .mockRejectedValue(new GoalPersistenceUnavailableError()),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalClear, {
        sessionId,
      }),
    ).resolves.toEqual({
      cleared: false,
      condition: undefined,
      snapshot: { v: 2, activity: 'idle', goal: null },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('still propagates a non-persistence failure from goal get', async () => {
    // Only `GoalPersistenceUnavailableError` means "no goal to report". A
    // different failure is a real fault and must not be flattened into an
    // empty snapshot.
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getGoalRuntimeReady: vi
        .fn()
        .mockRejectedValue(new Error('journal disk failure')),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalGet, { sessionId }),
    ).rejects.toThrow('journal disk failure');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reports a null goal state when nothing is active', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const snapshot = { v: 2 as const, activity: 'idle' as const, goal: null };
    Object.assign(innerConfig, {
      getGoalRuntimeReady: vi.fn().mockResolvedValue({
        getSnapshot: () => snapshot,
      }),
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalGet, { sessionId }),
    ).resolves.toEqual({ snapshot, active: null });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a goal read with a missing, empty or non-string sessionId', async () => {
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

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    for (const params of [{}, { sessionId: '' }, { sessionId: 42 }]) {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalGet, params),
      ).rejects.toThrow(/sessionId/i);
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a goal read for a session that is not resident', async () => {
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
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGoalGet, {
        sessionId: 'not-a-live-session',
      }),
    ).rejects.toThrow();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reads a settled turn_result record by promptId', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const turnResult = {
      promptId: 'prompt-1',
      state: 'completed',
      stopReason: 'end_turn',
      startedAt: 1000,
      endedAt: 2000,
      promptText: 'hello',
      resultText: 'world',
    };
    const readPage = vi.fn().mockResolvedValue({
      sessionId,
      records: [
        { type: 'user', subtype: undefined, message: {} },
        { type: 'system', subtype: 'turn_result', systemPayload: turnResult },
      ],
      hasMore: false,
      gaps: [],
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId,
        promptId: 'prompt-1',
      }),
    ).resolves.toEqual({ v: 1, sessionId, turnResult });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionTurnStatus forwards detailed transient transcript limits', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage: vi.fn().mockRejectedValue(
            Object.assign(
              new SessionTranscriptTooLargeError(sessionId, 400, 200),
              {
                dimension: 'index',
                measuredBytes: 250,
                retryable: true,
              },
            ),
          ),
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId,
        promptId: 'prompt-1',
      }),
    ).rejects.toMatchObject({
      code: -32011,
      data: {
        errorKind: 'transcript_too_large',
        sessionId,
        snapshotSize: 400,
        maxBytes: 200,
        dimension: 'index',
        measuredBytes: 250,
        retryable: true,
      },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resolves sessionTurnStatus settings per request, not from the this.settings cache', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const readPage = vi.fn().mockResolvedValue({
      sessionId,
      records: [],
      hasMore: false,
      gaps: [],
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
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

    // Multi-workspace daemon shape: the live session and `this.settings`
    // belong to the boot workspace; the status request names another cwd
    // whose own settings (and therefore advanced.runtimeOutputDir) must pin
    // the transcript read. Routing through the stale cache would scan the
    // wrong runtime root.
    const perRequestSettings = makeSessionSettings();
    vi.mocked(loadSettings).mockClear();
    vi.mocked(loadSettings).mockReturnValue(perRequestSettings);
    vi.mocked(runWithAcpRuntimeOutputDir).mockClear();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        cwd: '/work/workspace-a',
        sessionId,
        promptId: 'prompt-1',
      }),
    ).resolves.toEqual({ v: 1, sessionId, turnResult: null });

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

  it('resolves sessionTurnIndex settings per request, not from the this.settings cache', async () => {
    const readTurnIndexPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      gaps: [],
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readTurnIndexPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    const { agent, agentPromise } =
      await bootCoreSettingsAgent(makeCoreSettings());

    // Multi-workspace daemon shape: the live session and `this.settings`
    // belong to the boot workspace; the turn-index request names another cwd
    // whose own settings must pin the transcript read. Routing through the
    // stale cache would scan the wrong runtime root (#10095 bug class).
    const perRequestSettings = makeCoreSettings();
    vi.mocked(loadSettings).mockClear();
    vi.mocked(loadSettings).mockReturnValue(perRequestSettings);
    vi.mocked(runWithAcpRuntimeOutputDir).mockClear();

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTurnIndex, {
        cwd: '/work/workspace-a',
        sessionId: VALID_SESSION_ID,
      }),
    ).resolves.toBeDefined();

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

  it('still scans the transcript when the pre-read flush fails', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const flushSpy = vi
      .fn()
      .mockRejectedValue(new Error('ENOSPC: no space left on device'));
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue({
      flush: flushSpy,
    });
    const turnResult = {
      promptId: 'prompt-1',
      state: 'completed',
      stopReason: 'end_turn',
      startedAt: 1000,
      endedAt: 2000,
      promptText: 'hello',
      resultText: 'world',
    };
    const readPage = vi.fn().mockResolvedValue({
      sessionId,
      records: [
        { type: 'system', subtype: 'turn_result', systemPayload: turnResult },
      ],
      hasMore: false,
      gaps: [],
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId,
        promptId: 'prompt-1',
      }),
    ).resolves.toEqual({ v: 1, sessionId, turnResult });
    expect(flushSpy).toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns the most recent turn_result when no promptId is given', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const older = {
      promptId: 'prompt-old',
      state: 'completed',
      startedAt: 1000,
      endedAt: 2000,
    };
    const newer = {
      promptId: 'prompt-new',
      state: 'cancelled',
      startedAt: 3000,
      endedAt: 3500,
    };
    const readPage = vi.fn().mockResolvedValue({
      sessionId,
      records: [
        { type: 'system', subtype: 'turn_result', systemPayload: older },
        { type: 'assistant', subtype: undefined, message: {} },
        { type: 'system', subtype: 'turn_result', systemPayload: newer },
      ],
      hasMore: false,
      gaps: [],
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId,
      }),
    ).resolves.toEqual({ v: 1, sessionId, turnResult: newer });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns turnResult null when no settled turn matches', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const readPage = vi.fn().mockResolvedValue({
      sessionId,
      records: [{ type: 'user', subtype: undefined, message: {} }],
      hasMore: false,
      gaps: [],
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId,
        promptId: 'missing',
      }),
    ).resolves.toEqual({ v: 1, sessionId, turnResult: null });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects turn status reads with invalid params or non-live sessions', async () => {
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
    for (const params of [
      {},
      { sessionId: '' },
      { sessionId, promptId: '' },
      { sessionId, promptId: 42 },
    ]) {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, params),
      ).rejects.toThrow();
    }
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTurnStatus, {
        sessionId: '22222222-2222-2222-2222-222222222222',
      }),
    ).rejects.toThrow();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('newSession with SSE MCP server creates MCPServerConfig with url', async () => {
    await setupSessionMocks('session-sse');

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
          name: 'my-sse-server',
          url: 'http://localhost:3001/sse',
          headers: [{ name: 'Authorization', value: 'Bearer token123' }],
        },
      ],
    });

    expect(MCPServerConfig).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      'http://localhost:3001/sse',
      undefined,
      { Authorization: 'Bearer token123' },
    );

    mockConnectionState.resolve();
    await agentPromise;
  });
});
