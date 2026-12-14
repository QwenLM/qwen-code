/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  AutofixConcurrencyGate,
  type AutofixFleetSnapshot,
  type AutofixGateEnqueueResult,
  type AutofixGateLease,
} from './autofix-concurrency-gate.js';
import {
  runAutofixPostMergeCloseout,
  type AutofixPostMergeCloseoutReport,
  type UnresolvedReviewThreadsFetchResult,
} from './autofix-post-merge-closeout.js';
import type { AutofixPrConfig } from './pr-watch-config.js';
import type { PrWatchPendingEntry, PrWatchState } from './pr-watch-store.js';
import type { SessionArchiveCoordinator } from './session-archive.js';

export type AutofixCentralEventReason =
  | 'ci_failure'
  | 'merge_conflict'
  | 'head_change'
  | 'review_change'
  | 'state_change';

export interface AutofixCentralEvent {
  prKey: string;
  prNumber: number;
  prUrl: string;
  host: string;
  repo: string;
  sessionId: string;
  workspaceCwd: string;
  worktreePath?: string;
  reason: AutofixCentralEventReason;
  fingerprint: string;
  summary: string;
  headSha?: string;
  headRefName?: string;
  baseRefName?: string;
  prState?: 'open' | 'merged' | 'closed';
  detectedAt: string;
}

export type CentralDriverRefusalCode =
  | 'workspace_not_found'
  | 'workspace_untrusted'
  | 'workspace_draining'
  | 'workspace_removed'
  | 'workspace_runtime_unavailable';

export type CentralDriverRuntimeResolution =
  | { kind: 'ok'; runtime: WorkspaceRuntime }
  | { kind: 'refused'; code: CentralDriverRefusalCode; message: string };

export type CentralDriverWakeOutcome =
  | { kind: 'restored'; release: () => Promise<void> }
  | { kind: 'gone' }
  | { kind: 'unavailable' };

export interface CentralDriverPromptDeliveryResult {
  deduplicated: boolean;
  /** Resolves once the admitted turn settles so the gate bounds full rounds. */
  settled?: Promise<void>;
}

export interface AutofixCentralDriverDeps {
  config: AutofixPrConfig;
  gate?: AutofixConcurrencyGate;
  resolveWorkspaceRuntime: (
    workspaceCwd: string,
  ) => CentralDriverRuntimeResolution;
  isSessionLive: (runtime: WorkspaceRuntime, sessionId: string) => boolean;
  wakeSession: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<CentralDriverWakeOutcome>;
  deliverPrompt: (input: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    promptText: string;
    idempotencyKey: string;
  }) => Promise<CentralDriverPromptDeliveryResult>;
  archiveCoordinator?: () => SessionArchiveCoordinator | undefined;
  ghCwd?: string;
  listUnresolvedReviewThreads?: (input: {
    prUrl: string;
    cwd: string;
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
  }) => Promise<UnresolvedReviewThreadsFetchResult>;
  onCloseoutComplete?: (report: AutofixPostMergeCloseoutReport) => void;
  now?: () => number;
  log?: (message: string) => void;
}

export type AutofixCentralSubmitResult =
  | { status: 'disabled' }
  | { status: 'already_delivered' }
  | { status: 'refused'; code: CentralDriverRefusalCode; message: string }
  | {
      status: 'closeout_dispatched';
      done: Promise<AutofixPostMergeCloseoutReport | undefined>;
    }
  | {
      status: 'started' | 'queued' | 'deduplicated' | 'disposed';
      gateResult: AutofixGateEnqueueResult;
    };

export interface AutofixPrWatchStateRecipient {
  sessionId: string;
  workspaceCwd: string;
  url: string;
  worktreePath?: string;
}

export interface AutofixPrWatchStateObservation {
  state: PrWatchState;
  recipient: AutofixPrWatchStateRecipient;
  pending: readonly PrWatchPendingEntry[];
}

