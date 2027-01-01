/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrActivity,
  DaemonSessionPrCommentActivity,
  DaemonSessionPrInfo,
  DaemonSessionPrReviewDecision,
  DaemonSessionPrUnresolvedReviewThreadAuthor,
  DaemonSessionPrVerification,
} from '@qwen-code/sdk/daemon';

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;

/**
 * Case-insensitive 7–64 hex prefix match between two commit SHAs.
 */
export function matchesHexShaPrefix(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const first = typeof a === 'string' ? a.trim() : '';
  const second = typeof b === 'string' ? b.trim() : '';
  if (!first || !second) return false;
  if (!HEX_SHA_RE.test(first) || !HEX_SHA_RE.test(second)) return false;
  const firstLower = first.toLowerCase();
  const secondLower = second.toLowerCase();
  return (
    firstLower.startsWith(secondLower) || secondLower.startsWith(firstLower)
  );
}

export function hasFailingVerificationForHead(
  activity:
    | Pick<DaemonSessionPrActivity, 'headSha' | 'verification'>
    | undefined,
  fallbackHeadSha?: string,
): boolean {
  const verification = activity?.verification;
  if (!verification) return false;
  const head = activity?.headSha ?? fallbackHeadSha;
  return (
    typeof verification.status === 'string' &&
    verification.status.trim().toLowerCase() === 'failed' &&
    matchesHexShaPrefix(verification.headSha, head)
  );
}

function parseTimestamp(value: string | undefined): number {
  const ms = Date.parse(value ?? '');
  return Number.isFinite(ms) ? ms : NaN;
}

export type MergeablePrActivity = Omit<
  DaemonSessionPrActivity,
  'unresolvedReviewThreadsTruncated'
> & {
  unresolvedReviewThreadsTruncated?: boolean;
};

function activityFreshnessMs(activity: MergeablePrActivity): number {
  const observed = parseTimestamp(activity.observedAt);
  const comments = parseTimestamp(activity.commentsObservedAt);
  if (!Number.isFinite(observed) && !Number.isFinite(comments)) return NaN;
  return Math.max(
    Number.isFinite(observed) ? observed : -Infinity,
    Number.isFinite(comments) ? comments : -Infinity,
  );
}

function normalizeMergedPrActivity(
  activity: MergeablePrActivity | undefined,
): DaemonSessionPrActivity | undefined {
  if (!activity) return undefined;
  if (activity.unresolvedReviewThreadsTruncated !== false) {
    return activity as DaemonSessionPrActivity;
  }
  const { unresolvedReviewThreadsTruncated: _cleared, ...normalized } =
    activity;
  return normalized;
}

function pickFresherVerification(
  left: DaemonSessionPrVerification | undefined,
  right: DaemonSessionPrVerification | undefined,
  headSha: string | undefined,
): DaemonSessionPrVerification | undefined {
  if (!left) return right;
  if (!right) return left;
  if (headSha) {
    const leftMatches = matchesHexShaPrefix(left.headSha, headSha);
    const rightMatches = matchesHexShaPrefix(right.headSha, headSha);
    if (leftMatches !== rightMatches) return leftMatches ? left : right;
  }
  const leftMs = parseTimestamp(left.updatedAt);
  const rightMs = parseTimestamp(right.updatedAt);
  if (Number.isFinite(leftMs) || Number.isFinite(rightMs)) {
    if (!Number.isFinite(leftMs)) return right;
    if (!Number.isFinite(rightMs)) return left;
    if (rightMs > leftMs) return right;
    if (leftMs > rightMs) return left;
  }
  if (right.status === 'failed' && left.status !== 'failed') return right;
  return left;
}

export function copyCommentDerivedPrActivityFields(
  source: MergeablePrActivity,
  target: MergeablePrActivity,
): void {
  if (source.unresolvedReviewThreads !== undefined) {
    target.unresolvedReviewThreads = source.unresolvedReviewThreads;
  } else {
    delete target.unresolvedReviewThreads;
  }
  if (source.unresolvedReviewThreadsTruncated !== undefined) {
    target.unresolvedReviewThreadsTruncated =
      source.unresolvedReviewThreadsTruncated;
  } else {
    delete target.unresolvedReviewThreadsTruncated;
  }
  if (source.unresolvedReviewThreadAuthors !== undefined) {
    target.unresolvedReviewThreadAuthors =
      source.unresolvedReviewThreadAuthors.map((entry) => ({ ...entry }));
  } else {
    delete target.unresolvedReviewThreadAuthors;
  }
  if (source.unresolvedReviewThreadAuthorsTotal !== undefined) {
    target.unresolvedReviewThreadAuthorsTotal =
      source.unresolvedReviewThreadAuthorsTotal;
  } else {
    delete target.unresolvedReviewThreadAuthorsTotal;
  }
  if (source.approvedBy !== undefined) {
    target.approvedBy = [...source.approvedBy];
  } else {
    delete target.approvedBy;
  }
  if (source.approvedByTotal !== undefined) {
    target.approvedByTotal = source.approvedByTotal;
  } else {
    delete target.approvedByTotal;
  }
  if (source.changesRequestedBy !== undefined) {
    target.changesRequestedBy = [...source.changesRequestedBy];
  } else {
    delete target.changesRequestedBy;
  }
  if (source.changesRequestedByTotal !== undefined) {
    target.changesRequestedByTotal = source.changesRequestedByTotal;
  } else {
    delete target.changesRequestedByTotal;
  }
  if (source.latestComment !== undefined) {
    target.latestComment = { ...source.latestComment };
  } else {
    delete target.latestComment;
  }
}

