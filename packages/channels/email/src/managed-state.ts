import { createHash } from 'node:crypto';
import {
  MANAGED_OUTBOUND_LIMIT,
  MANAGED_PENDING_LIMIT,
  ManagedLedgerStore,
  countUnsettledManagedOutbound,
  isManagedLegacyLedgerShape,
  validManagedReceipt,
} from '@qwen-code/channel-base';
import type { ManagedReceipt } from '@qwen-code/channel-base';
import type { EmailSettings } from './config.js';
import { EmailStateStore, isMessageId, validState } from './state.js';
import type { ReplyRoute } from './state.js';

export type { ManagedReceipt };
export { MANAGED_PENDING_LIMIT };

// H5b/H5c: the managed email adapter's own locked state. It keeps what the
// Legacy state keeps for the same reasons — the mailbox generation, the
// cursor, the in-flight claims, the dedupe window and the reply routes —
// and adds the account generation the control plane knows, the admitted
// input of each in-flight event and the outbound segments awaiting their
// receipt. Every claim persists before its side effect.

export interface ManagedPendingEvent {
  uid: number;
  eventId: string;
  inputId?: string;
  /**
   * Set while the instance-scoped stall holds this claim: the stall
   * flag is in-memory, so the marker is what re-arms it after a
   * restart, and the claim itself never drops while it is set.
   */
  held?: boolean;
}

export interface ManagedOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  /**
   * Set once the provider answered. A crash before the control plane's
   * own answer replays this receipt idempotently — never a uniform
   * unknown — so a delivery the server already settled still converges.
   */
  receipt?: ManagedReceipt;
}

export interface ManagedEmailState {
  version: 1;
  uidValidity: string;
  generation: number;
  lastUid: number;
  /**
   * Consecutive instance-scoped refusal verdicts. Every determinant of
   * each comes from the channel instance row, not the message, so a
   * streak indicts the instance's workspace binding, not the mail: the
   * first still drops as the poison message it may be (R3-1), and past
   * the limit the claim is held and the poll stalls instead of
   * destroying every inbound message behind one routine log line
   * (R5-1). Persisted so a restart resumes the episode instead of
   * paying the first-occurrence sacrifice again (R10-1): only the held
   * claim's own fresh admission proves the binding answers again and
   * resets it, and a mailbox epoch change clears it with the rest of
   * the old generation's claims.
   */
  instanceRefusals?: number;
  pending: ManagedPendingEvent[];
  outbound: ManagedOutboundSegment[];
  recent: string[];
  routes: ReplyRoute[];
}

const isUid = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  Number(value) > 0 &&
  Number(value) <= 0xffffffff;

export function validManagedState(value: unknown): value is ManagedEmailState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedEmailState;
  // The dedupe window and the routes keep the Legacy shape exactly; the
  // Legacy validator checks them against an equivalent envelope.
  const legacyShape = {
    version: 1,
    uidValidity: state.uidValidity,
    lastUid: state.lastUid,
    pending: [],
    outboundPending: [],
    recent: state.recent,
    routes: state.routes,
  };
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    validState(legacyShape) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        isUid(entry.uid) &&
        entry.uid <= state.lastUid &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        (entry.inputId === undefined || typeof entry.inputId === 'string'),
    ) &&
    Array.isArray(state.outbound) &&
    state.outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    state.outbound.every(
      (entry) =>
        entry &&
        typeof entry.deliveryId === 'string' &&
        entry.deliveryId.length > 0 &&
        Number.isSafeInteger(entry.ordinal) &&
        entry.ordinal >= 0 &&
        isMessageId(entry.messageId) &&
        validManagedReceipt(entry.receipt),
    )
  );
}

export class ManagedEmailStateStore extends ManagedLedgerStore<ManagedEmailState> {
  constructor(
    name: string,
    cwd: string,
    settings: EmailSettings,
    identityKey = '',
  ) {
    super({
      directory: new EmailStateStore(name, cwd, settings).directory,
      identityKey,
      label: 'email',
      validate: validManagedState,
    });
  }

  /**
   * The stranded pre-registration-identity ledger for this mailbox.
   *
   * The fresh ledger's cursor starts at the current mailbox tip, so the claims' older
   * UIDs are never re-fetched — the drop is reported, never silent, and the legacy
   * ledger is never adopted (that would replay one registration's pending into
   * another).
   *
   * `lastUid` is read for the notice's offline-window gate, never adopted as pending
   * state: the offline window after the legacy cursor is skipped. The monotonic
   * generation seed comes from `highestSiblingGeneration()` (the durable high-water
   * across the mailbox directory), NOT from this record.
   */
  strandedLegacyLedger():
    | {
        path: string;
        pending: number;
        outbound: number;
        readable: boolean;
        lastUid: number | undefined;
      }
    | undefined {
    const raw = this.readStrandedLegacy();
    if (!raw) return undefined;
    if (!raw.readable) {
      return {
        path: raw.path,
        pending: 0,
        outbound: 0,
        readable: false,
        lastUid: undefined,
      };
    }
    const value = raw.parsed as {
      pending?: unknown[];
      outbound?: unknown[];
      lastUid?: unknown;
    } | null;
    const readable = isManagedLegacyLedgerShape(value);
    return {
      path: raw.path,
      pending: Array.isArray(value?.pending) ? value.pending.length : 0,
      outbound: countUnsettledManagedOutbound(value?.outbound),
      readable,
      lastUid: typeof value?.lastUid === 'number' ? value.lastUid : undefined,
    };
  }

  /**
   * The highest monotonic account generation durable anywhere in this mailbox
   * directory: the live legacy, every registration's identity-keyed ledger, and the
   * `.stranded-*` archives.
   *
   * The control plane fences `account_generation` on a `(tenant_id, channel_id)` row
   * that EVERY registration identity of the mailbox shares, so a second registration
   * must meet the high-water even after the first archived the literal legacy.
   * Reading the archives and siblings — not just the live legacy — is what makes the
   * seed survive the first start's rename. Only the counter is carried, never
   * pending/cursor state. `generation` is 0 when no ledger carries one.
   */
  highestSiblingGeneration(): { generation: number; skipped: string[] } {
    let highest = 0;
    const { skipped } = this.scanSiblingLedgers((parsed) => {
      const generation = (parsed as { generation?: unknown } | null)
        ?.generation;
      if (
        typeof generation === 'number' &&
        Number.isSafeInteger(generation) &&
        generation >= 1 &&
        generation > highest
      ) {
        highest = generation;
      }
    });
    return { generation: highest, skipped };
  }
}

export const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex');
