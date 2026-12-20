/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockHistoryReplay,
  mockConnectionState,
  mockSessionStartSpan,
} from './__tests__/acp-agent-mocks.js';
import {
  bindRestoreMocks,
  spawnAgent,
  lastSessionMock,
  makeRestoreInnerConfig,
} from './__tests__/acp-restore-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core';
import { DAEMON_ACP_NDJSON_LIMITS } from '@qwen-code/acp-bridge/ndJsonStream';
import { LOAD_REPLAY_MAX_UPDATES } from '@qwen-code/acp-bridge';
import type {
  LoadSessionResponse,
  ResumeSessionResponse,
} from '@agentclientprotocol/sdk';
import { Session } from './session/Session.js';

describe('QwenAgent loadSession / resumeSession', () => {
  it('loadSession keeps one long turn complete', async () => {
    const makeMessage = (
      uuid: string,
      parentUuid: string | null,
      type: 'user' | 'assistant' | 'tool_result',
    ) => ({
      uuid,
      parentUuid,
      sessionId: 'persisted-long-turn',
      timestamp: '2026-07-16T00:00:00.000Z',
      type,
      cwd: '/tmp',
      version: 'test',
      message: {
        role: type === 'assistant' ? ('model' as const) : ('user' as const),
        parts: [],
      },
    });
    const messages = [
      makeMessage('u1', null, 'user'),
      makeMessage('a-tool', 'u1', 'assistant'),
      makeMessage('t1', 'a-tool', 'tool_result'),
      makeMessage('a-final', 't1', 'assistant'),
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    mockHistoryReplay.mockImplementation(async (_context, history) => {
      expect(history).toEqual(messages);
    });
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-long-turn',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
      },
    })) as {
      _meta?: Record<string, { hasMore?: boolean }>;
    };

    expect(
      response._meta?.['qwen.session.loadReplay']?.hasMore,
    ).toBeUndefined();
    expect(lastSessionMock?.primeTurnState).toHaveBeenCalledWith(0, []);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession bounds bulk replay expansion inside one long turn', async () => {
    const makeMessage = (
      uuid: string,
      parentUuid: string | null,
      type: 'user' | 'assistant',
    ) => ({
      uuid,
      parentUuid,
      sessionId: 'persisted-bounded',
      timestamp: '2026-07-16T00:00:00.000Z',
      type,
      cwd: '/tmp',
      version: 'test',
      message: { role: type === 'user' ? 'user' : 'model', parts: [] },
    });
    const messages = [makeMessage('u1', null, 'user')];
    let parent = 'u1';
    for (let i = 1; i <= 20; i++) {
      messages.push(makeMessage(`a${i}`, parent, 'assistant'));
      parent = `a${i}`;
    }
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    mockHistoryReplay.mockImplementation(async (_context, history) => {
      // The alignment walk stays bounded to one extra window instead of
      // expanding the single long turn into the whole history, and the
      // client can still page backward.
      expect(history).toEqual(messages.slice(19));
    });
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-bounded',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
      },
    })) as {
      _meta?: Record<string, { hasMore?: boolean }>;
    };

    expect(response._meta?.['qwen.session.loadReplay']?.hasMore).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession bulk replay extends a mid-pair window to the owning call', async () => {
    const makeMessage = (
      uuid: string,
      parentUuid: string | null,
      type: 'user' | 'assistant' | 'tool_result',
    ) => ({
      uuid,
      parentUuid,
      sessionId: 'persisted-midpair',
      timestamp: '2026-07-16T00:00:00.000Z',
      type,
      cwd: '/tmp',
      version: 'test',
      message: {
        role: type === 'assistant' ? ('model' as const) : ('user' as const),
        parts: [],
      },
    });
    // One call owning a result run; the requested window lands mid-run, so
    // without pair extension the page would start on an orphaned
    // tool_result (replaying the completed call as failed).
    const messages = [
      makeMessage('u1', null, 'user'),
      makeMessage('ac1', 'u1', 'assistant'),
      makeMessage('ar1', 'ac1', 'tool_result'),
      makeMessage('ar2', 'ar1', 'tool_result'),
      makeMessage('ar3', 'ar2', 'tool_result'),
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    let capturedHistory: unknown;
    mockHistoryReplay.mockImplementation(async (_context, history) => {
      capturedHistory = history;
    });
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-midpair',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
      },
    })) as {
      _meta?: Record<
        string,
        { hasMore?: boolean; partial?: boolean; replayError?: string }
      >;
    };

    // The pageSize-2 window lands on ar2/ar3; pair extension pulls the page
    // down to the owning call ac1 so it does not start mid-pair.
    expect(capturedHistory).toEqual(messages.slice(1));
    expect(
      response._meta?.['qwen.session.loadReplay']?.partial,
    ).toBeUndefined();
    expect(response._meta?.['qwen.session.loadReplay']?.hasMore).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession bulk replay passes over mid-turn notification records', async () => {
    const makeMessage = (
      uuid: string,
      parentUuid: string | null,
      type: 'user' | 'assistant',
      subtype?: string,
    ) => ({
      uuid,
      parentUuid,
      sessionId: 'persisted-notification',
      timestamp: '2026-07-16T00:00:00.000Z',
      type,
      ...(subtype !== undefined ? { subtype } : {}),
      cwd: '/tmp',
      version: 'test',
      message: { role: type === 'user' ? 'user' : 'model', parts: [] },
    });
    const messages = [
      makeMessage('u1', null, 'user'),
      makeMessage('a1', 'u1', 'assistant'),
      makeMessage('notif', 'a1', 'user', 'notification'),
      makeMessage('a2', 'notif', 'assistant'),
      makeMessage('a3', 'a2', 'assistant'),
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    let capturedHistory: unknown;
    mockHistoryReplay.mockImplementation(async (_context, history) => {
      capturedHistory = history;
    });
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-notification',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
      },
    })) as {
      _meta?: Record<
        string,
        { hasMore?: boolean; partial?: boolean; replayError?: string }
      >;
    };

    // A notification is a mid-turn record, not a turn start: the bounded
    // alignment passes over it and keeps the trailing window instead of
    // realigning the page onto it.
    expect(capturedHistory).toEqual(messages.slice(3));
    expect(
      response._meta?.['qwen.session.loadReplay']?.partial,
    ).toBeUndefined();
    expect(response._meta?.['qwen.session.loadReplay']?.hasMore).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession returns partial bulk replay updates when replay throws', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages,
      },
    });
    mockHistoryReplay.mockReset();
    mockHistoryReplay.mockImplementationOnce(
      async (context: { cumulativeUsage?: { promptTokens: number } }) => {
        if (context.cumulativeUsage) {
          context.cumulativeUsage.promptTokens = 999;
        }
        throw new Error('replay boom');
      },
    );
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    })) as {
      _meta?: Record<
        string,
        {
          v: number;
          updates: unknown[];
          partial?: boolean;
          replayError?: string;
        }
      >;
    };

    expect(response._meta?.['qwen.session.loadReplay']).toMatchObject({
      v: 1,
      updates: [],
      partial: true,
      replayError: 'replay boom',
    });
    expect(lastSessionMock?.dispose).not.toHaveBeenCalled();
    expect(lastSessionMock?.cumulativeUsage).toEqual({
      promptTokens: 999,
      cachedTokens: 0,
      candidateTokens: 0,
      apiTimeMs: 0,
    });
    expect(lastSessionMock?.installMods).toHaveBeenCalledTimes(1);
    expect(lastSessionMock?.startCronScheduler).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession removes a bulk replay restore if setup throws', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    let primeCalls = 0;
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages,
      },
      primeTurnStateImpl: () => {
        primeCalls++;
        if (primeCalls === 1) {
          throw new Error('prime boom');
        }
      },
    });
    mockHistoryReplay.mockReset();
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayMode': 'bulk' },
      }),
    ).rejects.toThrow('prime boom');

    const failedSession = lastSessionMock;
    expect(failedSession?.dispose).toHaveBeenCalledTimes(1);
    expect(failedSession?.installMods).not.toHaveBeenCalled();
    expect(failedSession?.startCronScheduler).not.toHaveBeenCalled();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayMode': 'bulk' },
      }),
    ).resolves.toMatchObject({
      modes: expect.anything(),
      models: expect.anything(),
      configOptions: expect.anything(),
    });

    expect(lastSessionMock).not.toBe(failedSession);
    expect(failedSession?.dispose).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession preserves a bulk replay setup error when cleanup also fails', async () => {
    const setupError = new Error('prime boom');
    const cleanupError = new Error('cleanup boom');
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      primeTurnStateImpl: () => {
        throw setupError;
      },
    });
    const recording = innerConfig.getChatRecordingService();
    innerConfig.shutdown.mockImplementation(async () => recording.close());
    recording.close.mockRejectedValue(cleanupError);
    recording.hasWriteOwnership.mockReturnValue(true);
    mockHistoryReplay.mockReset();
    const { agent, agentPromise } = await spawnAgent();

    const result = await agent
      .loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayMode': 'bulk' },
      })
      .catch((error: unknown) => error);

    expect(result).toBe(setupError);
    expect(recording.close).toHaveBeenCalledOnce();
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();
    expect(recording.hasWriteOwnership()).toBe(true);
    expect(lastSessionMock?.dispose).toHaveBeenCalledOnce();
    expect(
      (
        agent as unknown as {
          getActiveSessions: () => Array<{ getId: () => string }>;
        }
      )
        .getActiveSessions()
        .map((session) => session.getId()),
    ).not.toContain('persisted-1');

    innerConfig.shutdown.mockImplementation(async () => {
      recording.hasWriteOwnership.mockReturnValue(false);
    });
    mockConnectionState.resolve();
    await agentPromise;
    expect(innerConfig.shutdown).toHaveBeenCalledTimes(2);
    expect(recording.hasWriteOwnership()).toBe(false);
  });

  it('loadSession skips history replay when getResumedSessionData() returns undefined', async () => {
    // Distinct code path: `createAndStoreSession(config, undefined)`
    // takes the no-conversation branch, so `replayHistory` must
    // NOT be called even though the persisted session existed
    // (covers the case where the on-disk record has a session row
    // but no resumable conversation, e.g. corrupted / partially
    // written history).
    bindRestoreMocks({ sessionExists: true /* no resumedConversation */ });
    const { agent, agentPromise } = await spawnAgent();

    const response = await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });

    expect(response).toMatchObject({
      modes: expect.anything(),
      models: expect.anything(),
      configOptions: expect.anything(),
    });
    expect(lastSessionMock?.replayHistory).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('removes a stored session when replay and the first lease release fail', async () => {
    const replayError = new Error('replay failed');
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'first' }] }],
      },
      replayHistoryImpl: async () => {
        throw replayError;
      },
    });
    const recording = innerConfig.getChatRecordingService();
    let ownsLease = true;
    recording.hasWriteOwnership.mockImplementation(() => ownsLease);
    recording.close
      .mockRejectedValueOnce(new Error('lease release failed'))
      .mockImplementation(async () => {
        ownsLease = false;
      });
    innerConfig.shutdown.mockImplementation(async () => {
      await recording.close();
    });
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      }),
    ).rejects.toBe(replayError);

    const failedSession = lastSessionMock!;
    expect(failedSession.dispose).toHaveBeenCalledOnce();
    expect(
      (
        agent as unknown as {
          getActiveSessions: () => Array<{ getId: () => string }>;
        }
      )
        .getActiveSessions()
        .map((session) => session.getId()),
    ).not.toContain('persisted-1');
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();
    expect(recording.close).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('cleans Config once when replay fails and lease release succeeds', async () => {
    const replayError = new Error('replay failed');
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'first' }] }],
      },
      replayHistoryImpl: async () => {
        throw replayError;
      },
    });
    const recording = innerConfig.getChatRecordingService();
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      }),
    ).rejects.toBe(replayError);

    expect(lastSessionMock?.dispose).toHaveBeenCalledOnce();
    expect(recording.close).toHaveBeenCalledOnce();
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();
    expect(
      (
        agent as unknown as {
          getActiveSessions: () => Array<{ getId: () => string }>;
        }
      )
        .getActiveSessions()
        .map((session) => session.getId()),
    ).not.toContain('persisted-1');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not close a replacement session when an older replay fails', async () => {
    const replayError = new Error('old replay failed');
    let rejectReplay!: (error: Error) => void;
    const replayPending = new Promise<void>((_resolve, reject) => {
      rejectReplay = reject;
    });
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'first' }] }],
      },
      replayHistoryImpl: () => replayPending,
    });
    const { agent, agentPromise } = await spawnAgent();
    const loadPending = agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    await vi.waitFor(() => expect(lastSessionMock).toBeDefined());
    const failedSession = lastSessionMock!;

    const replacementConfig = makeRestoreInnerConfig();
    const replacementDispose = vi.fn();
    const replacement = {
      getId: vi.fn().mockReturnValue('persisted-1'),
      shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
      getConfig: vi.fn().mockReturnValue(replacementConfig),
      beginClose: vi.fn().mockReturnValue(vi.fn()),
      beginCloseIfAvailable: vi.fn().mockReturnValue(vi.fn()),
      waitForCloseGateToRelease: vi.fn().mockResolvedValue(undefined),
      cancelMcpAppCalls: vi.fn(),
      cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
      cancelPromptAdmission: vi.fn(
        (controller: AbortController, reason: string) =>
          controller.abort(reason),
      ),
      waitForActiveTurnsToSettle: vi.fn().mockResolvedValue(undefined),
      isTurnIdle: vi.fn().mockReturnValue(true),
      dispose: replacementDispose,
      takeQueuedPeerDeliveries: () => [],
    } as unknown as InstanceType<typeof Session>;
    const sessions = (
      agent as unknown as {
        sessions: Map<string, InstanceType<typeof Session>>;
      }
    ).sessions;
    sessions.set('persisted-1', replacement);

    const rejection = loadPending.catch((error: unknown) => error);
    rejectReplay(replayError);
    await expect(rejection).resolves.toBe(replayError);

    expect(sessions.get('persisted-1')).toBe(replacement);
    expect(replacementDispose).not.toHaveBeenCalled();
    expect(failedSession.dispose).not.toHaveBeenCalled();
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession reuses the live owner for the same sessionId', async () => {
    const replayUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'first answer' },
    };
    const initialMessages = [{ role: 'user', parts: [{ text: 'first' }] }];
    const authoritativeMessages = [
      ...initialMessages,
      { role: 'model', parts: [{ text: 'first answer' }] },
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: initialMessages,
      },
    });
    mockHistoryReplay.mockImplementation(async (context, history) => {
      expect(history).toBe(authoritativeMessages);
      await context.sendUpdate(replayUpdate);
    });
    const { agent, agentPromise } = await spawnAgent();

    // First loadSession creates a session
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock;
    expect(firstSession).toBeDefined();
    expect(firstSession!.dispose).not.toHaveBeenCalled();
    firstSession!.getConfig().getTargetDir.mockReturnValue('/tmp/after-cd');
    firstSession!.getConfig().getResumedSessionData.mockReturnValue({
      conversation: { messages: authoritativeMessages },
    });

    // The daemon must not fresh-load a second writer for an already-live id.
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    expect(Session).toHaveBeenCalledTimes(1);
    expect(firstSession!.dispose).not.toHaveBeenCalled();
    expect(firstSession!.assertCanStartTurn).toHaveBeenCalledTimes(1);
    expect(firstSession!.beginClose).toHaveBeenCalledTimes(1);
    expect(firstSession!.waitForActiveTurnsToSettle).toHaveBeenCalledTimes(1);
    expect(
      firstSession!.getConfig().getChatRecordingService().runWithWriteBarrier,
    ).toHaveBeenCalledOnce();
    expect(firstSession!.beginClose.mock.results[0]?.value).toHaveBeenCalled();
    expect(firstSession!.sendUpdate).toHaveBeenCalledWith(replayUpdate);
    expect(mockHistoryReplay).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('times out a live load drain and releases its close gate', async () => {
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'first' }] }],
      },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    const releaseCloseGate = vi.fn();
    firstSession.beginClose.mockReturnValueOnce(releaseCloseGate);
    firstSession.waitForActiveTurnsToSettle.mockReturnValueOnce(
      new Promise<void>(() => {}),
    );

    vi.useFakeTimers();
    try {
      const result = agent
        .loadSession({
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(result).resolves.toMatchObject({
        message: 'Session restore timed out after 30000ms',
      });
      expect(releaseCloseGate).toHaveBeenCalledOnce();
      expect(firstSession.cancelMcpAppCalls).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('loadSession rejects a live owner from another runtime base', async () => {
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'first' }] }],
      },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    vi.mocked(Storage.getRuntimeBaseDir).mockReturnValue(
      '/tmp/qwen-runtime-other',
    );

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      }),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });
    expect(Session).toHaveBeenCalledTimes(1);
    expect(firstSession.beginClose).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession reuses a live read-only session when recording is disabled', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'first' }] }];
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    innerConfig.getChatRecordingService.mockReturnValue(undefined);
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await spawnAgent();

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      }),
    ).resolves.toMatchObject({
      modes: expect.anything(),
      models: expect.anything(),
      configOptions: expect.anything(),
    });

    expect(Session).toHaveBeenCalledTimes(1);
    expect(innerConfig.getSessionService().loadSession).not.toHaveBeenCalled();
    expect(
      innerConfig.getSessionService().readLiveRestoreProjection,
    ).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('live load returns authoritative bulk replay and artifacts without mutating usage', async () => {
    const initialMessages = [{ role: 'user', parts: [{ text: 'first' }] }];
    const authoritativeMessages = [
      ...initialMessages,
      { role: 'model', parts: [{ text: 'latest answer' }] },
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: initialMessages },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    const artifactSnapshot = { v: 1, artifacts: [], warnings: [] };
    firstSession.getConfig().getResumedSessionData.mockReturnValue({
      conversation: { messages: authoritativeMessages },
      artifactSnapshot,
    });
    const originalUsage = { ...firstSession.cumulativeUsage };
    const replayUpdate = { sessionUpdate: 'agent_message_chunk' };
    mockHistoryReplay.mockImplementation(async (context, history) => {
      expect(history).toBe(authoritativeMessages);
      context.cumulativeUsage!.promptTokens = 999;
      await context.sendUpdate(replayUpdate);
    });

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    })) as LoadSessionResponse & {
      artifactSnapshot?: unknown;
      _meta?: Record<string, { updates: unknown[] }>;
    };

    expect(Session).toHaveBeenCalledTimes(1);
    expect(response.artifactSnapshot).toBe(artifactSnapshot);
    expect(response._meta?.['qwen.session.loadReplay']?.updates).toEqual([
      replayUpdate,
    ]);
    expect(firstSession.cumulativeUsage).toEqual(originalUsage);
    expect(firstSession.sendUpdate).not.toHaveBeenCalled();
    expect(firstSession.installMods).toHaveBeenCalledTimes(1);
    expect(firstSession.startCronScheduler).toHaveBeenCalledTimes(1);
    expect(firstSession.beginClose.mock.results[0]?.value).toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a bulk load whose artifactSnapshot pushes the complete frame over the transport ceiling', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    const artifactSnapshot = {
      v: 1,
      artifacts: Array.from({ length: 500 }, (_, index) => ({
        path: `/tmp/artifact-${index}.txt`,
        description: 'd'.repeat(8000),
      })),
      warnings: [],
    };
    firstSession.getConfig().getResumedSessionData.mockReturnValue({
      conversation: { messages },
      artifactSnapshot,
    });
    const oneMiBChunk = 'a'.repeat(1024 * 1024);
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let index = 0; index < 63; index += 1) {
          await context.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: oneMiBChunk },
          });
        }
      },
    );

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayMode': 'bulk' },
      }),
    ).rejects.toMatchObject({
      code: -32012,
      data: {
        errorKind: 'transcript_page_too_large',
        sessionId: 'persisted-1',
        reason: 'bytes',
        limit: DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - 4 * 1024,
      },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a cold bulk load whose artifactSnapshot pushes the complete frame over the transport ceiling', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const oneMiBChunk = 'a'.repeat(1024 * 1024);
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let index = 0; index < 63; index += 1) {
          await context.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: oneMiBChunk },
          });
        }
      },
    );
    const replayRecords = Array.from({ length: 63 }, (_, index) => ({
      uuid: `cold-${index}`,
      parentUuid: index === 0 ? null : `cold-${index - 1}`,
      type: index % 2 === 0 ? 'user' : 'assistant',
      timestamp: '2026-07-16T00:00:00.000Z',
      message: {
        role: index % 2 === 0 ? 'user' : 'model',
        parts: [{ text: oneMiBChunk }],
      },
    }));
    innerConfig.getSessionService().readRestoreProjection.mockResolvedValue({
      sessionId: 'persisted-1',
      filePath: '/tmp/session.jsonl',
      startTime: '2026-07-16T00:00:00.000Z',
      lastUpdated: '2026-07-16T00:00:02.000Z',
      runtime: {
        apiHistory: [],
        uiTelemetryEvents: [],
        recording: {
          lastCompletedUuid: 'cold-62',
          turnParentUuids: [],
        },
        artifactSnapshot: {
          v: 1,
          artifacts: Array.from({ length: 500 }, (_, index) => ({
            path: `/tmp/artifact-${index}.txt`,
            description: 'd'.repeat(8000),
          })),
          warnings: [],
        },
        goalRecords: [],
        initialTurn: 0,
        backgroundNotificationTaskIds: [],
      },
      replay: { records: replayRecords, gaps: [], hasMore: false },
    });
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayMode': 'bulk' },
      }),
    ).rejects.toMatchObject({
      code: -32012,
      data: {
        errorKind: 'transcript_page_too_large',
        sessionId: 'persisted-1',
        reason: 'bytes',
        limit: DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - 4 * 1024,
      },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('live load appends the legacy Goal supersession after the replayed page', async () => {
    // A daemon session that resumed a pre-#7895 transcript drives no Goal.
    // A client refreshing against it replays the page, which ends on the
    // old running card; the card that supersedes it must follow the page
    // in both the streamed and the bulk delivery.
    const initialMessages = [{ role: 'user', parts: [{ text: 'first' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: initialMessages },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    const supersession = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        goalStatus: { kind: 'cleared', condition: 'old goal', iterations: 1 },
      },
    };
    firstSession.renderLegacyGoalSupersession.mockReturnValue([supersession]);
    const replayUpdate = { sessionUpdate: 'agent_message_chunk' };
    mockHistoryReplay.mockImplementation(async (context) => {
      await context.sendUpdate(replayUpdate);
    });

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    expect(firstSession.renderLegacyGoalSupersession).toHaveBeenCalledWith(
      initialMessages,
    );
    expect(
      firstSession.sendUpdate.mock.calls.map(([update]) => update),
    ).toEqual([replayUpdate, supersession]);

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    })) as LoadSessionResponse & {
      _meta?: Record<string, { updates: unknown[] }>;
    };
    expect(response._meta?.['qwen.session.loadReplay']?.updates).toEqual([
      replayUpdate,
      supersession,
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('live load keeps the legacy Goal supersession off a partial replay and a full page, and survives it failing', async () => {
    const initialMessages = [{ role: 'user', parts: [{ text: 'first' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: initialMessages },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    const supersession = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        goalStatus: { kind: 'cleared', condition: 'old goal', iterations: 1 },
      },
    };
    firstSession.renderLegacyGoalSupersession.mockReturnValue([supersession]);
    const replayUpdate = { sessionUpdate: 'agent_message_chunk' };

    // A partial replay: the page did not end where the transcript does, so
    // the card that supersedes its last record has nothing to supersede.
    mockHistoryReplay.mockImplementation(async (context) => {
      await context.sendUpdate(replayUpdate);
      throw new Error('replay boom');
    });
    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      }),
    ).rejects.toThrow('replay boom');
    expect(firstSession.renderLegacyGoalSupersession).not.toHaveBeenCalled();
    expect(
      firstSession.sendUpdate.mock.calls.map(([update]) => update),
    ).toEqual([replayUpdate]);

    // A page already at the update limit ships without the card rather
    // than failing the load over it.
    mockHistoryReplay.mockImplementation(async (context) => {
      for (let index = 0; index < LOAD_REPLAY_MAX_UPDATES; index += 1) {
        await context.sendUpdate(replayUpdate);
      }
    });
    const full = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 50,
      },
    })) as LoadSessionResponse & {
      _meta?: Record<string, { updates: unknown[] }>;
    };
    expect(firstSession.renderLegacyGoalSupersession).toHaveBeenCalledTimes(1);
    const fullUpdates = full._meta?.['qwen.session.loadReplay']?.updates ?? [];
    expect(fullUpdates).toHaveLength(LOAD_REPLAY_MAX_UPDATES);
    expect(fullUpdates.at(-1)).toBe(replayUpdate);

    // The card is presentation: failing to render it is not a failed load.
    firstSession.renderLegacyGoalSupersession.mockImplementation(() => {
      throw new Error('runtime gone');
    });
    firstSession.sendUpdate.mockClear();
    mockHistoryReplay.mockImplementation(async (context) => {
      await context.sendUpdate(replayUpdate);
    });
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    expect(
      firstSession.sendUpdate.mock.calls.map(([update]) => update),
    ).toEqual([replayUpdate]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not fall back to a legacy Goal behind the determining malformed v2 record', async () => {
    const recentRecords = [
      { uuid: 'u2', role: 'user', parts: [{ text: 'latest' }] },
      { uuid: 'a2', role: 'model', parts: [{ text: 'answer' }] },
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: recentRecords },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    firstSession
      .getConfig()
      .getSessionService()
      .readLiveRestoreProjection.mockResolvedValue({
        sessionId: 'persisted-1',
        startTime: '2026-07-16T00:00:00.000Z',
        lastUpdated: '2026-07-16T00:00:02.000Z',
        replay: {
          records: recentRecords,
          gaps: [],
          hasMore: true,
          anchorRecordId: 'u2',
        },
        goalRecords: [
          {
            uuid: 'legacy-goal',
            type: 'system',
            subtype: 'slash_command',
            systemPayload: {
              phase: 'result',
              outputHistoryItems: [
                {
                  type: 'goal_status',
                  kind: 'set',
                  condition: 'stale legacy goal',
                  iterations: 0,
                },
              ],
            },
          },
          {
            uuid: 'malformed-goal',
            type: 'system',
            subtype: 'goal_state',
            systemPayload: null,
          },
        ],
        goalRecoverySourceUuid: 'malformed-goal',
      });
    let replayOptions: unknown;
    mockHistoryReplay.mockImplementation(
      async (_context, _history, _gaps, options) => {
        replayOptions = options;
      },
    );

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
      },
    });

    expect(replayOptions).toEqual({ finalizeDangling: true });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not bootstrap a filtered live Goal candidate without a visible source', async () => {
    const recentRecords = [
      { uuid: 'u2', role: 'user', parts: [{ text: 'latest' }] },
      { uuid: 'a2', role: 'model', parts: [{ text: 'answer' }] },
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: recentRecords },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    firstSession
      .getConfig()
      .getSessionService()
      .readLiveRestoreProjection.mockResolvedValue({
        sessionId: 'persisted-1',
        startTime: '2026-07-16T00:00:00.000Z',
        lastUpdated: '2026-07-16T00:00:02.000Z',
        replay: {
          records: recentRecords,
          gaps: [],
          hasMore: true,
          anchorRecordId: 'u2',
        },
        goalRecords: [
          {
            uuid: 'filtered-goal',
            type: 'system',
            subtype: 'slash_command',
            systemPayload: {
              phase: 'result',
              outputHistoryItems: [
                {
                  type: 'goal_status',
                  kind: 'set',
                  condition: 'must remain hidden',
                  iterations: 0,
                },
              ],
            },
          },
        ],
      });
    let replayOptions: unknown;
    mockHistoryReplay.mockImplementation(
      async (_context, _history, _gaps, options) => {
        replayOptions = options;
      },
    );

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
        'qwen.session.loadReplayHideInherited': true,
      },
    });

    expect(replayOptions).toEqual({ finalizeDangling: true });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('live resume refreshes artifacts without replaying UI history', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'first' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.resumeSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
    });
    const firstSession = lastSessionMock!;
    const artifactSnapshot = { v: 1, artifacts: [], warnings: [] };
    firstSession.getConfig().getResumedSessionData.mockReturnValue({
      conversation: { messages },
      artifactSnapshot,
    });

    const response = (await agent.resumeSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
    })) as ResumeSessionResponse & { artifactSnapshot?: unknown };

    expect(Session).toHaveBeenCalledTimes(1);
    expect(response.artifactSnapshot).toBe(artifactSnapshot);
    expect(firstSession.replayHistory).not.toHaveBeenCalled();
    expect(mockHistoryReplay).not.toHaveBeenCalled();
    expect(firstSession.beginClose.mock.results[0]?.value).toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('live resume rejects an owner from another runtime base', async () => {
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'first' }] }],
      },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.resumeSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
    });
    const firstSession = lastSessionMock!;
    vi.mocked(Storage.getRuntimeBaseDir).mockReturnValue(
      '/tmp/qwen-runtime-other',
    );

    await expect(
      agent.resumeSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
      }),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });
    expect(Session).toHaveBeenCalledTimes(1);
    expect(firstSession.beginClose).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('live load fails closed when the authoritative transcript disappears', async () => {
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'first' }] }],
      },
    });
    const { agent, agentPromise } = await spawnAgent();
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });
    const firstSession = lastSessionMock!;
    firstSession
      .getConfig()
      .getSessionService()
      .readLiveRestoreProjection.mockResolvedValue(undefined);

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      }),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });
    expect(Session).toHaveBeenCalledTimes(1);
    expect(firstSession.dispose).not.toHaveBeenCalled();
    expect(firstSession.beginClose.mock.results[0]?.value).toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resumeSession throws resourceNotFound when the persisted session is missing', async () => {
    bindRestoreMocks({ sessionExists: false });
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.resumeSession({
        cwd: '/tmp',
        sessionId: 'persisted-missing',
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { uri: 'session:persisted-missing' },
    });
    expect(mockSessionStartSpan.setAttribute).toHaveBeenCalledWith(
      'qwen-code.daemon.session_restore.failed_stage',
      'existence_check',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resumeSession returns the response without replaying history', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages,
      },
    });
    const { agent, agentPromise } = await spawnAgent();

    const response = await agent.resumeSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
    });

    expect(response).toMatchObject({
      modes: expect.anything(),
      models: expect.anything(),
      configOptions: expect.anything(),
    });
    // resume semantic: model context is restored internally via
    // llmClient.initialize(), but UI replay is NOT triggered —
    // the SSE stream stays clean for clients that already have the
    // history rendered.
    expect(lastSessionMock?.replayHistory).not.toHaveBeenCalled();
    expect(innerConfig.getSessionService().loadSession).not.toHaveBeenCalled();
    expect(
      innerConfig.loadPausedBackgroundAgents.mock.invocationCallOrder[0]!,
    ).toBeLessThan(lastSessionMock!.installMods.mock.invocationCallOrder[0]!);
    expect(
      lastSessionMock!.installMods.mock.invocationCallOrder[0]!,
    ).toBeLessThan(
      lastSessionMock!.startCronScheduler.mock.invocationCallOrder[0]!,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });
  it('loadSession projects restored model history into models metadata', async () => {
    const at = '2026-07-16T01:02:03.000Z';
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [
          {
            uuid: 'model-1',
            parentUuid: null,
            sessionId: 'persisted-1',
            timestamp: at,
            type: 'system',
            subtype: 'session_model',
            cwd: '/tmp',
            version: 'test',
            systemPayload: { modelId: 'restored-model', authType: 'openai' },
          },
        ],
      },
    });
    innerConfig.getAllConfiguredModels.mockReturnValue([
      {
        id: 'restored-model',
        label: 'Restored Model',
        authType: 'openai',
      },
    ]);
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    })) as {
      models?: { _meta?: { modelHistory?: unknown } };
    };

    expect(response.models?._meta?.modelHistory).toEqual([
      {
        at,
        name: 'Restored Model',
        id: 'restored-model(openai)',
      },
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });
});