function mergeSameHeadPrActivityRaw(
  primary: MergeablePrActivity | undefined,
  fallback: MergeablePrActivity | undefined,
): MergeablePrActivity | undefined {
  if (!primary) return fallback;
  if (!fallback) return primary;
  const primaryMs = activityFreshnessMs(primary);
  const fallbackMs = activityFreshnessMs(fallback);
  const comparable = Number.isFinite(primaryMs) && Number.isFinite(fallbackMs);
  if (
    primary.headSha &&
    fallback.headSha &&
    !matchesHexShaPrefix(primary.headSha, fallback.headSha)
  ) {
    if (comparable && fallbackMs > primaryMs) return fallback;
    if (!Number.isFinite(primaryMs) && Number.isFinite(fallbackMs)) {
      return fallback;
    }
    return primary;
  }
  const preferPrimary = !comparable || primaryMs >= fallbackMs;
  const base = preferPrimary ? fallback : primary;
  const overlay = preferPrimary ? primary : fallback;
  const overlayMs = preferPrimary ? primaryMs : fallbackMs;
  const baseMs = preferPrimary ? fallbackMs : primaryMs;
  const overlayDefined = Object.fromEntries(
    Object.entries(overlay).filter(([, value]) => value !== undefined),
  ) as Partial<MergeablePrActivity>;
  const merged: MergeablePrActivity = { ...base, ...overlayDefined };
  if (
    (!comparable || primaryMs === fallbackMs) &&
    (primary.reviewDecision === null || fallback.reviewDecision === null)
  ) {
    merged.reviewDecision = null;
  }
  if (
    merged.isDraft === true &&
    overlay.isDraft === undefined &&
    Number.isFinite(overlayMs) &&
    (!Number.isFinite(baseMs) || overlayMs >= baseMs) &&
    overlay.mergeStateStatus !== undefined &&
    overlay.mergeStateStatus !== 'draft' &&
    overlay.mergeStateStatus !== 'unknown'
  ) {
    merged.isDraft = false;
  }
  const overlayCommentsMs = parseTimestamp(overlay.commentsObservedAt);
  const baseCommentsMs = parseTimestamp(base.commentsObservedAt);
  if (
    Number.isFinite(baseCommentsMs) &&
    Number.isFinite(overlayCommentsMs) &&
    baseCommentsMs > overlayCommentsMs
  ) {
    merged.commentsObservedAt = base.commentsObservedAt;
    copyCommentDerivedPrActivityFields(base, merged);
  } else if (
    Number.isFinite(overlayCommentsMs) &&
    (!Number.isFinite(baseCommentsMs) || overlayCommentsMs > baseCommentsMs)
  ) {
    copyCommentDerivedPrActivityFields(overlay, merged);
    if (overlay.unresolvedReviewThreadsTruncated !== true) {
      merged.unresolvedReviewThreadsTruncated = false;
    }
  } else if (
    overlay.unresolvedReviewThreadsTruncated === false ||
    (base.unresolvedReviewThreadsTruncated === false &&
      (!comparable || primaryMs === fallbackMs) &&
      (!Number.isFinite(overlayCommentsMs) ||
        overlayCommentsMs === baseCommentsMs))
  ) {
    merged.unresolvedReviewThreadsTruncated = false;
  }
  if (
    merged.unresolvedReviewThreads === undefined ||
    merged.unresolvedReviewThreads <= 0 ||
    (!(
      Number.isFinite(baseCommentsMs) &&
      Number.isFinite(overlayCommentsMs) &&
      baseCommentsMs > overlayCommentsMs
    ) &&
      !(
        Number.isFinite(overlayCommentsMs) &&
        (!Number.isFinite(baseCommentsMs) || overlayCommentsMs > baseCommentsMs)
      ) &&
      overlay.unresolvedReviewThreads !== undefined &&
      base.unresolvedReviewThreads !== undefined &&
      overlay.unresolvedReviewThreads !== base.unresolvedReviewThreads &&
      overlay.unresolvedReviewThreadAuthors === undefined)
  ) {
    delete merged.unresolvedReviewThreadAuthors;
    delete merged.unresolvedReviewThreadAuthorsTotal;
  }
  const verification = pickFresherVerification(
    primary.verification,
    fallback.verification,
    merged.headSha,
  );
  if (verification !== undefined) {
    merged.verification = verification;
  } else {
    delete merged.verification;
  }
  return merged;
}

