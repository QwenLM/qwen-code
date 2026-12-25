/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../../utils/debugLogger.js';
import type { SwarmStore } from './swarm-store.js';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_DEFAULT_STALL_THRESHOLD_MS,
  type SwarmBoardMessage,
  type SwarmCoordinatorWakeEvent,
  type SwarmMemberRecord,
} from './types.js';

const debugLogger = createDebugLogger('SWARM_WAKE_ENGINE');

export type CoordinatorWakeCallback = (
  event: SwarmCoordinatorWakeEvent,
) => void;

export interface PendingParkIntent {
  waitSince: number;
  mentionsOnly: boolean;
  requestedAt: number;
}

export interface TurnStopCheckInput {
  roundError?: string;
  cancelled: boolean;
  hadToolFailure: boolean;
}

export type TurnStopCheckResult =
  | { action: 'park' }
  | {
      action: 'defer_park';
      reason: 'tool_failure' | 'unseen_messages';
      followUpMessage: string;
    };

export interface SwarmWakeEngineOptions {
  store: SwarmStore;
  /** Invoked to wake a waiting or stopped worker (never copies post back to board). */
  onWakeWorker: (memberName: string, wakePrompt: string) => Promise<void>;
  /** Invoked to wake the Coordinator root session (coalesced protected BackgroundNotification). */
  onWakeCoordinator?: CoordinatorWakeCallback;
  /** Optional live check for whether any worker currently has a pending tool approval. */
  hasAwaitingApproval?: () => boolean;
  /** Optional live check for member state (overrides persisted state when live). */
  getLiveMemberState?: (
    memberName: string,
  ) => SwarmMemberRecord['state'] | undefined;
  /** Stall watchdog threshold in ms (default 90_000; 0 disables timer). */
  stallThresholdMs?: number;
  /** Poll cadence for the stall watchdog in ms (defaults to min(10_000, threshold / 3)). */
  stallCheckIntervalMs?: number;
  /** Clock seam for deterministic tests. */
  now?: () => number;
}

/**
 * Checks whether `message` qualifies to wake `member`.
 */
export function doesMessageQualifyForMember(
  member: Pick<SwarmMemberRecord, 'name' | 'state' | 'waitMentionsOnly'>,
  message: SwarmBoardMessage,
): boolean {
  if (member.state === 'killed') return false;
  if (message.agent === member.name) return false;
  if (message.all) return true;
  if (message.mentions.includes(member.name)) return true;
  return member.waitMentionsOnly === false;
}

/**
 * Formats a compact internal wake trigger for a worker's AgentInteractive queue.
 * Never copies the full board post back onto `board.jsonl`.
 */
export function formatWorkerWakePrompt(
  memberName: string,
  messages: readonly SwarmBoardMessage[],
  head: number,
): string {
  const oldest = messages[0];
  const seqs = messages.map((m) => `#${m.seq}`).join(', ');
  const senders = Array.from(new Set(messages.map((m) => `@${m.agent}`))).join(
    ', ',
  );
  // `since` is exclusive, so it must sit below the oldest post being announced.
  // Deriving it from the newest one drops every post before a gap in the seqs.
  const since = Math.max(0, (oldest?.seq ?? head + 1) - 1);
  return (
    `[Swarm wake for @${memberName}] New board activity (${seqs} from ${senders}; board head=#${head}). ` +
    `Call read_board(since=${since}) to read the latest posts and respond.`
  );
}

/**
 * SwarmWakeEngine decouples board persistence from worker and Coordinator turn
 * scheduling, handles Park / DeferPark / CheckStop safely, and runs a built-in
 * zero-LLM stall watchdog.
 */
export class SwarmWakeEngine {
  private readonly store: SwarmStore;
  private readonly onWakeWorker: (
    memberName: string,
    wakePrompt: string,
  ) => Promise<void>;
  private readonly coordinatorCallbacks = new Set<CoordinatorWakeCallback>();
  private readonly hasAwaitingApprovalFn: () => boolean;
  private readonly getLiveMemberStateFn?: (
    memberName: string,
  ) => SwarmMemberRecord['state'] | undefined;
  private readonly stallThresholdMs: number;
  private readonly stallCheckIntervalMs: number;
  private readonly now: () => number;

  private readonly pendingParks = new Map<string, PendingParkIntent>();
  private lastBoardActivityAt: number;
  private lastStallNotifiedHead = -1;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  // Coalescing buffer for rapid Coordinator wakes within the same tick.
  private pendingCoordinatorWake: SwarmCoordinatorWakeEvent | null = null;

