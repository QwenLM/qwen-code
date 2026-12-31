/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_OUTBOUND_LIMIT,
  ManagedLedgerStore,
  countUnsettledManagedOutbound,
  isManagedLegacyLedgerShape,
  managedChannelEntryDir,
  validManagedReceipt,
} from '@qwen-code/channel-base';
import type {
  ManagedReceipt,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';

export type { ManagedReceipt };

// H5f of #12827: the managed GitHub adapter's own locked state. The cursor
// (notification watermark plus the dispatched-comment ring) is the platform
// consumption commitment; pending holds the full inbound events because a
// marked-read notification cannot be re-listed; outbound is the sent-but-
// unreceipted segment ledger. Every claim persists before its side effect,
// so a restart replays the same event or reports the same segment unknown,
// never a second input and never a second send. See
// docs/design/2026-11-16-managed-channel-github-adapter.md.

export const MANAGED_GITHUB_PENDING_LIMIT = 32;
export const DISPATCHED_COMMENTS_LIMIT = 500;

/**
 * The PR-watch transition vocabulary of the first slice (state_change is
 * deferred). Mirrors the daemon's event set, minus state_change.
 */
export type ManagedGithubPrTransition =
  | 'ci_failure'
  | 'merge_conflict'
  | 'head_change';

export const MANAGED_GITHUB_PR_TRANSITIONS: readonly ManagedGithubPrTransition[] =
  ['ci_failure', 'merge_conflict', 'head_change'];

/** The CI rollup vocabulary, one definition with the daemon's aggregateChecks. */
export type ManagedGithubCiAggregate =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'none';

/**
 * Per-PR pending cap, the daemon's bound: overflow drops the oldest with a
 * log line instead of growing the state file without limit.
 */
export const MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT = 16;
/** Fired-ring cap, the retired channel watch's bound (MAX_FIRED_KEYS). */
export const MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT = 64;
/**
 * Durable per-PR episode-watermark cap. The watermark outlives prune/rebind
 * (the admission ledger is permanent), so it is bounded separately from the
 * prunable baselines; overflow evicts the oldest watermark.
 */
export const MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT = 1024;

/**
 * One detected transition durably queued for injection. The full inject
 * identity rides the entry because a restart re-drives it without re-listing
 * bindings, and the control plane forces the target Session from its own
 * binding — the adapter never chooses one.
 */
export interface ManagedGithubPrWatchPending {
  /** Local dedupe key; ci_failure keys match by PR+SHA prefix. */
  key: string;
  /**
   * Durable per-PR occurrence number fed to the control plane's input-id
   * derivation: a legitimate recurrence is a new episode (new input id), a
   * redelivery of this same pending entry reuses it (same input id).
   */
  episode: number;
  owner: string;
  repo: string;
  prNumber: number;
  transition: ManagedGithubPrTransition;
  headSha: string;
  /** Sanitized transition summary for the injected prompt's evidence. */
  evidence: string;
  detectedAt: string;
}

/**
 * Persisted per-PR observation backing edge-triggered watch events, the
 * retired channel watch's PrWatchEntry shape: the baseline advances with
 * each observation, ciFiredSha pins ci_failure once-per-head across fired-ring
 * eviction, and seq numbers non-ci episodes so a legitimate recurrence
 * (dirty → clean → dirty, a SHA revisit) fires again.
 */
export interface ManagedGithubPrWatchEntry {
  headSha?: string;
  mergeableState?: string;
  ci?: ManagedGithubCiAggregate;
  ciFiredSha?: string;
  seq?: number;
  /** Monotonic per-PR occurrence counter; the last assigned pending episode. */
  episode?: number;
  /** Dedupe keys already injected, oldest first (capped ring). */
  fired?: string[];
  /** Detected but not yet injected transitions, oldest first (capped). */
  pending?: ManagedGithubPrWatchPending[];
}

export interface ManagedGithubWatchState {
  /** Keyed by lowercased `owner/repo#prNumber`. */
  prs: Record<string, ManagedGithubPrWatchEntry>;
  /**
   * Rotation offset into the stably-ordered binding list: each tick observes a
   * capped window starting here and advances, so every binding is observed
   * across successive ticks instead of only the first cap (the daemon's
   * sweepStart). Absent means start at the head of the list.
   */
  sweepStart?: number;
  /**
   * Durable per-PR occurrence watermark keyed like `prs`, carried across
   * prune/rebind: the admission ledger is permanent and keyed without a
   * binding discriminant, so a rebind must resume the episode counter rather
   * than restart it and re-derive an already-admitted input id.
   */
  episodes?: Record<string, number>;
}

export interface ManagedGithubPendingEvent {
  eventId: string;
  /**
   * The full admission, persisted because marking a notification thread read
   * removes it from the unread list: after a restart the claim re-drives this
   * exact event, never a comment re-fetched from the API (which may have been
   * edited or deleted since admission).
   */
  event: ManagedInboundEvent;
  /** The notification thread to mark read once this event is submitted. */
  notificationThreadId: string;
  held?: boolean;
}

export interface ManagedGithubOutboundSegment {
  deliveryId: string;
  ordinal: number;
  receipt?: ManagedReceipt;
}

export interface ManagedGithubCursor {
  /** The notification window watermark; null before the first poll. */
  lastProcessedAt: string | null;
  /** Comment keys already submitted; a work-saving filter over idempotency. */
  dispatchedComments: string[];
}

export interface ManagedGithubState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  cursor: ManagedGithubCursor;
  pending: ManagedGithubPendingEvent[];
  outbound: ManagedGithubOutboundSegment[];
  /** PR-watch baselines, fired-ring and pending; absent means no watch yet. */
  watch?: ManagedGithubWatchState;
}