/**
 * Merge two PR activity snapshots when they describe the same HEAD (or one
 * side omits HEAD): defined fields on the newer snapshot take precedence while
 * missing fields from the other snapshot are preserved. Verification is
 * chosen by its own `updatedAt`, an explicit `reviewDecision: null` clears a
 * stale cached approval on tie, and differing HEADs keep the newer snapshot.
 * A fresh non-draft merge state or complete thread sample also clears stale
 * draft/truncation markers omitted by older slim responses.
 */
export function mergeSameHeadPrActivity(
  primary: MergeablePrActivity | undefined,
  fallback: MergeablePrActivity | undefined,
): DaemonSessionPrActivity | undefined {
  return normalizeMergedPrActivity(
    mergeSameHeadPrActivityRaw(primary, fallback),
  );
}

/**
 * Resolve the freshest activity across several snapshots (e.g. watch row
 * session cache, fresh `/pr-links` bindings, and catalog sessions). Equal
 * timestamps prefer earlier arguments.
 */
export function mergePrActivitySnapshots(
  snapshots: ReadonlyArray<MergeablePrActivity | undefined>,
): DaemonSessionPrActivity | undefined {
  const present = snapshots.filter(
    (snapshot): snapshot is MergeablePrActivity => snapshot !== undefined,
  );
  if (present.length === 0) return undefined;
  const sorted = [...present].sort((a, b) => {
    const aMs = activityFreshnessMs(a);
    const bMs = activityFreshnessMs(b);
    if (!Number.isFinite(aMs) && !Number.isFinite(bMs)) return 0;
    if (!Number.isFinite(aMs)) return -1;
    if (!Number.isFinite(bMs)) return 1;
    return aMs - bMs;
  });
  let merged: MergeablePrActivity | undefined;
  for (const snapshot of sorted) {
    merged = mergeSameHeadPrActivityRaw(merged, snapshot);
  }
  return normalizeMergedPrActivity(merged);
}

const STORAGE_KEY = 'qwen.webShell.prAttentionAck.v1';
const MAX_ENTRIES = 500;

interface PrAttentionAck {
  headSha?: string;
  /** Activity `observedAt` timestamp of the acknowledged `headSha`, used to prevent stale tabs from regressing a newer head on cross-tab merge. */
  headObservedAt?: string;
  commentId?: string;
  commentCreatedAt?: string;
  /**
   * False while no fresh comment baseline watermark has been established (either
   * the initial read was stale/failed, or recovery only saw post-view comments
   * without establishing a pre-view watermark yet).
   */
  commentBaselined?: boolean;
  /** Immutable timestamp of first sight, decoupled from LRU `updatedAt`. */
  firstSightAt?: number;
  updatedAt: number;
}

export interface PrAttentionState {
  isDraft: boolean;
  hasConflict: boolean;
  hasFailingCi: boolean;
  hasPendingCi: boolean;
  failingChecksCount: number;
  failingChecks: string[];
  pendingChecksCount: number;
  pendingChecks: string[];
  isMergeReady: boolean;
  isBehind: boolean;
  isMergeBlocked: boolean;
  unresolvedReviewThreadsCount: number;
  unresolvedReviewThreadsTruncated: boolean;
  unresolvedReviewThreadAuthorsCount: number;
  unresolvedReviewThreadAuthors: DaemonSessionPrUnresolvedReviewThreadAuthor[];
  reviewDecision?: DaemonSessionPrReviewDecision;
  approvedByCount: number;
  approvedBy: string[];
  changesRequestedByCount: number;
  changesRequestedBy: string[];
  hasNewComment: boolean;
  latestComment?: DaemonSessionPrCommentActivity;
  verification?: DaemonSessionPrVerification;
  /** True when `verification.headSha` matches the PR's current `headSha` (case-insensitive). */
  verificationMatchesHead: boolean;
  /** True when `verification` matches the current `headSha` and `status === 'failed'`. */
  hasFailingVerification: boolean;
  hasRemoteUpdate: boolean;
  headSha?: string;
  observedAt?: string;
  commentsObservedAt?: string;
  /** True when comment activity has never succeeded or is older than `observedAt`. */
  commentsStale: boolean;
}

