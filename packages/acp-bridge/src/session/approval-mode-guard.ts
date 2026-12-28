/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionNotFoundError } from '../bridgeErrors.js';
import type { SessionApprovalModeGuard } from '../bridgeTypes.js';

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
}

export function createApprovalModeGuardTracker<
  TEntry extends ApprovalModeGuardedEntry,
>(deps: ApprovalModeGuardTrackerDeps<TEntry>) {
  const workspaceReload: ApprovalModeReloadCounter = {
    generation: 0,
    inFlight: 0,
  };
  const historyBySession = new Map<string, SessionApprovalModeHistory>();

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
      isWorkspaceReload: boolean,
      params: Record<string, unknown> | undefined,
    ): void {
      if (
        isWorkspaceReload &&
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
