/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as delay } from 'node:timers/promises';
import {
  MANAGED_OUTBOUND_LIMIT,
  type ManagedChannelAdapter,
  type ManagedChannelControlPlane,
  type ManagedChannelCredential,
  type ManagedChannelPolicy,
  type ManagedClaimedDelivery,
  type ManagedInboundEvent,
  type ManagedReceipt,
} from './managed-channel.js';
import { resolvePrivatePolicy } from './private-policy.js';

export const MANAGED_CLAIM_BATCH = 16;
export const MANAGED_PENDING_LIMIT = 32;
export const MANAGED_RECENT_LIMIT = 256;
export const MANAGED_DEFAULT_POLL_INTERVAL = 2_000;
// Shared by the clamp and the operator-facing diagnostic so a bound change
// cannot leave the message stating a range the code no longer enforces
// (#17396 R1-3).
export const MANAGED_MIN_POLL_INTERVAL = 250;
export const MANAGED_MAX_POLL_INTERVAL = 2_147_483_647;
export const MANAGED_INSTANCE_REFUSAL_DROP_LIMIT = 1;

/**
 * Refusal codes whose every determinant comes from the channel instance row,
 * not the message: a streak indicts the instance's workspace binding, not the
 * mail. The first still drops as the poison message it may be (R3-1), and past
 * the limit the claim is held and admission stalls instead of destroying every
 * inbound message behind one routine log line (R5-1).
 */
export const MANAGED_INSTANCE_SCOPED_REFUSALS: ReadonlySet<string> = new Set([
  'workspace_not_found',
  'workspace_forbidden',
  'actor_scope_mismatch',
  'workspace_unavailable',
]);

const CHANNEL_NOT_FOUND = 'channel_not_found';

export interface ManagedHeldRecord {
  eventId: string;
  /**
   * Set while the instance-scoped stall holds this claim: the stall flag is
   * in-memory, so the marker is what re-arms it after a restart, and the claim
   * itself never drops while it is set.
   */
  held?: boolean;
}

export interface ManagedPendingRecord extends ManagedHeldRecord {
  /**
   * The full admission, persisted because the provider acks a frame on receipt
   * and never redelivers it: after a restart the claim re-drives this exact
   * event, never a rebuilt one.
   */
  event: ManagedInboundEvent;
  inputId?: string;
}

export interface ManagedOutboundRecord {
  deliveryId: string;
  ordinal: number;
  messageId?: string;
  /**
   * Set once the provider answered. A crash before the control plane's own
   * answer replays this receipt idempotently — never a uniform unknown — so a
   * delivery the server already settled still converges.
   */
  receipt?: ManagedReceipt;
}

export interface ManagedLedgerState<
  TPending extends ManagedHeldRecord = ManagedPendingRecord,
  TOutbound extends ManagedOutboundRecord = ManagedOutboundRecord,
> {
  version: 1;
  generation: number;
  /**
   * Consecutive instance-scoped refusal verdicts. Persisted so a restart resumes
   * the episode instead of paying the first-occurrence sacrifice again (R10-1):
   * only the held claim's own fresh admission proves the binding answers again
   * and resets it.
   */
  instanceRefusals?: number;
  pending: TPending[];
  outbound: TOutbound[];
  recent?: string[];
}

// Mirror the email credential rule: a copy-paste trailing newline or an
// embedded CR/LF/NUL must be rejected, not passed through to the provider's
// auth/token exchange where it surfaces as an auth error pointing at the
// credential.
export function isValidManagedCredential(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\r\n\0]/.test(value);
}

export function resolveManagedPollInterval(rawInterval: unknown): {
  pollInterval: number;
  rewritten: boolean;
} {
  const pollInterval = Number(rawInterval ?? MANAGED_DEFAULT_POLL_INTERVAL);
  const accepted =
    Number.isSafeInteger(pollInterval) &&
    pollInterval >= MANAGED_MIN_POLL_INTERVAL &&
    pollInterval <= MANAGED_MAX_POLL_INTERVAL;
  return {
    pollInterval: accepted ? pollInterval : MANAGED_DEFAULT_POLL_INTERVAL,
    rewritten: rawInterval !== undefined && !accepted,
  };
}

export function resolveManagedPrivatePolicy(
  adapter: ManagedChannelAdapter,
  config: Readonly<Record<string, unknown>>,
  label: string,
): ManagedChannelPolicy {
  const senderPolicy = resolvePrivatePolicy(config);
  if (senderPolicy === 'pairing') {
    throw new Error(
      `The managed ${label} path does not support privatePolicy "pairing"; use allowedUsers, open, or disabled.`,
    );
  }
  const allowed = config['allowedUsers'];
  return {
    adapter,
    senderPolicy:
      senderPolicy === 'disabled' || senderPolicy === 'open'
        ? senderPolicy
        : 'allowlist',
    allowedSenders: Array.isArray(allowed)
      ? allowed.filter((entry): entry is string => typeof entry === 'string')
      : [],
    dispatchMode: config['dispatchMode'] === 'steer' ? 'steer' : 'followup',
  };
}