const listeners = new Set<() => void>();
let ackVersion = 0;
let memoryFallbackStore: Record<string, PrAttentionAck> = {};
let storageBroken = false;
let cachedStore: Record<string, PrAttentionAck> | null = null;
let cachedVersion = -1;
let pendingFlushStore: Record<string, PrAttentionAck> | null = null;
let flushGeneration = 0;

function notify(): void {
  ackVersion += 1;
  if (cachedStore !== null) cachedVersion = ackVersion;
  for (const listener of listeners) listener();
}

function invalidateCache(): void {
  cachedStore = null;
  cachedVersion = -1;
}

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('storage', (event: Event) => {
    const key = (event as { key?: string | null }).key;
    if (key === null || key === undefined || key === STORAGE_KEY) {
      pendingFlushStore = null;
      flushGeneration += 1;
      invalidateCache();
      notify();
    }
  });
}

export function resetPrAttentionAckForTests(): void {
  memoryFallbackStore = {};
  storageBroken = false;
  pendingFlushStore = null;
  flushGeneration += 1;
  invalidateCache();
  try {
    const storage = globalThis.localStorage;
    if (storage && typeof storage.removeItem === 'function') {
      storage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage in tests.
  }
  notify();
}

export function subscribePrAttentionAck(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPrAttentionAckVersion(): number {
  return ackVersion;
}

const GITHUB_PR_SUBPATH =
  /^(\/[^/]+\/[^/]+\/pull\/\d+)(?:\/.*|\.(?:diff|patch))?$/i;

export function canonicalPrAckKey(sessionId: string, url: string): string {
  let normalizedUrl = url.trim();
  try {
    const parsed = new URL(normalizedUrl);
    const host = parsed.host.toLowerCase().replace(/^www\./, '');
    const rawPath = parsed.pathname.replace(/\/+$/, '');
    const prMatch = GITHUB_PR_SUBPATH.exec(rawPath);
    const path = (prMatch ? prMatch[1]! : rawPath).toLowerCase();
    normalizedUrl = `${host}${path}`;
  } catch {
    normalizedUrl = normalizedUrl.toLowerCase();
  }
  return `${sessionId}|${normalizedUrl}`;
}

function parseRawStore(raw: string | null): Record<string, PrAttentionAck> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    const result: Record<string, PrAttentionAck> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value === null || typeof value !== 'object') continue;
      const v = value as Record<string, unknown>;
      const validCommentAt =
        typeof v['commentCreatedAt'] === 'string' &&
        Number.isFinite(Date.parse(v['commentCreatedAt']))
          ? v['commentCreatedAt']
          : undefined;
      const validHeadObservedAt =
        typeof v['headObservedAt'] === 'string' &&
        Number.isFinite(Date.parse(v['headObservedAt']))
          ? v['headObservedAt']
          : undefined;
      result[key] = {
        ...(typeof v['headSha'] === 'string' && v['headSha'].length > 0
          ? {
              headSha: v['headSha'],
              ...(validHeadObservedAt
                ? { headObservedAt: validHeadObservedAt }
                : {}),
            }
          : {}),
        ...(typeof v['commentId'] === 'string' &&
        v['commentId'].length > 0 &&
        validCommentAt
          ? { commentId: v['commentId'], commentCreatedAt: validCommentAt }
          : {}),
        ...(typeof v['commentBaselined'] === 'boolean'
          ? { commentBaselined: v['commentBaselined'] }
          : {}),
        ...(typeof v['firstSightAt'] === 'number' &&
        Number.isFinite(v['firstSightAt'])
          ? { firstSightAt: v['firstSightAt'] }
          : {}),
        updatedAt: typeof v['updatedAt'] === 'number' ? v['updatedAt'] : 0,
      };
    }
    return result;
  } catch {
    return {};
  }
}

