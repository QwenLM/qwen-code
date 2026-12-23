/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockSessionStartSpan,
  mockHistoryReplay,
  mockAddDaemonRequestAttribute,
  mockRenderPreparedGoalUpdate,
  mockHistoryV2GoalBootstrap,
} from './__tests__/acp-agent-mocks.js';
import {
  bindRestoreMocks,
  spawnAgent,
  makeRestoreSettings,
  lastSessionMock,
  makeRestoreInnerConfig,
} from './__tests__/acp-restore-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES } from './acpAgent.js';
import type { CliArgs } from '../config/config.js';
import {
  SessionService,
  SessionIdCaseConflictError,
  ApprovalMode,
  type Config,
} from '@qwen-code/qwen-code-core';
import { DAEMON_ACP_NDJSON_LIMITS } from '@qwen-code/acp-bridge/ndJsonStream';
import {
  LOAD_REPLAY_MAX_UPDATES,
  SESSION_SOURCE_META_KEY,
} from '@qwen-code/acp-bridge';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session, registerCreateSubSessionTool } from './session/Session.js';

describe('QwenAgent loadSession / resumeSession', () => {
  it.each(['load', 'resume'] as const)(
    '%s rejects case-only persisted session conflicts',
    async (action) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      bindRestoreMocks({
        sessionExists: false,
        resolverError: new SessionIdCaseConflictError(sessionId),
      });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const request = { cwd: '/tmp', sessionId, mcpServers: [] };
        const result =
          action === 'load'
            ? agent.loadSession(request)
            : agent.resumeSession(request);
        await expect(result).rejects.toMatchObject({
          code: -32603,
          message: `Multiple persisted sessions match "${sessionId}" by case.`,
          data: { errorKind: 'session_conflict', sessionId },
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s restores an exact persisted session from active when both states exist',
    async (action) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440001';
      const innerConfig = bindRestoreMocks({
        sessionExists: false,
        resolverError: new SessionIdCaseConflictError(sessionId, sessionId),
      });
      innerConfig.getSessionId.mockReturnValue(sessionId);
      const { agent, agentPromise } = await spawnAgent();

      try {
        const request = { cwd: '/tmp', sessionId, mcpServers: [] };
        if (action === 'load') {
          await agent.loadSession(request);
        } else {
          await agent.resumeSession(request);
        }

        const argv = vi.mocked(loadCliConfig).mock.calls.at(-1)?.[1] as
          | CliArgs
          | undefined;
        expect(argv?.resume).toBe(sessionId);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s surfaces the both-states conflict message as session_conflict',
    async (action) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440001';
      const storageSessionId = sessionId.toUpperCase();
      bindRestoreMocks({
        sessionExists: false,
        resolverError: new SessionIdCaseConflictError(
          sessionId,
          storageSessionId,
        ),
      });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const request = { cwd: '/tmp', sessionId, mcpServers: [] };
        const result =
          action === 'load'
            ? agent.loadSession(request)
            : agent.resumeSession(request);
        await expect(result).rejects.toMatchObject({
          code: -32603,
          message: `Session "${storageSessionId}" is persisted in both active and archived states.`,
          data: { errorKind: 'session_conflict', sessionId },
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('serializes non-live load and resume before settings or disk work', async () => {
    const innerConfig = bindRestoreMocks({ sessionExists: true });
    let releaseExists!: () => void;
    const existsGate = new Promise<void>((resolve) => {
      releaseExists = resolve;
    });
    const findSessionIdIgnoringCase = vi.fn(async (sessionId: string) => {
      await existsGate;
      return sessionId;
    });
    const loadSession = vi
      .fn()
      .mockImplementation(() => innerConfig.getResumedSessionData());
    const projectionService = innerConfig.getSessionService();
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          findSessionIdIgnoringCase,
          loadSession,
          readRestoreProjection: projectionService.readRestoreProjection,
          readLiveRestoreProjection:
            projectionService.readLiveRestoreProjection,
        }) as unknown as InstanceType<typeof SessionService>,
    );
    const { agent, agentPromise } = await spawnAgent();
    vi.mocked(loadSettings).mockClear();
    const params = {
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    };

    const first = agent.loadSession(params);
    await vi.waitFor(() =>
      expect(findSessionIdIgnoringCase).toHaveBeenCalledOnce(),
    );
    await expect(agent.resumeSession(params)).rejects.toMatchObject({
      code: -32602,
      data: {
        errorKind: 'session_id_conflict',
        sessionId: 'persisted-1',
      },
    });
    expect(loadSettings).toHaveBeenCalledOnce();
    expect(findSessionIdIgnoringCase).toHaveBeenCalledOnce();

    releaseExists();
    await expect(first).resolves.toBeDefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession preserves initialization failure and retries deferred cleanup', async () => {
    const initializationError = new Error('initialize boom');
    const cleanupError = new Error('shutdown boom');
    const innerConfig = bindRestoreMocks({ sessionExists: true });
    innerConfig.initialize.mockRejectedValue(initializationError);
    innerConfig.shutdown.mockRejectedValue(cleanupError);
    const { agent, agentPromise } = await spawnAgent();

    const result = await agent
      .loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      })
      .catch((error: unknown) => error);

    expect(result).toBe(initializationError);
    expect(innerConfig.shutdown).toHaveBeenCalledOnce();
    expect(mockSessionStartSpan.setAttribute).toHaveBeenCalledWith(
      'qwen-code.daemon.session_restore.failed_stage',
      'config_setup',
    );

    innerConfig.shutdown.mockResolvedValue(undefined);
    mockConnectionState.resolve();
    await agentPromise;
    expect(innerConfig.shutdown).toHaveBeenCalledTimes(2);
  });

  it.each(['load', 'resume'] as const)(
    '%s returns models from the final provider registry refresh',
    async (action) => {
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      const requestSettings = makeRestoreSettings();
      Object.assign(requestSettings, {
        reloadScopeFromDisk: vi.fn().mockReturnValue(true),
      });
      vi.mocked(loadSettings).mockReturnValue(requestSettings);

      let configuredModels = [
        {
          id: 'old-model',
          label: 'Old Model',
          authType: 'api-key',
        },
      ];
      const reloadModelProvidersConfig = vi.fn(() => {
        configuredModels = [
          {
            id: 'new-model',
            label: 'New Model',
            authType: 'api-key',
          },
        ];
      });
      Object.assign(innerConfig, {
        getAllConfiguredModels: vi.fn(() => configuredModels),
        reloadModelProvidersConfig,
      });

      let resolveRegistration!: () => void;
      vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveRegistration = resolve;
        }),
      );
      const { agent, agentPromise } = await spawnAgent();
      const request = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      };

      const pending =
        action === 'load'
          ? agent.loadSession(request)
          : agent.resumeSession(request);
      await vi.waitFor(() =>
        expect(registerCreateSubSessionTool).toHaveBeenCalledOnce(),
      );
      resolveRegistration();
      const response = (await pending) as {
        models: { availableModels: Array<{ modelId: string }> };
        configOptions: Array<{
          id: string;
          options: Array<{ value: string }>;
        }>;
      };
      const modelOption = response.configOptions.find(
        (option) => option.id === 'model',
      );

      expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
      expect(
        response.models.availableModels.map((model) => model.modelId),
      ).toEqual(['new-model(api-key)']);
      expect(modelOption?.options.map((option) => option.value)).toEqual([
        'new-model(api-key)',
      ]);

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    'disables native Cron when %s restores a channel session',
    async (action) => {
      bindRestoreMocks({ sessionExists: true });
      const requestSettings = makeRestoreSettings();
      requestSettings.merged.experimental = { cron: true };
      vi.mocked(loadSettings).mockReturnValue(requestSettings);
      const { agent, agentPromise } = await spawnAgent();
      const params = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: { sourceType: 'channel' },
        },
      };

      if (action === 'load') {
        await agent.loadSession(params);
      } else {
        await agent.resumeSession(params);
      }

      const sessionSettings = vi.mocked(loadCliConfig).mock.calls[0]?.[0];
      expect(sessionSettings?.experimental?.cron).toBe(false);
      expect(requestSettings.merged.experimental?.cron).toBe(true);

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    'enables the dedicated screen tool when %s restores a Live session',
    async (action) => {
      bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();
      const params = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'default',
            sourceId: 'realtime_voice:p1:h1:a1:call-1',
          },
        },
      };

      if (action === 'load') {
        await agent.loadSession(params);
      } else {
        await agent.resumeSession(params);
      }

      expect(lastSessionMock?.enableLiveScreenContext).toHaveBeenCalledOnce();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    'returns the reconstructed Generated UI state on %s',
    async (action) => {
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      const generatedUi = {
        version: 1 as const,
        enabled: false,
        reason: 'setting-disabled' as const,
      };
      Object.assign(innerConfig, {
        getBundledGeneratedUiStatus: () => generatedUi,
      });
      const { agent, agentPromise } = await spawnAgent();
      try {
        const request = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        };
        const response =
          action === 'load'
            ? await agent.loadSession(request)
            : await agent.resumeSession(request);
        expect(response).toMatchObject({ _meta: { generatedUi } });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('loadSession returns LoadSessionResponse and replays history on the session', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages,
      },
    });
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
    // load semantic: history MUST be replayed so SSE subscribers see
    // the persisted turns. Second arg is the detected history gaps
    // (undefined here — this fixture session has an intact chain).
    expect(lastSessionMock?.replayHistory).toHaveBeenCalledWith(messages, []);

    expect(innerConfig.getSessionService().loadSession).not.toHaveBeenCalled();
    expect(innerConfig.loadPausedBackgroundAgents).toHaveBeenCalledWith(
      'persisted-1',
    );
    expect(
      innerConfig.consumePendingRecoveredAgentsNotice,
    ).toHaveBeenCalledOnce();
    expect(
      lastSessionMock!.replayHistory.mock.invocationCallOrder[0]!,
    ).toBeLessThan(
      innerConfig.loadPausedBackgroundAgents.mock.invocationCallOrder[0]!,
    );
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

  it('loadSession can return bulk replay updates without streaming history', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages,
      },
    });
    const replayUpdate = {
      sessionUpdate: 'plan',
      entries: [{ content: 'Ship', priority: 'medium', status: 'pending' }],
      _meta: {
        timestamp: 4242,
        qwenTodoPlan: { id: 'plan-1' },
        qwenTranscript: { planToolCallId: 'todo-call-1' },
      },
    };
    mockHistoryReplay.mockImplementation(
      async (
        context: {
          config: Config;
          cumulativeUsage?: {
            promptTokens: number;
            cachedTokens: number;
            candidateTokens: number;
            apiTimeMs: number;
          };
          sendUpdate: (update: unknown) => Promise<void>;
        },
        history: unknown,
      ) => {
        expect(context.config).toBe(innerConfig);
        expect(context.cumulativeUsage).not.toBe(
          lastSessionMock?.cumulativeUsage,
        );
        expect(context.cumulativeUsage).toEqual({
          promptTokens: 0,
          cachedTokens: 0,
          candidateTokens: 0,
          apiTimeMs: 0,
        });
        context.cumulativeUsage!.promptTokens = 101;
        context.cumulativeUsage!.cachedTokens = 17;
        context.cumulativeUsage!.candidateTokens = 53;
        context.cumulativeUsage!.apiTimeMs = 0;
        expect(history).toBe(messages);
        await context.sendUpdate(replayUpdate);
      },
    );
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    })) as {
      _meta?: Record<string, { v: number; updates: unknown[] }>;
    };

    expect(response._meta?.['qwen.session.loadReplay']).toEqual({
      v: 1,
      updates: [{ ...replayUpdate, timestamp: 4242 }],
    });
    expect(lastSessionMock?.cumulativeUsage).toEqual({
      promptTokens: 101,
      cachedTokens: 17,
      candidateTokens: 53,
      apiTimeMs: 0,
    });
    expect(lastSessionMock?.replayHistory).not.toHaveBeenCalled();
    expect(lastSessionMock?.primeTurnState).toHaveBeenCalledWith(0, []);
    expect(mockHistoryReplay).toHaveBeenCalledTimes(1);
    expect(mockAddDaemonRequestAttribute).toHaveBeenCalledWith(
      'qwen-code.daemon.session_restore.partial_replay',
      false,
    );

    expect(mockHistoryReplay.mock.invocationCallOrder[0]!).toBeLessThan(
      lastSessionMock!.primeTurnState.mock.invocationCallOrder[0],
    );
    expect(
      lastSessionMock!.primeTurnState.mock.invocationCallOrder[0],
    ).toBeLessThan(
      innerConfig.loadPausedBackgroundAgents.mock.invocationCallOrder[0]!,
    );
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

  // The bulk path sets `replayHistory: false`, which skips the recovered-Goal
  // publication in `createAndStoreSession`. Left there, the web-shell's
  // primary load path replays the pre-migration `set` card as the newest goal
  // card and shows a phantom running goal. The card has to ride inside the
  // envelope, after the page — streaming it would land it on the event bus
  // before the bridge seeds these updates.
  it('appends the recovered Goal card after the bulk replay page', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const goalUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        goalState: { v: 2, activity: 'idle' },
        goalStatus: { kind: 'paused', condition: 'ship the thing' },
      },
    };
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [goalUpdate],
    });
    const replayUpdate = {
      sessionUpdate: 'plan',
      entries: [{ content: 'Ship', priority: 'medium', status: 'pending' }],
      _meta: { timestamp: 4242 },
    };
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        await context.sendUpdate(replayUpdate);
      },
    );
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    })) as { _meta?: Record<string, { updates: unknown[] }> };

    const updates = response._meta?.['qwen.session.loadReplay']?.updates;
    expect(updates).toEqual([{ ...replayUpdate, timestamp: 4242 }, goalUpdate]);
    expect(mockRenderPreparedGoalUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      expect.objectContaining({ replayedRecords: messages }),
    );
    expect(lastSessionMock?.sendUpdate).not.toHaveBeenCalled();
    expect(lastSessionMock?.publishRecoveredGoalState).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('delivers the recovered Goal state as live updates when the cold bulk page is full', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    // A Goal recovered from a goal_state record: the client must get this
    // whatever the page can carry, or it shows no Goal while the runtime
    // drives one.
    const goalUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        goalState: { v: 2, activity: 'idle' },
        goalStatus: { kind: 'set', condition: 'ship the thing' },
      },
    };
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [goalUpdate],
    });
    const replayUpdate = { sessionUpdate: 'agent_message_chunk' };
    const { agent, agentPromise } = await spawnAgent();

    // A page already at the update limit ships without the card rather
    // than failing the load over it, as a live load does.
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let index = 0; index < LOAD_REPLAY_MAX_UPDATES; index += 1) {
          await context.sendUpdate(replayUpdate);
        }
      },
    );
    const full = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 50,
      },
    })) as { _meta?: Record<string, { updates: unknown[] }> };
    const fullUpdates = full._meta?.['qwen.session.loadReplay']?.updates ?? [];
    expect(fullUpdates).toHaveLength(LOAD_REPLAY_MAX_UPDATES);
    expect(fullUpdates.at(-1)).toEqual(replayUpdate);
    expect(mockRenderPreparedGoalUpdate).toHaveBeenLastCalledWith(
      expect.any(Function),
      expect.not.objectContaining({ partialReplay: true }),
    );
    expect(lastSessionMock?.sendUpdate).toHaveBeenCalledExactlyOnceWith(
      goalUpdate,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('degrades the oldest replayed App html when the bulk replay page exceeds the envelope byte cap', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [],
    });
    // U+0001 escapes to a 6-char JSON form, so a 2 M-char document
    // serializes to ~12 MB and three of them sum past the 32 MiB envelope
    // cap. Without the oldest-first degrade the load fails closed with
    // transcript_page_too_large.
    const bigHtml = (code: number) =>
      String.fromCharCode(code).repeat(2_000_000);
    const appUpdate = (callId: string, html: string, fallbackText: string) => ({
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      status: 'completed',
      rawOutput: {
        type: 'mcp_app',
        serverName: 'amplitude',
        resourceUri: 'ui://amplitude/chart',
        html,
        toolResult: {},
        toolArguments: {},
        fallbackText,
      },
    });
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        await context.sendUpdate(
          appUpdate('call-app-1', bigHtml(1), 'first chart'),
        );
        await context.sendUpdate(
          appUpdate('call-app-2', bigHtml(2), 'second chart'),
        );
        await context.sendUpdate(
          appUpdate('call-app-3', bigHtml(3), 'third chart'),
        );
      },
    );
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 50,
      },
    })) as {
      _meta?: Record<
        string,
        {
          updates: Array<{
            rawOutput?: { html?: string; fallbackText?: string };
          }>;
        }
      >;
    };

    const updates = response._meta?.['qwen.session.loadReplay']?.updates ?? [];
    expect(updates).toHaveLength(3);
    expect(updates[0]?.rawOutput).toMatchObject({
      html: '',
      fallbackText: 'first chart',
    });
    expect(updates[1]?.rawOutput?.html).toHaveLength(2_000_000);
    expect(updates[2]?.rawOutput?.html).toHaveLength(2_000_000);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects an oversized unpaged bulk load with transcript_page_too_large instead of emitting an unbounded NDJSON frame', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [],
    });
    const replayUpdate = { sessionUpdate: 'agent_message_chunk' };
    let emitted = 0;
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let index = 0; index < LOAD_REPLAY_MAX_UPDATES + 50; index += 1) {
          emitted += 1;
          await context.sendUpdate(replayUpdate);
        }
      },
    );
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          'qwen.session.loadReplayMode': 'bulk',
        },
      }),
    ).rejects.toMatchObject({
      code: -32012,
      data: {
        errorKind: 'transcript_page_too_large',
        sessionId: 'persisted-1',
        reason: 'updates',
        limit: LOAD_REPLAY_MAX_UPDATES,
      },
    });
    expect(emitted).toBe(LOAD_REPLAY_MAX_UPDATES + 1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('allows an unpaged bulk load in the 32-64 MiB band under the transport frame ceiling', async () => {
    expect(UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES).toBeLessThan(
      DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes,
    );
    expect(UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES).toBe(
      DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - 4 * 1024,
    );

    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [],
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
    const { agent, agentPromise } = await spawnAgent();

    const response = await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
      },
    });
    const envelope = (
      response as { _meta?: Record<string, unknown> } | undefined
    )?._meta?.['qwen.session.loadReplay'] as { updates: unknown[] } | undefined;
    expect(envelope?.updates).toHaveLength(63);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects an unpaged bulk load exceeding the 64 MiB transport frame ceiling with transcript_page_too_large', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [],
    });
    const oneMiBChunk = 'a'.repeat(1024 * 1024);
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let index = 0; index < 65; index += 1) {
          await context.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: oneMiBChunk },
          });
        }
      },
    );
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          'qwen.session.loadReplayMode': 'bulk',
        },
      }),
    ).rejects.toMatchObject({
      code: -32012,
      data: {
        errorKind: 'transcript_page_too_large',
        sessionId: 'persisted-1',
        reason: 'bytes',
        limit: UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES,
      },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects an oversized unpaged bulk load on a live session with transcript_page_too_large', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [],
    });
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await spawnAgent();

    // Register the session live via a non-bulk load first.
    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });

    const replayUpdate = { sessionUpdate: 'agent_message_chunk' };
    let emitted = 0;
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let index = 0; index < LOAD_REPLAY_MAX_UPDATES + 50; index += 1) {
          emitted += 1;
          await context.sendUpdate(replayUpdate);
        }
      },
    );

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          'qwen.session.loadReplayMode': 'bulk',
        },
      }),
    ).rejects.toMatchObject({
      code: -32012,
      data: {
        errorKind: 'transcript_page_too_large',
        sessionId: 'persisted-1',
        reason: 'updates',
        limit: LOAD_REPLAY_MAX_UPDATES,
      },
    });
    expect(emitted).toBe(LOAD_REPLAY_MAX_UPDATES + 1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('allows an unpaged bulk load in the 32-63 MiB band on a live session', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [],
    });
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await spawnAgent();

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });

    const oneMiBChunk = 'a'.repeat(1024 * 1024);
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        for (let index = 0; index < 35; index += 1) {
          await context.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: oneMiBChunk },
          });
        }
      },
    );

    const response = await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
      },
    });
    const envelope = (
      response as { _meta?: Record<string, unknown> } | undefined
    )?._meta?.['qwen.session.loadReplay'] as { updates: unknown[] } | undefined;
    expect(envelope?.updates).toHaveLength(35);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('tells the Goal renderer when a cold bulk replay page is partial', async () => {
    // The page did not end where the transcript does, so a card that
    // supersedes the page's last card must not be rendered.
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [],
    });
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (update: unknown) => Promise<void> }) => {
        await context.sendUpdate({ sessionUpdate: 'agent_message_chunk' });
        throw new Error('replay boom');
      },
    );
    const { agent, agentPromise } = await spawnAgent();

    const partial = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    })) as { _meta?: Record<string, { partial?: boolean }> };

    expect(partial._meta?.['qwen.session.loadReplay']?.partial).toBe(true);
    expect(mockRenderPreparedGoalUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      expect.objectContaining({ partialReplay: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('streams the unrestorable Goal correction after cold history replay', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const goalUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        goalStatus: {
          kind: 'cleared',
          condition: 'ship the thing',
        },
      },
    };
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [goalUpdate],
    });
    const { agent, agentPromise } = await spawnAgent();

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });

    expect(lastSessionMock?.replayHistory).toHaveBeenCalledWith(messages, []);
    expect(mockRenderPreparedGoalUpdate).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ replayedRecords: messages }),
    );
    expect(lastSessionMock?.sendUpdate).toHaveBeenCalledWith(goalUpdate);
    expect(
      lastSessionMock!.replayHistory.mock.invocationCallOrder[0],
    ).toBeLessThan(lastSessionMock!.sendUpdate.mock.invocationCallOrder[0]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps a cold load open when the Goal correction cannot be sent', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
      recoveredGoalUpdates: [{ sessionUpdate: 'agent_message_chunk' }],
      recoveredGoalSendError: new Error('connection closed'),
    });
    const { agent, agentPromise } = await spawnAgent();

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

    expect(lastSessionMock?.sendUpdate).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not publish a Session when managed shutdown starts during bulk replay preparation', async () => {
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
    });
    let markReplayStarted!: () => void;
    const replayStarted = new Promise<void>((resolve) => {
      markReplayStarted = resolve;
    });
    let releaseReplay!: () => void;
    const replayGate = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    mockHistoryReplay.mockReset();
    mockHistoryReplay.mockImplementation(async () => {
      markReplayStarted();
      await replayGate;
    });
    const { agent, agentPromise } = await spawnAgent('expected-capability');

    const load = agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    });
    await replayStarted;
    await agent.beginManagedShutdown().writerShutdown;
    releaseReplay();

    await expect(load).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });
    expect(Session).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('clears the replayed Todo plan revision on a live-session load', async () => {
    const messages = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const innerConfig = makeRestoreInnerConfig({
      resumedConversation: { messages },
    });
    innerConfig.getApprovalMode.mockReturnValue(ApprovalMode.PLAN);
    innerConfig.getSessionService.mockReturnValue({
      loadSession: vi.fn(),
      readLiveRestoreProjection: vi.fn().mockResolvedValue({
        sessionId: 'persisted-1',
        startTime: '2026-07-16T00:00:00.000Z',
        lastUpdated: '2026-07-16T00:00:00.000Z',
        replay: { records: messages, gaps: [], hasMore: false },
      }),
    });
    vi.mocked(loadSettings).mockReturnValue(makeRestoreSettings());
    const replayUpdate = {
      sessionUpdate: 'plan',
      entries: [{ content: 'Old plan', priority: 'medium', status: 'done' }],
      _meta: {
        timestamp: 4242,
        qwenTodoPlan: { id: 'old-plan' },
        qwenTranscript: { planToolCallId: 'old-call' },
      },
    };
    mockHistoryReplay.mockImplementation(async (context: unknown) => {
      await (
        context as { sendUpdate: (update: unknown) => Promise<void> }
      ).sendUpdate(replayUpdate);
    });
    const liveSession = {
      getDefaultReasoningConfig: vi.fn(),
      getId: vi.fn().mockReturnValue('persisted-1'),
      shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
      getConfig: vi.fn().mockReturnValue(innerConfig),
      recoverMessageDeletionContext: vi.fn().mockResolvedValue(undefined),
      assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
      beginClose: vi.fn().mockReturnValue(vi.fn()),
      waitForActiveTurnsToSettle: vi.fn().mockResolvedValue(undefined),
      isTurnIdle: vi.fn().mockReturnValue(true),
      sendUpdate: vi.fn().mockResolvedValue(undefined),
      clearActiveTodoPlanRevision: vi.fn(),
      renderLegacyGoalSupersession: vi.fn().mockReturnValue([]),
    };
    const { agent, agentPromise } = await spawnAgent();
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      'persisted-1',
      liveSession,
    );

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
    });

    expect(liveSession.sendUpdate).toHaveBeenCalledWith({
      ...replayUpdate,
      timestamp: 4242,
    });
    expect(liveSession.clearActiveTodoPlanRevision).toHaveBeenCalledOnce();
    expect(
      liveSession.clearActiveTodoPlanRevision.mock.invocationCallOrder[0],
    ).toBeGreaterThan(liveSession.sendUpdate.mock.invocationCallOrder.at(-1)!);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('loadSession limits bulk replay to complete recent turns', async () => {
    const makeMessage = (
      uuid: string,
      parentUuid: string | null,
      type: 'user' | 'assistant',
    ) => ({
      uuid,
      parentUuid,
      sessionId: 'persisted-1',
      timestamp: '2026-07-16T00:00:00.000Z',
      type,
      cwd: '/tmp',
      version: 'test',
      message: { role: type === 'user' ? 'user' : 'model', parts: [] },
    });
    const messages = [
      makeMessage('u1', null, 'user'),
      makeMessage('a1', 'u1', 'assistant'),
      makeMessage('u2', 'a1', 'user'),
      makeMessage('a2', 'u2', 'assistant'),
      makeMessage('u3', 'a2', 'user'),
      makeMessage('a3', 'u3', 'assistant'),
    ];
    bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages },
    });
    mockHistoryReplay.mockImplementation(async (_context, history) => {
      expect(history).toEqual(messages.slice(4));
    });
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
      },
    })) as {
      _meta?: Record<string, { hasMore?: boolean }>;
    };

    expect(response._meta?.['qwen.session.loadReplay']?.hasMore).toBe(true);
    expect(lastSessionMock?.primeTurnState).toHaveBeenCalledWith(0, []);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('bootstraps a recent replay from the latest goal state before the page', async () => {
    const activeGoalState = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-recent',
        revision: 1,
        objective: 'restore the visible goal card',
        status: 'active',
        evidenceCursor: { recordId: 'goal-state' },
        turnCount: 0,
        activeTimeMs: 0,
        tokensUsed: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const goalCause = 'create';
    const goalRecord = {
      uuid: 'goal-state',
      parentUuid: null,
      sessionId: 'persisted-1',
      timestamp: '2026-07-16T00:00:00.000Z',
      type: 'system',
      subtype: 'goal_state',
      cwd: '/tmp',
      version: 'test',
      systemPayload: {
        v: 2,
        cause: goalCause,
        snapshot: activeGoalState,
      },
    };
    const recentRecords = [
      {
        uuid: 'u1',
        parentUuid: 'goal-state',
        sessionId: 'persisted-1',
        timestamp: '2026-07-16T00:00:01.000Z',
        type: 'user',
        cwd: '/tmp',
        version: 'test',
        message: { role: 'user', parts: [] },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId: 'persisted-1',
        timestamp: '2026-07-16T00:00:02.000Z',
        type: 'assistant',
        cwd: '/tmp',
        version: 'test',
        message: { role: 'model', parts: [] },
      },
    ];
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: [goalRecord, ...recentRecords] },
    });
    const bootstrap = {
      goalStatus: {
        kind: 'set' as const,
        condition: 'restore the visible goal card',
      },
      goalState: activeGoalState,
    };
    mockHistoryV2GoalBootstrap.mockReturnValueOnce(bootstrap);
    const projection = {
      sessionId: 'persisted-1',
      filePath: '/tmp/session.jsonl',
      startTime: '2026-07-16T00:00:00.000Z',
      lastUpdated: '2026-07-16T00:00:02.000Z',
      runtime: {
        apiHistory: [],
        uiTelemetryEvents: [],
        recording: {
          lastCompletedUuid: 'a1',
          turnParentUuids: [],
        },
        goalRecords: [goalRecord],
        goalRecoverySourceUuid: 'goal-state',
        initialTurn: 0,
        backgroundNotificationTaskIds: [],
      },
      replay: {
        records: recentRecords,
        gaps: [],
        hasMore: true,
        anchorRecordId: 'u1',
        goalRecoverySourceUuid: 'goal-state',
        goalBootstrapRecords: [goalRecord],
      },
    };
    innerConfig
      .getSessionService()
      .readRestoreProjection.mockResolvedValue(projection);
    const { agent, agentPromise } = await spawnAgent();

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.loadReplayPageSize': 2,
      },
    });

    expect(mockHistoryV2GoalBootstrap).toHaveBeenCalledWith(
      activeGoalState,
      goalCause,
    );
    expect(mockHistoryReplay).toHaveBeenCalledWith(
      expect.anything(),
      recentRecords,
      [],
      { goalBootstrap: bootstrap },
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps a streamed hide-inherited load on the visible Goal', async () => {
    const visibleGoalRecord = {
      uuid: 'visible-goal',
      type: 'system',
      subtype: 'slash_command',
      systemPayload: {
        phase: 'result',
        outputHistoryItems: [
          {
            type: 'goal_status',
            kind: 'set',
            condition: 'visible goal',
            iterations: 0,
          },
        ],
      },
    };
    const visibleRecords = [
      visibleGoalRecord,
      { uuid: 'u2', role: 'user', parts: [{ text: 'latest' }] },
      { uuid: 'a2', role: 'model', parts: [{ text: 'answer' }] },
    ];
    const hiddenGoalRecord = {
      uuid: 'hidden-goal',
      type: 'system',
      subtype: 'slash_command',
      systemPayload: {
        phase: 'result',
        outputHistoryItems: [
          {
            type: 'goal_status',
            kind: 'set',
            condition: 'hidden inherited goal',
            iterations: 0,
          },
        ],
      },
    };
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: visibleRecords },
    });
    innerConfig.getSessionService().readRestoreProjection.mockResolvedValue({
      sessionId: 'persisted-1',
      filePath: '/tmp/session.jsonl',
      startTime: '2026-07-16T00:00:00.000Z',
      lastUpdated: '2026-07-16T00:00:02.000Z',
      runtime: {
        apiHistory: [],
        uiTelemetryEvents: [],
        recording: {
          lastCompletedUuid: 'a2',
          turnParentUuids: [],
        },
        goalRecords: [visibleGoalRecord, hiddenGoalRecord],
        goalRecoverySourceUuid: 'hidden-goal',
        initialTurn: 0,
        backgroundNotificationTaskIds: [],
      },
      replay: {
        records: visibleRecords,
        gaps: [],
        hasMore: false,
        goalRecoverySourceUuid: 'visible-goal',
      },
    });
    const { agent, agentPromise } = await spawnAgent();

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayHideInherited': true },
    });

    expect(lastSessionMock?.replayHistory).toHaveBeenCalledWith(
      visibleRecords,
      [],
    );
    expect(mockRenderPreparedGoalUpdate).toHaveBeenCalledOnce();
    expect(lastSessionMock?.primeRecoveredGoalPublication).toHaveBeenCalledWith(
      undefined,
      'hidden-goal',
    );
    expect(lastSessionMock?.sendUpdate).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('forwards a valid promptReconciliation target and echoes its verdict in loadSession _meta', async () => {
    const target = {
      v: 1 as const,
      promptId: 'dangling-acp',
      at: 100,
      tailUuid: 'u1',
      latestOtherTerminalAt: 50,
      wedgedOtherTerminal: false,
    };
    const verdict = { ...target, outcome: 'completed' as const };
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: [] },
    });
    const readProjection = innerConfig.getSessionService()
      .readRestoreProjection as ReturnType<typeof vi.fn>;
    readProjection.mockResolvedValue({
      sessionId: 'persisted-1',
      filePath: '/tmp/session.jsonl',
      startTime: '2026-07-16T00:00:00.000Z',
      lastUpdated: '2026-07-16T00:00:02.000Z',
      runtime: {
        apiHistory: [],
        uiTelemetryEvents: [],
        recording: { lastCompletedUuid: 'a1', turnParentUuids: [] },
        goalRecords: [],
        initialTurn: 0,
        backgroundNotificationTaskIds: [],
      },
      replay: { records: [], gaps: [], hasMore: false },
      promptReconciliation: verdict,
    });
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.promptReconciliation': target,
      },
    })) as { _meta?: Record<string, unknown> };

    expect(readProjection).toHaveBeenCalledWith(
      'persisted-1',
      expect.objectContaining({ promptReconciliation: target }),
    );
    expect(response._meta?.['qwen.session.loadReplay']).toBeDefined();
    expect(response._meta?.['qwen.session.promptReconciliation']).toEqual(
      verdict,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('ignores a malformed promptReconciliation target in loadSession _meta', async () => {
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: { messages: [] },
    });
    const readProjection = innerConfig.getSessionService()
      .readRestoreProjection as ReturnType<typeof vi.fn>;
    const { agent, agentPromise } = await spawnAgent();

    const response = (await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: {
        'qwen.session.loadReplayMode': 'bulk',
        'qwen.session.promptReconciliation': { v: 1, promptId: '' },
      },
    })) as { _meta?: Record<string, unknown> };

    const passedOptions = readProjection.mock.calls[0]?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(passedOptions?.['promptReconciliation']).toBeUndefined();
    expect(
      response._meta?.['qwen.session.promptReconciliation'],
    ).toBeUndefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('fails a hide-inherited load closed when Goal filtering fails', async () => {
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ uuid: 'u1', role: 'user', parts: [{ text: 'visible' }] }],
      },
      recoveredGoalError: new Error('goal projection failed'),
    });
    innerConfig.getSessionService().readRestoreProjection.mockResolvedValue({
      sessionId: 'persisted-1',
      filePath: '/tmp/session.jsonl',
      startTime: '2026-07-16T00:00:00.000Z',
      lastUpdated: '2026-07-16T00:00:02.000Z',
      runtime: {
        apiHistory: [],
        uiTelemetryEvents: [],
        recording: { lastCompletedUuid: 'u1', turnParentUuids: [] },
        goalRecords: [],
        goalRecoverySourceUuid: 'hidden-goal',
        initialTurn: 0,
        backgroundNotificationTaskIds: [],
      },
      replay: { records: [], gaps: [], hasMore: false },
    });
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.session.loadReplayHideInherited': true },
      }),
    ).rejects.toThrow('goal projection failed');

    expect(lastSessionMock).toBeUndefined();
    expect(innerConfig.hydrateSessionRestoreFileHistory).not.toHaveBeenCalled();
    expect(innerConfig.finalizeSessionRestore).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('builds bulk Goal corrections before constructing or hydrating a Session', async () => {
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [{ uuid: 'u1', role: 'user', parts: [{ text: 'visible' }] }],
      },
      recoveredGoalUpdates: [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
        },
      ],
    });
    const { agent, agentPromise } = await spawnAgent();

    await agent.loadSession({
      cwd: '/tmp',
      sessionId: 'persisted-1',
      mcpServers: [],
      _meta: { 'qwen.session.loadReplayMode': 'bulk' },
    });

    expect(mockRenderPreparedGoalUpdate).toHaveBeenCalledOnce();
    expect(
      mockRenderPreparedGoalUpdate.mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(Session).mock.invocationCallOrder[0]!);
    expect(vi.mocked(Session).mock.invocationCallOrder[0]).toBeLessThan(
      innerConfig.hydrateSessionRestoreFileHistory.mock.invocationCallOrder[0]!,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });
});
