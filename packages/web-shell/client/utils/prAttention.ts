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
} from '@qwen-code/sdk/daemon';

const STORAGE_KEY = 'qwen.webShell.prAttentionAck.v1';
const MAX_ENTRIES = 500;

interface PrAttentionAck {
  headSha?: string;
  commentId?: string;
  commentCreatedAt?: string;
  /** False when the initial baseline saw an activity whose comment query failed. */
  commentBaselined?: boolean;
  updatedAt: number;
}

export interface PrAttentionState {
  hasConflict: boolean;
  hasFailingCi: boolean;
  failingChecksCount: number;
  failingChecks: string[];
  reviewDecision?: DaemonSessionPrReviewDecision;
  hasNewComment: boolean;
  latestComment?: DaemonSessionPrCommentActivity;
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
      invalidateCache();
      notify();
    }
  });
}

export function resetPrAttentionAckForTests(): void {
  memoryFallbackStore = {};
  storageBroken = false;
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
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedStore = {};
      cachedVersion = ackVersion;
      return cachedStore;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      cachedStore = {};
      cachedVersion = ackVersion;
      return cachedStore;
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
      result[key] = {
        ...(typeof v['headSha'] === 'string' && v['headSha'].length > 0
          ? { headSha: v['headSha'] }
          : {}),
        ...(typeof v['commentId'] === 'string' &&
        v['commentId'].length > 0 &&
        validCommentAt
          ? { commentId: v['commentId'], commentCreatedAt: validCommentAt }
          : {}),
        ...(typeof v['commentBaselined'] === 'boolean'
          ? { commentBaselined: v['commentBaselined'] }
          : {}),
        updatedAt: typeof v['updatedAt'] === 'number' ? v['updatedAt'] : 0,
      };
    }
    cachedStore = result;
    cachedVersion = ackVersion;
    return cachedStore;
  } catch {
    cachedStore = { ...memoryFallbackStore };
    cachedVersion = ackVersion;
    return cachedStore;
  }
}

function writeStore(store: Record<string, PrAttentionAck>): void {
  const entries = Object.entries(store);
  const bounded =
    entries.length > MAX_ENTRIES
      ? Object.fromEntries(
          entries
            .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
            .slice(0, MAX_ENTRIES),
        )
      : store;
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

function hasCommentObservation(activity: DaemonSessionPrActivity): boolean {
  return (
    activity.commentsObservedAt !== undefined ||
    activity.latestComment !== undefined
  );
}

/**
 * First sight of a session/PR activity establishes the acknowledgement baseline
 * silently so historical heads and comment backlogs do not alert on load.
 * If the first observation lacked `headSha` or a successful comment query,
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
        updatedAt: Date.now(),
      };
      changed = true;
    }
    if (
      existing.commentBaselined === false &&
      hasCommentObservation(pr.activity)
    ) {
      const latest = pr.activity.latestComment;
      const isBacklog =
        latest !== undefined &&
        Date.parse(latest.createdAt) <= existing.updatedAt;
      next = {
        ...next,
        ...(isBacklog && latest
          ? { commentId: latest.id, commentCreatedAt: latest.createdAt }
          : {}),
        commentBaselined: true,
      };
      changed = true;
    }
    if (changed) {
      store[key] = next;
      writeStore(store);
      notify();
    }
    return;
  }
  store[key] = buildAck(pr.activity, undefined);
  writeStore(store);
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
    previous?.commentBaselined === true || hasCommentObservation(activity);
  return {
    ...(activity.headSha
      ? { headSha: activity.headSha }
      : previous?.headSha
        ? { headSha: previous.headSha }
        : {}),
    ...(commentId ? { commentId } : {}),
    ...(commentCreatedAt ? { commentCreatedAt } : {}),
    commentBaselined,
    updatedAt: Date.now(),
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
  writeStore(store);
  notify();
}

export function derivePrAttention(
  sessionId: string | undefined,
  pr: DaemonSessionPrInfo,
): PrAttentionState {
  const activity = pr.activity;
  if (!activity || pr.state === 'merged' || pr.state === 'closed') {
    return {
      hasConflict: false,
      hasFailingCi: false,
      failingChecksCount: 0,
      failingChecks: [],
      hasNewComment: false,
      hasRemoteUpdate: false,
      commentsStale: false,
    };
  }
  const ack = sessionId
    ? readStore()[canonicalPrAckKey(sessionId, pr.url)]
    : undefined;
  const hasRemoteUpdate = Boolean(
    sessionId &&
      ack &&
      activity.headSha &&
      ack.headSha !== undefined &&
      ack.headSha !== activity.headSha,
  );
  const latestComment = activity.latestComment;
  // When the first observation's comment query failed (`commentBaselined === false`),
  // only comments created strictly after the user's first view alert; older
  // comments are backlog and are absorbed when ensurePrAttentionBaseline runs.
  const commentIsNew = Boolean(
    sessionId &&
      ack &&
      latestComment &&
      (ack.commentBaselined === false
        ? Date.parse(latestComment.createdAt) > ack.updatedAt
        : !ack.commentCreatedAt ||
          !ack.commentId ||
          commentOrder(
            latestComment.createdAt,
            latestComment.id,
            ack.commentCreatedAt,
            ack.commentId,
          ) > 0),
  );
  const failingChecks = activity.failingChecks ?? [];
  const failingChecksCount = Math.max(
    activity.failingChecksTotal ?? 0,
    failingChecks.length,
  );
  const commentsStale =
    activity.commentsObservedAt === undefined ||
    Date.parse(activity.commentsObservedAt) < Date.parse(activity.observedAt);
  return {
    hasConflict: activity.mergeable === 'conflicting',
    hasFailingCi: activity.checks === 'failing',
    failingChecksCount,
    failingChecks,
    ...(activity.reviewDecision
      ? { reviewDecision: activity.reviewDecision }
      : {}),
    hasNewComment: commentIsNew,
    ...(latestComment ? { latestComment } : {}),
    hasRemoteUpdate,
    ...(activity.headSha ? { headSha: activity.headSha } : {}),
    observedAt: activity.observedAt,
    ...(activity.commentsObservedAt
      ? { commentsObservedAt: activity.commentsObservedAt }
      : {}),
    commentsStale,
  };
}
