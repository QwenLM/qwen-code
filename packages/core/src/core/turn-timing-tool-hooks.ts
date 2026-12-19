/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CriticalPath,
  IncompleteReason,
  ToolCallTiming,
} from './turn-critical-path.js';
import type { ToolCallRequestInfo } from './turn.js';
import {
  getActiveTurnTiming,
  type TurnToolBatchHandle,
} from './turn-timing-tracker.js';

export type SchedulerToolTimingStatus =
  | 'validating'
  | 'scheduled'
  | 'awaiting_approval'
  | 'executing'
  | 'success'
  | 'error'
  | 'cancelled';

const defaultNow = (): number => performance.now();

/**
 * Thin timing adapter owned by a top-level `CoreToolScheduler` instance.
 * Bridges scheduler status transitions, auto-review brackets, sequential
 * partition barriers, pre-dispatched streaming claims, and Code Mode nested
 * concurrency onto the active {@link TurnTimingTracker} without adding bulk to
 * `coreToolScheduler.ts`.
 */
export class SchedulerTurnTimingAdapter {
  private readonly now: () => number;
  private handle: TurnToolBatchHandle | undefined;
  private readonly calls = new Map<string, ToolCallTiming>();
  private readonly userWaitClosers = new Map<
    string,
    (endAt?: number) => void
  >();
  private readonly awaitingApproval = new Set<string>();
  private readonly scheduledCalls = new Set<string>();
  private readonly siblingUserWaitClosers = new Map<
    string,
    (endAt?: number) => void
  >();
  private readonly scheduledAtByCallId = new Map<string, number>();
  private activeBarrierPath: CriticalPath | undefined;

  constructor(now: () => number = defaultNow) {
    this.now = now;
  }

  private resetState(): void {
    this.handle = undefined;
    this.calls.clear();
    this.userWaitClosers.clear();
    this.awaitingApproval.clear();
    this.scheduledCalls.clear();
    this.siblingUserWaitClosers.clear();
    this.scheduledAtByCallId.clear();
    this.activeBarrierPath = undefined;
  }

  private openSiblingUserWait(callId: string, at: number): void {
    if (this.siblingUserWaitClosers.has(callId)) return;
    const call = this.calls.get(callId);
    if (!call) return;
    this.siblingUserWaitClosers.set(callId, call.beginUserWait(at));
  }

  private closeSiblingUserWait(
    callId: string,
    at: number,
    advanceScheduledAt: boolean,
  ): void {
    const closeWait = this.siblingUserWaitClosers.get(callId);
    if (!closeWait) return;
    this.siblingUserWaitClosers.delete(callId);
    closeWait(at);
    if (advanceScheduledAt && this.scheduledCalls.has(callId)) {
      this.scheduledAtByCallId.set(callId, at);
    }
  }

  private closeAllSiblingUserWaits(at: number): void {
    for (const callId of [...this.siblingUserWaitClosers.keys()]) {
      this.closeSiblingUserWait(callId, at, true);
    }
  }

  beginBatch(
    requests: readonly ToolCallRequestInfo[],
    at: number = this.now(),
  ): void {
    if (
      requests.length === 0 ||
      requests.some((request) => request.source === 'code_mode')
    ) {
      return;
    }
    if (this.handle) {
      this.abortBatch('unattributed_tool_batch', at);
    }
    const promptId = requests.find((request) =>
      Boolean(request.prompt_id),
    )?.prompt_id;
    const tracker = getActiveTurnTiming(promptId);
    if (!tracker) return;

    const handle = tracker.beginToolBatch(at);
    if (!handle) return;

    this.handle = handle;
    for (const request of requests) {
      if (!this.calls.has(request.callId)) {
        this.calls.set(
          request.callId,
          handle.batch.startCall({ startedAt: at }),
        );
      }
    }
  }

  wrapAutoReview<T>(callId: string, fn: () => Promise<T>): Promise<T> {
    return wrapToolAutoReview(this.calls.get(callId), fn);
  }

  leaveUserWait(callId: string, at: number = this.now()): void {
    const closeWait = this.userWaitClosers.get(callId);
    if (closeWait) {
      this.userWaitClosers.delete(callId);
      closeWait(at);
    }
    if (
      this.awaitingApproval.delete(callId) &&
      this.awaitingApproval.size === 0
    ) {
      this.closeAllSiblingUserWaits(at);
    }
  }

