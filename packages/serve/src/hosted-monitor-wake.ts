/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { CHILD_NOTIFICATION_SOURCES } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';

// H3 of #12827: the embedded scheduler that makes a Monitor wake
// effective. A monitor observation commits its notification input and its
// `wake.requested` in one transaction; this pump turns that pending input
// into a runnable activation. A busy Session queues the input in the
// journal exactly like a channel or Goal input — the pump re-reads the
// journal, so nothing is held in memory and a restart re-derives the
// pending set. A Session that is blocked keeps its reminders pending and
// reports them accurately; a closing Session settles its notifications
// model-free on the close path. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.

/** One pending notification, ready to be delivered to its turn. */
export interface HostedMonitorWakeTurn {
  readonly turnId: string;
  readonly text: string;
  /** Original notification consumed by a successful crash continuation. */
  readonly notificationTurnId?: string;
  /**
   * The committed input's source (`monitor`, H6's `automation`, H5's
   * `channel`, or H4b's `child_agent`): an automation run settles from
   * its turn, and a child acceptance's evidence gets consumed after the
   * turn settles, which a monitor notification never owes. It also lets
   * a settle hook tell a channel turn apart.
   */
  readonly source?: string;
  /** The Store's answer that it can never serve this turn's input: the turn
   * ends without running, and `text` is empty. */
  readonly unreadable?: unknown;
}

export type HostedMonitorWakeState = 'idle' | 'busy' | 'blocked';

/**
 * A durable-resource read that faulted after the Store's own retry: the
 * committed input is still owed, so the pump retries the read on its
 * cadence instead of parking the resident Session as terminally broken.
 * A Store verdict that the resource itself is missing or unreadable rides
 * here too until `isLostWakeInput` classifies it as terminal.
 */
export class MonitorWakeTransientReadError extends Error {}

/**
 * Whether the wake turn's id already carries durable history. A previous
 * attempt that reached the transcript and died there left work behind —
 * exactly what its recovery paths own — while a fresh text re-drive would
 * mint a second user record and hand the model a transcript whose first
 * attempt's call was never answered.
 */
export function wakeHasPriorAttempt(
  entries: ReadonlyArray<{ readonly daemonPromptId?: string }>,
  turnId: string,
): boolean {
  return entries.some((entry) => entry.daemonPromptId === turnId);
}

export interface HostedMonitorWakeDeps {
  /**
   * The oldest pending monitor notification with its envelope text, or
   * undefined when the Session owes none. An input the Store can never serve
   * answers as `unreadable`. Other read failures must throw; a durable
   * resource fault throws as {@link MonitorWakeTransientReadError}
   * and the pump retries it on its cadence, while anything else reports
   * through {@link failed}.
   */
  next(): Promise<HostedMonitorWakeTurn | undefined>;
  /**
   * The earliest future `notBefore` (epoch ms) among the pending wake
   * inputs that {@link next} skipped as not yet due, or undefined when
   * none is deferred. Read from the same journal pass as the last
   * {@link next} call, so the pump arms exactly one timer at that instant
   * instead of polling on its retry cadence. Optional: a Session with no
   * delayed-delivery producer omits it and the pump keeps its old
   * behavior. A kick (a new arm, a cancel, a load) re-evaluates.
   */
  deferUntil?(): number | undefined;
  /** Busy Sessions queue; blocked Sessions report their remainder. */
  state(): HostedMonitorWakeState;
  /**
   * Runs the notification's text turn and settles the input's turnId, or
   * marks the owner blocked when the turn cannot settle. Returns 'busy'
   * when the owner took a turn synchronously between the pump's state
   * check and this call — the pump retries; 'held' when a durable owner
   * (a pending approval) holds the wait — the pump re-derives on its slow
   * cadence without blocking, leaving the resolve route usable and
   * observing the final Action itself; anything else must consume the
   * input (the pump verifies the settle before taking the next one).
   * 'recovery' says the turn stopped in a way the journal cannot prove
   * either way — its trackers settle it for cause, never re-run it. The
   * busy claim must be checked and taken synchronously at the top of the
   * call so a prompt route admission cannot interleave.
   */
  runTurn(
    turn: HostedMonitorWakeTurn,
  ): Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'>;
  /** A failure the pump itself cannot recover: the owner decides. */
  failed(cause: unknown): void;
  /**
   * A Session blocked on a crash whose settle could not finish — its
   * parked Runtime executions, the wake session's lease, the consume
   * write — re-arms forever with no other kick source. While present,
   * each blocked pump pass lets the owner retry that settle once, before
   * re-arming: the state is re-read after it, so a settle that landed
   * lets this very pass run the inputs it freed. Must not throw; a
   * failure leaves the state blocked and the retry falls to the next
   * pass (or to a load, which runs the same settle from the journal).
   */
  recoverBlocked?(): Promise<void>;
}

