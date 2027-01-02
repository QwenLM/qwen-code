/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session switch parity tests (useResumeCommand/useBranchCommand): the
 * core-before-UI swap order, the rollback on failure, and the transcript
 * replay seam. SessionService disk access is mocked at the prototype level;
 * no real session files are touched.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const persistUsageMock = vi.hoisted(() => vi.fn());
vi.mock(
  '@qwen-code/qwen-code-core/services/usageHistoryService.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/usageHistoryService.js')
    >()),
    persistSessionUsage: persistUsageMock,
  }),
);

import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { EVENT_API_RESPONSE } from '@qwen-code/qwen-code-core/telemetry/constants.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import type {
  Config,
  ResumedSessionData,
  UiEvent,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { ModSession } from '../../services/mod-session.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';
import {
  handleBranchSession,
  handleResumeSession,
  type SessionSwitchHost,
} from './session-switch.js';

function emptySession(): ResumedSessionData {
  return {
    conversation: {
      sessionId: 'target',
      projectHash: 'hash',
      startTime: new Date().toISOString(),
      lastUpdated: new Date().toISOString(),
      messages: [],
    },
    historyGaps: [],
  } as unknown as ResumedSessionData;
}

function liveApiResponse(inputTokens: number): UiEvent {
  return {
    'event.name': EVENT_API_RESPONSE,
    'event.timestamp': new Date().toISOString(),
    response_id: `outgoing-${inputTokens}`,
    model: 'test-model',
    duration_ms: 1,
    input_token_count: inputTokens,
    output_token_count: 0,
    cached_content_token_count: 0,
    thoughts_token_count: 0,
    total_token_count: inputTokens,
    prompt_id: 'outgoing-prompt',
  } as UiEvent;
}

interface FakeConfigCalls {
  startNewSession: Array<[string, unknown]>;
  rebuildTurnBoundaries: number;
  rebuildLeaves: Array<string | null | undefined>;
  clientInitialize: number;
  swapBegin: number;
  swapCommit: number;
  swapAbort: number;
  droppedWatchTasks: string[];
}

function createFakeConfig(options?: {
  failClientInitialize?: boolean;
  beginTelemetrySwapReturns?: boolean;
}): {
  config: Config;
  calls: FakeConfigCalls;
} {
  const calls: FakeConfigCalls = {
    startNewSession: [],
    rebuildTurnBoundaries: 0,
    rebuildLeaves: [],
    clientInitialize: 0,
    swapBegin: 0,
    swapCommit: 0,
    swapAbort: 0,
    droppedWatchTasks: [],
  };
  // Stable registry objects so tests can flip their behavior live.
  const backgroundTaskRegistry = {
    hasRunningTasks: () => false,
    getAll: () => [],
    reset: () => {},
  };
  const registries = {
    getBackgroundTaskRegistry: () => backgroundTaskRegistry,
    getMonitorRegistry: () => ({ getRunning: () => [], reset: () => {} }),
    getBackgroundShellRegistry: () => ({
      hasRunningEntries: () => false,
      getAll: () => [],
      reset: () => {},
    }),
    getWorkflowRunRegistry: () => ({
      hasRunningEntries: () => false,
      list: () => [],
      listStartingRunIds: () => [],
      abortAll: () => {},
      reset: () => {},
    }),
  };
  const config = {
    ...registries,
    getSessionId: () => 'old-session',
    getProjectRoot: () => '/tmp/fake-target',
    getTargetDir: () => '/tmp/fake-target',
    getGoalRuntimeReady: async () => {},
    getChatRecordingService: () => ({
      rebuildTurnBoundaries: (_messages: unknown, leaf?: string | null) => {
        calls.rebuildTurnBoundaries += 1;
        calls.rebuildLeaves.push(leaf);
      },
      finalize: () => {},
      flush: async () => {},
    }),
    getGeminiClient: () => ({
      initialize: async () => {
        calls.clientInitialize += 1;
        if (options?.failClientInitialize) {
          throw new Error('client init failed');
        }
      },
    }),
    getLlmClient: () => ({
      beginTelemetrySwap: () => {
        calls.swapBegin += 1;
        return options?.beginTelemetrySwapReturns ?? true;
      },
      commitTelemetrySwap: () => {
        calls.swapCommit += 1;
      },
      abortTelemetrySwap: () => {
        calls.swapAbort += 1;
        return true;
      },
    }),
    loadPausedBackgroundAgents: async () => [],
    getBackgroundAgentResumeService: () => ({
      buildRecoveredBackgroundAgentsNotice: () => '',
    }),
    startNewSession: (sessionId: string, sessionData?: unknown) => {
      calls.startNewSession.push([sessionId, sessionData]);
    },
    dropSessionWatchTasks: (sessionId: string) => {
      calls.droppedWatchTasks.push(sessionId);
    },
    getDebugLogger: () => ({ warn: () => {} }),
    getSessionService: () => ({
      loadSession: async () => emptySession(),
      forkSession: async () => {},
      findSessionTitlesByPrefix: async () => [],
      renameSession: async () => true,
      removeSession: async () => true,
      getSessionTitle: () => undefined,
    }),
  } as unknown as Config;
  return { config, calls };
}

