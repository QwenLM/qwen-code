/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Content } from '@google/genai';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  getStartupContextLength,
  markCompressedHistory,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { collectResidentMemoryBodies } from '@qwen-code/qwen-code-core/services/microcompaction/microcompact.js';
import {
  buildSessionHistoryFromConversation,
  cloneApiHistory,
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isFirstTurnYieldActive } from '@qwen-code/qwen-code-core/utils/first-turn-yield-gate.js';

const debugLogger = createDebugLogger('ACP_IDLE_HIBERNATION');

export const DEFAULT_ACP_IDLE_HIBERNATE_MS = 5 * 60_000;
export const DEFAULT_ACP_HIBERNATE_SWEEP_MS = 60_000;
export const ACP_HIBERNATE_IDLE_MS_ENV = 'QWEN_ACP_HIBERNATE_IDLE_MS';

export const ACP_CHILD_INDEX_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const ACP_CHILD_INDEX_CACHE_OVERSIZED_MAX_BYTES = 64 * 1024 * 1024;

/**
 * ACP extension methods that read or mutate in-memory conversation history
 * and therefore transparently wake a hibernated session. Lightweight polling
 * routes (sessionStats, sessionContext, sessionTurnStatus, activeWork) are
 * intentionally omitted so status polls never defeat hibernation.
 */
export const HYDRATING_ACP_EXT_METHODS: ReadonlySet<string> = new Set([
  SERVE_STATUS_EXT_METHODS.sessionContextUsage,
  SERVE_STATUS_EXT_METHODS.sessionContextUsageItem,
  SERVE_STATUS_EXT_METHODS.sessionContextUsageMessages,
  SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
  SERVE_CONTROL_EXT_METHODS.sessionCd,
  SERVE_CONTROL_EXT_METHODS.sessionChapterTitle,
  SERVE_CONTROL_EXT_METHODS.sessionRecap,
  SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
  SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
  SERVE_CONTROL_EXT_METHODS.sessionBtw,
  SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
  SERVE_CONTROL_EXT_METHODS.sessionContinue,
  SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete,
  SERVE_CONTROL_EXT_METHODS.sessionRewind,
  SERVE_CONTROL_EXT_METHODS.sessionBranch,
  SERVE_CONTROL_EXT_METHODS.sessionSideTask,
  SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript,
  // Appends a user entry straight onto the live chat history; without waking
  // first, the next prompt's rehydration replaces the chat and drops it.
  SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
  // Persists an agent record and queues its live pending-context half; wake
  // first so the transcript replay cannot duplicate it on the next prompt.
  SERVE_CONTROL_EXT_METHODS.sessionExternalRecord,
]);

export interface SessionHibernationHost {
  getSessionId(): string;
  getConfig(): Config;
  isDisposedOrClosing(): boolean;
  isIdle(): boolean;
  hasScheduledOrBackgroundWork(): boolean;
  hasPendingPermission(): boolean;
  hasPendingDeletedMessages(): boolean;
  shouldHintAskUserQuestionRestore(): boolean;
  isWaitingForManagedConversationBinding(): boolean;
  hasPendingExternalAgentContext(): boolean;
  hasPendingRecovery(): boolean;
}

export interface SessionHibernationResult {
  hibernated: boolean;
  reason?: string;
  releasedHistoryEntries?: number;
  releasedBranchRecords?: number;
}

interface HibernatedSnapshotState {
  prelude: Content[];
  completedToolCallIds: readonly string[];
  conversationFilePath: string;
  expectedLastRecordUuid: string | null;
}

export interface RehydratedTranscriptHistory {
  fullHistory: Content[];
  completedToolCallIds: string[];
}

export function prepareRestoredApiHistory(
  history: Content[],
  snapshotBoundary?: { hash: string; prefixLength: number },
): Content[] {
  const restored = cloneApiHistory(history);
  history.forEach((content, index) => {
    const { rewindId } = content as Content & { rewindId?: unknown };
    if (rewindId === undefined) return;
    const copy = restored[index] as
      | (Content & { rewindId?: unknown })
      | undefined;
    if (!copy) return;
    delete copy.rewindId;
    markApiHistoryPrompt(copy, getApiHistoryPromptId(content) ?? rewindId);
  });
  if (
    snapshotBoundary?.hash ===
    createHash('sha256').update(JSON.stringify(restored)).digest('hex')
  ) {
    markCompressedHistory(restored, snapshotBoundary.prefixLength);
  }
  return restored;
}

