/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Content } from '@google/genai';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpSessionStartProfiler } from '../acp-session-start-profiler.js';
import {
  DEFAULT_ACP_IDLE_HIBERNATE_MS,
  HYDRATING_ACP_EXT_METHODS,
  IdleSessionHibernationManager,
  resolveAcpHibernateIdleMsFromEnv,
  SessionHibernationController,
  type SessionHibernationHost,
} from './idle-session-hibernation.js';
import { SessionPermissionQueue } from './session-permission-queue.js';

interface TestSessionHarness {
  dir: string;
  sessionId: string;
  recorder: ChatRecordingService;
  history: Content[];
  completedToolCallIds: string[];
  clearPerModelGeneratorCache: ReturnType<typeof vi.fn>;
  restoreMemoryBodies: ReturnType<typeof vi.fn>;
  hostState: {
    disposedOrClosing: boolean;
    idle: boolean;
    scheduledOrBackgroundWork: boolean;
    pendingPermission: boolean;
    pendingDeletedMessages: boolean;
    askUserQuestionRestore: boolean;
    waitingManagedBinding: boolean;
  };
  controller: SessionHibernationController;
  advanceTime: (ms: number) => void;
}

async function createHibernationHarness(
  options: {
    withPrelude?: boolean;
    turns?: number;
    withCompression?: boolean;
  } = {},
): Promise<TestSessionHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hibernate-test-'));
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  Storage.setRuntimeBaseDir(path.join(dir, '.qwen'));
  const storage = new Storage(projectDir);
  const sessionService = new SessionService(projectDir);
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const clearPerModelGeneratorCache = vi.fn();
  const restoreMemoryBodies = vi.fn();

  let history: Content[] = [];
  let completedToolCallIds: string[] = ['tool-call-1'];

  if (options.withPrelude !== false) {
    history.push({
      role: 'user',
      parts: [
        {
          text: '<system-reminder>\nStartup environment context\n</system-reminder>',
        },
      ],
    });
  }

  const recorderRef: { current?: ChatRecordingService } = {};
  const mockChat = {
    getHistoryShallow: () => [...history],
    getCompletedToolCallIds: () => [...completedToolCallIds],
    setHistory: vi.fn((next: Content[]) => {
      history = [...next];
    }),
    setCompletedToolCallIds: vi.fn((ids: readonly string[]) => {
      completedToolCallIds = [...ids];
    }),
  };
  const mockLlmClient = {
    isInitialized: () => true,
    getChat: () => mockChat,
    setHistory: vi.fn((next: Content[]) => {
      history = [...next];
    }),
  };

  const mockConfig = {
    getSessionId: () => sessionId,
    getProjectRoot: () => projectDir,
    getTargetDir: () => projectDir,
    getCwd: () => projectDir,
    getWorkingDir: () => projectDir,
    getCliVersion: () => '1.0.0',
    getModel: () => 'qwen3-coder-plus',
    getFastModel: () => undefined,
    getAuthType: () => 'openai',
    getApprovalMode: () => 'default',
    isInteractive: () => false,
    getDebugMode: () => false,
    getChatRecordingEnabled: () => true,
    getResumedSessionData: () => undefined,
    getSessionService: () => sessionService,
    getToolRegistry: () => ({ getTool: () => undefined }),
    storage,
    getChatRecordingService: () => recorderRef.current,
    getLlmClient: () => mockLlmClient,
    getBaseLlmClient: () => ({ clearPerModelGeneratorCache }),
    getMemoryManager: () => ({
      restoreMemoryBodiesPresentInHistory: restoreMemoryBodies,
    }),
  } as unknown as Config;

  const recorder = new ChatRecordingService(mockConfig, undefined, false);
  recorderRef.current = recorder;

  const turns = options.turns ?? 2;
  for (let i = 1; i <= turns; i++) {
    const userMsg: Content = {
      role: 'user',
      parts: [{ text: `user prompt ${i}` }],
    };
    const modelMsg: Content = {
      role: 'model',
      parts: [{ text: `assistant reply ${i}` }],
    };
    history.push(userMsg, modelMsg);
    recorder.recordUserMessage(
      `user prompt ${i}`,
      undefined,
      undefined,
      `${sessionId}########${i}`,
    );
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: `assistant reply ${i}` }],
    });
  }
  if (options.withCompression) {
    // Real fast-compression keeps entry 0 (the startup reminder) inside the
    // compressed history, so the rebuilt history already opens with it.
    const preludeEntry: Content | undefined =
      options.withPrelude !== false
        ? {
            role: 'user',
            parts: [
              {
                text: '<system-reminder>\nStartup environment context\n</system-reminder>',
              },
            ],
          }
        : undefined;
    const compressed: Content[] = [
      ...(preludeEntry ? [preludeEntry] : []),
      { role: 'user', parts: [{ text: 'compressed summary' }] },
      { role: 'model', parts: [{ text: 'understood summary' }] },
    ];
    recorder.recordChatCompression({
      info: {
        originalTokenCount: 20_000,
        newTokenCount: 2_000,
        compressionStatus: 1,
      },
      compressedHistory: compressed,
    });
    const postUser: Content = {
      role: 'user',
      parts: [{ text: 'after compress' }],
    };
    const postModel: Content = {
      role: 'model',
      parts: [{ text: 'reply after compress' }],
    };
    history = [...compressed, postUser, postModel];
    recorder.recordUserMessage(
      'after compress',
      undefined,
      undefined,
      `${sessionId}########${turns + 1}`,
    );
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'reply after compress' }],
    });
  }
  await recorder.flush();

  const hostState = {
    disposedOrClosing: false,
    idle: true,
    scheduledOrBackgroundWork: false,
    pendingPermission: false,
    pendingDeletedMessages: false,
    askUserQuestionRestore: false,
    waitingManagedBinding: false,
    pendingExternalAgentContext: false,
    pendingRecovery: false,
  };

  let clock = 1_000_000;
  const host: SessionHibernationHost = {
    getSessionId: () => sessionId,
    getConfig: () => mockConfig,
    isDisposedOrClosing: () => hostState.disposedOrClosing,
    isIdle: () => hostState.idle,
    hasScheduledOrBackgroundWork: () => hostState.scheduledOrBackgroundWork,
    hasPendingPermission: () => hostState.pendingPermission,
    hasPendingDeletedMessages: () => hostState.pendingDeletedMessages,
    shouldHintAskUserQuestionRestore: () => hostState.askUserQuestionRestore,
    isWaitingForManagedConversationBinding: () =>
      hostState.waitingManagedBinding,
    hasPendingExternalAgentContext: () => hostState.pendingExternalAgentContext,
    hasPendingRecovery: () => hostState.pendingRecovery,
  };

  const controller = new SessionHibernationController(host, () => clock);

  return {
    dir,
    sessionId,
    recorder,
    get history() {
      return history;
    },
    get completedToolCallIds() {
      return completedToolCallIds;
    },
    clearPerModelGeneratorCache,
    restoreMemoryBodies,
    hostState,
    controller,
    advanceTime: (ms: number) => {
      clock += ms;
    },
  };
}

