/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { APPROVAL_MODES } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { SessionNotFoundError } from '../bridgeErrors.js';
import { BridgeTimeoutError, SERVE_CONTROL_EXT_METHODS } from '../status.js';
import type { SessionApprovalModeGuard } from '../bridgeTypes.js';

const KNOWN_MODE_IDS: ReadonlySet<string> = new Set(APPROVAL_MODES);

export const APPROVAL_MODE_CHANGED_DELEGATION_ERROR =
  'The session approval mode changed during delegation. Retry the launch.';

const MAX_APPROVAL_MODE_HISTORY_ENTRIES = 4096;

export interface ApprovalModeReloadCounter {
  generation: number;
  inFlight: number;
}

export interface ApprovalModeGuardedEntry {
  currentApprovalMode?: string;
  planExecutionMode?: string;
  terminationPending?: boolean;
  approvalModeRoundtripInFlight?: boolean;
  approvalModePublishGeneration: number;
}

interface SessionApprovalModeHistory {
  lastObservedMode: string | undefined;
  lastObservedPlanExecutionMode: string | undefined;
  confirmedReloadGeneration?: number;
  changeGeneration: number;
  terminationGeneration: number;
}

export interface ApprovalModeGuardTrackerDeps<
  TEntry extends ApprovalModeGuardedEntry,
> {
  hasLiveEntry(sessionId: string): boolean;
  getLiveEntry(sessionId: string): TEntry | undefined;
  assertLiveEntry(sessionId: string, entry: TEntry): ApprovalModeReloadCounter;
  assertBridgeActive(): void;
  readContext(entry: TEntry): Promise<unknown>;
  applyMode(
    entry: TEntry,
    payload: {
      previous: string;
      next: string;
      persisted: boolean;
      planExecutionMode?: string;
    },
  ): void;
  invalidateContext(entry: TEntry): void;
}

// Only failures thrown before any state mutation may keep queued guards alive:
// trust-gate refusals, unknown method, and auth rejection. Invalid-params can
// follow partial multi-step changes and internal errors may follow a write.
function isAtomicModeRefusal(cause: unknown): boolean {
  if (!(cause instanceof RequestError)) return false;
  if (cause.code === -32601 || cause.code === -32000) return true;
  return (
    cause.code === -32003 &&
    (cause.data as { errorKind?: unknown } | undefined)?.errorKind ===
      'trust_gate'
  );
}

export function createApprovalModeGuardTracker<
  TEntry extends ApprovalModeGuardedEntry,
