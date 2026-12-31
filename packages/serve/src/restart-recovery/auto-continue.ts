/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { Application } from 'express';
import type { GlobalSettingsLayersSnapshot } from '@qwen-code/settings/config/settings.js';
import { appendPromptLedgerAutoContinueAttempt } from '@qwen-code/acp-bridge/promptLedger';
import { findRestorableAskUserQuestion } from '@qwen-code/qwen-code-core/core/ask-user-question-restore.js';
import { buildSessionRecoveryPlanFromApiHistory } from '@qwen-code/qwen-code-core/core/session-recovery.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  buildSessionHistoryFromConversation,
  getLastApiPromptCancellation,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isHiddenCatalogSource } from '../support/runtime/agent-session-source.js';
import { runWithConcurrency } from '../concurrency.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { HostMemorySnapshot } from '../host-memory-monitor.js';
import type { LoadAdmissionSnapshot } from '../load-admission.js';
import {
  notifyRestartRecoveryLedgerChanged,
  type RestartRecoveryCache,
} from '../restart-recovery-cache.js';
import {
  DEFAULT_RESTART_RECOVERY_WINDOW_MS,
  MAX_UNPLANNED_AUTO_CONTINUATIONS,
  isAutoContinuableInterruption,
  isPlannedRestartInterruption,
  readRestartRecoveryDetails,
  type RestartRecoveryItem,
} from '../restart-recovery-scan.js';
import {
  isPermanentRecoveryTranscriptFailure,
  readRecoveryTranscriptFingerprint,
  restoreColdSessionForRecoveryContinue,
  type RecoveryContinuePermanentFailureCache,
} from '../routes/session-restart-recovery-continue.js';
import { SessionArchivedError } from '../acp-session-bridge.js';
import {
  DaemonDrainingError,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import { restoreSessionCore } from '../server/session-restore.js';
import { getServeAppLifecycleController } from '../serve-app-lifecycle.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createRestartRecoverySettingsLoader,
  resolveRestartRecoveryAutoContinueConfig,
  type RestartRecoveryAutoContinueConfig,
} from './settings.js';

const AUTO_CONTINUE_ROUTE_LABEL = 'AUTO_CONTINUE restart-recovery';
const IN_FLIGHT_TIMESTAMP_SKEW_MS = 1_000;
const MAX_LOAD_DEFER_RETRIES = 3;
const DEFAULT_LOAD_RETRY_MIN_MS = 5_000;

export type RestartRecoveryAutoContinueAction =
  | 'continued'
  | 'skipped'
  | 'circuit_broken'
  | 'deferred'
  | 'failed';

export interface RestartRecoveryAutoContinueOutcome {
  readonly workspaceCwd: string;
  readonly sessionId: string;
  readonly action: RestartRecoveryAutoContinueAction;
  readonly reason: string;
  readonly interruptedPromptId?: string;
  readonly interruption?: string;
  readonly newPromptId?: string;
  readonly unplannedRecoveryCount?: number;
  readonly attempt?: number;
}

export interface RestartRecoveryAutoContinueRunSummary {
  readonly workspaceCwd: string;
  readonly skippedWorkspaceReason?: string;
  readonly outcomes: readonly RestartRecoveryAutoContinueOutcome[];
}

export interface RestartRecoverySessionInspection {
  readonly sourceTypes: string[];
  readonly loaded: boolean;
  readonly sourceUnknown: boolean;
}

export interface RestoredAutoContinueSession {
  readonly sessionId: string;
  readonly clientId?: string;
  readonly sourceType?: string;
}

export interface RestartRecoveryAutoContinueDeps {
  readonly workspaceRegistry: WorkspaceRegistry;
  readonly restartRecoveryCache: RestartRecoveryCache;
  readonly archiveCoordinator: Pick<SessionArchiveCoordinator, 'runSharedMany'>;
  readonly failureCache: RecoveryContinuePermanentFailureCache;
  readonly createSessionService: (runtime: WorkspaceRuntime) => SessionService;
  readonly inspectSession: (
    runtime: WorkspaceRuntime,
    sessionService: SessionService,
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<RestartRecoverySessionInspection>;
  readonly restoreSession: (params: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    historyPageSize: number | undefined;
    isCancelled: () => boolean;
  }) => Promise<
    | { kind: 'restored'; session: RestoredAutoContinueSession }
    | { kind: 'cancelled' }
  >;
  readonly onSessionRestored?: (event: {
    runtime: WorkspaceRuntime;
    workspaceCwd: string;
    sessionId: string;
  }) => void;
  readonly getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot | undefined;
  readonly getHostMemorySnapshot?: () => HostMemorySnapshot | undefined;
  readonly isDraining?: () => boolean;
  readonly daemonLog?: DaemonLogger;
  readonly resolveConfig?: (
    workspaceCwd: string,
  ) => RestartRecoveryAutoContinueConfig;
  readonly globalLayersSnapshot?: GlobalSettingsLayersSnapshot;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly now?: () => number;
  readonly minLoadRetryMs?: number;
  readonly maxLoadDeferRetries?: number;
}