export interface AutofixWatchObservationOutcome {
  /** Pending entry keys accepted/handled by the central driver (record delivered, skip legacy delivery). */
  handledPendingKeys: Set<string>;
  /** Pending entry keys transiently deferred by the central driver (keep in pending, skip legacy delivery). */
  deferredPendingKeys: Set<string>;
  /** Pending entry keys permanently refused by the central driver (drop without legacy fallback). */
  suppressedPendingKeys: Set<string>;
  reviewTriggered: boolean;
  closeoutReport?: AutofixPostMergeCloseoutReport;
}

interface ReviewCursorSnapshot {
  reviewDecision?: string;
  unresolvedReviewThreads: number;
  latestCommentId?: string;
  commentsChangedAt?: string;
  digest: string;
}

const MAX_DELIVERED_FINGERPRINTS = 4096;
const MAX_REVIEW_CURSORS = 2048;
const MAX_CLOSED_OUT_PRS = 2048;

/**
 * Strictly resolves an active, trusted workspace runtime for `workspaceCwd`.
 * Never falls back to `registry.primary` for unknown, untrusted, draining,
 * transitioning, blocked, or removed workspaces.
 */
export function resolveStrictWorkspaceRuntime(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
): CentralDriverRuntimeResolution {
  const entry = registry.getEntryByWorkspaceCwd(workspaceCwd);
  if (!entry) {
    return {
      kind: 'refused',
      code: 'workspace_not_found',
      message: `Workspace is not registered: ${workspaceCwd}`,
    };
  }
  if (entry.state === 'removed') {
    return {
      kind: 'refused',
      code: 'workspace_removed',
      message: `Workspace has been removed: ${workspaceCwd}`,
    };
  }
  if (entry.state === 'draining') {
    return {
      kind: 'refused',
      code: 'workspace_draining',
      message: `Workspace is draining: ${workspaceCwd}`,
    };
  }
  if (entry.state !== 'active' || !entry.current) {
    return {
      kind: 'refused',
      code: 'workspace_runtime_unavailable',
      message: `Workspace runtime is not active (state=${entry.state}): ${workspaceCwd}`,
    };
  }
  const runtime = entry.current.runtime;
  if (entry.current.guard.closed || runtime.generationGuard?.closed) {
    return {
      kind: 'refused',
      code: 'workspace_runtime_unavailable',
      message: `Workspace runtime generation is closed: ${workspaceCwd}`,
    };
  }
  if (!runtime.trusted) {
    return {
      kind: 'refused',
      code: 'workspace_untrusted',
      message: `Workspace is untrusted: ${workspaceCwd}`,
    };
  }
  return { kind: 'ok', runtime };
}