function selectNewerHead(
  newer: PrAttentionAck,
  older: PrAttentionAck,
): { headSha?: string; headObservedAt?: string } {
  if (!newer.headSha && !older.headSha) return {};
  if (!newer.headSha) {
    return {
      headSha: older.headSha,
      ...(older.headObservedAt ? { headObservedAt: older.headObservedAt } : {}),
    };
  }
  if (!older.headSha) {
    return {
      headSha: newer.headSha,
      ...(newer.headObservedAt ? { headObservedAt: newer.headObservedAt } : {}),
    };
  }
  const newerObs = newer.headObservedAt
    ? Date.parse(newer.headObservedAt)
    : NaN;
  const olderObs = older.headObservedAt
    ? Date.parse(older.headObservedAt)
    : NaN;
  if (
    Number.isFinite(olderObs) &&
    (!Number.isFinite(newerObs) || olderObs > newerObs)
  ) {
    return { headSha: older.headSha, headObservedAt: older.headObservedAt };
  }
  return {
    headSha: newer.headSha,
    ...(newer.headObservedAt ? { headObservedAt: newer.headObservedAt } : {}),
  };
}

function mergeAckRecord(
  disk: PrAttentionAck,
  local: PrAttentionAck,
): PrAttentionAck {
  const newer = local.updatedAt >= disk.updatedAt ? local : disk;
  const older = newer === local ? disk : local;
  // Preserve the earliest positive firstSightAt, the latest observed headSha,
  // and the highest comment watermark across concurrent tabs so a stale or
  // malformed tab write never regresses another tab's ack.
  const diskCutoff = firstSightCutoff(disk);
  const localCutoff = firstSightCutoff(local);
  const firstSightAt =
    diskCutoff > 0 && localCutoff > 0
      ? Math.min(diskCutoff, localCutoff)
      : Math.max(diskCutoff, localCutoff);
  let commentId = newer.commentId;
  let commentCreatedAt = newer.commentCreatedAt;
  if (
    older.commentId &&
    older.commentCreatedAt &&
    (!commentId ||
      !commentCreatedAt ||
      commentOrder(
        older.commentCreatedAt,
        older.commentId,
        commentCreatedAt,
        commentId,
      ) > 0)
  ) {
    commentId = older.commentId;
    commentCreatedAt = older.commentCreatedAt;
  }
  const commentBaselined =
    disk.commentBaselined === true || local.commentBaselined === true;
  const head = selectNewerHead(newer, older);
  return {
    ...(head.headSha ? { headSha: head.headSha } : {}),
    ...(head.headObservedAt ? { headObservedAt: head.headObservedAt } : {}),
    ...(commentId && commentCreatedAt ? { commentId, commentCreatedAt } : {}),
    commentBaselined,
    firstSightAt,
    updatedAt: newer.updatedAt,
  };
}

function readStore(): Record<string, PrAttentionAck> {
  if (cachedStore !== null && cachedVersion === ackVersion) {
    return cachedStore;
  }
  if (storageBroken) {
    cachedStore = { ...memoryFallbackStore };
    cachedVersion = ackVersion;
    return cachedStore;
  }
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.getItem !== 'function') {
      cachedStore = { ...memoryFallbackStore };
      cachedVersion = ackVersion;
      return cachedStore;
    }
    const result = parseRawStore(storage.getItem(STORAGE_KEY));
    cachedStore = result;
    cachedVersion = ackVersion;
    return cachedStore;
  } catch {
    cachedStore = { ...memoryFallbackStore };
    cachedVersion = ackVersion;
    return cachedStore;
  }
}

function evictOverflow(
  store: Record<string, PrAttentionAck>,
): Record<string, PrAttentionAck> {
  const entries = Object.entries(store);
  if (entries.length <= MAX_ENTRIES) return store;
  return Object.fromEntries(
    entries
      .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
      .slice(0, MAX_ENTRIES),
  );
}

function flushStoreSync(store: Record<string, PrAttentionAck>): void {
  pendingFlushStore = null;
  flushGeneration += 1;
  let merged = store;
  if (!storageBroken) {
    try {
      const storage = globalThis.localStorage;
      if (storage && typeof storage.getItem === 'function') {
        const onDisk = parseRawStore(storage.getItem(STORAGE_KEY));
        if (Object.keys(onDisk).length > 0) {
          const combined: Record<string, PrAttentionAck> = { ...onDisk };
          for (const [key, localEntry] of Object.entries(store)) {
            const diskEntry = combined[key];
            combined[key] = diskEntry
              ? mergeAckRecord(diskEntry, localEntry)
              : localEntry;
          }
          merged = combined;
        }
      }
    } catch {
      // Ignore read failures before attempting the write below.
    }
  }
  const bounded = evictOverflow(merged);
  memoryFallbackStore = { ...bounded };
  cachedStore = { ...bounded };
  cachedVersion = ackVersion;
  if (storageBroken) return;
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.setItem !== 'function') return;
    storage.setItem(STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // QuotaExceededError / privacy restrictions may still allow getItem() to
    // return null; switch this tab to the in-memory store so acks persist.
    storageBroken = true;
    cachedStore = { ...memoryFallbackStore };
    cachedVersion = ackVersion;
  }
}