export async function rehydrateSessionHistoryFromTranscript(
  config: Config,
  prelude: readonly Content[],
  fallbackCompletedToolCallIds: readonly string[] = [],
  expectedLastRecordUuid: string | null = null,
  isCancelled?: () => boolean,
): Promise<RehydratedTranscriptHistory> {
  const recording = config.getChatRecordingService();
  if (!recording) {
    throw new Error('Cannot rehydrate session without ChatRecordingService');
  }
  const records = await recording.readActiveTranscriptChain();
  if (isCancelled?.()) {
    return { fullHistory: [], completedToolCallIds: [] };
  }
  if (expectedLastRecordUuid !== null && records.length === 0) {
    throw new Error(
      `Cannot rehydrate hibernated session ${config.getSessionId()}: persisted transcript chain is empty`,
    );
  }
  if (
    expectedLastRecordUuid !== null &&
    !records.some((record) => record.uuid === expectedLastRecordUuid)
  ) {
    throw new Error(
      `Cannot rehydrate hibernated session ${config.getSessionId()}: persisted transcript chain no longer contains the hibernation anchor`,
    );
  }
  const restored = buildSessionHistoryFromConversation({ messages: records });
  // A fast compression keeps the startup reminder inside compressedHistory, so
  // the rebuilt history may already open with it; prepending would duplicate
  // the startup context and collapse the compressed-prefix accounting.
  const rebuilt = restored.apiHistory;
  await config.restoreSessionImages?.(rebuilt);
  if (isCancelled?.()) {
    return { fullHistory: [], completedToolCallIds: [] };
  }
  const fullHistory =
    getStartupContextLength(rebuilt) > 0 ? rebuilt : [...prelude, ...rebuilt];
  const llmClient = config.getLlmClient();
  if (!llmClient) {
    throw new Error('Cannot rehydrate session without initialized LlmClient');
  }
  llmClient.setHistory(fullHistory);
  const restoredIds = restored.completedToolCallIds ?? [];
  const completedToolCallIds =
    restoredIds.length > 0
      ? [...restoredIds]
      : [...fallbackCompletedToolCallIds];
  llmClient.getChat().setCompletedToolCallIds(completedToolCallIds);
  config
    .getMemoryManager?.()
    ?.restoreMemoryBodiesPresentInHistory?.(
      collectResidentMemoryBodies(fullHistory),
    );
  return { fullHistory, completedToolCallIds };
}

export class SessionHibernationController {
  private lastActivityAtMs: number;
  private activityGeneration = 0;
  private hibernatedState: HibernatedSnapshotState | undefined;
  private hibernationInFlight: Promise<SessionHibernationResult> | undefined;
  private rehydrationPromise: Promise<void> | undefined;
  private disposed = false;

  constructor(
    private readonly host: SessionHibernationHost,
    private readonly now: () => number = Date.now,
  ) {
    this.lastActivityAtMs = this.now();
  }

  get isHibernated(): boolean {
    return this.hibernatedState !== undefined;
  }

  touchActivity(): void {
    this.activityGeneration += 1;
    this.lastActivityAtMs = this.now();
  }

  /**
   * Called when external history is installed directly (e.g. `restoreHistory`),
   * superseding any hibernated state without reading disk.
   */
  markExternallyHydrated(): void {
    this.activityGeneration += 1;
    this.lastActivityAtMs = this.now();
    this.hibernatedState = undefined;
  }

  /**
   * Check whether a live session owns scheduled or background work that must
   * block hibernation, including active monitors and scheduled cron tasks.
   */
  static hasBlockingSessionWork(session: {
    collectActiveWorkHolds(options?: {
      includeScheduledTasks?: boolean;
    }): readonly unknown[];
    hasRunningBackgroundTasks(): boolean;
  }): boolean {
    return (
      session.hasRunningBackgroundTasks() ||
      session.collectActiveWorkHolds({ includeScheduledTasks: true }).length > 0
    );
  }

  dispose(): void {
    this.disposed = true;
    this.activityGeneration += 1;
    this.hibernatedState = undefined;
  }

