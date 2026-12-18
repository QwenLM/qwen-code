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
export const MANAGED_MIN_POLL_INTERVAL = 250;
export const MANAGED_MAX_POLL_INTERVAL = 2_147_483_647;
export const MANAGED_INSTANCE_REFUSAL_DROP_LIMIT = 1;

export const MANAGED_INSTANCE_SCOPED_REFUSALS: ReadonlySet<string> = new Set([
  'workspace_not_found',
  'workspace_forbidden',
  'actor_scope_mismatch',
  'workspace_unavailable',
]);

const CHANNEL_NOT_FOUND = 'channel_not_found';

export interface ManagedPendingRecord {
  eventId: string;
  event: ManagedInboundEvent;
  inputId?: string;
  held?: boolean;
}

export interface ManagedOutboundRecord {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

export interface ManagedLedgerState<
  TPending extends ManagedPendingRecord = ManagedPendingRecord,
  TOutbound extends ManagedOutboundRecord = ManagedOutboundRecord,
> {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  pending: TPending[];
  outbound: TOutbound[];
  recent: string[];
}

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

export function managedPersistErrorText(error: unknown): string {
  return String((error as Error).cause ?? error);
}

export function managedSettledDeliveryState(
  settled: unknown,
): string | undefined {
  if (settled && typeof settled === 'object') {
    const state = (settled as { state?: unknown }).state;
    if (typeof state === 'string') return state;
  }
  return undefined;
}

export interface ManagedChannelDriverOptions {
  readonly label: string;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly policy: ManagedChannelPolicy;
  readonly log: (line: string) => void;
  readonly isRunning: () => boolean;
  readonly persist: () => void;
  readonly recentLimit?: number;
  /**
   * When true, format local ledger persistence errors via `(error.cause ?? error)`
   * rather than `String(error)` so ENOSPC/EACCES stay distinguishable.
   */
  readonly formatPersistErrorWithCause?: boolean;
  /**
   * When true, a failed persist after an accepted admission rolls back the
   * in-memory settle and logs a latched line instead of throwing.
   */
  readonly rollbackOnSettlePersistFailure?: boolean;
  /**
   * When true, persist failures on deterministic refusal / policy drops and
   * held-claim writes are logged and contained instead of throwing.
   */
  readonly containRefusalPersistFailure?: boolean;
  /**
   * When true, lifting a stall via a held claim's fresh admission emits an
   * explicit resume log line explaining the streak reset.
   */
  readonly logFreshStallReset?: boolean;
  /**
   * When true, mark failed registration errors so runPollLoop can latch one
   * outage line instead of logging every poll interval.
   */
  readonly latchRegistrationErrors?: boolean;
  /**
   * When true, transient errors during orphan receipt replay log and continue
   * to the next entry rather than throwing and blocking pullOutbox.
   */
  readonly containTransientOrphanRefusal?: boolean;
}

export interface ManagedPreparedSegment {
  readonly messageId: string;
  readonly rollback?: () => void;
}

export interface ManagedOutboxCallbacks<
  TTarget,
  TPrepared extends ManagedPreparedSegment = ManagedPreparedSegment,
> {
  readonly canClaim?: () => boolean;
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
  TPending extends ManagedPendingRecord = ManagedPendingRecord,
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
    this.formatPersistError = options.formatPersistErrorWithCause
      ? managedPersistErrorText
      : (error) => String(error);
    this.rollbackOnSettlePersistFailure =
      options.rollbackOnSettlePersistFailure ?? false;
    this.containRefusalPersistFailure =
      options.containRefusalPersistFailure ?? false;
    this.logFreshStallReset = options.logFreshStallReset ?? true;
    this.latchRegistrationErrors = options.latchRegistrationErrors ?? true;
    this.containTransientOrphanRefusal =
      options.containTransientOrphanRefusal ?? true;
  }