export class HostedMonitorWakeScheduler {
  private inFlight = false;
  private closed = false;
  private pendingKick = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /**
   * The single deferral timer armed at the earliest future `notBefore`.
   * Separate from the busy/blocked retry so a due input's short retry is
   * never held behind a far-future wakeup; cleared at the top of every
   * pass (a kick re-derives) and on close.
   */
  private deferTimer: ReturnType<typeof setTimeout> | undefined;
  /** Callers of {@link exclusive} waiting for the pass in flight. */
  private readonly waiting: Array<(granted: boolean) => void> = [];
  /** Counts every hold of the pump: a pass, or exclusive work. */
  private holds = 0;
  /** The hold in flight when a waiter's wait last ran out. */
  private outlasted = -1;

  constructor(
    private readonly deps: HostedMonitorWakeDeps,
    private readonly retryMs = 500,
    // A held wait's owner decides on a human timescale: re-derive on a slow
    // cadence rather than the busy retry's, so the pump observes the final
    // Action without hammering the Store behind an approval.
    private readonly holdRetryMs = retryMs * 30,
  ) {}

  /**
   * An observation notification landed (or a Session just opened): try to
   * deliver what's pending. Idempotent — one pump per Session at a time,
   * and a kick that lands mid-pump is remembered for the one after it, so
   * a notification committed while this pump's last read ran is never
   * swallowed with it.
   */
  kick(): void {
    if (this.closed) return;
    if (this.inFlight) {
      this.pendingKick = true;
      return;
    }
    this.inFlight = true;
    this.holds += 1;
    void this.pump()
      .catch((cause: unknown) => {
        this.deps.failed(cause);
        // A pass that dies while its owner is blocked — a crash residue's
        // settle meeting a transient fault — must not take the reminders
        // with it: the blocked cycle re-arms itself, or only a reload
        // would ever run the same settle again.
        if (!this.closed && this.deps.state() === 'blocked') {
          this.armRetry();
        }
      })
      .finally(() => this.release());
  }

  /**
   * Runs `work` while no pass is in flight and none can start. A caller
   * that settles the inputs a pass reads (the reconcile route's crash
   * repair) would otherwise finish inside one of the pass's awaits, and
   * the pass would act on an input already consumed (#14538). A pass in
   * flight hands over to the first waiter when it returns, before any
   * remembered kick starts another; one that outlasts `waitMs` (a live
   * turn, a slow Store or Broker call) keeps the pump, and `work` never
   * runs. Kicks that land meanwhile are remembered for the pass after it.
   * Once a waiter's wait runs out, the hold in flight at that moment is not
   * waited for again: a stalled pass costs its callers one wait, not one
   * each. Closing the pump lets its waiters go without their work, and a
   * closed pump's pass in flight is waited for by nobody: its Session is
   * going away. With no pass in flight none can start, so the work still
   * runs.
   */
  async exclusive(work: () => Promise<void>, waitMs: number): Promise<void> {
    if (this.inFlight) {
      if (this.closed || this.outlasted === this.holds) return;
      const granted = await new Promise<boolean>((resolve) => {
        const take = (granted: boolean) => {
          clearTimeout(timer);
          resolve(granted);
        };
        const timer = setTimeout(() => {
          const at = this.waiting.indexOf(take);
          if (at !== -1) this.waiting.splice(at, 1);
          this.outlasted = this.holds;
          resolve(false);
        }, waitMs);
        timer.unref();
        this.waiting.push(take);
      });
      if (!granted) return;
    } else {
      this.inFlight = true;
      this.holds += 1;
    }
    try {
      await work();
    } finally {
      this.release();
    }
  }