/**
 * Coalesce per-badge baseline writes across one render commit into a single
 * microtask `JSON.stringify` + `localStorage.setItem` while updating the
 * in-memory cache immediately so synchronous reads stay consistent.
 */
function writeStoreCoalesced(store: Record<string, PrAttentionAck>): void {
  const bounded = evictOverflow(store);
  memoryFallbackStore = { ...bounded };
  cachedStore = { ...bounded };
  cachedVersion = ackVersion;
  if (storageBroken) return;
  const shouldSchedule = pendingFlushStore === null;
  pendingFlushStore = bounded;
  if (shouldSchedule) {
    const gen = flushGeneration;
    queueMicrotask(() => {
      if (gen !== flushGeneration || pendingFlushStore === null) return;
      flushStoreSync(pendingFlushStore);
    });
  }
}

function commentOrder(
  createdAt: string,
  id: string,
  baselineCreatedAt: string,
  baselineId: string,
): number {
  return (
    Date.parse(createdAt) - Date.parse(baselineCreatedAt) ||
    id.localeCompare(baselineId)
  );
}

function isCommentActivityFresh(activity: DaemonSessionPrActivity): boolean {
  if (activity.commentsObservedAt !== undefined) {
    return (
      Date.parse(activity.commentsObservedAt) >= Date.parse(activity.observedAt)
    );
  }
  return activity.latestComment !== undefined;
}

function firstSightCutoff(ack: PrAttentionAck): number {
  return ack.firstSightAt ?? ack.updatedAt;
}

/**
 * First sight of a session/PR activity establishes the acknowledgement baseline
 * silently so historical heads and comment backlogs do not alert on load.
 * If the first observation lacked `headSha` or a fresh comment observation,
 * later snapshots back-fill the missing half silently for pre-existing items.
 */
export function ensurePrAttentionBaseline(
  sessionId: string | undefined,
  pr: DaemonSessionPrInfo,
): void {
  if (!sessionId || !pr.activity) return;
  if (pr.state === 'merged' || pr.state === 'closed') return;
  const key = canonicalPrAckKey(sessionId, pr.url);
  const store = { ...readStore() };
  const existing = store[key];
  if (existing) {
    let next: PrAttentionAck = existing;
    let changed = false;
    if (existing.headSha === undefined && pr.activity.headSha !== undefined) {
      next = {
        ...next,
        headSha: pr.activity.headSha,
        ...(Number.isFinite(Date.parse(pr.activity.observedAt))
          ? { headObservedAt: pr.activity.observedAt }
          : {}),
        firstSightAt: firstSightCutoff(existing),
        updatedAt: Date.now(),
      };
      changed = true;
    }
    if (
      existing.commentBaselined === false &&
      isCommentActivityFresh(pr.activity)
    ) {
      const latest = pr.activity.latestComment;
      const isBacklog =
        latest !== undefined &&
        Date.parse(latest.createdAt) <= firstSightCutoff(existing);
      const advancesWatermark =
        isBacklog &&
        latest !== undefined &&
        (!next.commentId ||
          !next.commentCreatedAt ||
          commentOrder(
            latest.createdAt,
            latest.id,
            next.commentCreatedAt,
            next.commentId,
          ) > 0);
      if (advancesWatermark && latest) {
        next = {
          ...next,
          commentId: latest.id,
          commentCreatedAt: latest.createdAt,
          commentBaselined: true,
          firstSightAt: firstSightCutoff(existing),
        };
        changed = true;
      }
    }
    if (changed) {
      store[key] = next;
      writeStoreCoalesced(store);
      notify();
    }
    return;
  }
  store[key] = buildAck(pr.activity, undefined);
  writeStoreCoalesced(store);
}

function buildAck(
  activity: DaemonSessionPrActivity,
  previous: PrAttentionAck | undefined,
): PrAttentionAck {
  let commentId = previous?.commentId;
  let commentCreatedAt = previous?.commentCreatedAt;
  if (activity.latestComment) {
    if (
      !commentId ||
      !commentCreatedAt ||
      commentOrder(
        activity.latestComment.createdAt,
        activity.latestComment.id,
        commentCreatedAt,
        commentId,
      ) > 0
    ) {
      commentId = activity.latestComment.id;
      commentCreatedAt = activity.latestComment.createdAt;
    }
  }
  const commentBaselined =
    previous?.commentBaselined === true || isCommentActivityFresh(activity);
  const now = Date.now();
  const candidateHead: PrAttentionAck = {
    ...(activity.headSha
      ? {
          headSha: activity.headSha,
          ...(Number.isFinite(Date.parse(activity.observedAt))
            ? { headObservedAt: activity.observedAt }
            : {}),
        }
      : {}),
    updatedAt: now,
  };
  const head = previous
    ? selectNewerHead(candidateHead, previous)
    : candidateHead;
  return {
    ...(head.headSha ? { headSha: head.headSha } : {}),
    ...(head.headObservedAt ? { headObservedAt: head.headObservedAt } : {}),
    ...(commentId ? { commentId } : {}),
    ...(commentCreatedAt ? { commentCreatedAt } : {}),
    commentBaselined,
    firstSightAt: previous ? firstSightCutoff(previous) : now,
    updatedAt: now,
  };
}