  private checkIneligibilityReason(
    idleThresholdMs: number,
    nowMs: number,
  ): string | undefined {
    if (this.disposed || this.host.isDisposedOrClosing()) return 'disposed';
    if (this.hibernatedState) return 'already_hibernated';
    if (this.rehydrationPromise) return 'rehydrating';
    if (
      idleThresholdMs > 0 &&
      nowMs - this.lastActivityAtMs < idleThresholdMs
    ) {
      return 'not_idle_long_enough';
    }
    if (!this.host.isIdle()) return 'not_idle';
    if (this.host.hasScheduledOrBackgroundWork())
      return 'active_background_work';
    if (this.host.hasPendingPermission()) return 'pending_permission';
    if (this.host.hasPendingDeletedMessages())
      return 'pending_deleted_messages';
    if (this.host.shouldHintAskUserQuestionRestore()) {
      return 'pending_ask_user_question';
    }
    if (this.host.isWaitingForManagedConversationBinding()) {
      return 'pending_managed_binding';
    }
    if (this.host.hasPendingExternalAgentContext()) {
      // Waking replays the transcript while the record is still pending (or
      // still being written), splicing the same agent message into the prompt
      // a second time.
      return 'pending_external_agent_context';
    }
    if (this.host.hasPendingRecovery()) {
      // Recovery is derived from live history; emptying it would report a
      // continuable interrupted turn as clean.
      return 'pending_recovery';
    }
    return undefined;
  }

  async tryHibernate(
    idleThresholdMs: number = DEFAULT_ACP_IDLE_HIBERNATE_MS,
  ): Promise<SessionHibernationResult> {
    if (this.hibernationInFlight) {
      return { hibernated: false, reason: 'hibernate_in_flight' };
    }
    const nowMs = this.now();
    const ineligible = this.checkIneligibilityReason(idleThresholdMs, nowMs);
    if (ineligible) {
      return { hibernated: false, reason: ineligible };
    }

    const config = this.host.getConfig();
    const recording = config.getChatRecordingService();
    const llmClient = config.getLlmClient();
    if (!recording || !llmClient || !llmClient.isInitialized()) {
      return { hibernated: false, reason: 'missing_runtime_services' };
    }

    const preInfo = recording.getIdleHibernationInfo();
    if (!preInfo.canHibernate) {
      return { hibernated: false, reason: 'recorder_not_hibernatable' };
    }

    const chat = llmClient.getChat();
    const preHistory = chat.getHistoryShallow();
    const preStartupLen = getStartupContextLength(preHistory);
    if (
      preHistory.length <= preStartupLen &&
      preInfo.activeBranchRecordCount === 0
    ) {
      return { hibernated: false, reason: 'already_lightweight' };
    }

    const expectedGen = this.activityGeneration;
    const run = this.performHibernate(config, idleThresholdMs, expectedGen);
    this.hibernationInFlight = run;
    try {
      return await run;
    } finally {
      if (this.hibernationInFlight === run) {
        this.hibernationInFlight = undefined;
      }
    }
  }

  private async performHibernate(
    config: Config,
    idleThresholdMs: number,
    expectedGen: number,
  ): Promise<SessionHibernationResult> {
    const recording = config.getChatRecordingService();
    const llmClient = config.getLlmClient();
    if (!recording || !llmClient || !llmClient.isInitialized()) {
      return { hibernated: false, reason: 'missing_runtime_services' };
    }

    try {
      await recording.flush();
    } catch (error) {
      debugLogger.warn(
        `Skipping hibernation for ${this.host.getSessionId()}: flush failed:`,
        error,
      );
      return { hibernated: false, reason: 'flush_failed' };
    }

    const postInfo = recording.getIdleHibernationInfo();
    if (!postInfo.canHibernate || !postInfo.conversationFilePath) {
      return { hibernated: false, reason: 'recorder_not_hibernatable' };
    }

    try {
      const stat = await fs.stat(postInfo.conversationFilePath);
      if (!stat.isFile() || stat.size <= 0) {
        return { hibernated: false, reason: 'transcript_empty_or_missing' };
      }
    } catch {
      return { hibernated: false, reason: 'transcript_unreadable' };
    }

    // Re-check all eligibility guards synchronously after every await to
    // prevent hibernating a session that woke up during flush/stat.
    if (this.activityGeneration !== expectedGen) {
      return { hibernated: false, reason: 'activity_during_flush' };
    }
    const postIneligible = this.checkIneligibilityReason(
      idleThresholdMs,
      this.now(),
    );
    if (postIneligible) {
      return { hibernated: false, reason: postIneligible };
    }
    const finalInfo = recording.getIdleHibernationInfo();
    if (!finalInfo.canHibernate || !finalInfo.conversationFilePath) {
      return { hibernated: false, reason: 'recorder_not_hibernatable' };
    }

    const chat = llmClient.getChat();
    const history = chat.getHistoryShallow();
    const startupLen = getStartupContextLength(history);
    if (
      history.length <= startupLen &&
      finalInfo.activeBranchRecordCount === 0
    ) {
      return { hibernated: false, reason: 'already_lightweight' };
    }

    const prelude = history.slice(0, startupLen);
    const completedToolCallIds = [...chat.getCompletedToolCallIds()];
    // The startup prelude stays pinned in `prelude`, so it is not released.
    const releasedHistoryEntries = history.length - startupLen;

    chat.setHistory([]);
    const releasedBranchRecords = recording.releaseIdleBranchRecords();
    config.getBaseLlmClient?.()?.clearPerModelGeneratorCache?.();

    this.hibernatedState = {
      prelude,
      completedToolCallIds,
      conversationFilePath: finalInfo.conversationFilePath,
      expectedLastRecordUuid: finalInfo.lastRecordUuid,
    };

    debugLogger.debug(
      `Hibernated idle session ${this.host.getSessionId()}: released ${releasedHistoryEntries} history entries, ${releasedBranchRecords} branch records`,
    );

    return {
      hibernated: true,
      releasedHistoryEntries,
      releasedBranchRecords,
    };
  }