export function isManagedSenderAllowed(
  policy: Pick<ManagedChannelPolicy, 'senderPolicy' | 'allowedSenders'>,
  sender: string,
): boolean {
  switch (policy.senderPolicy) {
    case 'disabled':
      return false;
    case 'open':
      return true;
    default:
      return policy.allowedSenders.includes(sender);
  }
}

export function isManagedRegistrationRefusal(error: unknown): boolean {
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  return (
    (status === 404 && String(code) === CHANNEL_NOT_FOUND) ||
    (status === 409 &&
      (code === 'channel_generation_unregistered' ||
        code === 'channel_disconnected'))
  );
}

export function isManagedDeterministicInboundRefusal(error: unknown): boolean {
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  return (
    typeof status === 'number' &&
    (status === 400 ||
      status === 403 ||
      status === 409 ||
      (status === 404 && MANAGED_INSTANCE_SCOPED_REFUSALS.has(String(code))))
  );
}

export function isManagedDeterministicReceiptRefusal(error: unknown): boolean {
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  return (
    status === 400 ||
    status === 403 ||
    status === 409 ||
    (status === 404 && code === 'delivery_not_found')
  );
}

// The store rethrows a fixed sentence shared across providers; the fs error
// rides on `cause`. Log the cause so ENOSPC, EACCES and a read-only mount stay
// distinguishable (#17432 R1-3).
export function managedPersistErrorText(error: unknown): string {
  return String((error as Error).cause ?? error);
}

/**
 * The settled delivery state a receipt answer surfaces, if any. The control
 * plane returns the delivery view (carrying `state`); a double that does not
 * surface it resolves to undefined, which reads as "not provably terminal".
 */
export function managedSettledDeliveryState(
  settled: unknown,
): string | undefined {
  if (settled && typeof settled === 'object') {
    const state = (settled as { state?: unknown }).state;
    if (typeof state === 'string') return state;
  }
  return undefined;
}

export type ManagedSettledReason = 'admitted' | 'refused' | 'policy_drop';

export interface ManagedChannelDriverOptions {
  readonly label: string;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly policy: ManagedChannelPolicy;
  readonly log: (line: string) => void;
  readonly isRunning: () => boolean;
  readonly persist: () => void;
  readonly recentLimit?: number;
  /**
   * Maximum deliveries claimed per `pullOutbox` call. Defaults to
   * `MANAGED_CLAIM_BATCH`. Weixin passes `1` so a failure while sending the
   * first delivery (such as a -14 expired session) never abandons other
   * deliveries already moved to `sending` server-side.
   */
  readonly claimBatchSize?: number;
  /**
   * Noun used in refusal diagnostics (`every <noun> is refused`, `the <noun> is
   * skipped`). Defaults to `'message'`; GitHub passes `'comment'`.
   */
  readonly itemNoun?: string;
  /**
   * Policy re-check evaluated before re-driving each persisted pending claim.
   * Defaults to `isManagedSenderAllowed(policy, event.senderId)`; GitHub also
   * enforces its repository allowlist.
   */
  readonly isPendingAllowed?: (event: ManagedInboundEvent) => boolean;
  /**
   * Reason phrase inserted into the policy-drop log line. Defaults to
   * `'the current sender policy'`; GitHub names the repo allowlist too.
   */
  readonly policyDropReason?: string;
  /**
   * Optional custom settled-event recorder returning a rollback closure for
   * settle-persist failures. Defaults to appending `eventId` to `state.recent`
   * on `'admitted'` and `'refused'`; GitHub records into
   * `state.cursor.dispatchedComments` across all three reasons.
   */
  readonly recordSettledEvent?: (
    eventId: string,
    reason: ManagedSettledReason,
  ) => () => void;
  /**
   * Optional callback invoked before `ensureRegistered` rethrows a registration
   * failure (email uses this to emit its 4xx-vs-unanswered line).
   */
  readonly onRegisterError?: (generation: number, error: unknown) => void;
  /**
   * Optional channel credential sent with registration. GitHub supplies its
   * token so the control plane can offer it as a same-workspace fallback.
   */
  readonly registrationCredential?: () => ManagedChannelCredential | undefined;
  /**
   * When true (default, shared by DingTalk and GitHub), format local ledger
   * persistence errors via `(error.cause ?? error)` so ENOSPC/EACCES stay
   * distinguishable (#17432 R1-3). WeCom and email opt out to keep `String(error)`.
   */
  readonly formatPersistErrorWithCause?: boolean;
  /**
   * When true (default, shared by DingTalk and GitHub), a failed persist after
   * an accepted admission rolls back the in-memory settle and logs a latched
   * line instead of throwing (#17173 R10, #17432 R1-1/R1-2). WeCom opts out and
   * rethrows.
   */
  readonly rollbackOnSettlePersistFailure?: boolean;
  /**
   * When true (default, shared by DingTalk and GitHub), persist failures on
   * deterministic refusal / policy drops and held-claim writes are logged and
   * contained instead of throwing: memory is already applied and disk keeps the
   * claim, so a restart re-drives it into the same refusal. WeCom opts out and
   * lets the write throw.
   */
  readonly containRefusalPersistFailure?: boolean;
  /**
   * When true (WeCom), lifting a stall via a held claim's fresh admission emits
   * an explicit resume log line explaining the streak reset. Defaults to false
   * (DingTalk and GitHub clear the flag silently).
   */
  readonly logFreshStallReset?: boolean;
  /**
   * When true (WeCom), mark failed registration errors so runPollLoop can latch
   * one outage line instead of logging every poll interval. Defaults to false
   * (DingTalk and GitHub log each tick failure plainly).
   */
  readonly latchRegistrationErrors?: boolean;
  /**
   * When true (WeCom, round-4 fix), transient errors during orphan receipt
   * replay log and continue to the next entry rather than throwing and blocking
   * pullOutbox. Defaults to false (DingTalk, GitHub, and email rethrow).
   */
  readonly containTransientOrphanRefusal?: boolean;
}