function createFakeHost(config: Config): SessionSwitchHost & {
  events: string[];
  transcriptResets: number;
  uiStarts: string[];
} {
  const host = {
    config,
    settings: { merged: {} } as unknown as LoadedSettings,
    addItem: vi.fn(() => 0),
    clearItems: vi.fn(),
    loadHistory: vi.fn(),
    startNewSession: vi.fn(),
    setSessionName: vi.fn(),
    clearPendingState: vi.fn(),
    resetTranscript: vi.fn(),
  };
  return Object.assign(host, {
    events: [],
    transcriptResets: 0,
    uiStarts: [],
  });
}

describe('handleResumeSession', () => {
  beforeEach(() => {
    vi.spyOn(
      SessionService.prototype,
      'assertLegacySessionExecution',
    ).mockImplementation(() => {});
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      emptySession() as never,
    );
    vi.spyOn(SessionService.prototype, 'getSessionTitle').mockReturnValue(
      'Custom Title',
    );
    persistUsageMock.mockClear();
    uiTelemetryService.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('swaps core before UI and replays the transcript', async () => {
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(5), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');
    await handleResumeSession(host, 'target-session');

    expect(resetLive).toHaveBeenCalledOnce();
    expect(persistUsageMock).toHaveBeenCalledTimes(1);
    const outgoing = persistUsageMock.mock.calls[0]?.[0];
    expect(outgoing?.sessionId).toBe('old-session');
    expect(outgoing?.project).toBe('/tmp/fake-target');
    expect(outgoing?.metrics.models['test-model']?.api.totalRequests).toBe(1);
    expect(outgoing?.metrics.models['test-model']?.tokens.prompt).toBe(5);
    expect(uiTelemetryService.getLiveMetrics().models).toEqual({});

    // Core swap: startNewSession(target, data) + turn boundaries + client.
    expect(calls.startNewSession[0]).toEqual([
      'target-session',
      expect.objectContaining({ conversation: expect.anything() }),
    ]);
    expect(calls.rebuildTurnBoundaries).toBe(1);
    expect(calls.clientInitialize).toBe(1);
    // UI swap order: session reset → clear → ink history → transcript.
    expect(host.startNewSession).toHaveBeenCalledWith('target-session');
    expect(host.setSessionName).toHaveBeenCalledWith('Custom Title');
    expect(host.clearPendingState).toHaveBeenCalled();
    expect(host.clearItems).toHaveBeenCalled();
    expect(host.loadHistory).toHaveBeenCalled();
    expect(host.resetTranscript).toHaveBeenCalledTimes(1);
    const replay = (host.resetTranscript as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as Array<{ type: string }>;
    // The replay always ends with the done event.
    expect(replay.at(-1)?.type).toBe('done');
  });

  it('rebuilds turn boundaries from the persisted leaf, not a merged telemetry record', async () => {
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    // Telemetry events merged after the persisted leaf make messages.at(-1) a
    // record that is not in the main transcript, so the rebuild must receive
    // the persisted leaf explicitly.
    const session = emptySession();
    session.lastCompletedUuid = 'persisted-leaf';
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      session as never,
    );
    await handleResumeSession(host, 'target-session');

    expect(calls.rebuildLeaves).toEqual(['persisted-leaf']);
  });

  it('shows the title a SessionStart hook gave the resumed session', async () => {
    const { config } = createFakeConfig();
    Object.assign(config, {
      getGeminiClient: () => ({
        initialize: async () => {
          vi.mocked(SessionService.prototype.getSessionTitle).mockReturnValue(
            'Hooked',
          );
        },
      }),
    });
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(host.setSessionName).toHaveBeenCalledWith('Hooked');
  });

  it('still completes the swap when usage persistence fails', async () => {
    persistUsageMock.mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(5), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');

    await expect(
      handleResumeSession(host, 'target-session'),
    ).resolves.toBeUndefined();

    expect(calls.startNewSession[0]).toEqual([
      'target-session',
      expect.objectContaining({ conversation: expect.anything() }),
    ]);
    expect(host.startNewSession).toHaveBeenCalledWith('target-session');
    expect(host.setSessionName).toHaveBeenCalledWith('Custom Title');
    expect(resetLive).toHaveBeenCalledOnce();
    expect(uiTelemetryService.getLiveMetrics().models).toEqual({});
  });

  it('rejects a Managed target before loading or switching sessions', async () => {
    vi.mocked(
      SessionService.prototype.assertLegacySessionExecution,
    ).mockImplementationOnce(() => {
      throw new Error('belongs to managed');
    });
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);

    await handleResumeSession(host, 'target-session');

    expect(
      SessionService.prototype.assertLegacySessionExecution,
    ).toHaveBeenCalledWith('target-session');
    expect(SessionService.prototype.loadSession).not.toHaveBeenCalled();
    expect(calls.startNewSession).toHaveLength(0);
    expect(host.startNewSession).not.toHaveBeenCalled();
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('belongs to managed'),
      }),
      expect.any(Number),
    );
    expect(calls.swapCommit).toBe(1);
  });

  it('rolls the core back to the old session when the swap fails', async () => {
    const { config, calls } = createFakeConfig({
      failClientInitialize: true,
    });
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(7), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');
    const snapshot = {
      requested: true,
      recorded: true,
      pending: false,
      turns: 4,
      announced: true,
      available: true,
    };
    const restoreMode = vi.fn();
    Object.assign(config, {
      captureWorkflowModeState: () => snapshot,
      restoreWorkflowModeState: restoreMode,
    });
    await handleResumeSession(host, 'target-session');
    expect(restoreMode).toHaveBeenCalledExactlyOnceWith(snapshot);

    // Forward swap happened, then the rollback restored the old session.
    expect(calls.startNewSession.map(([id]) => id)).toEqual([
      'target-session',
      'old-session',
    ]);
    // UI never swapped.
    expect(host.loadHistory).not.toHaveBeenCalled();
    expect(host.resetTranscript).not.toHaveBeenCalled();
    // The failure is reported.
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('Failed to resume session'),
      }),
      expect.any(Number),
    );
    expect(persistUsageMock).not.toHaveBeenCalled();
    expect(resetLive).not.toHaveBeenCalled();
    expect(
      uiTelemetryService.getLiveMetrics().models['test-model']?.tokens.prompt,
    ).toBe(7);
  });

  it.each(['resume', 'branch'] as const)(
    'waits for the mode snapshot before %s and restores it on failure',
    async (operation) => {
      const { config, calls } = createFakeConfig({
        failClientInitialize: true,
      });
      const host = createFakeHost(config);
      const snapshot = {
        requested: true,
        recorded: true,
        pending: true,
        turns: 0,
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const restore = vi.fn();
      Object.assign(config, {
        captureWorkflowModeState: async () => {
          expect(calls.swapBegin).toBe(1);
          await held;
          return snapshot;
        },
        restoreWorkflowModeState: restore,
      });
      const pending =
        operation === 'resume'
          ? handleResumeSession(host, 'target-session')
          : handleBranchSession(host);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const swapsBeforeSnapshot = calls.startNewSession.length;
      finish();
      await pending;
      expect(swapsBeforeSnapshot).toBe(0);
      expect(restore).toHaveBeenCalledExactlyOnceWith(snapshot);
      expect(calls.swapAbort).toBe(1);
    },
  );

  it('revokes tools before init and restores a fresh owner after failed resume rolls back', async () => {
    const { config, calls } = createFakeConfig();
    Object.assign(config, { isInteractive: () => true });
    const owner = new ModSession(config, { emitSystemMessage: vi.fn() });
    const old = owner.captureToolSignal();
    const syncSession = vi.fn();
    vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue({
      invalidateTools: () => owner.invalidateTools(),
      restoreTools: () => owner.restoreTools(),
      syncSession,
    } as unknown as interactiveMods.InteractiveModSession);
    let initializes = 0;
    const client = {
      initialize: async () => {
        initializes++;
        expect(owner.captureToolSignal().aborted).toBe(true);
        if (initializes === 1) throw new Error('forward init failed');
      },
    };
    vi.spyOn(config, 'getGeminiClient').mockReturnValue(
      client as ReturnType<Config['getGeminiClient']>,
    );
    try {
      await handleResumeSession(createFakeHost(config), 'target-session');
      expect(calls.startNewSession.map(([id]) => id)).toEqual([
        'target-session',
        'old-session',
      ]);
      expect(old.aborted).toBe(true);
      expect(owner.captureToolSignal()).not.toBe(old);
      expect(owner.captureToolSignal().aborted).toBe(false);
      expect(syncSession).not.toHaveBeenCalled();
      const nextTool = vi.fn((active: AbortSignal) => active.throwIfAborted());
      nextTool(owner.captureToolSignal());
      expect(nextTool).toHaveBeenCalledOnce();
    } finally {
      await owner.close();
    }
  });

  it('re-initializes the client when rolling back after the core swap', async () => {
    // The forward initialize succeeds; the failure lands at the transcript
    // reset (after the core swap, before the UI commit). The rollback's
    // startNewSession clears the reviewed-schema evidence, so the client
    // must be re-initialized against the restored session — otherwise the
    // next hidden deferred call is refused even though its tool_search
    // block is still in context. Removing the rollback's initialize() reds
    // this: the count stays at the forward call alone.
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    vi.mocked(host.resetTranscript).mockImplementation(() => {
      throw new Error('transcript boom');
    });

    await handleResumeSession(host, 'target-session');

    expect(calls.startNewSession.map(([id]) => id)).toEqual([
      'target-session',
      'old-session',
    ]);
    expect(calls.clientInitialize).toBe(2);
    expect(calls.swapAbort).toBe(1);
  });

  it('blocks the switch while background work is running', async () => {
    const { config, calls } = createFakeConfig();
    const registry = config.getBackgroundTaskRegistry() as unknown as {
      hasRunningTasks: () => boolean;
    };
    registry.hasRunningTasks = () => true;
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.startNewSession).toHaveLength(0);
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
      expect.any(Number),
    );
  });

  it('commits the telemetry swap transaction at the UI commit point (R2-6)', async () => {
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.swapBegin).toBe(1);
    expect(calls.swapCommit).toBe(1);
    expect(calls.swapAbort).toBe(0);
  });

  it('aborts the telemetry swap exactly once when the swap fails (R2-6)', async () => {
    const { config, calls } = createFakeConfig({
      failClientInitialize: true,
    });
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.swapBegin).toBe(1);
    expect(calls.swapAbort).toBe(1);
    expect(calls.swapCommit).toBe(0);
  });

  it('rejects a concurrent switch when the swap slot is held (R2-6)', async () => {
    const { config, calls } = createFakeConfig({
      beginTelemetrySwapReturns: false,
    });
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.swapBegin).toBe(1);
    expect(calls.startNewSession).toHaveLength(0);
    expect(calls.swapCommit).toBe(0);
    expect(calls.swapAbort).toBe(0);
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
  });

  it('settles the unarmed swap transaction when the session is not found (R4-4)', async () => {
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      null as never,
    );
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    await handleResumeSession(host, 'missing-session');
    // The transaction opened but nothing was replayed: it must be closed
    // with a commit (not an abort), or the single swap slot stays latched
    // and every later /resume or /branch is rejected until restart.
    expect(calls.swapBegin).toBe(1);
    expect(calls.swapCommit).toBe(1);
    expect(calls.swapAbort).toBe(0);
    expect(calls.startNewSession).toHaveLength(0);
  });
});