export function acknowledgePrAttention(
  sessionId: string | undefined,
  pr: DaemonSessionPrInfo,
): void {
  if (!sessionId || !pr.activity) return;
  const key = canonicalPrAckKey(sessionId, pr.url);
  const store = { ...readStore() };
  store[key] = buildAck(pr.activity, store[key]);
  // Explicit user clicks flush synchronously so navigating or closing the tab
  // immediately after clicking never drops the acknowledgement.
  flushStoreSync(store);
  notify();
}

export function derivePrAttention(
  sessionId: string | undefined,
  pr: DaemonSessionPrInfo,
): PrAttentionState {
  const activity = pr.activity;
  if (!activity || pr.state === 'merged' || pr.state === 'closed') {
    return {
      isDraft: false,
      hasConflict: false,
      hasFailingCi: false,
      hasPendingCi: false,
      failingChecksCount: 0,
      failingChecks: [],
      pendingChecksCount: 0,
      pendingChecks: [],
      isMergeReady: false,
      isBehind: false,
      isMergeBlocked: false,
      unresolvedReviewThreadsCount: 0,
      unresolvedReviewThreadsTruncated: false,
      unresolvedReviewThreadAuthorsCount: 0,
      unresolvedReviewThreadAuthors: [],
      approvedByCount: 0,
      approvedBy: [],
      changesRequestedByCount: 0,
      changesRequestedBy: [],
      hasNewComment: false,
      verificationMatchesHead: false,
      hasFailingVerification: false,
      hasRemoteUpdate: false,
      commentsStale: false,
    };
  }
  const ack = sessionId
    ? readStore()[canonicalPrAckKey(sessionId, pr.url)]
    : undefined;
  // Inequality alone would alert on a snapshot OLDER than the acknowledged
  // head (a stale projection after a watch-dir switch), and that badge could
  // never be cleared: `selectNewerHead` refuses to move the ack backwards.
  // Only a strictly OLDER snapshot is a stale projection. `>=`, not `>`: the
  // head can change within the same observation timestamp, and that is still
  // a real update. Without timestamps, fall back to inequality.
  const ackHeadAt = ack?.headObservedAt ? Date.parse(ack.headObservedAt) : NaN;
  const snapshotAt = Date.parse(activity.observedAt);
  const headIsNewer =
    Number.isFinite(ackHeadAt) && Number.isFinite(snapshotAt)
      ? snapshotAt >= ackHeadAt
      : true;
  const hasRemoteUpdate = Boolean(
    sessionId &&
      ack &&
      activity.headSha &&
      ack.headSha !== undefined &&
      ack.headSha !== activity.headSha &&
      headIsNewer,
  );
  const latestComment = activity.latestComment;
  // When the first observation had no fresh comment read (`commentBaselined === false`),
  // require both: strictly after `firstSightCutoff(ack)` (filters pre-view backlog)
  // AND strictly newer than any explicitly acknowledged comment (so clicking clears it).
  const newerThanAck =
    !ack?.commentCreatedAt ||
    !ack.commentId ||
    (latestComment !== undefined &&
      commentOrder(
        latestComment.createdAt,
        latestComment.id,
        ack.commentCreatedAt,
        ack.commentId,
      ) > 0);
  const commentIsNew = Boolean(
    sessionId &&
      ack &&
      latestComment &&
      newerThanAck &&
      (ack.commentBaselined !== false ||
        Date.parse(latestComment.createdAt) > firstSightCutoff(ack)),
  );
  const failingChecks = activity.failingChecks ?? [];
  const failingChecksCount = Math.max(
    activity.failingChecksTotal ?? 0,
    failingChecks.length,
  );
  const pendingChecks = activity.pendingChecks ?? [];
  const pendingChecksCount = Math.max(
    activity.pendingChecksTotal ?? 0,
    pendingChecks.length,
  );
  // The approver list is only replaced by a later comment read, so it can
  // outlive the approval it describes. GitHub's own decision — the part a
  // newer changes-requested review or `dismiss_stale_reviews` does change —
  // decides whether the names still hold.
  const approvedBy =
    activity.reviewDecision === 'approved' ||
    activity.reviewDecision === 'review_required'
      ? (activity.approvedBy ?? [])
      : [];
  const approvedByCount =
    approvedBy.length > 0
      ? Math.max(activity.approvedByTotal ?? 0, approvedBy.length)
      : 0;
  // Like `approvedBy`, `changesRequestedBy` is only replaced by a later
  // comment read, so gate it on GitHub's current `reviewDecision` so stale
  // blocker logins cannot linger after the decision clears.
  const changesRequestedBy =
    activity.reviewDecision === 'changes_requested'
      ? (activity.changesRequestedBy ?? [])
      : [];
  const changesRequestedByCount =
    changesRequestedBy.length > 0
      ? Math.max(
          activity.changesRequestedByTotal ?? 0,
          changesRequestedBy.length,
        )
      : 0;
  const commentsStale = !isCommentActivityFresh(activity);
  // Require a fresh comment/thread observation before assuming zero unresolved
  // inline review threads (never-observed or failed-read snapshots stay
  // conservative instead of flashing a false green ready-to-merge icon).
  const hasFreshCommentObservation =
    activity.commentsObservedAt !== undefined && !commentsStale;
  const isDraft =
    activity.isDraft === true || activity.mergeStateStatus === 'draft';
  const hasConflict = activity.mergeable === 'conflicting';
  const hasFailingCi = activity.checks === 'failing';
  const hasPendingCi = activity.checks === 'pending';
  const unresolvedReviewThreadsCount =
    activity.unresolvedReviewThreads !== undefined &&
    activity.unresolvedReviewThreads > 0
      ? activity.unresolvedReviewThreads
      : 0;
  const unresolvedReviewThreadsTruncated =
    activity.unresolvedReviewThreadsTruncated === true;
  const unresolvedReviewThreadAuthors =
    unresolvedReviewThreadsCount > 0
      ? (activity.unresolvedReviewThreadAuthors ?? [])
      : [];
  const unresolvedReviewThreadAuthorsCount =
    unresolvedReviewThreadAuthors.length > 0
      ? Math.max(
          activity.unresolvedReviewThreadAuthorsTotal ?? 0,
          unresolvedReviewThreadAuthors.length,
        )
      : 0;
  const noOtherMergeBlocker =
    !isDraft &&
    !hasConflict &&
    !hasFailingCi &&
    !hasPendingCi &&
    activity.reviewDecision !== 'changes_requested' &&
    activity.reviewDecision !== 'review_required' &&
    hasFreshCommentObservation &&
    !unresolvedReviewThreadsTruncated &&
    unresolvedReviewThreadsCount === 0;
  const isMergeReady = Boolean(
    noOtherMergeBlocker &&
      (activity.mergeStateStatus === 'clean' ||
        activity.mergeStateStatus === 'has_hooks'),
  );
  const isBehind = Boolean(
    !isDraft && activity.mergeStateStatus === 'behind' && !hasConflict,
  );
  const isMergeBlocked = Boolean(
    noOtherMergeBlocker && activity.mergeStateStatus === 'blocked',
  );
  const verification = activity.verification;
  const verificationMatchesHead = matchesHexShaPrefix(
    verification?.headSha,
    activity.headSha,
  );
  const hasFailingVerification = Boolean(
    verificationMatchesHead && verification?.status === 'failed',
  );
  return {
    isDraft,
    hasConflict,
    hasFailingCi,
    hasPendingCi,
    failingChecksCount,
    failingChecks,
    pendingChecksCount,
    pendingChecks,
    isMergeReady,
    isBehind,
    isMergeBlocked,
    unresolvedReviewThreadsCount,
    unresolvedReviewThreadsTruncated,
    unresolvedReviewThreadAuthorsCount,
    unresolvedReviewThreadAuthors,
    ...(activity.reviewDecision
      ? { reviewDecision: activity.reviewDecision }
      : {}),
    approvedByCount,
    approvedBy,
    changesRequestedByCount,
    changesRequestedBy,
    hasNewComment: commentIsNew,
    ...(latestComment ? { latestComment } : {}),
    ...(verification ? { verification } : {}),
    verificationMatchesHead,
    hasFailingVerification,
    hasRemoteUpdate,
    ...(activity.headSha ? { headSha: activity.headSha } : {}),
    observedAt: activity.observedAt,
    ...(activity.commentsObservedAt
      ? { commentsObservedAt: activity.commentsObservedAt }
      : {}),
    commentsStale,
  };
}