export interface ManagedPreparedSegment {
  readonly messageId?: string;
  readonly rollback?: () => void;
}

export interface ManagedOutboxCallbacks<
  TTarget,
  TPrepared extends ManagedPreparedSegment = ManagedPreparedSegment,
> {
  /**
   * Whether the transport can currently send. A transient disconnect (reconnect
   * backoff) leaves the adapter running but unable to send, so the claim phase
   * must pause too: claiming now would move deliveries to sending server-side
   * only to settle them unknown, taking them out of automatic delivery while the
   * socket heals.
   */
  readonly canClaim?: () => boolean;
  /**
   * Optional per-segment readiness check evaluated alongside `isRunning()`
   * before sending each segment (email guards on an open SMTP transporter).
   */
  readonly canSendSegment?: () => boolean;
  /**
   * Optional hook invoked when `claimDeliveries` meets a registration refusal
   * (email logs its `outbox claim` refusal verdict before returning).
   */
  readonly onClaimRegistrationRefusal?: (
    status: unknown,
    code: unknown,
  ) => void;
  readonly resolveTarget: (
    delivery: ManagedClaimedDelivery,
  ) => { ok: true; target: TTarget } | { ok: false };
  readonly onDeliveryRejected?: (delivery: ManagedClaimedDelivery) => void;
  readonly prepareSegment: (
    delivery: ManagedClaimedDelivery,
    segment: ManagedClaimedDelivery['segments'][number],
    target: TTarget,
  ) => TPrepared;
  readonly sendSegment: (
    delivery: ManagedClaimedDelivery,
    segment: ManagedClaimedDelivery['segments'][number],
    target: TTarget,
    prepared: TPrepared,
  ) => Promise<ManagedReceipt>;
  readonly onSegmentOutcome?: (
    delivery: ManagedClaimedDelivery,
    segment: ManagedClaimedDelivery['segments'][number],
    outcome: ManagedReceipt,
  ) => void;
  readonly onSegmentReported?: (
    delivery: ManagedClaimedDelivery,
    segment: ManagedClaimedDelivery['segments'][number],
    outcome: ManagedReceipt,
    settled: unknown,
  ) => void;
}

/**
 * Shared control-plane state machine for managed channel adapters: registration,
 * pending admission re-drive with instance-scoped stall/recovery, claimed
 * delivery ledger/send/receipt discipline, orphan receipt replay, and poll loop
 * pacing. Providers keep only their transport/codec specifics.
 */
export class ManagedChannelDriver<
  TPending extends ManagedHeldRecord = ManagedPendingRecord,
  TOutbound extends ManagedOutboundRecord = ManagedOutboundRecord,