export function canonicalPrKey(pr: {
  host: string;
  repo: string;
  number: number;
}): string {
  return `${pr.host.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
}

export function computeReviewCursor(state: PrWatchState): ReviewCursorSnapshot {
  const reviewDecision = state.reviewDecision;
  const unresolvedReviewThreads = state.unresolvedReviewThreads ?? 0;
  const latestCommentId = state.latestComment?.id;
  const commentsChangedAt = state.commentsChangedAt;
  const payload = JSON.stringify([
    reviewDecision ?? null,
    unresolvedReviewThreads,
    latestCommentId ?? null,
    commentsChangedAt ?? null,
  ]);
  const digest = createHash('sha256')
    .update(payload)
    .digest('hex')
    .slice(0, 16);
  return {
    reviewDecision,
    unresolvedReviewThreads,
    latestCommentId,
    commentsChangedAt,
    digest,
  };
}

function hasActionableReviewDelta(
  previous: ReviewCursorSnapshot,
  next: ReviewCursorSnapshot,
): boolean {
  if (previous.digest === next.digest) return false;
  if (
    next.reviewDecision === 'changes_requested' &&
    previous.reviewDecision !== 'changes_requested'
  ) {
    return true;
  }
  if (next.unresolvedReviewThreads > previous.unresolvedReviewThreads) {
    return true;
  }
  if (
    next.latestCommentId !== undefined &&
    next.latestCommentId !== previous.latestCommentId
  ) {
    return true;
  }
  if (
    next.commentsChangedAt !== undefined &&
    next.commentsChangedAt !== previous.commentsChangedAt
  ) {
    return true;
  }
  return false;
}

export function formatAutofixCentralPrompt(event: AutofixCentralEvent): string {
  const lines = [
    `[Daemon Central PR Watch] Actionable update detected for ${event.prKey} (${event.prUrl}).`,
    `Reason: ${event.reason}`,
    ...(event.headSha ? [`Head SHA: ${event.headSha}`] : []),
    `Summary: ${event.summary}`,
    '',
    'Run one bounded autofix round for this pull request (inspect the failure/conflict/review change, apply fixes if needed, verify, and report status). Do not create a recurring keepalive cron; the daemon central PR watch scheduler owns ongoing monitoring.',
  ];
  return lines.join('\n');
}

function buildIdempotencyKey(event: AutofixCentralEvent): string {
  const digest = createHash('sha256')
    .update(`${event.prKey}\u0000${event.sessionId}\u0000${event.fingerprint}`)
    .digest('hex');
  return `autofix-central:${digest}`;
}

function rememberBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Daemon-side central PR watch driver.
 *
 * Consumes batched PR observation/drain state without pinning resident per-PR
 * cron sessions. Actionable changes flow through `AutofixConcurrencyGate`,
 * enforce strict workspace trust and active runtime isolation (never falling
 * back to primary), wake dormant sessions on demand, deliver idempotent prompts,
 * and trigger post-merge safe closeout on merged PRs.
 */
export class AutofixCentralDriver {
  readonly gate: AutofixConcurrencyGate;
  private readonly config: AutofixPrConfig;
  private readonly deps: AutofixCentralDriverDeps;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  private readonly deliveredFingerprints = new Map<string, number>();
  private readonly reviewCursors = new Map<string, ReviewCursorSnapshot>();
  private readonly closedOutPrKeys = new Map<string, number>();
  private readonly inFlightCloseouts = new Map<
    string,
    Promise<AutofixPostMergeCloseoutReport | undefined>
  >();

  constructor(deps: AutofixCentralDriverDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.gate =
      deps.gate ??
      new AutofixConcurrencyGate({
        maxConcurrentRounds: deps.config.maxConcurrentRounds,
        centralDriverEnabled: deps.config.centralDriver,
        now: this.now,
        onLeaseExpired: (entry) => {
          this.log(
            `Autofix central driver: lease expired for ${entry.prKey} (session ${entry.sessionId}); slot released`,
          );
        },
        onRunnerError: (entry, error) => {
          this.log(
            `Autofix central driver: round failed for ${entry.prKey}: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      });
    this.gate.setCentralDriverEnabled(deps.config.centralDriver);
  }

  isEnabled(): boolean {
    return this.config.centralDriver;
  }

  getConfig(): AutofixPrConfig {
    return { ...this.config };
  }

  getFleetSnapshot(): AutofixFleetSnapshot {
    return this.gate.getSnapshot();
  }

  /**
   * Submits an actionable PR event into the bounded concurrency gate.
   * Merged transitions are routed to post-merge closeout instead of repair.
   */
  submitEvent(event: AutofixCentralEvent): AutofixCentralSubmitResult {
    if (
      event.prState === 'merged' ||
      (event.reason === 'state_change' && /\bmerged\b/i.test(event.summary))
    ) {
      return {
        status: 'closeout_dispatched',
        done: this.handleMergedPr({
          prKey: event.prKey,
          prNumber: event.prNumber,
          prUrl: event.prUrl,
          sessionId: event.sessionId,
          workspaceCwd: event.workspaceCwd,
          worktreePath: event.worktreePath,
          headRefName: event.headRefName,
          baseRefName: event.baseRefName,
        }),
      };
    }

    if (!this.config.centralDriver) {
      return { status: 'disabled' };
    }

    const dedupeKey = `${event.prKey}\u0000${event.sessionId}\u0000${event.fingerprint}`;
    if (this.deliveredFingerprints.has(dedupeKey)) {
      return { status: 'already_delivered' };
    }

    const preCheck = this.deps.resolveWorkspaceRuntime(event.workspaceCwd);
    if (preCheck.kind === 'refused') {
      this.log(
        `Autofix central driver: refused ${event.prKey} before enqueue (${preCheck.code}): ${preCheck.message}`,
      );
      return {
        status: 'refused',
        code: preCheck.code,
        message: preCheck.message,
      };
    }

    const gateResult = this.gate.enqueue(
      {
        prKey: event.prKey,
        sessionId: event.sessionId,
        workspaceCwd: event.workspaceCwd,
        reason: event.reason,
      },
      async (lease) => {
        await this.executeBoundedRound(event, dedupeKey, lease);
      },
    );

    return {
      status: gateResult.status,
      gateResult,
    };
  }

  /**
   * Handles a merged PR via the post-merge closeout engine, strictly validating
   * workspace trust/runtime state and deduplicating repeated ticks.
   */
  async handleMergedPr(input: {
    prKey: string;
    prNumber: number;
    prUrl: string;
    sessionId: string;
    workspaceCwd: string;
    worktreePath?: string;
    headRefName?: string;
    baseRefName?: string;
  }): Promise<AutofixPostMergeCloseoutReport | undefined> {
    const closeoutKey = `${input.prKey}\u0000${input.workspaceCwd}\u0000${input.sessionId}`;
    if (this.closedOutPrKeys.has(closeoutKey)) {
      return undefined;
    }
    const existing = this.inFlightCloseouts.get(closeoutKey);
    if (existing) {
      return existing;
    }

    const resolved = this.deps.resolveWorkspaceRuntime(input.workspaceCwd);
    if (resolved.kind === 'refused') {
      this.log(
        `Autofix post-merge closeout: refused ${input.prKey} (${resolved.code}): ${resolved.message}`,
      );
      return undefined;
    }

    const promise = (async (): Promise<
      AutofixPostMergeCloseoutReport | undefined
    > => {
      try {
        const report = await runAutofixPostMergeCloseout(
          {
            prKey: input.prKey,
            prNumber: input.prNumber,
            prUrl: input.prUrl,
            sessionId: input.sessionId,
            workspaceCwd: input.workspaceCwd,
            worktreePath: input.worktreePath,
            headRefName: input.headRefName,
            baseRefName: input.baseRefName,
            mode: this.config.onMerged,
            deleteMergedBranch: this.config.deleteMergedBranch,
          },
          {
            runtime: resolved.runtime,
            archiveCoordinator: this.deps.archiveCoordinator?.(),
            ghCwd: this.deps.ghCwd,
            listUnresolvedReviewThreads: this.deps.listUnresolvedReviewThreads,
            now: this.now,
            log: this.log,
          },
        );
        rememberBounded(
          this.closedOutPrKeys,
          closeoutKey,
          this.now(),
          MAX_CLOSED_OUT_PRS,
        );
        this.deps.onCloseoutComplete?.(report);
        return report;
      } catch (error) {
        this.log(
          `Autofix post-merge closeout: failed for ${input.prKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      } finally {
        this.inFlightCloseouts.delete(closeoutKey);
      }
    })();

    this.inFlightCloseouts.set(closeoutKey, promise);
    return promise;
  }

  /**
   * Processes one observed `PrWatchState` and its pending transitions during a
   * `pr-watch-drain` tick.
   *
   * - Always triggers post-merge closeout when a PR transitions to `merged`
   *   (via `state_change` or observed `merged` state when enabled / `safe_closeout`).
   * - When `centralDriver` is enabled, routes actionable pending entries and
   *   review/thread cursor changes through the global concurrency gate while
   *   keeping quiet PRs at 0 resident sessions.
   */
  async handlePrWatchState(
    observation: AutofixPrWatchStateObservation,
  ): Promise<AutofixWatchObservationOutcome> {
    const { state, recipient, pending } = observation;
    const prKey = canonicalPrKey(state.pr);
    const handledPendingKeys = new Set<string>();
    const deferredPendingKeys = new Set<string>();
    const suppressedPendingKeys = new Set<string>();
    let reviewTriggered = false;
    let closeoutReport: AutofixPostMergeCloseoutReport | undefined;

    const hasMergedTransition = pending.some(
      (entry) =>
        entry.type === 'state_change' &&
        (state.state === 'merged' || /\bmerged\b/i.test(entry.summary)),
    );

    if (
      hasMergedTransition ||
      (state.state === 'merged' &&
        (this.config.centralDriver || this.config.onMerged === 'safe_closeout'))
    ) {
      closeoutReport = await this.handleMergedPr({
        prKey,
        prNumber: state.pr.number,
        prUrl: recipient.url,
        sessionId: recipient.sessionId,
        workspaceCwd: recipient.workspaceCwd,
        worktreePath: recipient.worktreePath,
        headRefName: state.headRefName,
        baseRefName: state.baseRefName,
      });
      if (this.config.centralDriver) {
        for (const entry of pending) {
          if (entry.type === 'state_change') {
            handledPendingKeys.add(entry.key);
          }
        }
      }
    }

    if (!this.config.centralDriver) {
      return {
        handledPendingKeys,
        deferredPendingKeys,
        suppressedPendingKeys,
        reviewTriggered,
        closeoutReport,
      };
    }

    // Do not schedule repair rounds for already merged or closed PRs.
    if (state.state === 'merged' || state.state === 'closed') {
      for (const entry of pending) {
        handledPendingKeys.add(entry.key);
      }
      this.reviewCursors.delete(prKey);
      return {
        handledPendingKeys,
        deferredPendingKeys,
        suppressedPendingKeys,
        reviewTriggered,
        closeoutReport,
      };
    }

    for (const entry of pending) {
      const result = this.submitEvent({
        prKey,
        prNumber: state.pr.number,
        prUrl: recipient.url,
        host: state.pr.host,
        repo: state.pr.repo,
        sessionId: recipient.sessionId,
        workspaceCwd: recipient.workspaceCwd,
        worktreePath: recipient.worktreePath,
        reason: entry.type,
        fingerprint: entry.key,
        summary: entry.summary,
        headSha: entry.headSha ?? state.headSha,
        headRefName: state.headRefName,
        baseRefName: state.baseRefName,
        prState: state.state,
        detectedAt: entry.detectedAt,
      });
      if (
        result.status === 'started' ||
        result.status === 'queued' ||
        result.status === 'deduplicated' ||
        result.status === 'already_delivered' ||
        result.status === 'closeout_dispatched'
      ) {
        handledPendingKeys.add(entry.key);
      } else if (result.status === 'refused') {
        if (
          result.code === 'workspace_draining' ||
          result.code === 'workspace_runtime_unavailable'
        ) {
          deferredPendingKeys.add(entry.key);
        } else {
          suppressedPendingKeys.add(entry.key);
        }
      } else if (result.status === 'disposed') {
        deferredPendingKeys.add(entry.key);
      }
    }

    // Detect review / unresolved-thread changes for open PRs without modifying
    // the persisted PrWatchState schema. The first observation seeds the cursor
    // silently so daemon cold starts do not wake quiet PRs.
    const nextCursor = computeReviewCursor(state);
    const prevCursor = this.reviewCursors.get(prKey);
    rememberBounded(this.reviewCursors, prKey, nextCursor, MAX_REVIEW_CURSORS);
    if (prevCursor && hasActionableReviewDelta(prevCursor, nextCursor)) {
      const reviewSummaryParts: string[] = [];
      if (nextCursor.reviewDecision === 'changes_requested') {
        reviewSummaryParts.push('reviewDecision=changes_requested');
      }
      if (
        nextCursor.unresolvedReviewThreads > prevCursor.unresolvedReviewThreads
      ) {
        reviewSummaryParts.push(
          `unresolvedReviewThreads=${prevCursor.unresolvedReviewThreads}->${nextCursor.unresolvedReviewThreads}`,
        );
      }
      if (
        nextCursor.latestCommentId &&
        nextCursor.latestCommentId !== prevCursor.latestCommentId
      ) {
        const author = state.latestComment?.author
          ? ` by ${state.latestComment.author}`
          : '';
        reviewSummaryParts.push(`new comment${author}`);
      }
      const reviewResult = this.submitEvent({
        prKey,
        prNumber: state.pr.number,
        prUrl: recipient.url,
        host: state.pr.host,
        repo: state.pr.repo,
        sessionId: recipient.sessionId,
        workspaceCwd: recipient.workspaceCwd,
        worktreePath: recipient.worktreePath,
        reason: 'review_change',
        fingerprint: `review:${nextCursor.digest}`,
        summary:
          reviewSummaryParts.join(', ') || 'PR review/comment activity updated',
        headSha: state.headSha,
        headRefName: state.headRefName,
        baseRefName: state.baseRefName,
        prState: state.state,
        detectedAt:
          state.commentsObservedAt ??
          state.observedAt ??
          new Date(this.now()).toISOString(),
      });
      reviewTriggered =
        reviewResult.status === 'started' || reviewResult.status === 'queued';
    }

    return {
      handledPendingKeys,
      deferredPendingKeys,
      suppressedPendingKeys,
      reviewTriggered,
      closeoutReport,
    };
  }

  dispose(): void {
    this.gate.dispose();
  }

  private async executeBoundedRound(
    event: AutofixCentralEvent,
    dedupeKey: string,
    lease: AutofixGateLease,
  ): Promise<void> {
    if (lease.isReleased()) return;
    if (this.deliveredFingerprints.has(dedupeKey)) return;

    const resolved = this.deps.resolveWorkspaceRuntime(event.workspaceCwd);
    if (resolved.kind === 'refused') {
      this.log(
        `Autofix central driver: refused ${event.prKey} after slot acquire (${resolved.code}): ${resolved.message}`,
      );
      return;
    }

    const runtime = resolved.runtime;
    runtime.generationGuard?.assertOpen();

    let wakeRelease: (() => Promise<void>) | undefined;
    try {
      if (!this.deps.isSessionLive(runtime, event.sessionId)) {
        const wake = await this.deps.wakeSession(runtime, event.sessionId);
        if (wake.kind !== 'restored') {
          this.log(
            `Autofix central driver: session ${event.sessionId} ${wake.kind} for ${event.prKey}; skipping round`,
          );
          return;
        }
        wakeRelease = wake.release;
      }

      if (lease.isReleased()) return;
      runtime.generationGuard?.assertOpen();

      const delivery = await this.deps.deliverPrompt({
        runtime,
        sessionId: event.sessionId,
        promptText: formatAutofixCentralPrompt(event),
        idempotencyKey: buildIdempotencyKey(event),
      });

      rememberBounded(
        this.deliveredFingerprints,
        dedupeKey,
        this.now(),
        MAX_DELIVERED_FINGERPRINTS,
      );

      // Detach the temporary wake client right after prompt admission so the
      // session returns to idle-reapable state as soon as this turn finishes.
      if (wakeRelease) {
        const releaseFn = wakeRelease;
        wakeRelease = undefined;
        await releaseFn().catch(() => {});
      }

      if (delivery.settled && !lease.isReleased()) {
        await delivery.settled;
      }
    } finally {
      if (wakeRelease) {
        await wakeRelease().catch(() => {});
      }
    }
  }
}