  onStatusTransition(
    callId: string,
    status: SchedulerToolTimingStatus,
    at: number = this.now(),
  ): void {
    const call = this.calls.get(callId);
    if (!call) return;

    switch (status) {
      case 'awaiting_approval':
        this.scheduledCalls.delete(callId);
        this.closeSiblingUserWait(callId, at, false);
        this.awaitingApproval.add(callId);
        if (!this.userWaitClosers.has(callId)) {
          this.userWaitClosers.set(callId, call.beginUserWait(at));
        }
        // CoreToolScheduler gates batch execution until every call leaves
        // awaiting_approval, so already-scheduled siblings are also waiting on
        // human confirmation during this interval.
        for (const siblingId of this.scheduledCalls) {
          this.openSiblingUserWait(siblingId, at);
        }
        break;
      case 'scheduled':
        this.leaveUserWait(callId, at);
        this.scheduledCalls.add(callId);
        this.scheduledAtByCallId.set(callId, at);
        if (this.awaitingApproval.size > 0) {
          this.openSiblingUserWait(callId, at);
        }
        break;
      case 'executing':
        this.scheduledCalls.delete(callId);
        this.closeSiblingUserWait(callId, at, false);
        this.leaveUserWait(callId, at);
        break;
      case 'success':
      case 'error':
      case 'cancelled':
        this.finishCall(callId, at);
        break;
      case 'validating':
        break;
      default: {
        const exhaustiveCheck: never = status;
        return exhaustiveCheck;
      }
    }
  }

  onSubBatchStart(): void {
    if (!this.handle) return;
    this.activeBarrierPath = this.handle.batch.hasCompletedCall()
      ? this.handle.batch.snapshotLatestPath()
      : undefined;
  }

  onSubBatchEnd(): void {
    if (!this.handle) return;
    this.activeBarrierPath = undefined;
  }

  onExecutionStart(callId: string, at: number = this.now()): void {
    const call = this.calls.get(callId);
    if (!call) return;
    this.scheduledCalls.delete(callId);
    this.closeSiblingUserWait(callId, at, false);
    this.leaveUserWait(callId, at);
    if (this.activeBarrierPath !== undefined) {
      const waitStart =
        this.scheduledAtByCallId.get(callId) ?? call.getSegmentStart();
      call.joinDependency(waitStart, at, this.activeBarrierPath);
    }
    call.markExecutionStart(at);
  }

  markPreDispatchedClaimed(callId: string): void {
    const call = this.calls.get(callId);
    if (call) {
      call.markIncomplete('streaming_dispatch_unattributed');
      return;
    }
    this.handle?.batch.recordIncomplete('streaming_dispatch_unattributed');
  }

  markCodeModeNestedConcurrency(parentCallId: string): void {
    const call = this.calls.get(parentCallId);
    if (call) {
      call.markIncomplete('code_mode_nested_concurrency');
      return;
    }
    this.handle?.batch.recordIncomplete('code_mode_nested_concurrency');
  }

  markCodeModePending(parentCallId: string, pending: number): void {
    if (pending > 1) {
      this.markCodeModeNestedConcurrency(parentCallId);
    }
  }

  finishCall(callId: string, at: number = this.now()): void {
    const call = this.calls.get(callId);
    if (!call) return;
    this.scheduledCalls.delete(callId);
    this.closeSiblingUserWait(callId, at, false);
    this.leaveUserWait(callId, at);
    this.scheduledAtByCallId.delete(callId);
    call.finish(at);
  }

  completeBatch(
    completedCalls: ReadonlyArray<
      string | { readonly request: { readonly callId: string } }
    >,
    at: number = this.now(),
  ): void {
    const handle = this.handle;
    if (!handle) return;
    for (const item of completedCalls) {
      const callId = typeof item === 'string' ? item : item.request.callId;
      this.finishCall(callId, at);
    }
    handle.commit(at);
    this.resetState();
  }

  abortBatch(
    reason: IncompleteReason = 'unattributed_tool_batch',
    at: number = this.now(),
  ): void {
    const handle = this.handle;
    if (!handle) return;
    handle.abort(reason, at);
    this.resetState();
  }
}

/**
 * Thin timing helper for ACP `Session.runToolCallsUntracked` and `runTool`.
 * Reuses the same {@link ToolBatchTiming} / {@link ToolCallTiming} kernel as
 * `CoreToolScheduler`.
 */
export class AcpToolBatchTimingHelper {
  constructor(private readonly handle: TurnToolBatchHandle) {}

  beginSubBatch(): CriticalPath {
    return this.handle.batch.snapshotLatestPath();
  }

  startCall(prefix?: CriticalPath, startedAt?: number): ToolCallTiming {
    return this.handle.batch.startCall({
      ...(prefix !== undefined ? { prefix } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
    });
  }

  commit(endAt?: number): void {
    this.handle.commit(endAt);
  }

  abort(reason?: IncompleteReason, endAt?: number): void {
    this.handle.abort(reason, endAt);
  }
}

export function beginAcpToolBatchTiming(
  promptId: string | undefined,
  at?: number,
): AcpToolBatchTimingHelper | undefined {
  const tracker = getActiveTurnTiming(promptId);
  const handle = tracker?.beginToolBatch(at);
  return handle ? new AcpToolBatchTimingHelper(handle) : undefined;
}

export async function wrapToolAutoReview<T>(
  callTiming: ToolCallTiming | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!callTiming) return fn();
  const endReview = callTiming.beginAutoReview();
  try {
    return await fn();
  } finally {
    endReview();
  }
}

export async function wrapToolUserWait<T>(
  callTiming: ToolCallTiming | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!callTiming) return fn();
  const endWait = callTiming.beginUserWait();
  try {
    return await fn();
  } finally {
    endWait();
  }
}