describe('handleBranchSession', () => {
  beforeEach(() => {
    persistUsageMock.mockClear();
    uiTelemetryService.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forks, persists a title, swaps core then UI, and announces', async () => {
    const { config, calls } = createFakeConfig();
    const syncSession = vi.fn(async () => {
      expect(calls.swapCommit).toBe(1);
    });
    vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue({
      syncSession,
      invalidateTools: vi.fn(),
      restoreTools: vi.fn().mockResolvedValue(undefined),
    } as unknown as interactiveMods.InteractiveModSession);
    const forkSession = vi.fn(async () => {});
    const renameSession = vi.fn(async () => true);
    const sessionService = {
      loadSession: async () => emptySession(),
      forkSession,
      renameSession,
      removeSession: vi.fn(async () => true),
      findSessionTitlesByPrefix: async () => [],
      getSessionTitle: () => undefined,
    };
    (
      config as unknown as { getSessionService: () => unknown }
    ).getSessionService = () => sessionService;
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(6), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');

    await handleBranchSession(host, 'my-branch');

    expect(resetLive).toHaveBeenCalledOnce();
    expect(persistUsageMock).toHaveBeenCalledTimes(1);
    expect(persistUsageMock.mock.calls[0]?.[0]?.sessionId).toBe('old-session');
    expect(
      persistUsageMock.mock.calls[0]?.[0]?.metrics.models['test-model']?.tokens
        .prompt,
    ).toBe(6);
    expect(uiTelemetryService.getLiveMetrics().models).toEqual({});
    expect(forkSession).toHaveBeenCalledWith('old-session', expect.any(String));
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('my-branch'),
      'manual',
    );
    // Core swap before UI swap; client initialized with the Branch source.
    expect(calls.clientInitialize).toBe(1);
    expect(calls.startNewSession.length).toBe(1);
    expect(host.loadHistory).toHaveBeenCalled();
    expect(host.resetTranscript).toHaveBeenCalledTimes(1);
    expect(host.setSessionName).toHaveBeenCalled();
    expect(syncSession).toHaveBeenCalledExactlyOnceWith('resume');
    // The two-line announcement (branch + resume hint).
    const infos = (host.addItem as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => call[0])
      .filter((item) => item.type === 'info');
    expect(infos.length).toBe(2);
    expect(infos[0].text).toContain('You are now in the branch');
    expect(infos[1].text).toContain('/resume old-session');
  });

  it('shows the title a SessionStart hook gave the branch', async () => {
    const { config } = createFakeConfig();
    const service = config.getSessionService();
    let title: string | undefined;
    Object.assign(service, { getSessionTitle: () => title });
    vi.spyOn(config, 'getSessionService').mockReturnValue(service);
    Object.assign(config, {
      getGeminiClient: () => ({
        initialize: async () => {
          title = 'Hooked';
        },
      }),
    });
    const host = createFakeHost(config);
    await handleBranchSession(host, 'my-branch');
    expect(host.setSessionName).toHaveBeenLastCalledWith('Hooked');
  });

  it('removes the fork and reports the failure when the title write fails', async () => {
    const { config, calls } = createFakeConfig();
    const syncSession = vi.fn();
    vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue({
      syncSession,
      invalidateTools: vi.fn(),
      restoreTools: vi.fn().mockResolvedValue(undefined),
    } as unknown as interactiveMods.InteractiveModSession);
    const removeSession = vi.fn(async () => true);
    const sessionService = {
      loadSession: async () => emptySession(),
      forkSession: vi.fn(async () => {}),
      renameSession: vi.fn(async () => false),
      removeSession,
      findSessionTitlesByPrefix: async () => [],
    };
    (
      config as unknown as { getSessionService: () => unknown }
    ).getSessionService = () => sessionService;
    const host = createFakeHost(config);

    await handleBranchSession(host);

    expect(removeSession).toHaveBeenCalled();
    expect(calls.startNewSession).toHaveLength(0);
    expect(syncSession).not.toHaveBeenCalled();
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('Failed to branch conversation'),
      }),
      expect.any(Number),
    );
  });
});