  constructor(options: SwarmWakeEngineOptions) {
    this.store = options.store;
    this.onWakeWorker = options.onWakeWorker;
    if (options.onWakeCoordinator) {
      this.coordinatorCallbacks.add(options.onWakeCoordinator);
    }
    this.hasAwaitingApprovalFn = options.hasAwaitingApproval ?? (() => false);
    this.getLiveMemberStateFn = options.getLiveMemberState;
    this.stallThresholdMs =
      options.stallThresholdMs ?? SWARM_DEFAULT_STALL_THRESHOLD_MS;
    this.stallCheckIntervalMs =
      options.stallCheckIntervalMs ??
      (this.stallThresholdMs > 0
        ? Math.max(25, Math.min(10_000, Math.floor(this.stallThresholdMs / 3)))
        : 0);
    this.now = options.now ?? (() => Date.now());
    this.lastBoardActivityAt = this.now();
  }

  onCoordinatorWake(cb: CoordinatorWakeCallback): () => void {
    this.coordinatorCallbacks.add(cb);
    return () => {
      this.coordinatorCallbacks.delete(cb);
    };
  }

  /**
   * Records a pending park intent for the calling member's current turn
   * (`Park`). Never blocks; turn-end `checkStop` decides whether to actually
   * park or `DeferPark`.
   */
  requestPark(
    memberName: string,
    waitSince: number,
    mentionsOnly: boolean,
  ): void {
    this.pendingParks.set(memberName, {
      waitSince,
      mentionsOnly,
      requestedAt: this.now(),
    });
  }

  getPendingPark(memberName: string): PendingParkIntent | undefined {
    return this.pendingParks.get(memberName);
  }

  clearPendingPark(memberName: string): void {
    this.pendingParks.delete(memberName);
  }

  /**
   * Turn-end `CheckStop` gate called before a worker settles to `waiting`.
   *
   * - If `swarm_wait` was called in the same turn as a failed sibling tool,
   *   cancels parking (`DeferPark`) so the worker recovers instead of falsely
   *   idling.
   * - If qualifying unseen posts arrived after `waitSince` / `lastReadSeq`
   *   before turn completion, cancels parking (`DeferPark`) and hands the
   *   worker an immediate wake prompt.
   * - Otherwise lets the worker settle naturally to `waiting` (zero token
   *   spend, still wakeable on `@mention` / `@all` by default).
   */
  async checkStop(
    memberName: string,
    turnInfo: TurnStopCheckInput,
  ): Promise<TurnStopCheckResult> {
    const pendingPark = this.pendingParks.get(memberName);
    this.pendingParks.delete(memberName);

    if (this.disposed || turnInfo.cancelled) {
      return { action: 'park' };
    }

    const roster = await this.store.readRoster();
    const member = roster.members[memberName];
    if (!member || member.state === 'killed') {
      return { action: 'park' };
    }

    // DeferPark when a sibling tool failed in the same turn as swarm_wait.
    if (pendingPark && (turnInfo.hadToolFailure || turnInfo.roundError)) {
      return {
        action: 'defer_park',
        reason: 'tool_failure',
        followUpMessage:
          `[Swarm DeferPark] Parking was cancelled because a tool or round error occurred in the same turn` +
          (turnInfo.roundError ? ` (${turnInfo.roundError})` : '') +
          `. Inspect and handle the error before calling swarm_wait again.`,
      };
    }

    // Check whether qualifying unseen messages arrived before turn end.
    const effectiveSince = pendingPark
      ? Math.max(pendingPark.waitSince, member.lastReadSeq)
      : Math.max(member.lastReadSeq, member.lastNudgedSeq);
    const mentionsOnly = pendingPark
      ? pendingPark.mentionsOnly
      : (member.waitMentionsOnly ?? true);

    if (roster.head > effectiveSince) {
      const messages = await this.store.readBoardMessages();
      const unseen = messages.filter(
        (m) =>
          m.seq > effectiveSince &&
          doesMessageQualifyForMember(
            {
              name: member.name,
              state: member.state,
              waitMentionsOnly: mentionsOnly,
            },
            m,
          ),
      );

      if (unseen.length > 0) {
        const latestSeq = unseen[unseen.length - 1]!.seq;
        await this.store.markNudged(memberName, latestSeq);
        return {
          action: 'defer_park',
          reason: 'unseen_messages',
          followUpMessage: formatWorkerWakePrompt(
            memberName,
            unseen,
            roster.head,
          ),
        };
      }
    }

    return { action: 'park' };
  }