function validPrWatchEntry(value: unknown): value is ManagedGithubPrWatchEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as ManagedGithubPrWatchEntry;
  const nonEmptyStringOrUndefined = (v: unknown): boolean =>
    v === undefined || (typeof v === 'string' && v.length > 0);
  return (
    nonEmptyStringOrUndefined(entry.headSha) &&
    nonEmptyStringOrUndefined(entry.mergeableState) &&
    nonEmptyStringOrUndefined(entry.ciFiredSha) &&
    (entry.ci === undefined ||
      entry.ci === 'passing' ||
      entry.ci === 'failing' ||
      entry.ci === 'pending' ||
      entry.ci === 'none') &&
    (entry.seq === undefined ||
      (Number.isSafeInteger(entry.seq) && entry.seq >= 0)) &&
    (entry.episode === undefined ||
      (Number.isSafeInteger(entry.episode) && entry.episode >= 0)) &&
    (entry.fired === undefined ||
      (Array.isArray(entry.fired) &&
        entry.fired.length <= MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT &&
        entry.fired.every(
          (key) => typeof key === 'string' && key.length > 0,
        ))) &&
    (entry.pending === undefined ||
      (Array.isArray(entry.pending) &&
        entry.pending.length <= MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT &&
        entry.pending.every(
          (p) =>
            !!p &&
            typeof p === 'object' &&
            typeof p.key === 'string' &&
            p.key.length > 0 &&
            Number.isSafeInteger(p.episode) &&
            p.episode >= 1 &&
            typeof p.owner === 'string' &&
            p.owner.length > 0 &&
            typeof p.repo === 'string' &&
            p.repo.length > 0 &&
            Number.isSafeInteger(p.prNumber) &&
            p.prNumber >= 1 &&
            MANAGED_GITHUB_PR_TRANSITIONS.includes(p.transition) &&
            typeof p.headSha === 'string' &&
            p.headSha.length > 0 &&
            typeof p.evidence === 'string' &&
            typeof p.detectedAt === 'string' &&
            !Number.isNaN(Date.parse(p.detectedAt)),
        )))
  );
}

export function validManagedGithubState(
  value: unknown,
): value is ManagedGithubState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedGithubState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    !!state.cursor &&
    typeof state.cursor === 'object' &&
    (state.cursor.lastProcessedAt === null ||
      (typeof state.cursor.lastProcessedAt === 'string' &&
        state.cursor.lastProcessedAt.length > 0 &&
        !Number.isNaN(Date.parse(state.cursor.lastProcessedAt)))) &&
    Array.isArray(state.cursor.dispatchedComments) &&
    state.cursor.dispatchedComments.length <= DISPATCHED_COMMENTS_LIMIT &&
    state.cursor.dispatchedComments.every(
      (entry) => typeof entry === 'string' && entry.length > 0,
    ) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_GITHUB_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        !!entry.event &&
        typeof entry.event === 'object' &&
        entry.event.platformEventId === entry.eventId &&
        typeof entry.event.text === 'string' &&
        typeof entry.notificationThreadId === 'string' &&
        entry.notificationThreadId.length > 0,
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
        validManagedReceipt(entry.receipt),
    ) &&
    (state.watch === undefined ||
      (!!state.watch &&
        typeof state.watch === 'object' &&
        !Array.isArray(state.watch) &&
        !!state.watch.prs &&
        typeof state.watch.prs === 'object' &&
        !Array.isArray(state.watch.prs) &&
        Object.values(state.watch.prs).every(validPrWatchEntry) &&
        (state.watch.sweepStart === undefined ||
          (Number.isSafeInteger(state.watch.sweepStart) &&
            state.watch.sweepStart >= 0)) &&
        (state.watch.episodes === undefined ||
          (!!state.watch.episodes &&
            typeof state.watch.episodes === 'object' &&
            !Array.isArray(state.watch.episodes) &&
            Object.keys(state.watch.episodes).length <=
              MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT &&
            Object.values(state.watch.episodes).every(
              (episode) => Number.isSafeInteger(episode) && episode >= 1,
            )))))
  );
}

export class ManagedGithubStateStore extends ManagedLedgerStore<ManagedGithubState> {
  // The lock does not cross-lock the Legacy GitHub channel, so the operator must run
  // exactly one consumer per bot identity.
  constructor(name: string, cwd: string, baseUrl: string, identityKey = '') {
    super({
      directory: managedChannelEntryDir(cwd, 'github', [name, baseUrl]),
      identityKey,
      label: 'GitHub',
      validate: validManagedGithubState,
    });
  }