describe('failed switch Mod ownership recovery', () => {
  beforeEach(() => {
    vi.spyOn(
      SessionService.prototype,
      'assertLegacySessionExecution',
    ).mockImplementation(() => {});
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      emptySession(),
    );
    vi.spyOn(SessionService.prototype, 'getSessionTitle').mockReturnValue(
      'Target',
    );
  });
  afterEach(() => vi.restoreAllMocks());
  it.each(
    ['resume', 'branch'].flatMap((direction) =>
      [
        'rollback-init',
        'forward-old',
        'forward-target',
        'before-invalidate',
      ].map((mode) => ({ direction, mode })),
    ),
  )(
    '$direction restores eligible Mod ownership after $mode',
    async ({ direction, mode }) => {
      const { config } = createFakeConfig();
      let sessionId = config.getSessionId();
      const oldSessionId = sessionId;
      Object.assign(config, {
        getSessionId: () => sessionId,
        isInteractive: () => true,
      });
      const owner = new ModSession(config, { emitSystemMessage: vi.fn() });
      const old = owner.captureToolSignal();
      const restore = vi.fn(() => owner.restoreTools());
      const binding = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          invalidateTools: () => owner.invalidateTools(),
          restoreTools: restore,
          syncSession: vi.fn(),
        } as unknown as interactiveMods.InteractiveModSession);
      const settle = vi.fn(() => {
        expect(owner.captureToolSignal().aborted).toBe(
          mode === 'forward-target',
        );
      });
      const client = {
        beginTelemetrySwap: () => true,
        abortTelemetrySwap: settle,
        commitTelemetrySwap: settle,
        initialize: vi.fn(async () => {
          throw new Error('init failed');
        }),
      };
      vi.spyOn(config, 'startNewSession').mockImplementation((id) => {
        if (!id) throw new Error('missing session ID');
        if (mode === 'forward-old')
          throw new Error('start failed before mutation');
        sessionId = id;
        if (mode === 'forward-target')
          throw new Error('start failed after mutation');
        return sessionId;
      });
      vi.spyOn(config, 'getLlmClient').mockReturnValue(
        client as unknown as ReturnType<typeof config.getLlmClient>,
      );
      vi.spyOn(config, 'getGeminiClient').mockReturnValue(
        client as unknown as ReturnType<typeof config.getGeminiClient>,
      );
      const service = config.getSessionService();
      Object.assign(service, { findSessionTitlesByPrefix: async () => [] });
      vi.spyOn(config, 'getSessionService').mockReturnValue(service);
      if (mode === 'before-invalidate') {
        if (direction === 'resume')
          vi.mocked(SessionService.prototype.loadSession).mockRejectedValue(
            new Error('load failed'),
          );
        else
          vi.spyOn(service, 'forkSession').mockRejectedValue(
            new Error('fork failed'),
          );
      }
      try {
        const host = createFakeHost(config);
        if (direction === 'resume')
          await handleResumeSession(host, 'target-session');
        else await handleBranchSession(host, 'recovery');
        expect(host.startNewSession).not.toHaveBeenCalled();
        const renew = mode === 'rollback-init' || mode === 'forward-old';
        expect(restore).toHaveBeenCalledTimes(renew ? 1 : 0);
        expect(old.aborted).toBe(mode !== 'before-invalidate');
        expect(owner.captureToolSignal().aborted).toBe(
          mode === 'forward-target',
        );
        if (renew) expect(owner.captureToolSignal()).not.toBe(old);
        else expect(owner.captureToolSignal()).toBe(old);
        expect(sessionId === oldSessionId).toBe(mode !== 'forward-target');
        expect(settle).toHaveBeenCalledOnce();
      } finally {
        binding.mockRestore();
        await owner.close();
      }
    },
  );
});