>(deps: ApprovalModeGuardTrackerDeps<TEntry>) {
  const workspaceReload: ApprovalModeReloadCounter = {
    generation: 0,
    inFlight: 0,
  };
  const historyBySession = new Map<string, SessionApprovalModeHistory>();
  const pendingLateRoundtrips = new Map<string, number>();

  const getOrCreateHistory = (
    sessionId: string,
    initialMode: string | undefined,
    initialPlanExecutionMode: string | undefined,
  ): SessionApprovalModeHistory => {
    const existing = historyBySession.get(sessionId);
    if (existing) {
      historyBySession.delete(sessionId);
      historyBySession.set(sessionId, existing);
      return existing;
    }
    const created: SessionApprovalModeHistory = {
      lastObservedMode: initialMode,
      lastObservedPlanExecutionMode: initialPlanExecutionMode,
      changeGeneration: 0,
      terminationGeneration: 0,
    };
    historyBySession.set(sessionId, created);
    if (historyBySession.size > MAX_APPROVAL_MODE_HISTORY_ENTRIES) {
      for (const [id] of historyBySession) {
        if (id === sessionId || deps.hasLiveEntry(id)) continue;
        historyBySession.delete(id);
        if (historyBySession.size <= MAX_APPROVAL_MODE_HISTORY_ENTRIES) break;
      }
    }
    return created;
  };

  return {
    async trackReload<T>(
      channelReload: ApprovalModeReloadCounter,
      request: Promise<T>,
    ): Promise<T> {
      channelReload.generation++;
      channelReload.inFlight++;
      workspaceReload.generation++;
      workspaceReload.inFlight++;
      try {
        return await request;
      } finally {
        channelReload.inFlight--;
        workspaceReload.inFlight--;
      }
    },

    recordOfflineWorkspaceReload(
      method: string,
      params: Record<string, unknown> | undefined,
    ): void {
      if (
        method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
        params?.['generatedUiOnly'] !== true &&
        params?.['modelPreferencesOnly'] !== true
      ) {
        workspaceReload.generation++;
      }
    },

    recordMode(
      sessionId: string,
      mode: string | undefined,
      planExecutionMode: string | undefined,
    ): void {
      const history = historyBySession.get(sessionId);
      if (
        history &&
        (history.lastObservedMode !== mode ||
          history.lastObservedPlanExecutionMode !== planExecutionMode)
      ) {
        history.changeGeneration++;
        history.lastObservedMode = mode;
        history.lastObservedPlanExecutionMode = planExecutionMode;
      }
    },

    recordAbortedRoundtrip(sessionId: string): void {
      const history = historyBySession.get(sessionId);
      if (history) history.changeGeneration++;
    },

    recordClosed(sessionId: string, terminated: boolean): void {
      if (terminated) this.recordTermination(sessionId);
      const live = deps.getLiveEntry(sessionId);
      if (live?.approvalModeRoundtripInFlight)
        this.recordAbortedRoundtrip(sessionId);
    },

    recordFailure(
      sessionId: string,
      cause: unknown,
      request: Promise<unknown> | undefined,
    ): void {
      if (isAtomicModeRefusal(cause)) return;
      this.recordAbortedRoundtrip(sessionId);
      if (request && cause instanceof BridgeTimeoutError) {
        this.trackLateRoundtrip(sessionId, request);
      }
    },

    // A timed-out switch still applies in the child without a mode event. Block
    // guards on this session until a direct read confirms the child's mode.
    trackLateRoundtrip(sessionId: string, request: Promise<unknown>): void {
      pendingLateRoundtrips.set(
        sessionId,
        (pendingLateRoundtrips.get(sessionId) ?? 0) + 1,
      );
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(watchdog);
        const remaining = (pendingLateRoundtrips.get(sessionId) ?? 1) - 1;
        if (remaining <= 0) pendingLateRoundtrips.delete(sessionId);
        else pendingLateRoundtrips.set(sessionId, remaining);
      };
      const reconcileOnce = async (): Promise<boolean> => {
        const current = deps.getLiveEntry(sessionId);
        if (!current) return true;
        try {
          const raw = (await deps.readContext(current)) as
            | {
                state?: {
                  modes?: {
                    currentModeId?: unknown;
                    _meta?: Record<string, unknown>;
                  };
                };
              }
            | undefined;
          if (deps.getLiveEntry(sessionId) !== current) return false;
          const mode = raw?.state?.modes?.currentModeId;
          if (typeof mode !== 'string' || !KNOWN_MODE_IDS.has(mode))
            return false;
          const selected = raw?.state?.modes?._meta?.['planExecutionMode'];
          const planExec =
            mode === 'plan' &&
            typeof selected === 'string' &&
            selected !== 'plan' &&
            KNOWN_MODE_IDS.has(selected)
              ? selected
              : undefined;
          if (
            mode !== current.currentApprovalMode ||
            planExec !== current.planExecutionMode
          ) {
            deps.applyMode(current, {
              previous: current.currentApprovalMode ?? 'default',
              next: mode,
              persisted: false,
              planExecutionMode: planExec,
            });
          } else {
            deps.invalidateContext(current);
          }
          return true;
        } catch {
          return false;
        }
      };
      const confirm = async (attempt: number): Promise<void> => {
        if (await reconcileOnce()) {
          release();
          return;
        }
        if (attempt < 4) {
          await confirm(attempt + 1);
          return;
        }
        const timer = setTimeout(() => void confirm(5), 2_000);
        timer.unref?.();
      };
      const watchdog = setTimeout(() => {
        if (!released) void confirm(1);
      }, 30_000);
      watchdog.unref?.();
      // Only called on public timeout: reconcile once the raw request settles.
      void request.then(
        () => {
          if (released) void reconcileOnce();
          else void confirm(1);
        },
        () => {
          if (!released) void confirm(1);
        },
      );
    },

    recordTermination(sessionId: string): void {
      const history = historyBySession.get(sessionId);
      if (history) history.terminationGeneration++;
    },

    captureGuard(
      sessionId: string,
      opts?: { allowIdleEviction?: boolean },
    ): SessionApprovalModeGuard {
      const entry = deps.getLiveEntry(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const approvalModeReload = deps.assertLiveEntry(sessionId, entry);
      const reloadGeneration = approvalModeReload.generation;
      const generation = entry.approvalModePublishGeneration;

      if (opts?.allowIdleEviction !== true) {
        const assertCurrent = () => {
          deps.assertLiveEntry(sessionId, entry);
          if (
            entry.approvalModeRoundtripInFlight ||
            pendingLateRoundtrips.has(sessionId) ||
            entry.approvalModePublishGeneration !== generation ||
            approvalModeReload.inFlight > 0 ||
            approvalModeReload.generation !== reloadGeneration
          ) {
            throw new Error(APPROVAL_MODE_CHANGED_DELEGATION_ERROR);
          }
        };
        assertCurrent();
        return assertCurrent;
      }

      const history = getOrCreateHistory(
        sessionId,
        entry.currentApprovalMode,
        entry.planExecutionMode,
      );
      const workspaceReloadGeneration = workspaceReload.generation;
      const changeGeneration = history.changeGeneration;
      const terminationGeneration = history.terminationGeneration;
      let readEntry: TEntry | undefined = entry;

      const assertCurrent: SessionApprovalModeGuard = (observed) => {
        deps.assertBridgeActive();
        const live = deps.getLiveEntry(sessionId);
        if (
          live?.terminationPending ||
          history.terminationGeneration !== terminationGeneration
        ) {
          throw new SessionNotFoundError(sessionId);
        }
        const liveReload = live && deps.assertLiveEntry(sessionId, live);
        if (
          historyBySession.get(sessionId) !== history ||
          workspaceReload.inFlight > 0 ||
          workspaceReload.generation !== workspaceReloadGeneration ||
          history.changeGeneration !== changeGeneration ||
          pendingLateRoundtrips.has(sessionId) ||
          (liveReload && liveReload.inFlight > 0) ||
          live?.approvalModeRoundtripInFlight
        ) {
          throw new Error(APPROVAL_MODE_CHANGED_DELEGATION_ERROR);
        }
        if (!observed) return;
        if (
          !readEntry ||
          live !== readEntry ||
          readEntry.approvalModePublishGeneration !== generation
        ) {
          throw new Error(APPROVAL_MODE_CHANGED_DELEGATION_ERROR);
        }
        readEntry = undefined;
        // Reload can change ACP context without a mode publication. Only the
        // first validated read after reload may replace the cached baseline.
        if (history.confirmedReloadGeneration !== workspaceReloadGeneration) {
          history.lastObservedMode = observed.mode;
          history.lastObservedPlanExecutionMode = observed.planExecutionMode;
          history.confirmedReloadGeneration = workspaceReloadGeneration;
        } else if (
          history.lastObservedMode !== observed.mode ||
          history.lastObservedPlanExecutionMode !== observed.planExecutionMode
        ) {
          history.changeGeneration++;
          delete history.confirmedReloadGeneration;
          throw new Error(APPROVAL_MODE_CHANGED_DELEGATION_ERROR);
        }
      };
      assertCurrent();
      return assertCurrent;
    },
  };
}