  /**
   * The owner is going away: stop every future pump, so nothing starts a
   * turn while the Session drains and closes.
   */
  close(): void {
    this.closed = true;
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
    this.clearDeferral();
    for (const take of this.waiting.splice(0)) take(false);
  }

  private async pump(): Promise<void> {
    // A pass re-derives the pending set, so any deferral armed by the
    // previous pass is stale until this one decides anew.
    this.clearDeferral();
    for (;;) {
      if (this.closed) return;
      const state = this.deps.state();
      // A transiently blocked Session — an MCP or Hook operation in
      // flight, or an activation that has not come up yet — has no other
      // kick source, so the reminder arms its own retry here too. A
      // crash-blocked one gets its settle retried first: when it lands,
      // this same pass runs what it freed instead of waiting a cycle.
      if (state === 'blocked') {
        if (this.deps.recoverBlocked === undefined) {
          this.armRetry();
          return;
        }
        await this.deps.recoverBlocked();
        if (this.deps.state() === 'blocked') {
          this.armRetry();
          return;
        }
      }
      let next: HostedMonitorWakeTurn | undefined;
      try {
        next = await this.deps.next();
      } catch (cause) {
        // A faulting envelope read is owed the same retry cadence as a
        // busy Session: the durable input stays pending, and everything
        // the pump would have parked on heals without a detach.
        if (cause instanceof MonitorWakeTransientReadError) {
          this.armRetry();
          return;
        }
        throw cause;
      }
      if (next === undefined) {
        this.deferIfPending();
        return;
      }
      if (state === 'busy' || this.deps.state() === 'busy') {
        this.armRetry();
        return;
      }
      const outcome = await this.deps.runTurn(next);
      if (outcome === 'busy') {
        this.armRetry();
        return;
      }
      // A held wait belongs to its durable owner (a pending approval): no
      // busy retry and no settle-verify — but the durable Action decides
      // in this process, so the pump re-derives on the slow cadence and
      // settles the ended wait itself instead of waiting for a new input.
      if (outcome === 'held') {
        this.armRetry(this.holdRetryMs);
        return;
      }
      // runTurn must have consumed the input: re-reading the journal is
      // the only honest check, and consuming is what lets the next
      // notification's turn begin. When the owner's own settle path went
      // blocked meanwhile — a crash residue its consume write could not
      // finish — that accurate blocked is where this pump stops: it keeps
      // its own reminder armed, so the settle is retried instead of
      // waiting for a reload or another caller to kick. Anything else
      // that leaves the input in place is a programming error and is
      // thrown.
      let again: HostedMonitorWakeTurn | undefined;
      try {
        again = await this.deps.next();
      } catch (cause) {
        // The settle-verify read walks the same durable path as the intake
        // read: a transient fault there owes the retry cadence too, or the
        // Session latches blocked behind a verified settle (R10 P2).
        if (cause instanceof MonitorWakeTransientReadError) {
          this.armRetry();
          return;
        }
        throw cause;
      }
      if (again?.turnId === next.turnId) {
        if (this.deps.state() === 'blocked') {
          this.armRetry();
          return;
        }
        throw new Error(
          `Monitor wake turn ${next.turnId} did not consume its input.`,
        );
      }
      if (again === undefined) {
        // A pass that ended blocked over an input its read no longer
        // returns (a stopped Session's message turn) owes the same
        // reminder, or only an unrelated kick retries that settle.
        if (this.deps.state() === 'blocked') this.armRetry();
        else this.deferIfPending();
        return;
      }
    }
  }