  /**
   * The stranded pre-registration-identity ledger for this entry.
   *
   * The fresh ledger's null cursor starts the poll window at connect time, so the old
   * notification is not re-listed — the drop is reported, never silent, and the legacy
   * ledger is never adopted (that would replay one registration's pending into
   * another).
   *
   * `watermark` is the legacy notification watermark: unread notifications updated
   * after it while the bot was down are never listed. Surfacing it lets the notice
   * name that skipped window even when the legacy staged no pending/outbound (R1-4).
   *
   * `watchPending` counts the PR entries whose queue is non-empty: the fresh ledger
   * re-baselines `watch.prs` empty and does NOT adopt those detected-but-undelivered
   * transitions, so they are stranded work (R3-1). `watchPendingKeys` lets the caller
   * tell whether the loaded ledger holds a baseline to re-detect them against (R5).
   * The durable episode counters are carried separately by `entryWatchEpisodes()`.
   */
  strandedLegacyLedger():
    | {
        path: string;
        pending: number;
        outbound: number;
        watchPending: number;
        watchPendingKeys: string[];
        readable: boolean;
        watermark: string | null;
      }
    | undefined {
    const raw = this.readStrandedLegacy();
    if (!raw) return undefined;
    if (!raw.readable) {
      return {
        path: raw.path,
        pending: 0,
        outbound: 0,
        watchPending: 0,
        watchPendingKeys: [],
        readable: false,
        watermark: null,
      };
    }
    const value = raw.parsed as {
      pending?: unknown[];
      outbound?: unknown[];
      cursor?: { lastProcessedAt?: unknown };
      watch?: { prs?: unknown };
    } | null;
    const readable = isManagedLegacyLedgerShape(value);
    const pending = Array.isArray(value?.pending) ? value.pending.length : 0;
    const outbound = countUnsettledManagedOutbound(value?.outbound);
    const lastProcessedAt = value?.cursor?.lastProcessedAt;
    const watermark =
      typeof lastProcessedAt === 'string' ? lastProcessedAt : null;
    let watchPending = 0;
    const watchPendingKeys: string[] = [];
    const rawPrs = value?.watch?.prs;
    if (!!rawPrs && typeof rawPrs === 'object' && !Array.isArray(rawPrs)) {
      for (const [key, entry] of Object.entries(rawPrs)) {
        const queue = (entry as { pending?: unknown } | null)?.pending;
        if (Array.isArray(queue) && queue.length > 0) {
          watchPending += 1;
          watchPendingKeys.push(key);
        }
      }
    }
    return {
      path: raw.path,
      pending,
      outbound,
      watchPending,
      watchPendingKeys,
      readable,
      watermark,
    };
  }

  /**
   * The entry-scoped durable PR-watch episode counters, merged across every ledger
   * this entry directory holds (R3-1).
   *
   * The admission ledger is permanent and keyed without a registration discriminant,
   * so the counters must outlive the legacy archive: registration A adopts them and
   * archives the legacy, then registration B must still resume them rather than
   * restart at 0 and re-derive an already-admitted input id (a silently deduped
   * recurrence). `Math.max` per key only errs toward a new id (the input id already
   * binds tenant/channel), and values are sanitized to safe integers >= 1. A counter
   * whose only home is a `watch.prs` baseline (its watermark was evicted) is carried
   * too, or a rebind would restart it and re-derive an admitted id.
   *
   * This is the carry SOURCE, not the persisted state: it is returned uncapped, and
   * the adapter merges it into the loaded ledger non-destructively under the
   * validator's bound (R7-1) — capping here would discard recoverable counters before
   * the adapter can place them.
   */
  entryWatchEpisodes(): {
    episodes: Record<string, number> | undefined;
    skipped: string[];
  } {
    const merged: Record<string, number> = {};
    const { skipped } = this.scanSiblingLedgers((value) => {
      const watch = (
        value as { watch?: { episodes?: unknown; prs?: unknown } } | null
      )?.watch;
      const raw = watch?.episodes;
      if (!!raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [key, entry] of Object.entries(raw)) {
          if (Number.isSafeInteger(entry) && (entry as number) >= 1) {
            merged[key] = Math.max(merged[key] ?? 0, entry as number);
          }
        }
      }
      const rawPrs = watch?.prs;
      if (!!rawPrs && typeof rawPrs === 'object' && !Array.isArray(rawPrs)) {
        for (const [key, entry] of Object.entries(rawPrs)) {
          const episode = (entry as { episode?: unknown } | null)?.episode;
          if (Number.isSafeInteger(episode) && (episode as number) >= 1) {
            merged[key] = Math.max(merged[key] ?? 0, episode as number);
          }
        }
      }
    });
    if (Object.keys(merged).length === 0)
      return { episodes: undefined, skipped };
    return { episodes: merged, skipped };
  }
}
