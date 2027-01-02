/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockHistoryReplay,
  mockRunExitCleanup,
  mockHistoryReplayPage,
  mockDebugLogger,
  mockHistoryPendingToolCalls,
} from './__tests__/acp-agent-mocks.js';
import {
  makeCoreSettings,
  bootCoreSettingsAgent,
  mockSessionServiceLoad,
  VALID_SESSION_ID,
  mockConfig,
  makeInnerConfig,
  setupSessionMocks,
  bootAcpAgent,
  lastSessionMock,
  setMockConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import {
  SessionService,
  SessionTranscriptReader,
  ChatRecordingService,
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  SessionTranscriptPageTooLargeError,
  SessionWriterUnavailableError,
  encodeSessionTranscriptCursor,
  sessionIdContext,
  type Config,
  type SessionWriterLease,
} from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { runWithAcpRuntimeOutputDir } from './runtimeOutputDirContext.js';
import { loadCliConfig } from '../config/config.js';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('qwen/session/loadUpdates rejects an invalid sessionId', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/session/loadUpdates', { sessionId: 'nope' }),
    ).rejects.toThrowError(/Invalid or missing sessionId/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates returns empty updates when no conversation exists', async () => {
    const settings = makeCoreSettings();
    mockSessionServiceLoad(null);
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/session/loadUpdates', {
        sessionId: VALID_SESSION_ID,
      }),
    ).resolves.toEqual({ updates: [] });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates replays history and lifts _meta.timestamp to the top level', async () => {
    const settings = makeCoreSettings();
    mockSessionServiceLoad({
      conversation: {
        messages: [{ role: 'user' }],
        startTime: 'start',
        lastUpdated: 'end',
      },
    });
    mockHistoryReplay.mockImplementation(
      async (context: { sendUpdate: (u: unknown) => Promise<void> }) => {
        await context.sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          _meta: { timestamp: 4242 },
        });
      },
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = (await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
    })) as { updates: Array<{ timestamp?: number }>; startTime?: string };
    expect(result.startTime).toBe('start');
    expect(result.updates).toHaveLength(1);
    expect(result.updates[0]!.timestamp).toBe(4242);
    expect(result).not.toHaveProperty('partial');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates threads detected historyGaps to the replayer', async () => {
    const settings = makeCoreSettings();
    const gaps = [{ childUuid: 'c', missingParentUuid: 'gone' }];
    mockSessionServiceLoad({
      conversation: {
        messages: [{ role: 'user' }],
        startTime: 'start',
        lastUpdated: 'end',
      },
      historyGaps: gaps,
    });
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
    });
    // 3rd arg to the replayer is the historyGaps threaded through
    // collectHistoryReplayUpdates — without it this ACP surface renders a
    // broken chain as contiguous, with no gap divider.
    expect(mockHistoryReplay).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      gaps,
      // Non-live loadUpdates replays have no live stream to deliver a
      // trailing result, so dangling calls must still finalize.
      expect.objectContaining({ finalizeDangling: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates surfaces partial + replayError when replay throws', async () => {
    const settings = makeCoreSettings();
    mockSessionServiceLoad({
      conversation: {
        messages: [{ role: 'user' }],
        startTime: 'start',
        lastUpdated: 'end',
      },
    });
    mockHistoryReplay.mockRejectedValue(new Error('replay boom'));
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = (await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
    })) as { partial?: boolean; replayError?: string };
    expect(result.partial).toBe(true);
    expect(result.replayError).toContain('replay boom');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates finalizes a dangling ask_user_question even with the restore flag on', async () => {
    const settings = makeCoreSettings();
    setMockConfig({
      ...mockConfig,
      getRestoreAskUserQuestion: vi.fn().mockReturnValue(true),
    } as unknown as Config);
    mockSessionServiceLoad({
      conversation: {
        messages: [
          {
            type: 'assistant',
            message: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call-auq',
                    name: 'ask_user_question',
                    args: {
                      questions: [
                        {
                          question: 'Which approach?',
                          header: 'Approach',
                          options: [
                            { label: 'Polling', description: 'Poll the API' },
                            { label: 'Webhook', description: 'Use a webhook' },
                          ],
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        ],
        startTime: 'start',
        lastUpdated: 'end',
      },
    });
    mockHistoryReplay.mockReset();
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
    });

    // The read-only dump never re-hangs the question, so the replayer must
    // receive no skipFinalizeCallIds even though the restore flag is on and
    // the transcript tail is a restorable ask_user_question.
    expect(mockHistoryReplay).toHaveBeenCalled();
    const replayOptions = mockHistoryReplay.mock.calls[0]?.[3] as
      | Record<string, unknown>
      | undefined;
    expect(replayOptions?.['skipFinalizeCallIds']).toBeUndefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/status/session/transcript returns id-less replay events from transcript reader pages', async () => {
    const settings = makeCoreSettings();
    mockRunExitCleanup.mockResolvedValue(undefined);
    const gaps = [{ childUuid: 'u1', missingParentUuid: 'missing-a1' }];
    const transcriptConfig = {
      ...makeInnerConfig(),
      enableFileCheckpointing: vi.fn(),
    };
    let transcriptConfigContext: string | undefined;
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      transcriptConfigContext = sessionIdContext.getStore();
      return transcriptConfig as unknown as Config;
    });
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [{ uuid: 'u1' }],
      hasMore: true,
      nextCursorState: {
        v: 1,
        sessionId: VALID_SESSION_ID,
        fileIdentity: { dev: 1, ino: 2 },
        snapshotSize: 123,
        position: 1,
        leafUuid: 'u2',
        startTime: 'start',
        lastUpdated: 'end',
      },
      gaps,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockImplementation(
      async (context: { sendUpdate: (u: unknown) => Promise<void> }) => {
        await context.sendUpdate({
          sessionUpdate: 'user_message_chunk',
          _meta: { timestamp: 4242 },
        });
        return {
          pendingToolCalls: [
            { callId: 'c1', toolName: 'Read', recordId: 'u1' },
          ],
        };
      },
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    const loadCliConfigCallsBefore = vi.mocked(loadCliConfig).mock.calls.length;

    const result = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        cursor: 'cursor-1',
        limit: 2,
      },
    )) as {
      events: Array<{
        id?: number;
        type: string;
        data: { timestamp?: number };
      }>;
      nextCursor?: string;
      hasMore: boolean;
    };
    const second = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        cursor: 'cursor-2',
        limit: 2,
      },
    )) as { hasMore: boolean };

    expect(readPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      cursor: 'cursor-1',
      limit: 2,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(readPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      cursor: 'cursor-2',
      limit: 2,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(result.events).toEqual([
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'user_message_chunk',
          _meta: { timestamp: 4242 },
          timestamp: 4242,
        },
      },
    ]);
    expect(result.events[0]).not.toHaveProperty('id');
    expect(result.hasMore).toBe(true);
    expect(second.hasMore).toBe(true);
    expect(result.nextCursor).toBeDefined();
    expect(mockHistoryReplayPage).toHaveBeenCalledWith(
      expect.anything(),
      [{ uuid: 'u1' }],
      expect.objectContaining({ gaps }),
    );
    expect(vi.mocked(loadCliConfig).mock.calls.length).toBe(
      loadCliConfigCallsBefore + 1,
    );
    const transcriptConfigArgv = vi
      .mocked(loadCliConfig)
      .mock.calls.at(-1)?.[1] as CliArgs | undefined;
    expect(transcriptConfigArgv?.sessionId).toBeUndefined();
    expect(transcriptConfigArgv?.resume).toBeUndefined();
    expect(transcriptConfigContext).toBe(VALID_SESSION_ID);
    expect(transcriptConfig.enableFileCheckpointing).not.toHaveBeenCalled();
    expect(transcriptConfig.initialize).toHaveBeenCalledWith({
      sendSdkMcpMessage: expect.any(Function),
      skipMcpDiscovery: true,
      skipHooks: true,
      skipSkillManager: true,
      skipFileCheckpointing: true,
      lenientToolWarmup: true,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resolves qwen/status/session/transcript settings per request, not from the this.settings cache', async () => {
    const settings = makeCoreSettings();
    mockRunExitCleanup.mockResolvedValue(undefined);
    const transcriptConfig = {
      ...makeInnerConfig(),
      enableFileCheckpointing: vi.fn(),
    };
    vi.mocked(loadCliConfig).mockResolvedValue(
      transcriptConfig as unknown as Config,
    );
    const readPage = vi.fn().mockResolvedValue({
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
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // Multi-workspace daemon shape: `this.settings` holds the boot
    // workspace's settings; the transcript request names another cwd whose
    // own settings must pin the read (and seed the replay config).
    // A different outputLanguage makes the request's settings distinguishable
    // from the boot settings by content, not just by identity.
    const perRequestSettings = makeCoreSettings('French');
    vi.mocked(loadSettings).mockClear();
    vi.mocked(loadSettings).mockReturnValue(perRequestSettings);
    vi.mocked(runWithAcpRuntimeOutputDir).mockClear();

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      cwd: '/work/workspace-a',
      sessionId: VALID_SESSION_ID,
    });

    expect(loadSettings).toHaveBeenCalledWith('/work/workspace-a', {
      skipLoadEnvironment: true,
    });
    // The outer pin is the handler's; the replay-config build inside it may
    // pin again with the same settings. Every pin must carry the request's.
    const pins = vi.mocked(runWithAcpRuntimeOutputDir).mock.calls;
    expect(pins.length).toBeGreaterThanOrEqual(1);
    expect(pins[0]![0]).toBe(perRequestSettings);
    expect(pins[0]![1]).toBe('/work/workspace-a');
    expect(pins.every(([s]) => s === perRequestSettings)).toBe(true);
    // The replay config built inside the pinned scope was seeded from the
    // request's settings (the operation receives them), not this.settings.
    expect(vi.mocked(loadCliConfig).mock.calls.at(-1)?.[0]).toMatchObject({
      general: { outputLanguage: 'French' },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reads the live transcript page through the owner write barrier', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const result = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 100,
      },
    );

    expect(recording?.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(recording?.flush).not.toHaveBeenCalled();
    expect(readPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      direction: 'backward',
      limit: 100,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(result['hasMore']).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reads the latest transcript page directly when chat recording is disabled', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(undefined);
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const result = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      },
    );

    expect(readPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      direction: 'backward',
      limit: 1,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(result['hasMore']).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('waits for the write barrier before the live transcript read, then reads outside it', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    let releaseBarrier!: () => void;
    let markBarrierEntered!: () => void;
    const barrierEntered = new Promise<void>((resolve) => {
      markBarrierEntered = resolve;
    });
    const barrierGate = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    recording.runWithWriteBarrier.mockImplementation(
      async <T>(operation: () => Promise<T>): Promise<T> => {
        markBarrierEntered();
        await barrierGate;
        return operation();
      },
    );

    let readStarted = false;
    const readPage = vi.fn().mockImplementation(async () => {
      readStarted = true;
      return {
        sessionId: VALID_SESSION_ID,
        records: [],
        hasMore: false,
        startTime: 'start',
        lastUpdated: 'end',
      };
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const transcriptPromise = agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      },
    );
    await barrierEntered;
    expect(readStarted).toBe(false);

    releaseBarrier();
    await transcriptPromise;
    expect(readPage).toHaveBeenCalledOnce();
    const barrierResult =
      await recording.runWithWriteBarrier.mock.results[0]!.value;
    // The barrier only drains queued writes. The page itself is read after
    // that operation settles, so the barrier result is not the page.
    expect(barrierResult).toBeUndefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('lets a concurrent flush settle while a backward transcript page is still reading', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    let tail = Promise.resolve();
    recording.runWithWriteBarrier.mockImplementation(
      async <T>(operation: () => Promise<T>): Promise<T> => {
        const run = tail.then(() => operation());
        tail = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
    );
    recording.flush.mockImplementation(async () => {
      await tail;
    });
    let releaseRead!: () => void;
    let markReadEntered!: () => void;
    const readEntered = new Promise<void>((resolve) => {
      markReadEntered = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readPage = vi.fn().mockImplementation(async () => {
      markReadEntered();
      await readGate;
      return {
        sessionId: VALID_SESSION_ID,
        records: [],
        hasMore: false,
        startTime: 'start',
        lastUpdated: 'end',
      };
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const transcriptPromise = agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      },
    );
    await readEntered;
    await expect(recording.flush()).resolves.toBeUndefined();

    releaseRead();
    await transcriptPromise;

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not barrier cursor or record-anchor transcript pages', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    recording.runWithWriteBarrier.mockRejectedValue(
      new Error('recorder not accepting writes'),
    );
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        cursor: 'cursor-1',
        limit: 50,
      }),
    ).resolves.toMatchObject({ hasMore: false });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        beforeRecordId: 'record-1',
        limit: 50,
      }),
    ).resolves.toMatchObject({ hasMore: false });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        atRecordId: 'u1',
        snapshot: 'snapshot-1',
      }),
    ).resolves.toMatchObject({ hasMore: false });

    expect(recording.runWithWriteBarrier).not.toHaveBeenCalled();
    expect(recording.flush).not.toHaveBeenCalled();
    expect(readPage).toHaveBeenNthCalledWith(1, VALID_SESSION_ID, {
      cursor: 'cursor-1',
      limit: 50,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(readPage).toHaveBeenNthCalledWith(2, VALID_SESSION_ID, {
      beforeRecordId: 'record-1',
      limit: 50,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(readPage).toHaveBeenNthCalledWith(3, VALID_SESSION_ID, {
      atRecordId: 'u1',
      snapshot: 'snapshot-1',
      maxBytes: 4 * 1024 * 1024,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('falls back to a drained latest transcript page when the recorder is only lifecycle-unavailable', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    Object.assign(recording, {
      acceptingWrites: false,
      state: 'closing',
    });
    recording.runWithWriteBarrier.mockRejectedValue(
      new SessionWriterUnavailableError(),
    );
    let queuedVisible = false;
    let readStarted = false;
    let releaseFlush!: () => void;
    let markFlushEntered!: () => void;
    const flushEntered = new Promise<void>((resolve) => {
      markFlushEntered = resolve;
    });
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    recording.flush.mockImplementation(async () => {
      markFlushEntered();
      await flushGate;
      queuedVisible = true;
    });
    const readPage = vi.fn().mockImplementation(async () => {
      readStarted = true;
      return {
        sessionId: VALID_SESSION_ID,
        records: queuedVisible ? [{ uuid: 'queued-tool-result' }] : [],
        hasMore: false,
        startTime: 'start',
        lastUpdated: 'end',
      };
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const transcriptPromise = agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      },
    );
    await flushEntered;
    expect(readStarted).toBe(false);

    releaseFlush();
    await expect(transcriptPromise).resolves.toMatchObject({ hasMore: false });

    expect(recording.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(recording.flush).toHaveBeenCalledOnce();
    expect(readPage).toHaveBeenCalledOnce();
    expect(readPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      direction: 'backward',
      limit: 1,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(await readPage.mock.results[0]!.value).toEqual(
      expect.objectContaining({
        records: [{ uuid: 'queued-tool-result' }],
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('refuses a latest transcript page when flush latches a writeFailure during lifecycle drain', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    const writeFailure = new SessionWriterUnavailableError();
    Object.assign(recording, {
      acceptingWrites: false,
      state: 'closing',
    });
    recording.runWithWriteBarrier.mockRejectedValue(
      new SessionWriterUnavailableError(),
    );
    recording.flush.mockImplementation(async () => {
      Object.assign(recording, { writeFailure });
      throw writeFailure;
    });
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [{ uuid: 'truncated-missing-tool-result' }],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      }),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });

    expect(recording.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(recording.flush).toHaveBeenCalledOnce();
    expect(readPage).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not retry a latest transcript page when the disk read itself fails', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    Object.assign(recording, {
      acceptingWrites: false,
      state: 'closing',
    });
    recording.runWithWriteBarrier.mockImplementation(
      async <T>(operation: () => Promise<T>): Promise<T> => operation(),
    );
    const readPage = vi
      .fn()
      .mockRejectedValue(new Error('EMFILE: too many open files'));
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      }),
    ).rejects.toThrow('EMFILE: too many open files');

    expect(recording.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(recording.flush).not.toHaveBeenCalled();
    expect(readPage).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('propagates a latest transcript page refusal when the recorder has a writeFailure', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    const writeFailure = new SessionWriterUnavailableError();
    Object.assign(recording, {
      writeFailure,
      acceptingWrites: false,
      state: 'integrity_failed',
    });
    recording.runWithWriteBarrier.mockRejectedValue(writeFailure);
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      }),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });

    expect(recording.runWithWriteBarrier).toHaveBeenCalledOnce();
    expect(recording.flush).not.toHaveBeenCalled();
    expect(readPage).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('falls back after a real recorder beginClose and refuses a latched writeFailure', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recorderConfig = {
      getSessionId: () => VALID_SESSION_ID,
      getProjectRoot: () => '/tmp',
      getCliVersion: () => '1.0.0',
      getResumedSessionData: () => undefined,
      storage: { getProjectDir: () => '/tmp' },
    } as unknown as Config;
    const recorder = new ChatRecordingService(recorderConfig, undefined, false);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recorder);
    const flushDuringClose = vi.spyOn(recorder, 'flush');
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    recorder.beginClose();
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      }),
    ).resolves.toMatchObject({ hasMore: false });
    expect(readPage).toHaveBeenCalledOnce();
    expect(flushDuringClose).toHaveBeenCalledOnce();

    const { SessionWriterUnavailableError: RealWriterUnavailable } =
      await vi.importActual<typeof import('@qwen-code/qwen-code-core')>(
        '@qwen-code/qwen-code-core',
      );
    // Current runWithWriteBarrier latches a barrier failure only when the
    // recorder is bound or writerLeaseRequired. An unbound, non-lease
    // recorder rethrows without writeFailure and would take the lifecycle
    // fallback instead of refusing the latest page.
    const failedRecorder = new ChatRecordingService(
      recorderConfig,
      undefined,
      true,
    );
    failedRecorder.activate({
      sessionId: VALID_SESSION_ID,
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionWriterLease);
    await expect(
      failedRecorder.runWithWriteBarrier(async () => {
        throw new RealWriterUnavailable();
      }),
    ).rejects.toBeInstanceOf(RealWriterUnavailable);
    await expect(
      failedRecorder.runWithWriteBarrier(async () => 'must not run'),
    ).rejects.toBeInstanceOf(RealWriterUnavailable);
    innerConfig.getChatRecordingService = vi
      .fn()
      .mockReturnValue(failedRecorder);
    readPage.mockClear();
    const flushAfterLatch = vi.spyOn(failedRecorder, 'flush');

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        direction: 'backward',
        limit: 1,
      }),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });
    expect(readPage).not.toHaveBeenCalled();
    expect(flushAfterLatch).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('flushes latest but not frozen turn-index pages', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    const recording = innerConfig.getChatRecordingService();
    const readTurnIndexPage = vi.fn().mockResolvedValue({
      v: 1,
      sessionId: VALID_SESSION_ID,
      snapshot: 'snapshot-1',
      totalTurns: 1,
      start: 0,
      turns: [
        {
          ordinal: 0,
          turnId: 'u1',
          kind: 'prompt',
          label: 'hello',
        },
      ],
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readTurnIndexPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const result = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
      { sessionId: VALID_SESSION_ID, limit: 2 },
    );

    expect(recording?.flush).toHaveBeenCalledOnce();
    expect(readTurnIndexPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      limit: 2,
    });
    expect(result).toMatchObject({
      snapshot: 'snapshot-1',
      totalTurns: 1,
    });

    const frozenResult = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
      {
        sessionId: VALID_SESSION_ID,
        snapshot: 'snapshot-1',
        start: 0,
        limit: 2,
      },
    );

    expect(recording?.flush).toHaveBeenCalledOnce();
    expect(readTurnIndexPage).toHaveBeenNthCalledWith(2, VALID_SESSION_ID, {
      snapshot: 'snapshot-1',
      start: 0,
      limit: 2,
    });
    expect(frozenResult).toMatchObject({ snapshot: 'snapshot-1' });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    {
      name: 'invalid cursors',
      error: new InvalidSessionTranscriptCursorError(),
      snapshot: undefined,
      expected: {
        code: -32602,
        data: { errorKind: 'invalid_transcript_cursor' },
      },
    },
    {
      name: 'unavailable snapshots',
      error: new SessionTranscriptSnapshotUnavailableError(VALID_SESSION_ID),
      snapshot: undefined,
      expected: {
        code: -32010,
        data: {
          errorKind: 'transcript_snapshot_unavailable',
          sessionId: VALID_SESSION_ID,
        },
      },
    },
    {
      name: 'oversized snapshots',
      error: new SessionTranscriptTooLargeError(VALID_SESSION_ID, 300, 200),
      snapshot: undefined,
      expected: {
        code: -32011,
        data: {
          errorKind: 'transcript_too_large',
          sessionId: VALID_SESSION_ID,
          snapshotSize: 300,
          maxBytes: 200,
        },
      },
    },
    {
      name: 'missing frozen snapshots',
      error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
      snapshot: 'snapshot-1',
      expected: {
        code: -32010,
        data: {
          errorKind: 'transcript_snapshot_unavailable',
          sessionId: VALID_SESSION_ID,
        },
      },
    },
    {
      name: 'missing first-page transcripts',
      error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
      snapshot: undefined,
      expected: {
        code: -32002,
        data: { uri: `session:${VALID_SESSION_ID}` },
      },
    },
  ])(
    'qwen/status/session/turn_index maps $name',
    async ({ error, snapshot, expected }) => {
      const settings = makeCoreSettings();
      vi.mocked(SessionTranscriptReader).mockImplementation(
        () =>
          ({
            readTurnIndexPage: vi.fn().mockRejectedValue(error),
          }) as unknown as InstanceType<typeof SessionTranscriptReader>,
      );
      const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTurnIndex, {
          sessionId: VALID_SESSION_ID,
          ...(snapshot ? { snapshot } : {}),
        }),
      ).rejects.toMatchObject(expected);

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('rejects a turn-index start without its snapshot', async () => {
    const { agent, agentPromise } =
      await bootCoreSettingsAgent(makeCoreSettings());

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTurnIndex, {
        sessionId: VALID_SESSION_ID,
        start: 0,
      }),
    ).rejects.toThrow('Invalid transcript turn index start');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('passes snapshot-bound transcript anchors and response metadata through', async () => {
    const settings = makeCoreSettings();
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      targetRecordId: 'u1',
      hasOlder: true,
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
        atRecordId: 'u1',
        snapshot: 'snapshot-1',
      },
    );

    expect(readPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      atRecordId: 'u1',
      snapshot: 'snapshot-1',
      maxBytes: 4 * 1024 * 1024,
    });
    expect(result).toMatchObject({ targetRecordId: 'u1', hasOlder: true });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not finalize dangling transcript calls when a turn settles during the read', async () => {
    await setupSessionMocks(VALID_SESSION_ID);
    const page = {
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    };
    const readPage = vi.fn().mockResolvedValue(page);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.hasActiveTurn.mockReturnValue(true);
    readPage.mockImplementationOnce(async () => {
      lastSessionMock!.hasActiveTurn.mockReturnValue(false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return page;
    });

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: false }),
    );

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps a dangling transcript call pending when a turn starts during the read', async () => {
    await setupSessionMocks(VALID_SESSION_ID);
    const page = {
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    };
    const readPage = vi.fn().mockResolvedValue(page);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.hasActiveTurn.mockReturnValue(false);
    readPage.mockImplementationOnce(async () => {
      lastSessionMock!.hasActiveTurn.mockReturnValue(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return page;
    });

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: false }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('finalizes dangling transcript calls when the session is closing with no active turn', async () => {
    await setupSessionMocks(VALID_SESSION_ID);
    const page = {
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    };
    const readPage = vi.fn().mockResolvedValue(page);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.isTurnIdle.mockReturnValue(false);
    lastSessionMock!.hasActiveTurn.mockReturnValue(false);

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not finalize dangling transcript calls while a prompt is waiting at admission', async () => {
    await setupSessionMocks(VALID_SESSION_ID);
    const page = {
      sessionId: VALID_SESSION_ID,
      records: [],
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    };
    const readPage = vi.fn().mockResolvedValue(page);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // Admission window: registered in activePromptCalls, Session turn idle.
    lastSessionMock!.hasActiveTurn.mockReturnValue(false);

    let finishPrompt: ((value: unknown) => void) | undefined;
    lastSessionMock!.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishPrompt = resolve;
        }),
    );

    const gatedPrompt = agent.prompt({
      sessionId: VALID_SESSION_ID,
      prompt: [],
    });
    await vi.waitFor(() => expect(lastSessionMock!.prompt).toHaveBeenCalled());

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
      direction: 'backward',
      limit: 1,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: false }),
    );

    finishPrompt?.({ stopReason: 'end_turn' });
    await gatedPrompt;

    lastSessionMock!.prompt.mockClear();
    lastSessionMock!.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishPrompt = resolve;
        }),
    );
    const settlingPrompt = agent.prompt({
      sessionId: VALID_SESSION_ID,
      prompt: [],
    });
    await vi.waitFor(() => expect(lastSessionMock!.prompt).toHaveBeenCalled());
    readPage.mockImplementationOnce(async () => {
      finishPrompt?.({ stopReason: 'end_turn' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      return page;
    });

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
      direction: 'backward',
      limit: 1,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: false }),
    );

    await settlingPrompt;

    lastSessionMock!.prompt.mockClear();
    lastSessionMock!.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishPrompt = resolve;
        }),
    );
    let startedDuringRead: Promise<unknown> | undefined;
    readPage.mockImplementationOnce(async () => {
      startedDuringRead = agent.prompt({
        sessionId: VALID_SESSION_ID,
        prompt: [],
      });
      await vi.waitFor(() =>
        expect(lastSessionMock!.prompt).toHaveBeenCalled(),
      );
      return page;
    });

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
      direction: 'backward',
      limit: 1,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: false }),
    );

    finishPrompt?.({ stopReason: 'end_turn' });
    await startedDuringRead;

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
      direction: 'backward',
      limit: 1,
    });
    expect(mockHistoryReplayPage).toHaveBeenLastCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({ finalizeDangling: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('live session load finalizes dangling calls because the restore gate drains active turns', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    innerConfig.getSessionRuntimeBaseDir = vi
      .fn()
      .mockReturnValue('/tmp/qwen-runtime-test');
    vi.mocked(SessionService).mockImplementation(
      () =>
        ({
          readLiveRestoreProjection: vi.fn().mockResolvedValue({
            replay: {
              records: [{ role: 'user' }],
              gaps: [],
            },
          }),
        }) as unknown as InstanceType<typeof SessionService>,
    );
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAcpAgent();
    const loadSession = (params: Record<string, unknown>) =>
      (
        agent as unknown as {
          loadSession: (p: Record<string, unknown>) => Promise<unknown>;
        }
      ).loadSession(params);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // The restore gate drains active turns and blocks new ones before the
    // replay runs, so the live path must finalize regardless of turn state;
    // sampling isTurnIdle() under the gate is structurally false and would
    // keep genuinely abandoned calls pending forever.
    lastSessionMock!.isTurnIdle.mockReturnValue(false);

    await loadSession({
      cwd: '/tmp',
      sessionId: VALID_SESSION_ID,
      mcpServers: [],
    });
    expect(mockHistoryReplay).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ finalizeDangling: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates keeps dangling transcript calls in flight while a prompt is active', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    innerConfig.getSessionRuntimeBaseDir = vi
      .fn()
      .mockReturnValue('/tmp/qwen-runtime-test');
    mockSessionServiceLoad({
      conversation: {
        messages: [{ role: 'user' }],
        startTime: 'start',
        lastUpdated: 'end',
      },
    });
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.isTurnIdle.mockReturnValue(false);
    lastSessionMock!.hasActiveTurn.mockReturnValue(true);
    let finishPrompt: ((value: unknown) => void) | undefined;
    lastSessionMock!.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishPrompt = resolve;
        }),
    );

    const prompt = agent.prompt({ sessionId: VALID_SESSION_ID, prompt: [] });
    await vi.waitFor(() => expect(lastSessionMock!.prompt).toHaveBeenCalled());

    await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
      cwd: '/tmp',
    });
    expect(mockHistoryReplay).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
      expect.objectContaining({ finalizeDangling: false }),
    );
    // The diagnostic must be a single interpolated string: debugLogger does
    // no printf substitution, so %s placeholders would ship unexpanded.
    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        '[ACP] restore replay finalizeDangling=false (idleBeforeRead=false, idleAtReplay=false)',
      ),
    );

    finishPrompt?.({ stopReason: 'end_turn' });
    await prompt;
    lastSessionMock!.isTurnIdle.mockReturnValue(true);
    lastSessionMock!.hasActiveTurn.mockReturnValue(false);

    await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
      cwd: '/tmp',
    });
    expect(mockHistoryReplay).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
      expect.objectContaining({ finalizeDangling: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates keeps a dangling call pending when a turn settles during the read', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    innerConfig.getSessionRuntimeBaseDir = vi
      .fn()
      .mockReturnValue('/tmp/qwen-runtime-test');
    // Anchor the settle flip to the read boundary: the session is active
    // before the read and the mocked sessionService.loadSession flips it to
    // idle inside the read window (mirrors the sessionTranscript test that
    // toggles state inside readPage.mockImplementationOnce). Keying the
    // isTurnIdle mock by call order instead would let a mutation that moves
    // the before-read sample across the read survive.
    mockSessionServiceLoad(
      {
        conversation: {
          messages: [{ role: 'user' }],
          startTime: 'start',
          lastUpdated: 'end',
        },
      },
      () => lastSessionMock!.hasActiveTurn.mockReturnValue(false),
    );
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // Active before the read, idle by replay time: the before-read sample
    // alone must keep the trailing call pending.
    lastSessionMock!.hasActiveTurn.mockReturnValue(true);

    await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
      cwd: '/tmp',
    });
    expect(mockHistoryReplay).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
      expect.objectContaining({ finalizeDangling: false }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates keeps a dangling call pending when a turn starts during the read', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    innerConfig.getSessionRuntimeBaseDir = vi
      .fn()
      .mockReturnValue('/tmp/qwen-runtime-test');
    // Anchor the start flip to the read boundary: the session is idle
    // before the read and the mocked sessionService.loadSession flips it to
    // active inside the read window. Keying the isTurnIdle mock by call
    // order instead would let a mutation that moves the replay-time sample
    // across the read survive.
    mockSessionServiceLoad(
      {
        conversation: {
          messages: [{ role: 'user' }],
          startTime: 'start',
          lastUpdated: 'end',
        },
      },
      () => lastSessionMock!.hasActiveTurn.mockReturnValue(true),
    );
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // Idle before the read, active by replay time: the replay-time sample
    // alone must keep the trailing call pending.
    lastSessionMock!.hasActiveTurn.mockReturnValue(false);

    await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
      cwd: '/tmp',
    });
    expect(mockHistoryReplay).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
      expect.objectContaining({ finalizeDangling: false }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/session/loadUpdates finalizes a dangling call while the session is closing with no active turn', async () => {
    const innerConfig = await setupSessionMocks(VALID_SESSION_ID);
    innerConfig.getSessionRuntimeBaseDir = vi
      .fn()
      .mockReturnValue('/tmp/qwen-runtime-test');
    mockSessionServiceLoad({
      conversation: {
        messages: [{ role: 'user' }],
        startTime: 'start',
        lastUpdated: 'end',
      },
    });
    mockHistoryReplay.mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // isTurnIdle() is false for the whole close gate, even with no active turn.
    lastSessionMock!.isTurnIdle.mockReturnValue(false);
    lastSessionMock!.hasActiveTurn.mockReturnValue(false);

    await agent.extMethod('qwen/session/loadUpdates', {
      sessionId: VALID_SESSION_ID,
      cwd: '/tmp',
    });
    expect(mockHistoryReplay).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
      expect.objectContaining({ finalizeDangling: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('disposes a pending transcript config superseded by newer settings', async () => {
    const oldSettings = makeCoreSettings('English');
    const newSettings = makeCoreSettings('Japanese');
    mockRunExitCleanup.mockResolvedValue(undefined);
    const oldToolRegistry = { stop: vi.fn().mockResolvedValue(undefined) };
    let releaseOldInitialize!: () => void;
    const oldInitialize = new Promise<void>((resolve) => {
      releaseOldInitialize = resolve;
    });
    const oldConfig = {
      ...makeInnerConfig(),
      initialize: vi.fn(() => oldInitialize),
      getToolRegistry: vi.fn(() => oldToolRegistry),
    } as unknown as Config;
    const newToolRegistry = { stop: vi.fn().mockResolvedValue(undefined) };
    const newConfig = {
      ...makeInnerConfig(),
      getToolRegistry: vi.fn(() => newToolRegistry),
    } as unknown as Config;
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(oldConfig)
      .mockResolvedValueOnce(newConfig);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage: vi.fn().mockResolvedValue({
            sessionId: VALID_SESSION_ID,
            records: [],
            hasMore: false,
            startTime: 'start',
            lastUpdated: 'end',
          }),
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootCoreSettingsAgent(oldSettings);

    const first = agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledTimes(1));

    vi.mocked(loadSettings).mockReturnValue(newSettings);
    const second = agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledTimes(2));

    releaseOldInitialize();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    await vi.waitFor(() => expect(oldToolRegistry.stop).toHaveBeenCalledOnce());

    mockConnectionState.resolve();
    await agentPromise;
    expect(newToolRegistry.stop).toHaveBeenCalledOnce();
    expect(
      (agent as unknown as { initializingHookConfigs: Set<Config> })
        .initializingHookConfigs.size,
    ).toBe(0);
  });

  it('coalesces concurrent transcript config creation for the same settings', async () => {
    const settings = makeCoreSettings();
    mockRunExitCleanup.mockResolvedValue(undefined);
    let releaseInitialize!: () => void;
    const initializeGate = new Promise<void>((resolve) => {
      releaseInitialize = resolve;
    });
    const toolRegistry = { stop: vi.fn().mockResolvedValue(undefined) };
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...makeInnerConfig(),
      initialize: vi.fn(() => initializeGate),
      getToolRegistry: vi.fn(() => toolRegistry),
    } as unknown as Config);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage: vi.fn().mockResolvedValue({
            sessionId: VALID_SESSION_ID,
            records: [],
            hasMore: false,
            startTime: 'start',
            lastUpdated: 'end',
          }),
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const first = agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    const second = agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledOnce());

    releaseInitialize();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(loadCliConfig).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
    expect(toolRegistry.stop).toHaveBeenCalledOnce();
  });

  it('disposes a pending transcript config that finishes after agent shutdown', async () => {
    const settings = makeCoreSettings();
    mockRunExitCleanup.mockResolvedValue(undefined);
    let releaseInitialize!: () => void;
    const initializeGate = new Promise<void>((resolve) => {
      releaseInitialize = resolve;
    });
    const toolRegistry = { stop: vi.fn().mockResolvedValue(undefined) };
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...makeInnerConfig(),
      initialize: vi.fn(() => initializeGate),
      getToolRegistry: vi.fn(() => toolRegistry),
    } as unknown as Config);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage: vi.fn().mockResolvedValue({
            sessionId: VALID_SESSION_ID,
            records: [],
            hasMore: false,
            startTime: 'start',
            lastUpdated: 'end',
          }),
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const request = agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      { sessionId: VALID_SESSION_ID },
    );
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledOnce());

    mockConnectionState.resolve();
    await agentPromise;
    releaseInitialize();

    await expect(request).rejects.toThrow(
      'Transcript replay config was invalidated while loading',
    );
    await vi.waitFor(() => expect(toolRegistry.stop).toHaveBeenCalledOnce());
  });

  it('qwen/status/session/transcript rejects malformed cursor and limit params before reading', async () => {
    const settings = makeCoreSettings();
    const readPage = vi.fn();
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        cursor: 123,
      }),
    ).rejects.toThrow('Invalid transcript cursor');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        limit: '10',
      }),
    ).rejects.toThrow('Invalid transcript limit');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        limit: 1.5,
      }),
    ).rejects.toThrow('Invalid transcript limit');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        direction: 'forward',
      }),
    ).rejects.toThrow('Invalid transcript direction');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        cursor: 'cursor-1',
        direction: 'backward',
      }),
    ).rejects.toThrow('Transcript cursor and direction are mutually exclusive');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
        beforeRecordId: 'record-1',
        direction: 'backward',
      }),
    ).rejects.toThrow(
      'Transcript record boundary and direction are mutually exclusive',
    );
    expect(readPage).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/status/session/transcript terminates pagination on replay errors', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...makeInnerConfig(),
      enableFileCheckpointing: vi.fn(),
    } as unknown as Config);
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [{ uuid: 'u1' }],
      hasMore: true,
      nextCursorState: {
        v: 1,
        sessionId: VALID_SESSION_ID,
        fileIdentity: { dev: 1, ino: 2 },
        snapshotSize: 123,
        position: 1,
        leafUuid: 'u2',
        startTime: 'start',
        lastUpdated: 'end',
      },
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockRejectedValue(new Error('replay boom'));
    mockHistoryPendingToolCalls.mockReturnValue([
      {
        callId: 'call-started-before-error',
        toolName: 'Read',
        recordId: 'u1',
        timestamp: 'start',
      },
    ]);
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    vi.mocked(encodeSessionTranscriptCursor).mockClear();

    const result = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
      },
    )) as {
      hasMore: boolean;
      nextCursor?: string;
      partial?: boolean;
      replayError?: string;
    };

    expect(result.hasMore).toBe(false);
    // On a replay error the page is partial and must NOT hand back a cursor:
    // continuing would drop the un-replayed records and carry corrupted
    // pendingToolCalls forward into the next page.
    expect(result.nextCursor).toBeUndefined();
    expect(result.partial).toBe(true);
    expect(result.replayError).toBe('Replay conversion failed for this page');
    expect(vi.mocked(encodeSessionTranscriptCursor)).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/status/session/transcript maps oversized snapshots to structured errors', async () => {
    const settings = makeCoreSettings();
    const readPage = vi.fn().mockRejectedValue(
      Object.assign(
        new SessionTranscriptTooLargeError(VALID_SESSION_ID, 300, 200),
        {
          dimension: 'index',
          measuredBytes: 320000,
          retryable: true,
        },
      ),
    );
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
      }),
    ).rejects.toMatchObject({
      code: -32011,
      data: {
        errorKind: 'transcript_too_large',
        sessionId: VALID_SESSION_ID,
        snapshotSize: 300,
        maxBytes: 200,
        dimension: 'index',
        measuredBytes: 320000,
        retryable: true,
      },
    });
    expect(readPage).toHaveBeenCalledWith(VALID_SESSION_ID, {
      maxBytes: 4 * 1024 * 1024,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/status/session/transcript maps oversized pages to structured errors', async () => {
    const settings = makeCoreSettings();
    const readPage = vi
      .fn()
      .mockRejectedValue(
        new SessionTranscriptPageTooLargeError(VALID_SESSION_ID, 300, 200),
      );
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: VALID_SESSION_ID,
      }),
    ).rejects.toMatchObject({
      code: -32012,
      data: {
        errorKind: 'transcript_page_too_large',
        sessionId: VALID_SESSION_ID,
        pageBytes: 300,
        maxBytes: 200,
      },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    {
      name: 'invalid cursors',
      error: new InvalidSessionTranscriptCursorError(),
      cursor: undefined,
      snapshot: undefined,
      expected: {
        code: -32602,
        data: { errorKind: 'invalid_transcript_cursor' },
      },
    },
    {
      name: 'invalid turn anchors',
      error: new InvalidSessionTranscriptTurnAnchorError(),
      cursor: undefined,
      snapshot: 'snapshot-1',
      expected: {
        code: -32602,
        data: { errorKind: 'invalid_turn_anchor' },
      },
    },
    {
      name: 'unavailable snapshots',
      error: new SessionTranscriptSnapshotUnavailableError(VALID_SESSION_ID),
      cursor: undefined,
      snapshot: undefined,
      expected: {
        code: -32010,
        data: {
          errorKind: 'transcript_snapshot_unavailable',
          sessionId: VALID_SESSION_ID,
        },
      },
    },
    {
      name: 'missing cursor snapshots',
      error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
      cursor: 'cursor-1',
      snapshot: undefined,
      expected: {
        code: -32010,
        data: {
          errorKind: 'transcript_snapshot_unavailable',
          sessionId: VALID_SESSION_ID,
        },
      },
    },
    {
      name: 'missing anchored snapshots',
      error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
      cursor: undefined,
      snapshot: 'snapshot-1',
      expected: {
        code: -32010,
        data: {
          errorKind: 'transcript_snapshot_unavailable',
          sessionId: VALID_SESSION_ID,
        },
      },
    },
    {
      name: 'missing first-page transcripts',
      error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
      cursor: undefined,
      snapshot: undefined,
      expected: {
        code: -32002,
        data: { uri: `session:${VALID_SESSION_ID}` },
      },
    },
  ])(
    'qwen/status/session/transcript maps $name',
    async ({ error, cursor, snapshot, expected }) => {
      const settings = makeCoreSettings();
      vi.mocked(SessionTranscriptReader).mockImplementation(
        () =>
          ({
            readPage: vi.fn().mockRejectedValue(error),
          }) as unknown as InstanceType<typeof SessionTranscriptReader>,
      );
      const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
          sessionId: VALID_SESSION_ID,
          ...(cursor ? { cursor } : {}),
          ...(snapshot ? { atRecordId: 'turn-1', snapshot } : {}),
        }),
      ).rejects.toMatchObject(expected);

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('logs and drops malformed pending tool calls from transcript replay state', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...makeInnerConfig(),
      getToolRegistry: vi.fn(() => undefined),
    } as unknown as Config);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage: vi.fn().mockResolvedValue({
            sessionId: VALID_SESSION_ID,
            records: [],
            replay: {
              pendingToolCalls: [
                { callId: 'valid', toolName: 'Read', recordId: 'u1' },
                { callId: 123, toolName: 'Read', recordId: 'u2' },
              ],
            },
            hasMore: false,
            startTime: 'start',
            lastUpdated: 'end',
          }),
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });

    expect(mockHistoryReplayPage).toHaveBeenCalledWith(
      expect.anything(),
      [],
      expect.objectContaining({
        pendingToolCalls: [
          { callId: 'valid', toolName: 'Read', recordId: 'u1' },
        ],
      }),
    );
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      '[transcript] replay state dropped 1 of 2 malformed pending tool calls',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('resets replay state to defaults when the cursor replay field is not an object', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...makeInnerConfig(),
      getToolRegistry: vi.fn(() => undefined),
    } as unknown as Config);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage: vi.fn().mockResolvedValue({
            sessionId: VALID_SESSION_ID,
            records: [],
            // A cursor from an older or corrupted daemon can carry a non-object
            // replay field; parsing must fall back to empty replay state rather
            // than crash transcript paging.
            replay: 'garbage',
            hasMore: false,
            startTime: 'start',
            lastUpdated: 'end',
          }),
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });

    expect(mockHistoryReplayPage).toHaveBeenCalledWith(
      expect.objectContaining({
        cumulativeUsage: {
          apiTimeMs: 0,
          cachedTokens: 0,
          candidateTokens: 0,
          promptTokens: 0,
        },
      }),
      [],
      expect.objectContaining({ pendingToolCalls: [] }),
    );
    expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('malformed pending tool calls'),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('preserves already-emitted events when a mid-page replay error occurs', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...makeInnerConfig(),
      enableFileCheckpointing: vi.fn(),
    } as unknown as Config);
    const readPage = vi.fn().mockResolvedValue({
      sessionId: VALID_SESSION_ID,
      records: [{ uuid: 'u1' }, { uuid: 'u2' }],
      hasMore: true,
      nextCursorState: {
        v: 1,
        sessionId: VALID_SESSION_ID,
        fileIdentity: { dev: 1, ino: 2 },
        snapshotSize: 123,
        position: 2,
        leafUuid: 'u3',
        startTime: 'start',
        lastUpdated: 'end',
      },
      startTime: 'start',
      lastUpdated: 'end',
    });
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    // First record replays successfully (emitting one update) then the second
    // throws — mirroring a mid-page conversion failure.
    mockHistoryReplayPage.mockImplementation(
      async (context: { sendUpdate: (u: unknown) => Promise<void> }) => {
        await context.sendUpdate({
          sessionUpdate: 'user_message_chunk',
          _meta: { timestamp: 1 },
        });
        throw new Error('replay boom on the second record');
      },
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: VALID_SESSION_ID,
      },
    )) as {
      events: unknown[];
      nextCursor?: string;
      hasMore: boolean;
      partial?: boolean;
      replayError?: string;
    };

    // The events emitted before the failure survive…
    expect(result.events.length).toBeGreaterThanOrEqual(1);
    expect(result.partial).toBe(true);
    expect(result.replayError).toBe('Replay conversion failed for this page');
    // …and the partial page withholds the cursor so the client cannot paginate
    // past the dropped records.
    expect(result.nextCursor).toBeUndefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('propagates cumulativeUsage across pages via the cursor', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...makeInnerConfig(),
      enableFileCheckpointing: vi.fn(),
    } as unknown as Config);
    // Page 1 carries no incoming replay state; the replay bumps cumulativeUsage
    // in place, which the handler must fold into the next cursor.
    const page1 = {
      sessionId: VALID_SESSION_ID,
      records: [{ uuid: 'u1' }],
      hasMore: true,
      nextCursorState: {
        v: 1,
        sessionId: VALID_SESSION_ID,
        fileIdentity: { dev: 1, ino: 2 },
        snapshotSize: 123,
        position: 1,
        leafUuid: 'u2',
        startTime: 'start',
        lastUpdated: 'end',
      },
      startTime: 'start',
      lastUpdated: 'end',
    };
    // Page 2's decoded cursor carries the cumulativeUsage produced by page 1.
    const page2 = {
      sessionId: VALID_SESSION_ID,
      records: [{ uuid: 'u2' }],
      replay: {
        pendingToolCalls: [],
        cumulativeUsage: {
          apiTimeMs: 0,
          cachedTokens: 0,
          candidateTokens: 0,
          promptTokens: 100,
        },
      },
      hasMore: false,
      startTime: 'start',
      lastUpdated: 'end',
    };
    const readPage = vi
      .fn()
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2);
    vi.mocked(SessionTranscriptReader).mockImplementation(
      () =>
        ({
          readPage,
        }) as unknown as InstanceType<typeof SessionTranscriptReader>,
    );
    // Page 1: spend 100 prompt tokens, mutating the shared usage object in
    // place exactly as the real replayer does.
    mockHistoryReplayPage.mockImplementation(
      async (context: { cumulativeUsage: { promptTokens: number } }) => {
        context.cumulativeUsage.promptTokens += 100;
        return {
          pendingToolCalls: [],
          replay: {
            v: 1,
            pendingToolCalls: [],
            cumulativeUsage: { ...context.cumulativeUsage },
          },
        };
      },
    );
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
    });
    // Page 1 folds the bumped usage into the encoded cursor.
    expect(vi.mocked(encodeSessionTranscriptCursor)).toHaveBeenCalledWith(
      expect.objectContaining({
        replay: expect.objectContaining({
          cumulativeUsage: expect.objectContaining({ promptTokens: 100 }),
        }),
      }),
      expect.any(String),
    );

    // Page 2: a non-mutating replay so the received usage is asserted as-is.
    mockHistoryReplayPage.mockReset();
    mockHistoryReplayPage.mockResolvedValue({ pendingToolCalls: [] });

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: VALID_SESSION_ID,
      cursor: 'cursor-page-2',
    });
    // Page 2 decodes that usage and propagates it into the replay context.
    expect(mockHistoryReplayPage).toHaveBeenCalledWith(
      expect.objectContaining({
        cumulativeUsage: expect.objectContaining({ promptTokens: 100 }),
      }),
      [{ uuid: 'u2' }],
      expect.anything(),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });
});