  /** The pass or exclusive caller in flight is done: hand over, or idle. */
  private release(): void {
    const next = this.waiting.shift();
    if (next !== undefined) {
      this.holds += 1;
      next(true);
      return;
    }
    this.inFlight = false;
    if (this.pendingKick && !this.closed) {
      this.pendingKick = false;
      this.kick();
    }
  }

  private armRetry(delayMs = this.retryMs): void {
    if (this.retry !== undefined) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.kick();
    }, delayMs);
    this.retry.unref();
  }

  /**
   * Nothing is due: if a pending input is deferred to a future instant,
   * arm exactly one timer there instead of polling. An overdue or absent
   * deferral arms nothing — the next kick re-derives. The timer shares no
   * slot with the busy/blocked retry, so a due input is never held behind
   * a far-future wakeup.
   */
  private deferIfPending(): void {
    // A close that lands mid-pass must not leave a timer armed behind it.
    if (this.closed) return;
    const until = this.deps.deferUntil?.();
    if (until === undefined) return;
    const delay = Math.max(0, until - Date.now());
    this.clearDeferral();
    this.deferTimer = setTimeout(() => {
      this.deferTimer = undefined;
      this.kick();
    }, delay);
    this.deferTimer.unref();
  }

  private clearDeferral(): void {
    if (this.deferTimer !== undefined) clearTimeout(this.deferTimer);
    this.deferTimer = undefined;
  }
}

/**
 * The unadmittable path: a monitor or child-agent notification that never
 * ran a turn settles cancelled without a model turn, under the turn-result
 * record's own idempotency key. Called on the close path so no wedged
 * notification parks the Session as `hosted_turn_recovery_required` at its
 * next open. A notification whose wake turn already started belongs to the
 * recovery fleet, never to a `cancelled` line on top of a turn that ran.
 */
export async function settlePendingMonitorInputs(params: {
  readonly authority: LocalManagedSessionAuthority;
  readonly sink: ManagedSessionRecordSink;
  readonly sessionId: string;
  readonly cwd: string;
  /** The notification sources to settle; H5 adds `channel`, H6 adds
   * `automation`, and #13803 adds `workflow` to the monitor family. */
  readonly sources?: readonly string[];
  /** Why the inputs never ran; a close by default. */
  readonly stopReason?: string;
}): Promise<number> {
  const sources = params.sources ?? ['monitor', ...CHILD_NOTIFICATION_SOURCES];
  // The whole committed prefix, not a bounded page: a notification input
  // lands late in the log, and `readEvents()` alone would stop at the
  // default page and leave the Session's owed inputs unsettled — which is
  // exactly the wedge this close-path settle exists to prevent.
  const authority = params.authority;
  const queued = pendingSessionInputs(
    authority.eventOutline(authority.committedSequence),
  ).filter((input) => sources.includes(input.source));
  // A close over no such input pays no transcript projection at all: every
  // close path induced by an attached Session would otherwise page the
  // whole committed prefix.
  if (queued.length === 0) {
    return 0;
  }
  const attempted = await params.sink.project();
  const pending = queued.filter(
    (input) => !wakeHasPriorAttempt(attempted, input.turnId),
  );
  for (const input of pending) {
    const settle: ChatRecord = {
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: params.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      cwd: params.cwd,
      version: 'hosted-harness/1',
      subtype: 'turn_result',
      systemPayload: {
        promptId: input.turnId,
        state: 'cancelled',
        stopReason: params.stopReason ?? 'session_closing',
        endedAt: Date.now(),
      },
    };
    await params.sink.write(settle);
  }
  return pending.length;
}