export interface RestartRecoveryAutoContinueController {
  start(): void;
  stop(): void;
  scheduleWorkspace(entry: WorkspaceEntry): void;
  runWorkspaceNow(
    workspaceCwd: string,
  ): Promise<RestartRecoveryAutoContinueRunSummary>;
}

export function hasNewerUserMessageAfterInterruption(params: {
  records: readonly ChatRecord[];
  interruptedPromptId: string;
  interruptedAtMs: number;
  interruption: string;
  knownLedgerPromptIds: ReadonlySet<string>;
}): boolean {
  const {
    records,
    interruptedPromptId,
    interruptedAtMs,
    interruption,
    knownLedgerPromptIds,
  } = params;
  let interruptedRecordIndex = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i]!.daemonPromptId === interruptedPromptId) {
      interruptedRecordIndex = i;
      break;
    }
  }
  if (interruptedRecordIndex >= 0) {
    for (let i = interruptedRecordIndex + 1; i < records.length; i += 1) {
      const record = records[i]!;
      if (record.type === 'user' && record.subtype === undefined) {
        return true;
      }
    }
    return false;
  }

  let lastUserRecord: ChatRecord | undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    if (record.type === 'user' && record.subtype === undefined) {
      lastUserRecord = record;
      break;
    }
  }
  if (!lastUserRecord) return false;

  if (lastUserRecord.daemonPromptId !== undefined) {
    return (
      lastUserRecord.daemonPromptId !== interruptedPromptId &&
      !knownLedgerPromptIds.has(lastUserRecord.daemonPromptId)
    );
  }

  const userTs = Date.parse(lastUserRecord.timestamp);
  if (!Number.isFinite(userTs) || !Number.isFinite(interruptedAtMs)) {
    return false;
  }
  const skew = interruption === 'in_flight' ? IN_FLIGHT_TIMESTAMP_SKEW_MS : 0;
  return userTs > interruptedAtMs + skew;
}

export async function inspectTranscriptForAutoContinue(params: {
  sessionService: Pick<
    SessionService,
    'loadSession' | 'getChatsDirForArchiveState'
  >;
  sessionId: string;
  interruptedPromptId: string;
  interruptedAtMs: number;
  interruption: string;
  knownLedgerPromptIds: ReadonlySet<string>;
  failureCache?: RecoveryContinuePermanentFailureCache;
}): Promise<{ eligible: true } | { eligible: false; reason: string }> {
  const {
    sessionService,
    sessionId,
    interruptedPromptId,
    interruptedAtMs,
    interruption,
    knownLedgerPromptIds,
    failureCache,
  } = params;

  const activeDir = sessionService.getChatsDirForArchiveState('active');
  const transcriptPath = path.join(activeDir, `${sessionId}.jsonl`);
  if (failureCache) {
    const fingerprint = await readRecoveryTranscriptFingerprint(transcriptPath);
    if (fingerprint && failureCache.lookup(sessionId, fingerprint)) {
      return { eligible: false, reason: 'permanent_transcript_failure' };
    }
  }

  let loaded: Awaited<ReturnType<SessionService['loadSession']>>;
  try {
    loaded = await sessionService.loadSession(sessionId);
  } catch (error) {
    const permanent = isPermanentRecoveryTranscriptFailure(error);
    if (permanent) {
      if (failureCache) {
        const fingerprint =
          await readRecoveryTranscriptFingerprint(transcriptPath);
        if (fingerprint) {
          failureCache.record(sessionId, fingerprint, permanent);
        }
      }
      return { eligible: false, reason: 'permanent_transcript_failure' };
    }
    return { eligible: false, reason: 'transcript_unreadable' };
  }

  if (!loaded) {
    return { eligible: false, reason: 'transcript_missing' };
  }

  const records = loaded.conversation.messages;
  if (
    hasNewerUserMessageAfterInterruption({
      records,
      interruptedPromptId,
      interruptedAtMs,
      interruption,
      knownLedgerPromptIds,
    })
  ) {
    return { eligible: false, reason: 'newer_user_message' };
  }

  const { apiHistory, completedToolCallIds, trailingSystemNotifications } =
    buildSessionHistoryFromConversation({
      messages: records,
    });
  const lastApiEntry = apiHistory[apiHistory.length - 1];
  if (findRestorableAskUserQuestion(lastApiEntry) !== undefined) {
    return { eligible: false, reason: 'awaiting_user_input' };
  }

  if (
    getLastApiPromptCancellation(
      apiHistory,
      records,
      trailingSystemNotifications,
    ) !== undefined
  ) {
    return { eligible: false, reason: 'user_cancelled' };
  }

  const plan = buildSessionRecoveryPlanFromApiHistory({
    sessionId,
    apiHistory,
    completedToolCallIds,
    trailingSystemNotifications,
    options: { allowAutoContinue: true },
  });
  if (plan.kind === 'degraded_history') {
    return { eligible: false, reason: 'degraded_history' };
  }
  if (plan.kind === 'clean' || !plan.canContinue) {
    return { eligible: false, reason: 'not_continuable' };
  }
  if (plan.kind === 'interrupted_turn') {
    return { eligible: false, reason: 'tool_turn_confirmation_required' };
  }
  return { eligible: true };
}