  /**
   * Evaluates the board and wakes qualifying idle/stopped workers as well as the
   * Coordinator root session. Each member's own read/nudge cursors bound what
   * counts as new, so posts a stopped worker never saw are still delivered when
   * it is revived; restricting the scan to the newest post would drop them.
   */
  async flush(): Promise<void> {
    if (this.disposed) return;

    this.lastBoardActivityAt = this.now();

    const roster = await this.store.readRoster();
    const candidates = await this.store.readBoardMessages();
    if (candidates.length === 0) return;

    const workerWakes: Array<{
      memberName: string;
      seq: number;
      prompt: string;
    }> = [];

    for (const member of Object.values(roster.members)) {
      if (member.state === 'killed') continue;

      const effectiveState =
        this.getLiveMemberStateFn?.(member.name) ?? member.state;
      const floorSeq = Math.max(member.lastReadSeq, member.lastNudgedSeq);

      if (member.name === SWARM_COORDINATOR_NAME) {
        const qualifying = candidates.filter(
          (m) =>
            m.seq > floorSeq &&
            doesMessageQualifyForMember(
              {
                name: member.name,
                state: effectiveState,
                waitMentionsOnly: member.waitMentionsOnly ?? true,
              },
              m,
            ),
        );
        if (qualifying.length > 0) {
          const latest = qualifying[qualifying.length - 1]!;
          await this.store.markNudged(SWARM_COORDINATOR_NAME, latest.seq);
          const fromAgents = Array.from(
            new Set(qualifying.map((m) => m.agent)),
          );
          const reason: SwarmCoordinatorWakeEvent['reason'] = latest.all
            ? 'all'
            : latest.mentions.includes(SWARM_COORDINATOR_NAME)
              ? 'mention'
              : 'board';
          this.deliverCoordinatorWake({
            swarmId: roster.swarmId,
            sessionId: roster.sessionId,
            latestSeq: latest.seq,
            unreadCount: Math.max(1, roster.head - member.lastReadSeq),
            fromAgents,
            reason,
            summary: `Swarm "${roster.title}" has new board activity up to #${latest.seq} from ${fromAgents.map((a) => `@${a}`).join(', ')}.`,
            ts: this.now(),
          });
        }
        continue;
      }

      // Only wake workers currently waiting or stopped (never double-wake a
      // worker already running a turn; its checkStop will catch up if needed).
      if (effectiveState !== 'waiting' && effectiveState !== 'stopped') {
        continue;
      }

      const qualifying = candidates.filter(
        (m) =>
          m.seq > floorSeq &&
          doesMessageQualifyForMember(
            {
              name: member.name,
              state: effectiveState,
              waitMentionsOnly: member.waitMentionsOnly ?? true,
            },
            m,
          ),
      );
      if (qualifying.length === 0) continue;

      const latest = qualifying[qualifying.length - 1]!;
      workerWakes.push({
        memberName: member.name,
        seq: latest.seq,
        prompt: formatWorkerWakePrompt(member.name, qualifying, roster.head),
      });
    }

    for (const wake of workerWakes) {
      try {
        await this.onWakeWorker(wake.memberName, wake.prompt);
        // `markNudged` only ever moves forward, so advancing it before delivery
        // would strand the mention forever when the wake rejects.
        await this.store.markNudged(wake.memberName, wake.seq);
      } catch (err) {
        debugLogger.warn(
          `Failed to wake swarm worker "${wake.memberName}":`,
          err,
        );
      }
    }
  }

  /**
   * Re-checks qualifying unseen messages for a single worker that has just
   * settled into `'waiting'` (closes the async race window between `checkStop`
   * and `IDLE` state transition). Deliberately does NOT reset
   * `lastBoardActivityAt` so idle transitions never reset the stall watchdog.
   */
  async flushMemberOnIdle(memberName: string): Promise<boolean> {
    if (this.disposed || memberName === SWARM_COORDINATOR_NAME) return false;

    const roster = await this.store.readRoster();
    const member = roster.members[memberName];
    if (!member || member.state === 'killed') return false;

    const effectiveState =
      this.getLiveMemberStateFn?.(memberName) ?? member.state;
    if (effectiveState !== 'waiting' && effectiveState !== 'stopped') {
      return false;
    }

    const floorSeq = Math.max(member.lastReadSeq, member.lastNudgedSeq);
    if (roster.head <= floorSeq) return false;

    const messages = await this.store.readBoardMessages();
    const qualifying = messages.filter(
      (m) =>
        m.seq > floorSeq &&
        doesMessageQualifyForMember(
          {
            name: member.name,
            state: effectiveState,
            waitMentionsOnly: member.waitMentionsOnly ?? true,
          },
          m,
        ),
    );
    if (qualifying.length === 0) return false;

    const latest = qualifying[qualifying.length - 1]!;
    try {
      await this.onWakeWorker(
        memberName,
        formatWorkerWakePrompt(memberName, qualifying, roster.head),
      );
    } catch (err) {
      debugLogger.warn(
        `Failed to wake swarm worker "${memberName}" on idle:`,
        err,
      );
      return false;
    }
    await this.store.markNudged(memberName, latest.seq);
    return true;
  }