  async ensureHydrated(): Promise<void> {
    this.touchActivity();
    if (this.hibernationInFlight) {
      await this.hibernationInFlight.catch(() => undefined);
    }
    if (!this.hibernatedState && !this.rehydrationPromise) {
      return;
    }
    if (this.rehydrationPromise) {
      return this.rehydrationPromise;
    }

    const state = this.hibernatedState!;
    const rehydrate = (async () => {
      const isCancelled = (): boolean =>
        this.disposed || this.hibernatedState !== state;
      await rehydrateSessionHistoryFromTranscript(
        this.host.getConfig(),
        state.prelude,
        state.completedToolCallIds,
        state.expectedLastRecordUuid,
        isCancelled,
      );
      if (isCancelled()) return;
      this.hibernatedState = undefined;
      this.touchActivity();
      debugLogger.debug(
        `Rehydrated session ${this.host.getSessionId()} from ${state.conversationFilePath}`,
      );
    })();

    this.rehydrationPromise = rehydrate;
    try {
      await rehydrate;
    } finally {
      if (this.rehydrationPromise === rehydrate) {
        this.rehydrationPromise = undefined;
      }
    }
  }
}

export function resolveAcpHibernateIdleMsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[ACP_HIBERNATE_IDLE_MS_ENV]?.trim();
  if (!raw) return DEFAULT_ACP_IDLE_HIBERNATE_MS;
  const lowered = raw.toLowerCase();
  if (lowered === '0' || lowered === 'false' || lowered === 'off') {
    return 0;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_ACP_IDLE_HIBERNATE_MS;
  }
  return Math.floor(parsed);
}

export interface HibernatableSessionLike {
  readonly hibernation?: SessionHibernationController;
}

export interface IdleSessionHibernationManagerOptions {
  idleThresholdMs?: number;
  getSessions: () => Iterable<HibernatableSessionLike>;
}

export class IdleSessionHibernationManager {
  private readonly idleThresholdMs: number;
  private readonly sweepIntervalMs: number;
  private readonly getSessions: () => Iterable<HibernatableSessionLike>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private sweepInFlight = false;
  private disposed = false;

  constructor(options: IdleSessionHibernationManagerOptions) {
    this.idleThresholdMs =
      options.idleThresholdMs ?? resolveAcpHibernateIdleMsFromEnv();
    this.sweepIntervalMs =
      this.idleThresholdMs > 0
        ? Math.min(
            DEFAULT_ACP_HIBERNATE_SWEEP_MS,
            Math.max(100, Math.floor(this.idleThresholdMs / 2)),
          )
        : 0;
    this.getSessions = options.getSessions;
  }

  start(): void {
    if (this.disposed || this.timer || this.idleThresholdMs <= 0) {
      return;
    }
    this.timer = setInterval(() => {
      if (!isFirstTurnYieldActive()) void this.sweepOnce();
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  async sweepOnce(): Promise<number> {
    if (this.disposed || this.sweepInFlight || this.idleThresholdMs <= 0) {
      return 0;
    }
    this.sweepInFlight = true;
    let hibernatedCount = 0;
    try {
      const sessions = Array.from(this.getSessions());
      for (const session of sessions) {
        if (this.disposed) break;
        // Session-shaped stand-ins (test doubles, partially built sessions)
        // carry no controller; a sweep must never reject the interval callback.
        const controller = session?.hibernation;
        if (!controller) continue;
        const result = await controller
          .tryHibernate(this.idleThresholdMs)
          .catch(() => ({ hibernated: false }));
        if (result.hibernated) {
          hibernatedCount += 1;
        }
      }
    } finally {
      this.sweepInFlight = false;
    }
    return hibernatedCount;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