function checkHostPressureGate(deps: {
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot | undefined;
  getHostMemorySnapshot?: () => HostMemorySnapshot | undefined;
}): 'host_overloaded' | 'memory_pressure' | undefined {
  const loadSnapshot = deps.getLoadAdmissionSnapshot?.();
  if (loadSnapshot?.overloaded === true) {
    return 'host_overloaded';
  }
  const memorySnapshot = deps.getHostMemorySnapshot?.();
  if (
    memorySnapshot !== undefined &&
    (memorySnapshot.level === 'warning' || memorySnapshot.level === 'critical')
  ) {
    return 'memory_pressure';
  }
  return undefined;
}

class AutoContinueSkipError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'AutoContinueSkipError';
  }
}

function isAlreadyLiveRestoreError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; name?: unknown };
  return (
    candidate.code === 'session_already_open' ||
    candidate.code === 'already_live' ||
    candidate.name === 'SessionAlreadyOpenError'
  );
}

export function createRestartRecoveryAutoContinueController(
  deps: RestartRecoveryAutoContinueDeps,
): RestartRecoveryAutoContinueController {
  const resolveConfig =
    deps.resolveConfig ??
    ((workspaceCwd: string) =>
      resolveRestartRecoveryAutoContinueConfig(
        workspaceCwd,
        createRestartRecoverySettingsLoader(
          deps.environment ?? {},
          deps.globalLayersSnapshot,
        ),
      ));
  const now = deps.now ?? (() => Date.now());
  const minLoadRetryMs = deps.minLoadRetryMs ?? DEFAULT_LOAD_RETRY_MIN_MS;
  const maxLoadDeferRetries =
    deps.maxLoadDeferRetries ?? MAX_LOAD_DEFER_RETRIES;

  let started = false;
  let stopped = false;
  let unsubscribeRegistry: (() => void) | undefined;

  const timersByWorkspace = new Map<string, ReturnType<typeof setTimeout>>();
  const activeRunsByWorkspace = new Map<
    string,
    Promise<RestartRecoveryAutoContinueRunSummary>
  >();
  const abortControllers = new Set<AbortController>();
  const attemptedIdempotencyKeys = new Set<string>();

  const logOutcome = (outcome: RestartRecoveryAutoContinueOutcome): void => {
    const payload = {
      workspaceCwd: outcome.workspaceCwd,
      sessionId: outcome.sessionId,
      action: outcome.action,
      reason: outcome.reason,
      ...(outcome.interruptedPromptId !== undefined
        ? { interruptedPromptId: outcome.interruptedPromptId }
        : {}),
      ...(outcome.interruption !== undefined
        ? { interruption: outcome.interruption }
        : {}),
      ...(outcome.newPromptId !== undefined
        ? { newPromptId: outcome.newPromptId }
        : {}),
      ...(outcome.unplannedRecoveryCount !== undefined
        ? { unplannedRecoveryCount: outcome.unplannedRecoveryCount }
        : {}),
      ...(outcome.attempt !== undefined ? { attempt: outcome.attempt } : {}),
    };
    if (
      outcome.action === 'circuit_broken' ||
      outcome.action === 'deferred' ||
      outcome.action === 'failed'
    ) {
      deps.daemonLog?.warn('restart recovery auto-continue', payload);
    } else {
      deps.daemonLog?.info('restart recovery auto-continue', payload);
    }
  };

  const clearWorkspaceTimer = (workspaceCwd: string): void => {
    const existing = timersByWorkspace.get(workspaceCwd);
    if (existing !== undefined) {
      clearTimeout(existing);
      timersByWorkspace.delete(workspaceCwd);
    }
  };

  const scheduleDelayedRun = (
    workspaceCwd: string,
    delayMs: number,
    deferAttempt: number,
  ): void => {
    if (stopped) return;
    clearWorkspaceTimer(workspaceCwd);
    const timer = setTimeout(() => {
      timersByWorkspace.delete(workspaceCwd);
      if (stopped) return;
      void runWorkspaceInternal(workspaceCwd, deferAttempt).catch((error) => {
        deps.daemonLog?.warn('restart recovery auto-continue run failed', {
          workspaceCwd,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, delayMs);
    timer.unref?.();
    timersByWorkspace.set(workspaceCwd, timer);
  };

  const isEligibleWorkspaceEntry = (
    entry: WorkspaceEntry | undefined,
  ):
    | { ok: true; entry: WorkspaceEntry; runtime: WorkspaceRuntime }
    | { ok: false; reason: string } => {
    if (
      !entry ||
      entry.internal ||
      entry.state !== 'active' ||
      !entry.current
    ) {
      return { ok: false, reason: 'workspace_not_active' };
    }
    const runtime = entry.current.runtime;
    if (runtime.routeFileSystemFactory?.sshWorkspace) {
      return { ok: false, reason: 'workspace_ssh_unsupported' };
    }
    if (!runtime.trusted) {
      return { ok: false, reason: 'workspace_untrusted' };
    }
    return { ok: true, entry, runtime };
  };

  const processCandidate = async (params: {
    entry: WorkspaceEntry;
    runtime: WorkspaceRuntime;
    generationId: number;
    sessionService: SessionService;
    item: RestartRecoveryItem;
    signal: AbortSignal;
  }): Promise<RestartRecoveryAutoContinueOutcome> => {
    const { entry, runtime, generationId, sessionService, item, signal } =
      params;
    const workspaceCwd = runtime.workspaceCwd;
    const sessionId = item.sessionId;
    const skipped = (
      reason: string,
      ctx?: {
        interruptedPromptId?: string;
        interruption?: string;
        attempt?: number;
      },
    ): RestartRecoveryAutoContinueOutcome => ({
      workspaceCwd,
      sessionId,
      action: 'skipped',
      reason,
      ...ctx,
    });
    const isCurrent = (): boolean =>
      !stopped &&
      deps.isDraining?.() !== true &&
      entry.state === 'active' &&
      runtime.trusted &&
      entry.current?.generationId === generationId &&
      entry.current.runtime === runtime &&
      entry.current.guard.closed !== true;

    if (!isCurrent()) {
      return skipped('workspace_not_active');
    }

    const hostPressure = checkHostPressureGate(deps);
    if (hostPressure !== undefined) {
      return {
        workspaceCwd,
        sessionId,
        action: 'deferred',
        reason: hostPressure,
        interruption: item.interruption,
      };
    }

    const runLocked = async (): Promise<RestartRecoveryAutoContinueOutcome> => {
      if (!isCurrent()) {
        return skipped('workspace_not_active');
      }

      const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
      const details = await readRestartRecoveryDetails(ledgerPath, signal);
      if (
        details.state.kind !== 'interrupted' ||
        !details.interruptedPromptId
      ) {
        return skipped(
          details.state.kind === 'settled'
            ? 'session_progressed'
            : 'no_evidence',
        );
      }

      const interruption = details.state.interruption;
      const interruptedPromptId = details.interruptedPromptId;
      const ctx = { interruptedPromptId, interruption };
      const planned = isPlannedRestartInterruption(interruption);

      if (!isAutoContinuableInterruption(interruption)) {
        return skipped('ineligible_interruption', ctx);
      }

      if (!planned && details.autoContinueCircuitBroken) {
        return {
          workspaceCwd,
          sessionId,
          action: 'circuit_broken',
          reason: 'crash_loop_limit_reached',
          ...ctx,
          unplannedRecoveryCount: details.unplannedRecoveryCount,
        };
      }

      const idempotencyKey = `${workspaceCwd}\0${sessionId}\0${interruptedPromptId}`;
      if (
        details.autoContinueAlreadyAttempted ||
        attemptedIdempotencyKeys.has(idempotencyKey)
      ) {
        return skipped('already_attempted', ctx);
      }

      if (details.awaitingUserInput) {
        return skipped('awaiting_user_input', ctx);
      }

      const [activeItem, archivedItem] = await Promise.all([
        sessionService
          .getSessionListItem(sessionId, 'active')
          .catch(() => undefined),
        sessionService
          .getSessionListItem(sessionId, 'archived')
          .catch(() => undefined),
      ]);
      if (archivedItem !== undefined || activeItem === undefined) {
        return skipped(
          archivedItem !== undefined ? 'session_archived' : 'session_missing',
          ctx,
        );
      }

      const inspection = await deps.inspectSession(
        runtime,
        sessionService,
        sessionId,
        signal,
      );
      if (!isCurrent()) {
        return skipped('workspace_not_active', ctx);
      }
      if (inspection.loaded) {
        return skipped('session_already_active', ctx);
      }
      if (
        inspection.sourceUnknown ||
        inspection.sourceTypes.some(isHiddenCatalogSource)
      ) {
        return skipped('ineligible_source', ctx);
      }

      const transcriptCheck = await inspectTranscriptForAutoContinue({
        sessionService,
        sessionId,
        interruptedPromptId,
        interruptedAtMs: Date.parse(details.state.lastActivityAt),
        interruption,
        knownLedgerPromptIds: details.knownPromptIds,
        failureCache: deps.failureCache,
      });
      if (!transcriptCheck.eligible) {
        return skipped(transcriptCheck.reason, ctx);
      }

      const pressureBeforeRestore = checkHostPressureGate(deps);
      if (pressureBeforeRestore !== undefined) {
        return {
          workspaceCwd,
          sessionId,
          action: 'deferred',
          reason: pressureBeforeRestore,
          ...ctx,
        };
      }

      const isCancelled = (): boolean => signal.aborted || !isCurrent();
      let restored: RestoredAutoContinueSession;
      try {
        const outcome = await restoreColdSessionForRecoveryContinue({
          sessionId,
          activeChatsDir: sessionService.getChatsDirForArchiveState('active'),
          route: AUTO_CONTINUE_ROUTE_LABEL,
          workspaceId: entry.workspaceId,
          daemonLog: deps.daemonLog,
          failureCache: deps.failureCache,
          isCancelled,
          restoreFor: (historyPageSize) =>
            deps.restoreSession({
              runtime,
              sessionId,
              historyPageSize,
              isCancelled,
            }),
        });
        if (outcome.kind === 'short_circuited') {
          return skipped('permanent_transcript_failure', ctx);
        }
        if (outcome.kind === 'cancelled') {
          return skipped('cancelled', ctx);
        }
        restored = outcome.session;
      } catch (error) {
        if (error instanceof SessionArchivedError) {
          return skipped('session_archived', ctx);
        }
        if (isAlreadyLiveRestoreError(error)) {
          return skipped('session_already_active', ctx);
        }
        if (isPermanentRecoveryTranscriptFailure(error)) {
          return skipped('permanent_transcript_failure', ctx);
        }
        return {
          workspaceCwd,
          sessionId,
          action: 'failed',
          reason:
            error instanceof Error && error.message
              ? `restore_failed:${error.message}`
              : 'restore_failed',
          ...ctx,
        };
      }

      const restoreAttachment =
        restored.clientId !== undefined
          ? { sessionId: restored.sessionId, clientId: restored.clientId }
          : undefined;
      let closeIdleRestored = true;

      try {
        if (!isCurrent()) {
          return skipped('workspace_not_active', ctx);
        }
        if (
          restored.sourceType !== undefined &&
          isHiddenCatalogSource(restored.sourceType)
        ) {
          return skipped('ineligible_source', ctx);
        }

        const assertLiveSessionEligible = (): void => {
          if (!isCurrent()) {
            throw new DaemonDrainingError();
          }
          const summary = runtime.bridge.getSessionSummary(sessionId);
          if (isHiddenCatalogSource(summary.sourceType)) {
            throw new AutoContinueSkipError('ineligible_source');
          }
          if (
            summary.hasActivePrompt ||
            (summary.pendingPromptCount ?? 0) > 0 ||
            summary.clientCount > (restoreAttachment !== undefined ? 1 : 0)
          ) {
            throw new AutoContinueSkipError('session_already_active');
          }
          if (
            summary.isWaitingForPermission ||
            summary.isWaitingForUserQuestion ||
            (summary.pendingInteractionCount ?? 0) > 0
          ) {
            throw new AutoContinueSkipError('awaiting_user_input');
          }
        };

        // `assertCanDispatch` runs inside prompt admission after the bridge has
        // already counted the newly admitted prompt in `pendingPromptCount`, so
        // it must not re-check active/pending counts that our own dispatch sets.
        const assertDispatchPreconditions = (): void => {
          if (!isCurrent()) {
            throw new DaemonDrainingError();
          }
          const summary = runtime.bridge.getSessionSummary(sessionId);
          if (isHiddenCatalogSource(summary.sourceType)) {
            throw new AutoContinueSkipError('ineligible_source');
          }
          if (summary.clientCount > (restoreAttachment !== undefined ? 1 : 0)) {
            throw new AutoContinueSkipError('session_already_active');
          }
          if (
            summary.isWaitingForPermission ||
            summary.isWaitingForUserQuestion ||
            (summary.pendingInteractionCount ?? 0) > 0
          ) {
            throw new AutoContinueSkipError('awaiting_user_input');
          }
        };

        assertLiveSessionEligible();

        const context = await runtime.bridge.getSessionContextStatus(sessionId);
        const recovery = context.recovery;
        if (!recovery || !recovery.canContinue) {
          return skipped(
            recovery?.kind === 'degraded_history'
              ? 'degraded_history'
              : 'not_continuable',
            ctx,
          );
        }
        if (recovery.cancellationConfirmationId !== undefined) {
          return skipped('cancellation_confirmation_required', ctx);
        }
        if (recovery.kind !== 'interrupted_prompt') {
          return skipped('tool_turn_confirmation_required', ctx);
        }

        // Final synchronous idempotency + TOCTOU check before write-ahead mark.
        const latestDetails = await readRestartRecoveryDetails(
          ledgerPath,
          signal,
        );
        if (
          latestDetails.state.kind !== 'interrupted' ||
          latestDetails.interruptedPromptId !== interruptedPromptId
        ) {
          return skipped('session_progressed', ctx);
        }
        if (
          latestDetails.autoContinueAlreadyAttempted ||
          attemptedIdempotencyKeys.has(idempotencyKey)
        ) {
          return skipped('already_attempted', ctx);
        }
        if (latestDetails.awaitingUserInput) {
          return skipped('awaiting_user_input', ctx);
        }
        if (!planned && latestDetails.autoContinueCircuitBroken) {
          return {
            workspaceCwd,
            sessionId,
            action: 'circuit_broken',
            reason: 'crash_loop_limit_reached',
            ...ctx,
            unplannedRecoveryCount: latestDetails.unplannedRecoveryCount,
          };
        }

        assertLiveSessionEligible();

        const attemptNumber = planned
          ? 0
          : latestDetails.unplannedRecoveryCount + 1;
        // Write-ahead idempotency & crash-loop attempt record: must succeed on
        // disk before marking in-memory or dispatching continueSession so a
        // crash mid-dispatch never causes duplicate continuation, and a
        // transient disk error never poisons in-memory deduplication.
        try {
          appendPromptLedgerAutoContinueAttempt(ledgerPath, {
            promptId: interruptedPromptId,
            cause: interruption,
            attempt: attemptNumber,
            at: now(),
          });
          attemptedIdempotencyKeys.add(idempotencyKey);
          notifyRestartRecoveryLedgerChanged(ledgerPath);
        } catch {
          return {
            workspaceCwd,
            sessionId,
            action: 'failed',
            reason: 'ledger_write_failed',
            ...ctx,
          };
        }

        const newPromptId = randomUUID();
        const result = await runtime.bridge.continueSession(sessionId, {
          promptId: newPromptId,
          expectedInterruption: 'interrupted_prompt',
          assertCanContinue: assertLiveSessionEligible,
          assertCanDispatch: assertDispatchPreconditions,
          requireDispatchAck: true,
        });
        if (!result.accepted) {
          return skipped(result.reason ?? 'rejected', {
            ...ctx,
            attempt: attemptNumber,
          });
        }

        closeIdleRestored = false;
        try {
          deps.onSessionRestored?.({
            runtime,
            workspaceCwd,
            sessionId: restored.sessionId,
          });
        } catch (err) {
          deps.daemonLog?.warn(
            `session restored hook failed for ${restored.sessionId}: ${String(err)}`,
          );
        }
        return {
          workspaceCwd,
          sessionId,
          action: 'continued',
          reason: planned ? 'planned_restart' : 'unplanned_crash',
          ...ctx,
          newPromptId: result.promptId ?? newPromptId,
          unplannedRecoveryCount: planned
            ? 0
            : latestDetails.unplannedRecoveryCount,
          attempt: attemptNumber,
        };
      } catch (error) {
        if (error instanceof AutoContinueSkipError) {
          return skipped(error.reason, ctx);
        }
        throw error;
      } finally {
        if (restoreAttachment !== undefined) {
          await runtime.bridge
            .detachClient(
              restoreAttachment.sessionId,
              restoreAttachment.clientId,
            )
            .catch(() => {});
        }
        if (closeIdleRestored) {
          try {
            const summary = runtime.bridge.getSessionSummary(sessionId);
            if (
              !summary.hasActivePrompt &&
              (summary.pendingPromptCount ?? 0) === 0 &&
              summary.clientCount === 0
            ) {
              await runtime.bridge.closeSession(sessionId).catch(() => {});
            }
          } catch {
            // Session already closed or not present.
          }
        }
      }
    };

    try {
      return await deps.archiveCoordinator.runSharedMany(
        [sessionId],
        runLocked,
      );
    } catch (error) {
      if (error instanceof DaemonDrainingError) {
        return skipped('daemon_draining', { interruption: item.interruption });
      }
      if (error instanceof SessionArchivedError) {
        return skipped('session_archived', { interruption: item.interruption });
      }
      if (error instanceof AutoContinueSkipError) {
        return skipped(error.reason, { interruption: item.interruption });
      }
      return {
        workspaceCwd,
        sessionId,
        action: 'failed',
        reason:
          error instanceof Error && error.message
            ? error.message
            : 'unexpected_error',
        interruption: item.interruption,
      };
    }
  };

  const runWorkspaceInternal = async (
    workspaceCwd: string,
    deferAttempt: number,
  ): Promise<RestartRecoveryAutoContinueRunSummary> => {
    const existingRun = activeRunsByWorkspace.get(workspaceCwd);
    if (existingRun) return existingRun;

    const runPromise =
      (async (): Promise<RestartRecoveryAutoContinueRunSummary> => {
        if (stopped || deps.isDraining?.() === true) {
          return {
            workspaceCwd,
            skippedWorkspaceReason: 'daemon_stopped',
            outcomes: [],
          };
        }

        const entry =
          deps.workspaceRegistry.getEntryByWorkspaceCwd(workspaceCwd);
        const eligibility = isEligibleWorkspaceEntry(entry);
        if (!eligibility.ok) {
          deps.daemonLog?.info(
            'restart recovery auto-continue workspace skipped',
            {
              workspaceCwd,
              reason: eligibility.reason,
            },
          );
          return {
            workspaceCwd,
            skippedWorkspaceReason: eligibility.reason,
            outcomes: [],
          };
        }

        const config = resolveConfig(workspaceCwd);
        if (config.failClosedReason !== undefined) {
          deps.daemonLog?.warn(
            'restart recovery auto-continue disabled (fail-closed settings error)',
            {
              workspaceCwd,
              reason: config.failClosedReason,
              errors: config.errorMessages,
            },
          );
          return {
            workspaceCwd,
            skippedWorkspaceReason: config.failClosedReason,
            outcomes: [],
          };
        }
        if (!config.autoContinue) {
          return {
            workspaceCwd,
            skippedWorkspaceReason: 'disabled',
            outcomes: [],
          };
        }

        const hostPressure = checkHostPressureGate(deps);
        if (hostPressure !== undefined) {
          deps.daemonLog?.warn(
            'restart recovery auto-continue deferred by host pressure',
            {
              workspaceCwd,
              reason: hostPressure,
              deferAttempt,
              maxLoadDeferRetries,
            },
          );
          if (deferAttempt < maxLoadDeferRetries) {
            scheduleDelayedRun(
              workspaceCwd,
              Math.max(config.cooldownMs, minLoadRetryMs),
              deferAttempt + 1,
            );
          }
          return {
            workspaceCwd,
            skippedWorkspaceReason: hostPressure,
            outcomes: [],
          };
        }

        const { entry: activeEntry, runtime } = eligibility;
        const generationId = activeEntry.current!.generationId;
        const controller = new AbortController();
        abortControllers.add(controller);
        try {
          const sessionService = deps.createSessionService(runtime);
          const sinceMs = now() - DEFAULT_RESTART_RECOVERY_WINDOW_MS;
          const items = await deps.restartRecoveryCache.scan({
            sessionService,
            sinceMs,
            signal: controller.signal,
          });
          if (items.length === 0) {
            return { workspaceCwd, outcomes: [] };
          }

          let deferredByPressure = false;
          const outcomes = new Array<RestartRecoveryAutoContinueOutcome>(
            items.length,
          );
          await runWithConcurrency(
            items,
            config.maxConcurrency,
            async (item, index) => {
              const outcome = await processCandidate({
                entry: activeEntry,
                runtime,
                generationId,
                sessionService,
                item,
                signal: controller.signal,
              });
              if (outcome.action === 'deferred') {
                deferredByPressure = true;
              }
              logOutcome(outcome);
              outcomes[index] = outcome;
            },
          );

          if (deferredByPressure && deferAttempt < maxLoadDeferRetries) {
            scheduleDelayedRun(
              workspaceCwd,
              Math.max(config.cooldownMs, minLoadRetryMs),
              deferAttempt + 1,
            );
          }

          return { workspaceCwd, outcomes };
        } finally {
          abortControllers.delete(controller);
        }
      })();

    activeRunsByWorkspace.set(workspaceCwd, runPromise);
    try {
      return await runPromise;
    } finally {
      if (activeRunsByWorkspace.get(workspaceCwd) === runPromise) {
        activeRunsByWorkspace.delete(workspaceCwd);
      }
    }
  };

  const scheduleWorkspace = (entry: WorkspaceEntry): void => {
    if (stopped) return;
    const eligibility = isEligibleWorkspaceEntry(entry);
    if (!eligibility.ok) {
      return;
    }

    const config = resolveConfig(entry.workspaceCwd);
    if (config.failClosedReason !== undefined) {
      deps.daemonLog?.warn(
        'restart recovery auto-continue disabled (fail-closed settings error)',
        {
          workspaceCwd: entry.workspaceCwd,
          reason: config.failClosedReason,
          errors: config.errorMessages,
        },
      );
      return;
    }
    if (!config.autoContinue) {
      return;
    }
    scheduleDelayedRun(entry.workspaceCwd, config.cooldownMs, 0);
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      unsubscribeRegistry = deps.workspaceRegistry.onRuntimeActivated?.(
        (entry) => {
          scheduleWorkspace(entry);
        },
      );
      for (const entry of deps.workspaceRegistry.listEntries?.() ?? []) {
        scheduleWorkspace(entry);
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      unsubscribeRegistry?.();
      unsubscribeRegistry = undefined;
      for (const timer of timersByWorkspace.values()) {
        clearTimeout(timer);
      }
      timersByWorkspace.clear();
      for (const controller of abortControllers) {
        controller.abort();
      }
      abortControllers.clear();
    },
    scheduleWorkspace,
    runWorkspaceNow(workspaceCwd: string) {
      clearWorkspaceTimer(workspaceCwd);
      return runWorkspaceInternal(workspaceCwd, 0);
    },
  };
}

type RestoreSessionCoreInput = Parameters<typeof restoreSessionCore>[0];

export function createColdRecoverySessionRestorer(shared: {
  readonly archiveCoordinator: RestoreSessionCoreInput['archiveCoordinator'];
  readonly requestedSessionIdAdmission: RestoreSessionCoreInput['requestedSessionIdAdmission'];
  readonly captureRuntimeGenerationAssertion: (
    runtime: WorkspaceRuntime,
  ) => RestoreSessionCoreInput['assertRuntimeGenerationOpen'];
  readonly daemonLog: RestoreSessionCoreInput['daemonLog'];
  readonly materializeLiveConversationDirectory: RestoreSessionCoreInput['materializeLiveConversationDirectory'];
  readonly executionSandbox?: RestoreSessionCoreInput['executionSandbox'];
}): (params: {
  runtime: WorkspaceRuntime;
  sessionId: string;
  historyPageSize: number | undefined;
  isCancelled: () => boolean;
}) => ReturnType<typeof restoreSessionCore> {
  return ({ runtime, sessionId, historyPageSize, isCancelled }) =>
    restoreSessionCore({
      action: 'load',
      runtime,
      workspaceCwd: runtime.workspaceCwd,
      sessionId,
      archiveCoordinator: shared.archiveCoordinator,
      requestedSessionIdAdmission: shared.requestedSessionIdAdmission,
      assertRuntimeGenerationOpen:
        shared.captureRuntimeGenerationAssertion(runtime),
      daemonLog: shared.daemonLog,
      materializeLiveConversationDirectory:
        shared.materializeLiveConversationDirectory,
      historyPageSize,
      liveReplayMode: undefined,
      compactedReplayMode: undefined,
      clientId: undefined,
      approvalMode: undefined,
      restoreSource: {},
      isCancelled,
      executionSandbox: shared.executionSandbox,
    });
}

export function attachRestartRecoveryAutoContinue(
  app: Application,
  deps: RestartRecoveryAutoContinueDeps,
): RestartRecoveryAutoContinueController {
  const controller = createRestartRecoveryAutoContinueController(deps);
  try {
    getServeAppLifecycleController(app).addAppDrain(async () => {
      controller.stop();
    });
  } catch {
    // Direct test apps without createServeApp lifecycle still attach cleanly.
  }
  app.locals['restartRecoveryAutoContinue'] = controller;
  controller.start();
  return controller;
}

export { MAX_UNPLANNED_AUTO_CONTINUATIONS };