  /** Starts the built-in zero-LLM stall watchdog timer. */
  startWatchdog(): void {
    if (this.disposed || this.stallTimer || this.stallThresholdMs <= 0) {
      return;
    }
    this.stallTimer = setInterval(() => {
      void this.checkStall().catch((err) => {
        debugLogger.warn('Swarm stall watchdog tick failed:', err);
      });
    }, this.stallCheckIntervalMs);
    this.stallTimer.unref();
  }

  stopWatchdog(): void {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /**
   * Evaluates stall conditions once (also callable directly by unit tests).
   * Returns true if a stall wake was emitted.
   */
  async checkStall(): Promise<boolean> {
    if (this.disposed || this.stallThresholdMs <= 0) {
      return false;
    }

    const roster = await this.store.readRoster();
    const workers = Object.values(roster.members).filter(
      (m) => m.name !== SWARM_COORDINATOR_NAME && m.state !== 'killed',
    );
    if (workers.length === 0) {
      return false;
    }

    // Pause watchdog while any worker is waiting on user tool approval.
    const anyApprovalPending =
      this.hasAwaitingApprovalFn() ||
      workers.some((w) => w.awaitingApproval === true);
    if (anyApprovalPending) {
      this.lastBoardActivityAt = this.now();
      return false;
    }

    // If any worker is actively working, the swarm is making progress.
    const anyWorking = workers.some((w) => {
      const liveState = this.getLiveMemberStateFn?.(w.name) ?? w.state;
      return liveState === 'working';
    });
    if (anyWorking) {
      return false;
    }

    // Check if unfinished work remains.
    const plan = await this.store.readPlan();
    if (plan) {
      const items = Object.values(plan.workItems);
      const hasUnfinished = items.some(
        (item) => item.status !== 'done' && item.status !== 'stopped',
      );
      if (items.length > 0 && !hasUnfinished) {
        return false;
      }
    }

    const idleMs = this.now() - this.lastBoardActivityAt;
    if (idleMs < this.stallThresholdMs) {
      return false;
    }

    // Emit at most once per stall episode (until head advances).
    if (this.lastStallNotifiedHead === roster.head) {
      return false;
    }
    this.lastStallNotifiedHead = roster.head;

    this.deliverCoordinatorWake({
      swarmId: roster.swarmId,
      sessionId: roster.sessionId,
      latestSeq: roster.head,
      unreadCount: Math.max(
        0,
        roster.head -
          (roster.members[SWARM_COORDINATOR_NAME]?.lastReadSeq ?? 0),
      ),
      fromAgents: [],
      reason: 'stall',
      summary: `Swarm "${roster.title}" appears stalled: all ${workers.length} active worker(s) are idle with no board activity for ${Math.round(idleMs / 1000)}s (head=#${roster.head}).`,
      ts: this.now(),
    });
    return true;
  }

  /**
   * Coalesces back-to-back Coordinator wakes into one event carrying the
   * latest `latestSeq` and union of `fromAgents`.
   */
  private deliverCoordinatorWake(event: SwarmCoordinatorWakeEvent): void {
    if (this.pendingCoordinatorWake) {
      const mergedFrom = Array.from(
        new Set([
          ...this.pendingCoordinatorWake.fromAgents,
          ...event.fromAgents,
        ]),
      );
      this.pendingCoordinatorWake = {
        ...event,
        latestSeq: Math.max(
          this.pendingCoordinatorWake.latestSeq,
          event.latestSeq,
        ),
        fromAgents: mergedFrom,
      };
      return;
    }

    this.pendingCoordinatorWake = event;
    queueMicrotask(() => {
      const payload = this.pendingCoordinatorWake;
      this.pendingCoordinatorWake = null;
      if (!payload || this.disposed) return;
      for (const cb of this.coordinatorCallbacks) {
        try {
          cb(payload);
        } catch (err) {
          debugLogger.warn('Coordinator wake callback threw:', err);
        }
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.stopWatchdog();
    this.pendingParks.clear();
    this.pendingCoordinatorWake = null;
    this.coordinatorCallbacks.clear();
  }
}
