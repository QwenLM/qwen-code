/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { randomUUID } from 'node:crypto';
import { isChildNotificationSource } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { HostedMonitorWakeTurn } from './hosted-monitor-wake.js';
import {
  wakeHasPriorAttempt,
  MonitorWakeTransientReadError,
} from './hosted-monitor-wake.js';
import type { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { LOOP_INPUT_SOURCE } from './hosted-loop-session.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import { HostedMcpRecoveryRequiredError } from './hosted-mcp-session.js';
import { HostedHookRecoveryRequiredError } from './hosted-hook-session.js';
import { LlmRequestPreparationError } from '@qwen-code/qwen-code-core/core/llm-chat.js';

/**
 * The Session's one wake-recovery classification, shared by its wiring
 * and its witnesses — the classes do not set `name`, so matching by name
 * would silently consume every recovery exception while the wiring stays
 * green, which is exactly how the round-9 regression shipped.
 */
export function monitorWakeNeedsRecovery(
  cause: unknown,
): cause is
  | HostedToolRecoveryRequiredError
  | HostedMcpRecoveryRequiredError
  | HostedHookRecoveryRequiredError
  | LlmRequestPreparationError {
  return (
    cause instanceof HostedToolRecoveryRequiredError ||
    cause instanceof HostedMcpRecoveryRequiredError ||
    cause instanceof HostedHookRecoveryRequiredError ||
    cause instanceof LlmRequestPreparationError
  );
}

// H3 of #12827: the wake turn's admission arm, lifted out of the Session
// builder so the pump's own integrity rule — the busy verdict must be
// re-read after every journal read — can be verified directly rather than
// behind a private closure. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.

/** The narrow slice of the Session the wake turn writes and reads. */
export interface MonitorWakeTurnSession {
  session: {
    active?: {
      readonly promptId: string;
      readonly digest: string;
      readonly abort: AbortController;
    };
    blocked: boolean;
    managed: {
      sink: Pick<ManagedSessionRecordSink, 'project' | 'write'>;
    };
  };
}

export function createMonitorWakeRunTurn(params: {
  readonly session: MonitorWakeTurnSession['session'];
  readonly sessionId: string;
  readonly cwd: string;
  readonly executeHostedTurn: (
    promptId: string,
    text: string,
    abort: AbortController,
  ) => Promise<unknown>;
  /** Commits a loop tick's expanded content once the turn delivered it, so an
   * aborted tick cannot poison the resolver's full-vs-reminder cache. */
  readonly markLoopDelivered?: () => void;
  /** Fire-time sentinel expansion at delivery. Returns the text plus whether
   * a sentinel was expanded (only then is the resolver cache committed), or
   * null when a denied re-review settled the input (the loop ends). */
  readonly expandLoopFire?: (
    turnId: string,
    text: string,
  ) => Promise<{ text: string; expanded: boolean } | null>;
  readonly busy: () => boolean;
  /** A turn its source no longer runs (H4d-b: a stopped run's message),
   * re-read with the busy verdict right before the turn starts. */
  readonly held?: (turn: HostedMonitorWakeTurn) => boolean;
  readonly cancelled?: (
    turn: HostedMonitorWakeTurn,
  ) => boolean | Promise<boolean>;
  /** Reads what the Store froze for the turn before the turn starts, so that
   * a Store fault delays the turn instead of ending it. Rejects with
   * MonitorWakeTransientReadError on such a fault, and with nothing else. */
  readonly readSettings?: (turnId: string) => Promise<void>;
  /**
   * The recovery-required classification. It is injected because these
   * error classes must be matched by type — their
   * constructors never assign `name`, so every instance reads `name ===
   * 'Error'` and a name comparison silently reclassifies a recovery
   * exception as an ordinary failure, settling its unconsumed input.
   */
  readonly needsRecovery: (cause: unknown) => boolean;
  /**
   * H5/F5: a source's own terminal settlement for a wake turn it already
   * ran (a channel input cannot mint a second user record, and a text
   * turn has no checkpoint to continue). 'settled' means the input is
   * settled and the pump continues without freezing the Session; 'held'
   * means a durable approval owns the wait and the Session must stay
   * usable — blocking it would refuse the approval's own resolve route;
   * 'busy' means the recovery proof stands but a transient fault ended
   * this attempt, so the pump retries it like any synchronous
   * contention; absent or false keeps the recovery-blocked freeze.
   */
  readonly settleInterrupted?: (
    turn: HostedMonitorWakeTurn,
    attempted: ChatRecord[],
  ) => Promise<'settled' | 'held' | 'busy' | false>;
  /**
   * A wake turn that died waiting for an approval its saved continuation can
   * resume runs that continuation, as a parked prompt's takeover does,
   * instead of settling as a crash. Resolves to the resumed run, or undefined
   * when the turn has no such wait or its continuation is durably refused.
   * Rejects only on a transient fault, which the pump retries.
   */
  readonly resumeInterrupted?: (
    turn: HostedMonitorWakeTurn,
  ) => Promise<((abort: AbortController) => Promise<unknown>) | undefined>;
  readonly writeStderr: (line: string) => void;
}): (
  turn: HostedMonitorWakeTurn,
) => Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'> {
  const { session } = params;
  // A settled turn burns the input either way, so the pump still advances —
  // but only a completed one proves the child result was delivered to the
  // model: anything cancelled or errored answers 'settled_incomplete', which
  // the consumption gate refuses.
  const settledAs = (turnResult: unknown) =>
    (turnResult as { systemPayload?: Record<string, unknown> } | null)
      ?.systemPayload?.['state'] === 'completed'
      ? ('settled' as const)
      : ('settled_incomplete' as const);
  const failed = async (turnId: string, cause: unknown) => {
    if (params.needsRecovery(cause)) {
      // Something parked mid-turn: a later settle or takeover consumes
      // the input, exactly like a parked prompt.
      session.blocked = true;
      params.writeStderr(
        'qwen serve: Monitor wake turn ' +
          turnId +
          ' is recovery blocked: ' +
          String(cause),
      );
      return 'recovery' as const;
    }
    try {
      await session.managed.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: params.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        cwd: params.cwd,
        version: 'hosted-harness/1',
        subtype: 'turn_result',
        systemPayload: {
          promptId: turnId,
          state: 'error',
          stopReason: 'error',
          endedAt: Date.now(),
        },
      } as ChatRecord);
    } catch {
      // The settle log is best-effort; the pump's caller decides what a
      // lost journal write means.
    }
    throw cause;
  };
  return async (turn) => {
    if (params.busy() || session.blocked) return 'busy';
    const attempted = await session.managed.sink.project();
    if (wakeHasPriorAttempt(attempted, turn.turnId)) {
      let resume: ((abort: AbortController) => Promise<unknown>) | undefined;
      let cancelled = false;
      try {
        // A resume needs the input too, so without it the turn is a crash.
        if (turn.unreadable === undefined)
          resume = await params.resumeInterrupted?.(turn);
        cancelled = !!resume && (await params.cancelled?.(turn)) === true;
        // A cancelled turn waits too: its resume still needs the Store, and
        // a fault there would end it as a crash instead of cancelled.
        if (resume) await params.readSettings?.(turn.turnId);
      } catch (cause) {
        if (cause instanceof MonitorWakeTransientReadError) return 'busy';
        params.writeStderr(
          'qwen serve: Interrupted wake turn ' +
            turn.turnId +
            ' could not read its saved state this pass; the next wake attempt reads it again: ' +
            String(cause),
        );
        return 'busy';
      }
      if (resume) {
        if (params.busy() || session.blocked) return 'busy';
        const abort = new AbortController();
        // A cancelled source resumes already aborted, as a cancelled
        // prompt's takeover does: the wait ends cancelled and the
        // checkpoint moves on, which the crash path cannot do.
        if (cancelled) abort.abort();
        session.active = { promptId: turn.turnId, digest: '', abort };
        try {
          return settledAs(await resume(abort));
        } catch (cause) {
          return await failed(turn.turnId, cause);
        } finally {
          session.active = undefined;
        }
      }
      let interrupted: 'settled' | 'held' | 'busy' | false | undefined;
      try {
        interrupted = await params.settleInterrupted?.(turn, attempted);
      } catch (cause) {
        // The settle hook classifies its own durable failures; anything
        // that escapes it — a rejected terminal-record write among them —
        // shares the transient account: this attempt ends without anything
        // settled, and the busy retry re-drives next wake (F6).
        params.writeStderr(
          'qwen serve: Interrupted channel wake turn ' +
            turn.turnId +
            ' could not settle this pass; the next wake attempt drives it again: ' +
            String(cause),
        );
        return 'busy';
      }
      if (interrupted === 'settled') {
        params.writeStderr(
          'qwen serve: Interrupted channel wake turn ' +
            turn.turnId +
            ' was settled without a reply; the Session stays usable.',
        );
        return 'settled';
      }
      if (interrupted === 'held') {
        params.writeStderr(
          'qwen serve: Interrupted channel wake turn ' +
            turn.turnId +
            ' keeps its durable wait for its approval; the Session stays usable.',
        );
        return 'held';
      }
      if (interrupted === 'busy') {
        // A transiently faulted recovery attempt: the proof discipline
        // still stands (nothing settled), and the pump's busy retry is
        // the only re-drive that does not mint a second user record.
        return 'busy';
      }
      // The notification ran and died inside the turn it started.
      // Re-driving it text-only would mint a second user record and an
      // unanswered first call in the model's history, so it is for the
      // recovery fleet, never for the pump. Distinct from 'settled', so a
      // caller tracking the turn settles its stop the honest way.
      session.blocked = true;
      params.writeStderr(
        'qwen serve: Monitor wake turn ' +
          turn.turnId +
          ' needs recovery, not a re-drive.',
      );
      return 'recovery';
    }
    // The busy verdict must be re-read after every journal read: a prompt
    // route's own claim in this window would otherwise be cleared here,
    // losing its turn instead of queuing this one.
    if (params.busy() || session.blocked || params.held?.(turn)) return 'busy';
    const unreadable = turn.unreadable !== undefined;
    let cancelled: boolean | undefined;
    try {
      cancelled = !unreadable && (await params.cancelled?.(turn));
      if (!unreadable && !cancelled) await params.readSettings?.(turn.turnId);
    } catch (cause) {
      if (cause instanceof MonitorWakeTransientReadError) return 'busy';
      throw cause;
    }
    if (params.busy() || session.blocked || params.held?.(turn)) return 'busy';
    const abort = new AbortController();
    session.active = { promptId: turn.turnId, digest: '', abort };
    if (cancelled || unreadable) {
      try {
        await session.managed.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: params.sessionId,
          timestamp: new Date().toISOString(),
          type: 'system',
          cwd: params.cwd,
          version: 'hosted-harness/1',
          subtype: 'turn_result',
          systemPayload: {
            promptId: turn.turnId,
            state: unreadable ? 'error' : 'cancelled',
            stopReason: unreadable ? 'input_unreadable' : 'cancelled',
            endedAt: Date.now(),
          },
        } as ChatRecord);
        if (unreadable)
          params.writeStderr(
            `qwen serve: Wake turn ${turn.turnId} ended without running because the Store cannot serve its input: ${String(turn.unreadable)}`,
          );
        return 'settled_incomplete';
      } catch (cause) {
        params.writeStderr(
          'qwen serve: Queued wake turn ' +
            turn.turnId +
            ' could not settle this pass; the next wake attempt drives it again: ' +
            String(cause),
        );
        return 'busy';
      } finally {
        session.active = undefined;
      }
    }
    let turnResult: { systemPayload?: Record<string, unknown> } | null;
    try {
      // Fire-time sentinel expansion happens here, at delivery, not in the
      // pump's pick: a busy Session must not re-classify the same tick on
      // every retry, and a denied re-review settles the input and lets the
      // pump advance to the next pending input instead of stranding it.
      let turnText = turn.text;
      let didExpand = false;
      if (turn.source === LOOP_INPUT_SOURCE && params.expandLoopFire) {
        const expanded = await params.expandLoopFire(turn.turnId, turn.text);
        if (expanded === null) return 'settled';
        turnText = expanded.text;
        didExpand = expanded.expanded;
      }
      turnResult = (await params.executeHostedTurn(
        turn.turnId,
        turnText,
        abort,
      )) as { systemPayload?: Record<string, unknown> } | null;
      // Commit the resolver cache only for a completed turn that actually
      // expanded a sentinel: a non-sentinel loop turn must not commit an
      // orphaned expansion left pending by an earlier held/aborted/denied
      // fire, and a cancelled/errored turn's user record is stripped from
      // every later turn's history — committing it would leave each later
      // fire on a short reminder for guidance the model never received
      // (R8-1). executeHostedTurn settles those outcomes by returning the
      // record, not by throwing, so the guard cannot live in the catch.
      if (didExpand && turnResult?.systemPayload?.['state'] === 'completed') {
        params.markLoopDelivered?.();
      }
    } catch (cause) {
      return await failed(turn.turnId, cause);
    } finally {
      session.active = undefined;
    }
    return settledAs(turnResult);
  };
}