  resetSessionState(): void {
    this.registeredGeneration = undefined;
    this.loggedRegistrationFailure = false;
    this.loggedSettleFailure = false;
  }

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
      await this.controlPlane.register({
        platform,
        accountId,
        accountGeneration: generation,
        policy: this.policy,
      });
      this.registeredGeneration = generation;
      this.loggedRegistrationFailure = false;
    } catch (error) {
      this.registeredGeneration = 0;
      if (this.latchRegistrationErrors && error && typeof error === 'object') {
        (error as { registrationFailure?: boolean }).registrationFailure = true;
      }
      throw error;
    }
  }

  async resubmitPending(
    state: ManagedLedgerState<TPending, TOutbound> | undefined,
  ): Promise<void> {
    if (!state) return;
    // Probe held claims first so a stalled adapter lifts on a held claim's
    // fresh admission instead of being shadowed by earlier unheld claims.
    const ordered = [...state.pending].sort(
      (a, b) => Number(b.held === true) - Number(a.held === true),
    );
    for (const entry of ordered) {
      if (!this.isRunning()) return;
      if (!isManagedSenderAllowed(this.policy, entry.event.senderId)) {
        this.log(
          `Managed ${this.label} event ${entry.eventId} is refused by the current sender policy; its claim drops.`,
        );
        state.pending = state.pending.filter(
          (p) => p.eventId !== entry.eventId,
        );
        this.liftStallWhenNothingHeld(state, true);
        if (this.containRefusalPersistFailure) {
          try {
            this.persist();
          } catch (error) {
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
    state: ManagedLedgerState<TPending, TOutbound>,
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
                  this.log(
                    `Managed ${this.label} could not persist the held claim ${eventId}: ${this.formatPersistError(persistError)}; the stall stays armed in memory.`,
                  );
                }
              } else {
                this.persist();
              }
            }
            if (!this.instanceStalled) {
              this.instanceStalled = true;
              this.log(
                `Managed ${this.label} stopped admitting: every message is refused with ${String(status)} ${String(code)}; check the instance's --workspace and --actor flags.`,
              );
            }
            return;
          }
        }
        this.log(
          `Managed ${this.label} admission of ${eventId} was refused (${String(status)}); the message is skipped.`,
        );
        state.pending = state.pending.filter((p) => p.eventId !== eventId);
        state.recent = [...state.recent, eventId].slice(-this.recentLimit);
        this.liftStallWhenNothingHeld(state, true);
        if (this.containRefusalPersistFailure) {
          try {
            this.persist();
          } catch (persistError) {
            this.log(
              `Managed ${this.label} could not persist the refused admission of ${eventId}: ${this.formatPersistError(persistError)}; a restart re-drives it into the same refusal.`,
            );
          }
        } else {
          this.persist();
        }
        return;
      }
      return;
    }

    const wasHeld = state.pending.some(
      (entry) => entry.eventId === eventId && entry.held === true,
    );
    const previousPending = state.pending;
    const previousRecent = state.recent;
    const previousRefusals = state.instanceRefusals;
    const previousStalled = this.instanceStalled;

    state.pending = state.pending.filter((entry) => entry.eventId !== eventId);
    state.recent = [...state.recent, eventId].slice(-this.recentLimit);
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
        state.pending = previousPending;
        state.recent = previousRecent;
        state.instanceRefusals = previousRefusals;
        this.instanceStalled = previousStalled;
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
  ): Promise<void> {
    if (!this.isRunning() || !state) return;
    if (callbacks.canClaim && !callbacks.canClaim()) return;
    let claimed: ManagedClaimedDelivery[];
    try {
      claimed = await this.controlPlane.claimDeliveries(MANAGED_CLAIM_BATCH);
    } catch (error) {
      if (isManagedRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        return;
      }
      throw error;
    }
    for (const delivery of claimed) {
      if (!this.isRunning()) return;
      await this.sendDelivery(state, delivery, callbacks);
    }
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
      if (!this.isRunning()) return;
      const prepared = callbacks.prepareSegment(delivery, segment, target);
      const previousOutbound = state.outbound;
      state.outbound = [
        ...state.outbound,
        {
          deliveryId: delivery.deliveryId,
          ordinal: segment.ordinal,
          messageId: prepared.messageId,
        } as TOutbound,
      ].slice(-MANAGED_OUTBOUND_LIMIT);
      try {
        this.persist();
      } catch (error) {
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
        this.log(
          `Managed ${this.label} could not persist the receipt for ${delivery.deliveryId}: ${this.formatPersistError(error)}; it is still reported and re-driven locally.`,
        );
      }
      let settled: unknown;
      try {
        settled = await this.controlPlane.receipt(delivery.deliveryId, outcome);
      } catch (error) {
        this.log(
          `Managed ${this.label} receipt for ${delivery.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
        );
        return;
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
        this.log(
          `Managed ${this.label} could not persist the settled segment of ${delivery.deliveryId}: ${this.formatPersistError(error)}; the orphan re-drive removes it on the next tick.`,
        );
      }
      if (outcome.outcome !== 'accepted') return;
    }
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
      const replay: ManagedReceipt = entry.receipt ?? { outcome: 'unknown' };
      let settled: unknown;
      let dropped = false;
      try {
        settled = await this.controlPlane.receipt(entry.deliveryId, replay);
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const code = (error as { code?: unknown }).code;
        if (isManagedRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          this.log(
            `Managed ${this.label} receipt for ${entry.deliveryId} was refused as not registered (${String(status)} ${String(code)}); it re-drives after the next tick re-registers.`,
          );
          return;
        }
        if (!isManagedDeterministicReceiptRefusal(error)) {
          if (this.containTransientOrphanRefusal) {
            this.log(
              `Managed ${this.label} receipt for ${entry.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
            );
            continue;
          }
          throw error;
        }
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