> {
  registeredGeneration?: number;
  instanceStalled = false;
  loggedRegistrationFailure = false;
  private loggedSettleFailure = false;

  private readonly label: string;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly policy: ManagedChannelPolicy;
  private readonly log: (line: string) => void;
  private readonly isRunning: () => boolean;
  private readonly persist: () => void;
  private readonly recentLimit: number;
  private readonly claimBatchSize: number;
  private readonly itemNoun: string;
  private readonly isPendingAllowed: (event: ManagedInboundEvent) => boolean;
  private readonly policyDropReason: string;
  private readonly recordSettledEvent?: (
    eventId: string,
    reason: ManagedSettledReason,
  ) => () => void;
  private readonly onRegisterError?: (
    generation: number,
    error: unknown,
  ) => void;
  private readonly registrationCredential?: () =>
    | ManagedChannelCredential
    | undefined;
  private readonly formatPersistError: (error: unknown) => string;
  private readonly rollbackOnSettlePersistFailure: boolean;
  private readonly containRefusalPersistFailure: boolean;
  private readonly logFreshStallReset: boolean;
  private readonly latchRegistrationErrors: boolean;
  private readonly containTransientOrphanRefusal: boolean;

  constructor(options: ManagedChannelDriverOptions) {
    this.label = options.label;
    this.controlPlane = options.controlPlane;
    this.policy = options.policy;
    this.log = options.log;
    this.isRunning = options.isRunning;
    this.persist = options.persist;
    this.recentLimit = options.recentLimit ?? MANAGED_RECENT_LIMIT;
    this.claimBatchSize =
      typeof options.claimBatchSize === 'number' &&
      Number.isSafeInteger(options.claimBatchSize) &&
      options.claimBatchSize >= 1
        ? options.claimBatchSize
        : MANAGED_CLAIM_BATCH;
    this.itemNoun = options.itemNoun ?? 'message';
    this.isPendingAllowed =
      options.isPendingAllowed ??
      ((event) => isManagedSenderAllowed(this.policy, event.senderId));
    this.policyDropReason =
      options.policyDropReason ?? 'the current sender policy';
    this.recordSettledEvent = options.recordSettledEvent;
    this.onRegisterError = options.onRegisterError;
    this.registrationCredential = options.registrationCredential;
    this.formatPersistError =
      (options.formatPersistErrorWithCause ?? true)
        ? managedPersistErrorText
        : (error) => String(error);
    this.rollbackOnSettlePersistFailure =
      options.rollbackOnSettlePersistFailure ?? true;
    this.containRefusalPersistFailure =
      options.containRefusalPersistFailure ?? true;
    this.logFreshStallReset = options.logFreshStallReset ?? false;
    this.latchRegistrationErrors = options.latchRegistrationErrors ?? false;
    this.containTransientOrphanRefusal =
      options.containTransientOrphanRefusal ?? false;
  }

  resetSessionState(): void {
    this.registeredGeneration = undefined;
    this.loggedRegistrationFailure = false;
    this.loggedSettleFailure = false;
  }

  /**
   * Re-arm the in-memory stall from a persisted held claim at start, and raise
   * the streak past the drop limit so the next instance-scoped refusal re-holds
   * without paying a new first-occurrence drop (R10-1).
   */
  rearmStallIfHeld(state: ManagedLedgerState<TPending, TOutbound>): void {
    if (state.pending.some((entry) => entry.held)) {
      this.instanceStalled = true;
      state.instanceRefusals = Math.max(
        state.instanceRefusals ?? 0,
        MANAGED_INSTANCE_REFUSAL_DROP_LIMIT + 1,
      );
    }
  }

  async ensureRegistered(
    platform: ManagedChannelAdapter,
    accountId: string,
    generation: number,
  ): Promise<void> {
    if (this.registeredGeneration === generation) return;
    try {
      const credential = this.registrationCredential?.();
      await this.controlPlane.register({
        platform,
        accountId,
        accountGeneration: generation,
        policy: this.policy,
        ...(credential ? { credential } : {}),
      });
      this.registeredGeneration = generation;
      this.loggedRegistrationFailure = false;
    } catch (error) {
      this.registeredGeneration = 0;
      this.onRegisterError?.(generation, error);
      // Mark the failure so runPollLoop latches its diagnostic instead of
      // logging one raw line per poll interval for as long as registration is
      // broken.
      if (this.latchRegistrationErrors && error && typeof error === 'object') {
        (error as { registrationFailure?: boolean }).registrationFailure = true;
      }
      throw error;
    }
  }

  async resubmitPending(
    state:
      | ManagedLedgerState<TPending & ManagedPendingRecord, TOutbound>
      | undefined,
  ): Promise<void> {
    if (!state) return;
    // Probe held claims first: the stall lifts only on a held claim's fresh
    // admission, and push order lets an earlier claim whose answer never comes
    // shadow the one probe per tick — wedging admission across restarts. The
    // sort is stable: unheld claims keep their push order.
    const ordered = [...state.pending].sort(
      (a, b) => Number(b.held === true) - Number(a.held === true),
    );
    for (const entry of ordered) {
      if (!this.isRunning()) return;
      if (!this.isPendingAllowed(entry.event)) {
        // The policy moved on since the claim: the persisted event drops
        // visibly rather than drive a Session the current policy forbids.
        this.log(
          `Managed ${this.label} event ${entry.eventId} is refused by ${this.policyDropReason}; its claim drops.`,
        );
        state.pending = state.pending.filter(
          (p) => p.eventId !== entry.eventId,
        );
        this.recordSettledEvent?.(entry.eventId, 'policy_drop');
        this.liftStallWhenNothingHeld(state, true);
        if (this.containRefusalPersistFailure) {
          try {
            this.persist();
          } catch (error) {
            // Same shape as the refusal drop: memory applied, disk keeps the
            // claim, a restart re-drives it into the same policy refusal.
            this.log(
              `Managed ${this.label} could not persist the policy drop of ${entry.eventId}: ${this.formatPersistError(error)}; a restart re-drives it into the same refusal.`,
            );
          }
        } else {
          this.persist();
        }
        continue;
      }
      await this.submitPending(state, entry.eventId, entry.event);
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
    }
  }

  async submitPending(
    state: ManagedLedgerState<TPending & ManagedPendingRecord, TOutbound>,
    eventId: string,
    event: ManagedInboundEvent,
  ): Promise<void> {
    let admitted: { inputId: string; sessionId: string; replayed: boolean };
    try {
      admitted = await this.controlPlane.submitInbound(event);
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      const code = (error as { code?: unknown }).code;
      if (isManagedRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        return;
      }
      if (isManagedDeterministicInboundRefusal(error)) {
        if (MANAGED_INSTANCE_SCOPED_REFUSALS.has(String(code))) {
          state.instanceRefusals = (state.instanceRefusals ?? 0) + 1;
          const entry = state.pending.find((p) => p.eventId === eventId);
          if (
            entry?.held ||
            state.instanceRefusals > MANAGED_INSTANCE_REFUSAL_DROP_LIMIT
          ) {
            if (!entry?.held) {
              state.pending = state.pending.map((p) =>
                p.eventId === eventId ? { ...p, held: true } : p,
              );
              if (this.containRefusalPersistFailure) {
                try {
                  this.persist();
                } catch (persistError) {
                  // The hold stays armed in memory for this process; a restart
                  // before the write lands re-arms it after one refusal, which
                  // is the bounded first-occurrence tradeoff, never a loss.
                  this.log(
                    `Managed ${this.label} could not persist the held claim ${eventId}: ${this.formatPersistError(persistError)}; the stall stays armed in memory.`,
                  );
                }
              } else {
                this.persist();
              }
            }
            // Log only on the transition: a stalled adapter re-probes the held
            // claim every tick, and re-emitting the line would drown the log.
            if (!this.instanceStalled) {
              this.instanceStalled = true;
              this.log(
                `Managed ${this.label} stopped admitting: every ${this.itemNoun} is refused with ${String(status)} ${String(code)}; check the instance's --workspace and --actor flags.`,
              );
            }
            return;
          }
        }
        this.log(
          `Managed ${this.label} admission of ${eventId} was refused (${String(status)}); the ${this.itemNoun} is skipped.`,
        );
        state.pending = state.pending.filter((p) => p.eventId !== eventId);
        if (this.recordSettledEvent) {
          this.recordSettledEvent(eventId, 'refused');
        } else {
          state.recent = [...(state.recent ?? []), eventId].slice(
            -this.recentLimit,
          );
        }
        this.liftStallWhenNothingHeld(state, true);
        if (this.containRefusalPersistFailure) {
          try {
            this.persist();
          } catch (persistError) {
            // The drop is already applied in memory; disk keeps the claim, so a
            // restart re-drives it into the same deterministic refusal and drops
            // it again. Never abort the batch over the failed write.
            this.log(
              `Managed ${this.label} could not persist the refused admission of ${eventId}: ${this.formatPersistError(persistError)}; a restart re-drives it into the same refusal.`,
            );
          }
        } else {
          this.persist();
        }
        return;
      }
      // A lost answer or a transient refusal: the claim, with its persisted
      // event, stays in pending so the next tick re-drives the identical event,
      // never a rebuilt one.
      return;
    }

    // Success path — outside the control-plane classifier so a store failure
    // here is handled as a store failure, never swallowed as a transient refusal
    // that leaves memory settled while disk still holds the claim.
    const wasHeld = state.pending.some(
      (entry) => entry.eventId === eventId && entry.held === true,
    );
    const previousPending = state.pending;
    const previousRecent = state.recent;
    const previousRefusals = state.instanceRefusals;
    const previousStalled = this.instanceStalled;

    // The streak reset and the settle share ONE write: a split would let a crash
    // (or a failed second write) leave disk with pending:[] and the pre-reset
    // streak, so the first transient refusal after a restart would immediately
    // re-hold instead of paying the first-occurrence drop (#17432 R1-2).
    state.pending = state.pending.filter((entry) => entry.eventId !== eventId);
    const rollbackSettled = this.recordSettledEvent
      ? this.recordSettledEvent(eventId, 'admitted')
      : (() => {
          state.recent = [...(state.recent ?? []), eventId].slice(
            -this.recentLimit,
          );
          return () => {
            state.recent = previousRecent;
          };
        })();
    // The stall logic reads the POST-settle pending: the lift arm must not see
    // the held claim this settle is removing.
    const streakReset = !admitted.replayed && wasHeld;
    if (streakReset) {
      state.instanceRefusals = 0;
      if (this.logFreshStallReset) {
        this.liftStallWhenNothingHeld(state, false);
      } else {
        this.instanceStalled = false;
      }
    } else {
      this.liftStallWhenNothingHeld(state, true);
    }

    try {
      this.persist();
      this.loggedSettleFailure = false;
    } catch (error) {
      if (this.rollbackOnSettlePersistFailure) {
        // The admission answer arrived but the settle never reached disk. Roll
        // back everything the settle touched so the next tick re-drives the
        // identical event into the idempotent replayed answer; a half-settled
        // memory state would drop the claim from this process's re-drive while
        // disk still holds it (#17173 R10).
        state.pending = previousPending;
        rollbackSettled();
        state.instanceRefusals = previousRefusals;
        this.instanceStalled = previousStalled;
        // Latched like the other outage lines: the rollback keeps the claim
        // pending, so every tick re-drives it and an unlatched line would re-log
        // per claim per tick (#17432 R1-1).
        if (!this.loggedSettleFailure) {
          this.loggedSettleFailure = true;
          this.log(
            `Managed ${this.label} could not persist the admission of ${eventId}: ${this.formatPersistError(error)}; it re-drives on the next tick.`,
          );
        }
        return;
      }
      this.log(
        `Managed ${this.label} could not persist settled claim ${eventId}: ${this.formatPersistError(error)}`,
      );
      throw error;
    }
  }

  /**
   * The stall exists to be lifted by the held claim's probe: when the last held
   * claim leaves no probe remains, and a flag kept armed would gate every later
   * tick. Whether the refusal streak survives depends on HOW the last held claim
   * left: a fresh (non-replayed) admission proves the binding and resets the
   * streak; a per-message verdict drop, a policy drop, or a replayed answer
   * leaves the streak standing, so the next instance-scoped refusal re-holds
   * without a new first-occurrence drop. The caller passes which case it is so
   * the resume line states the streak's actual fate rather than always claiming
   * it stands.
   */
  private liftStallWhenNothingHeld(
    state: ManagedLedgerState<TPending, TOutbound>,
    streakSurvived: boolean,
  ): void {
    if (
      this.instanceStalled &&
      !state.pending.some((entry) => entry.held === true)
    ) {
      this.instanceStalled = false;
      this.log(
        streakSurvived
          ? `Managed ${this.label} admission resumed; no claim remains held, and the refusal streak still stands for the next instance-scoped refusal.`
          : `Managed ${this.label} admission resumed; no claim remains held, and the held claim's fresh admission proved the binding, so the refusal streak is reset.`,
      );
    }
  }

  async pullOutbox<
    TTarget,
    TPrepared extends ManagedPreparedSegment = ManagedPreparedSegment,
  >(
    state: ManagedLedgerState<TPending, TOutbound> | undefined,
    callbacks: ManagedOutboxCallbacks<TTarget, TPrepared>,
  ): Promise<number> {
    // Guard before the claim, not in the per-delivery loop: the claim itself
    // moves up to claimBatchSize deliveries to sending server-side, so a
    // stop that lands mid-tick must not claim a batch it would then abandon to
    // settle unknown.
    if (!this.isRunning() || !state) return 0;
    if (callbacks.canClaim && !callbacks.canClaim()) return 0;
    let claimed: ManagedClaimedDelivery[];
    try {
      claimed = await this.controlPlane.claimDeliveries(this.claimBatchSize);
    } catch (error) {
      if (isManagedRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        callbacks.onClaimRegistrationRefusal?.(
          (error as { status?: unknown }).status,
          (error as { code?: unknown }).code,
        );
        return 0;
      }
      throw error;
    }
    for (const delivery of claimed) {
      if (!this.isRunning()) return claimed.length;
      await this.sendDelivery(state, delivery, callbacks);
    }
    return claimed.length;
  }

  private async sendDelivery<
    TTarget,
    TPrepared extends ManagedPreparedSegment = ManagedPreparedSegment,
  >(
    state: ManagedLedgerState<TPending, TOutbound>,
    delivery: ManagedClaimedDelivery,
    callbacks: ManagedOutboxCallbacks<TTarget, TPrepared>,
  ): Promise<void> {
    const resolved = callbacks.resolveTarget(delivery);
    if (!resolved.ok) {
      callbacks.onDeliveryRejected?.(delivery);
      // One delivery's unreportable rejection receipt must never abort the
      // claimed batch: the deliveries behind it were already moved to sending
      // server-side and would settle unknown (lost) if the tick escaped here.
      // The rejection itself stays unreported — the control plane's lease
      // reconciliation settles that one delivery — while the rest of the batch
      // still sends.
      try {
        await this.controlPlane.receipt(delivery.deliveryId, {
          outcome: 'rejected',
        });
      } catch (error) {
        if (isManagedRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          return;
        }
        this.log(
          `Managed ${this.label} rejection receipt for ${delivery.deliveryId} could not be reported (${String(error)}); the rest of the batch still sends.`,
        );
      }
      return;
    }
    const target = resolved.target;
    for (const segment of delivery.segments) {
      if (
        !this.isRunning() ||
        (callbacks.canSendSegment && !callbacks.canSendSegment())
      )
        return;
      const existing = state.outbound.find(
        (candidate) =>
          candidate.deliveryId === delivery.deliveryId &&
          candidate.ordinal === segment.ordinal,
      );
      if (existing) {
        // This segment was already attempted on an earlier claim whose receipt
        // could not be reported (for example a partial re-claim after a 503).
        // The ledger entry is the double-send guard: replay the recorded
        // receipt instead of sending the message again. An entry persisted
        // before any outcome settles unknown, matching orphan replay.
        const replay: ManagedReceipt = existing.receipt ?? {
          outcome: 'unknown',
        };
        callbacks.onSegmentOutcome?.(delivery, segment, replay);
        if (
          !(await this.reportSegmentReceipt(
            state,
            delivery,
            segment,
            replay,
            callbacks,
          ))
        ) {
          return;
        }
        continue;
      }
      const prepared = callbacks.prepareSegment(delivery, segment, target);
      const previousOutbound = state.outbound;
      state.outbound = [
        ...state.outbound,
        {
          deliveryId: delivery.deliveryId,
          ordinal: segment.ordinal,
          ...(prepared.messageId !== undefined
            ? { messageId: prepared.messageId }
            : {}),
        } as TOutbound,
      ].slice(-MANAGED_OUTBOUND_LIMIT);
      try {
        this.persist();
      } catch (error) {
        // The ledger entry is the double-send guard: without it on disk, a crash
        // after the send would re-send on restart. Roll back and abandon this
        // delivery before the side effect; the lease reconciler settles it
        // unknown. The rest of the claimed batch is still attempted (#17173 R10).
        state.outbound = previousOutbound;
        prepared.rollback?.();
        this.log(
          `Managed ${this.label} could not persist the outbound ledger for ${delivery.deliveryId}: ${this.formatPersistError(error)}; the send is abandoned and the lease reconciler settles it.`,
        );
        return;
      }
      const outcome = await callbacks.sendSegment(
        delivery,
        segment,
        target,
        prepared,
      );
      callbacks.onSegmentOutcome?.(delivery, segment, outcome);
      const entry = state.outbound.find(
        (candidate) =>
          candidate.deliveryId === delivery.deliveryId &&
          candidate.ordinal === segment.ordinal,
      );
      if (entry) entry.receipt = outcome;
      try {
        this.persist();
      } catch (error) {
        // The send already happened: report the outcome to the control plane
        // even if the local write failed — the server-side settle is the durable
        // record, and the orphan re-drive replays the in-memory receipt until the
        // local write lands (#17173 R10).
        this.log(
          `Managed ${this.label} could not persist the receipt for ${delivery.deliveryId}: ${this.formatPersistError(error)}; it is still reported and re-driven locally.`,
        );
      }
      if (
        !(await this.reportSegmentReceipt(
          state,
          delivery,
          segment,
          outcome,
          callbacks,
        ))
      ) {
        return;
      }
    }
  }

  private async reportSegmentReceipt<
    TTarget,
    TPrepared extends ManagedPreparedSegment = ManagedPreparedSegment,
  >(
    state: ManagedLedgerState<TPending, TOutbound>,
    delivery: ManagedClaimedDelivery,
    segment: ManagedClaimedDelivery['segments'][number],
    outcome: ManagedReceipt,
    callbacks: ManagedOutboxCallbacks<TTarget, TPrepared>,
  ): Promise<boolean> {
    let settled: unknown;
    try {
      settled = await this.controlPlane.receipt(delivery.deliveryId, outcome);
    } catch (error) {
      // One delivery's unreportable receipt never aborts the claimed batch:
      // the entry stays outbound with the outcome persisted, so every later
      // tick re-drives exactly this receipt — never the send. Its remaining
      // segments wait behind the settled one, the same ordering the !accepted
      // arm already owns.
      this.log(
        `Managed ${this.label} receipt for ${delivery.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
      );
      return false;
    }
    callbacks.onSegmentReported?.(delivery, segment, outcome, settled);
    state.outbound = state.outbound.filter(
      (candidate) =>
        !(
          candidate.deliveryId === delivery.deliveryId &&
          candidate.ordinal === segment.ordinal
        ),
    );
    try {
      this.persist();
    } catch (error) {
      // The receipt is already reported; disk keeps the entry, so the next
      // tick's orphan re-drive replays the receipt and removes it again.
      this.log(
        `Managed ${this.label} could not persist the settled segment of ${delivery.deliveryId}: ${this.formatPersistError(error)}; the orphan re-drive removes it on the next tick.`,
      );
    }
    return outcome.outcome === 'accepted';
  }

  async reportOrphanedOutbound(
    state: ManagedLedgerState<TPending, TOutbound> | undefined,
    onOrphanSettled?: (
      entry: TOutbound,
      replay: ManagedReceipt,
      settled: unknown,
      dropped: boolean,
    ) => void,
  ): Promise<void> {
    if (!state) return;
    for (const entry of [...state.outbound]) {
      if (!this.isRunning()) return;
      // A segment whose send produced a persisted receipt replays that receipt —
      // the control plane may already hold it (its answer was lost) and settles
      // idempotently. Only a segment whose send never produced an outcome settles
      // unknown.
      const replay: ManagedReceipt = entry.receipt ?? { outcome: 'unknown' };
      let settled: unknown;
      let dropped = false;
      try {
        settled = await this.controlPlane.receipt(entry.deliveryId, replay);
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const code = (error as { code?: unknown }).code;
        // The instance row is gone — keep the entry and reset the generation:
        // the next tick re-registers first, then the re-driven receipt settles or
        // meets the deterministic drop below.
        if (isManagedRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          this.log(
            `Managed ${this.label} receipt for ${entry.deliveryId} was refused as not registered (${String(status)} ${String(code)}); it re-drives after the next tick re-registers.`,
          );
          return;
        }
        if (!isManagedDeterministicReceiptRefusal(error)) {
          if (this.containTransientOrphanRefusal) {
            // A transient (or status-less) refusal on ONE entry must not wedge
            // every later delivery: reportOrphanedOutbound runs before
            // pullOutbox, so rethrowing here would abort the tick before any
            // reply is sent for as long as the fault lasts. Contain it PER ENTRY
            // — keep this entry for re-drive and carry on to the next, so a fault
            // scoped to one row never starves the receipts behind it. (Unlike the
            // registration arm's `return`: while unregistered every later receipt
            // would be refused identically, so stopping there is right; a
            // transient row fault is not.)
            this.log(
              `Managed ${this.label} receipt for ${entry.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
            );
            continue;
          }
          throw error;
        }
        // A deterministic refusal never converges on re-drive, and a held entry
        // runs before every outbox pull: it would stall every later delivery.
        // Drop it visibly; the lease reconciler records the delivery unknown.
        this.log(
          `Managed ${this.label} receipt for ${entry.deliveryId} was refused (${String(status)}); it is dropped.`,
        );
        dropped = true;
      }
      onOrphanSettled?.(entry, replay, settled, dropped);
      state.outbound = state.outbound.filter(
        (candidate) => candidate !== entry,
      );
      try {
        this.persist();
      } catch (error) {
        // Disk keeps the entry; the next tick replays the same idempotent receipt
        // and retries the removal. Never abort the remaining orphans.
        this.log(
          `Managed ${this.label} could not persist the orphan removal of ${entry.deliveryId}: ${this.formatPersistError(error)}; it re-drives on the next tick.`,
        );
      }
    }
  }

  async runPollLoop(options: {
    readonly tick: () => Promise<void>;
    readonly getIntervalMs: () => number;
    readonly signal: AbortSignal;
    readonly onFinally: () => void;
  }): Promise<void> {
    try {
      while (this.isRunning()) {
        try {
          await options.tick();
        } catch (error) {
          // A persistent registration failure rethrows every tick; latch it like
          // the other outage diagnostics so the most important failure does not
          // flood one raw line per poll interval.
          if (
            this.latchRegistrationErrors &&
            (error as { registrationFailure?: boolean }).registrationFailure
          ) {
            if (!this.loggedRegistrationFailure) {
              this.loggedRegistrationFailure = true;
              this.log(
                `Managed ${this.label} registration is failing (${String(error)}); inbound is dropped until it recovers.`,
              );
            }
          } else {
            this.log(`Managed ${this.label} tick failed: ${String(error)}`);
          }
        }
        if (this.isRunning()) {
          await delay(options.getIntervalMs(), undefined, {
            signal: options.signal,
          }).catch(() => {});
        }
      }
    } finally {
      options.onFinally();
    }
  }
}