describe('ACP idle session memory hibernation', () => {
  const tempDirs: string[] = [];
  const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hibernates an eligible idle session and transparently rehydrates exact prelude + history + compression state', async () => {
    const h = await createHibernationHarness({ withCompression: true });
    tempDirs.push(h.dir);

    const originalHistory = JSON.parse(JSON.stringify(h.history)) as Content[];
    expect(originalHistory.length).toBe(5);
    expect(
      h.recorder.getIdleHibernationInfo().activeBranchRecordCount,
    ).toBeGreaterThan(0);

    // Not idle long enough yet.
    const tooSoon = await h.controller.tryHibernate(60_000);
    expect(tooSoon).toEqual({
      hibernated: false,
      reason: 'not_idle_long_enough',
    });

    h.advanceTime(60_000);
    const result = await h.controller.tryHibernate(60_000);
    expect(result.hibernated).toBe(true);
    // The startup prelude stays pinned, so only the remaining entries count.
    expect(result.releasedHistoryEntries).toBe(4);
    expect(result.releasedBranchRecords).toBeGreaterThan(0);
    expect(h.controller.isHibernated).toBe(true);
    expect(h.history).toEqual([]);
    expect(h.recorder.getIdleHibernationInfo().activeBranchRecordCount).toBe(0);
    expect(h.clearPerModelGeneratorCache).toHaveBeenCalledOnce();

    // Concurrent ensureHydrated calls coalesce into one single-flight disk read.
    const readChainSpy = vi.spyOn(h.recorder, 'readActiveTranscriptChain');
    await Promise.all([
      h.controller.ensureHydrated(),
      h.controller.ensureHydrated(),
      h.controller.ensureHydrated(),
    ]);
    expect(readChainSpy).toHaveBeenCalledOnce();
    expect(h.controller.isHibernated).toBe(false);
    expect(h.history.map((c) => c.parts?.[0]?.text)).toEqual(
      originalHistory.map((c) => c.parts?.[0]?.text),
    );
    expect(h.restoreMemoryBodies).toHaveBeenCalledOnce();
  });

  it.each([
    ['active prompt (isIdle=false)', { idle: false }, 'not_idle'],
    [
      'background/scheduled task',
      { scheduledOrBackgroundWork: true },
      'active_background_work',
    ],
    ['pending permission', { pendingPermission: true }, 'pending_permission'],
    [
      'pending deleted messages',
      { pendingDeletedMessages: true },
      'pending_deleted_messages',
    ],
    [
      'pending ask_user_question restore',
      { askUserQuestionRestore: true },
      'pending_ask_user_question',
    ],
    [
      'pending managed conversation binding',
      { waitingManagedBinding: true },
      'pending_managed_binding',
    ],
    [
      'pending external agent context',
      { pendingExternalAgentContext: true },
      'pending_external_agent_context',
    ],
    ['pending recovery', { pendingRecovery: true }, 'pending_recovery'],
    ['disposed or closing', { disposedOrClosing: true }, 'disposed'],
  ] as const)(
    'never hibernates when blocked by %s',
    async (_label, patch, expectedReason) => {
      const h = await createHibernationHarness();
      tempDirs.push(h.dir);
      Object.assign(h.hostState, patch);
      h.advanceTime(DEFAULT_ACP_IDLE_HIBERNATE_MS + 1_000);

      const res = await h.controller.tryHibernate(
        DEFAULT_ACP_IDLE_HIBERNATE_MS,
      );
      expect(res).toEqual({ hibernated: false, reason: expectedReason });
      expect(h.controller.isHibernated).toBe(false);
      expect(h.history.length).toBeGreaterThan(0);
    },
  );

  it('aborts hibernation cleanly when activity arrives during async flush (TOCTOU guard)', async () => {
    const h = await createHibernationHarness();
    tempDirs.push(h.dir);
    h.advanceTime(60_000);

    let releaseFlush!: () => void;
    vi.spyOn(h.recorder, 'flush').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseFlush = resolve;
        }),
    );

    const hibernatePromise = h.controller.tryHibernate(60_000);
    // Activity arrives while flush is pending.
    const hydratePromise = h.controller.ensureHydrated();
    releaseFlush();

    const [hibRes] = await Promise.all([hibernatePromise, hydratePromise]);
    expect(hibRes).toEqual({
      hibernated: false,
      reason: 'activity_during_flush',
    });
    expect(h.controller.isHibernated).toBe(false);
    expect(h.history.length).toBeGreaterThan(1);
  });

  it('fails closed on rehydration when the persisted transcript disappears while hibernated', async () => {
    const h = await createHibernationHarness();
    tempDirs.push(h.dir);
    h.advanceTime(60_000);

    const filePath = h.recorder.getIdleHibernationInfo().conversationFilePath!;
    const res = await h.controller.tryHibernate(60_000);
    expect(res.hibernated).toBe(true);

    // Delete the backing transcript externally.
    fs.unlinkSync(filePath);
    await expect(h.controller.ensureHydrated()).rejects.toThrow(
      /Unable to load active transcript|persisted transcript chain is empty/,
    );
    expect(h.controller.isHibernated).toBe(true);
  });

  it('fails closed when the chain loses its anchor while hibernated', async () => {
    const h = await createHibernationHarness();
    tempDirs.push(h.dir);
    h.advanceTime(60_000);

    const chain = await h.recorder.readActiveTranscriptChain();
    const anchor = h.recorder.getIdleHibernationInfo().lastRecordUuid;
    expect(anchor).not.toBeNull();
    expect(chain.some((record) => record.uuid === anchor)).toBe(true);

    const res = await h.controller.tryHibernate(60_000);
    expect(res.hibernated).toBe(true);

    vi.spyOn(h.recorder, 'readActiveTranscriptChain').mockResolvedValueOnce(
      chain.map((record) =>
        record.uuid === anchor ? { ...record, uuid: 'rewritten-uuid' } : record,
      ) as never,
    );
    await expect(h.controller.ensureHydrated()).rejects.toThrow(
      /no longer contains the hibernation anchor/,
    );
    expect(h.controller.isHibernated).toBe(true);
  });

  it('fails closed when the chain is empty while hibernated', async () => {
    const h = await createHibernationHarness();
    tempDirs.push(h.dir);
    h.advanceTime(60_000);

    const res = await h.controller.tryHibernate(60_000);
    expect(res.hibernated).toBe(true);

    vi.spyOn(h.recorder, 'readActiveTranscriptChain').mockResolvedValueOnce([]);
    await expect(h.controller.ensureHydrated()).rejects.toThrow(
      /persisted transcript chain is empty/,
    );
    expect(h.controller.isHibernated).toBe(true);
  });

  it('tracks pending permissions accurately in SessionPermissionQueue.hasPending()', async () => {
    const queue = new SessionPermissionQueue();
    expect(queue.hasPending()).toBe(false);

    let resolvePerm!: (v: { outcome: { outcome: 'cancelled' } }) => void;
    const ac = new AbortController();
    const runPromise = queue.run(
      {
        requestPermission: () =>
          new Promise((resolve) => {
            resolvePerm = resolve;
          }),
      },
      {
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'bash' },
        options: [],
      },
      ac.signal,
      () => {},
    );
    expect(queue.hasPending()).toBe(true);
    await Promise.resolve();
    resolvePerm({ outcome: { outcome: 'cancelled' } });
    await runPromise;
    expect(queue.hasPending()).toBe(false);
  });

  it('skips session stand-ins without a hibernation controller during a sweep', async () => {
    const h = await createHibernationHarness();
    tempDirs.push(h.dir);
    h.advanceTime(20_000);

    const manager = new IdleSessionHibernationManager({
      idleThresholdMs: 15_000,
      getSessions: () => [
        {} as { hibernation?: SessionHibernationController },
        { hibernation: h.controller },
      ],
    });

    await expect(manager.sweepOnce()).resolves.toBe(1);
    expect(h.controller.isHibernated).toBe(true);
    manager.dispose();
  });

  it('hydrates history-dependent extMethods without waking lightweight status polling routes', () => {
    expect(
      HYDRATING_ACP_EXT_METHODS.has(
        SERVE_STATUS_EXT_METHODS.sessionContextUsage,
      ),
    ).toBe(true);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(
        SERVE_STATUS_EXT_METHODS.sessionContextUsageItem,
      ),
    ).toBe(true);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(
        SERVE_STATUS_EXT_METHODS.sessionContextUsageMessages,
      ),
    ).toBe(true);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(SERVE_CONTROL_EXT_METHODS.sessionRewind),
    ).toBe(true);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(SERVE_CONTROL_EXT_METHODS.sessionCd),
    ).toBe(true);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(
        SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
      ),
    ).toBe(true);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(
        SERVE_CONTROL_EXT_METHODS.sessionExternalRecord,
      ),
    ).toBe(true);

    // Polling routes must NOT wake hibernated sessions.
    expect(
      HYDRATING_ACP_EXT_METHODS.has(SERVE_STATUS_EXT_METHODS.sessionStats),
    ).toBe(false);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(SERVE_STATUS_EXT_METHODS.sessionContext),
    ).toBe(false);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(
        SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
      ),
    ).toBe(false);
    expect(
      HYDRATING_ACP_EXT_METHODS.has(SERVE_STATUS_EXT_METHODS.sessionTasks),
    ).toBe(false);
  });

  it('parses QWEN_ACP_HIBERNATE_IDLE_MS env and runs IdleSessionHibernationManager sweeps', async () => {
    expect(resolveAcpHibernateIdleMsFromEnv({})).toBe(
      DEFAULT_ACP_IDLE_HIBERNATE_MS,
    );
    expect(
      resolveAcpHibernateIdleMsFromEnv({ QWEN_ACP_HIBERNATE_IDLE_MS: '0' }),
    ).toBe(0);
    expect(
      resolveAcpHibernateIdleMsFromEnv({ QWEN_ACP_HIBERNATE_IDLE_MS: 'false' }),
    ).toBe(0);
    expect(
      resolveAcpHibernateIdleMsFromEnv({ QWEN_ACP_HIBERNATE_IDLE_MS: '15000' }),
    ).toBe(15_000);

    const h = await createHibernationHarness();
    tempDirs.push(h.dir);
    h.advanceTime(20_000);

    const manager = new IdleSessionHibernationManager({
      idleThresholdMs: 15_000,
      getSessions: () => [{ hibernation: h.controller }],
    });
    expect(await manager.sweepOnce()).toBe(1);
    expect(h.controller.isHibernated).toBe(true);
    expect(await manager.sweepOnce()).toBe(0);
    manager.dispose();
  });

  it('emits structured stage-breakdown diagnostic when session_start exceeds slow threshold', async () => {
    const summaries: string[] = [];
    const attrs = new Map<string, string | number | boolean>();
    const profiler = createAcpSessionStartProfiler(
      { setAttribute: (k, v) => attrs.set(k, v) },
      {
        slowThresholdMs: 15,
        onSlowSummary: (summary) => summaries.push(summary),
      },
    );
    await profiler.time('config_setup', async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    profiler.setSessionId('slow-sid-1');
    profiler.finish();

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain('Slow session_start');
    expect(summaries[0]).toContain('sessionId=slow-sid-1');
    expect(summaries[0]).toContain('config_setup=');
    expect(
      attrs.get('qwen-code.daemon.session_start.total_ms'),
    ).toBeGreaterThanOrEqual(15);
  });
});