describe('watch tasks across a session switch', () => {
  beforeEach(() => {
    vi.spyOn(
      SessionService.prototype,
      'assertLegacySessionExecution',
    ).mockImplementation(() => {});
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      emptySession() as never,
    );
    vi.spyOn(SessionService.prototype, 'getSessionTitle').mockReturnValue('T');
  });
  afterEach(() => vi.restoreAllMocks());

  it('drops the departing session watch tasks once the switch commits', async () => {
    // Left armed, the probe would keep delivering rounds into a session the
    // listing gate refuses, and the round that would delete it never runs.
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);

    await handleResumeSession(host, 'target-session');

    expect(calls.droppedWatchTasks).toEqual(['old-session']);
  });

  it('keeps them when the switch rolls back to the departing session', async () => {
    // The rollback returns to the session that owns the watch: dropping at
    // the core swap would silently stop it.
    const { config, calls } = createFakeConfig({ failClientInitialize: true });
    const host = createFakeHost(config);

    await handleResumeSession(host, 'target-session');

    expect(calls.startNewSession.at(-1)?.[0]).toBe('old-session');
    expect(calls.droppedWatchTasks).toEqual([]);
  });
});

describe('watch tasks across a branch switch and a same-id resume', () => {
  beforeEach(() => {
    vi.spyOn(
      SessionService.prototype,
      'assertLegacySessionExecution',
    ).mockImplementation(() => {});
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      emptySession() as never,
    );
    vi.spyOn(SessionService.prototype, 'getSessionTitle').mockReturnValue('T');
  });
  afterEach(() => vi.restoreAllMocks());

  it('drops the departing session watch tasks once a branch commits', async () => {
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);

    await handleBranchSession(host);

    expect(calls.droppedWatchTasks).toEqual(['old-session']);
  });

  it('keeps them when a branch rolls back to the departing session', async () => {
    const { config, calls } = createFakeConfig({ failClientInitialize: true });
    const host = createFakeHost(config);

    await handleBranchSession(host);

    expect(calls.startNewSession.at(-1)?.[0]).toBe('old-session');
    expect(calls.droppedWatchTasks).toEqual([]);
  });

  it('keeps its own watch tasks when resuming the session already current', async () => {
    // Not a lifecycle transition: the confirmed watch survives, so cancelling
    // its task would stop a live watch while the skill stays listed.
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);

    await handleResumeSession(host, 'old-session');

    expect(calls.droppedWatchTasks).toEqual([]);
  });
});