/**
 * H4b: the wake turn marks the delivered child result consumed only when
 * the turn itself completed. {@link createMonitorWakeRunTurn}'s
 * `'settled'` also answers the two blocked branches (a prior unfinished
 * attempt, a recovery-required error), where the Turn and its input
 * deliberately stay unsettled — those branches set `blocked`, which a
 * genuine settle never does, so the block flag is the witness that the
 * consumption must not commit. A cancelled or errored settle answers
 * `'settled_incomplete'`: the pump advances past the burned input, the
 * consumption gate does not fire, and the acceptance stays at
 * `accepting` — owed evidence that a settled record, never a resend,
 * reconciles.
 */
export function withChildAgentConsumption(
  runWakeTurn: (
    turn: HostedMonitorWakeTurn,
  ) => Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'>,
  session: {
    blocked: boolean;
    childAgents?: HostedChildAgentSession;
  },
  writeStderr: (line: string) => void = () => {},
): (
  turn: HostedMonitorWakeTurn,
) => Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'> {
  return async (turn) => {
    const outcome = await runWakeTurn(turn);
    const notificationTurnId = turn.notificationTurnId ?? turn.turnId;
    if (
      outcome === 'settled' &&
      !session.blocked &&
      // #13803: either child Session kind's acceptance notification.
      isChildNotificationSource(turn.source) &&
      notificationTurnId.endsWith(':accept:notify') &&
      session.childAgents
    ) {
      try {
        await session.childAgents.markConsumed(
          notificationTurnId.slice(0, -':accept:notify'.length),
        );
      } catch (cause) {
        // The wake settled the input durably already: a rejected consume
        // commit must never turn that completed turn into a Session
        // block — the acceptance stays at `accepting`, owed evidence the
        // relay's own deliver arm reconciles.
        writeStderr(
          'qwen serve: Hosted acceptance consumption faltered (owed evidence kept): ' +
            String(cause),
        );
      }
    }
    return outcome;
  };
}
