/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import {
  isPrOpenForAutofix,
  isWatchActivePhase,
  normalizePrUrlKey,
  parseAutofixPrInput,
  prKeyToPrUrl,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import { matchesHexShaPrefix } from '../../utils/prAttention';
import {
  getApplicableAuditEntry,
  isAuditActivePhase,
  isAuditBlockingReadyToMerge,
  parseAutofixFleetAuditExtensions,
  type AutofixFleetAuditEntry,
  type AutofixFleetAuditTriggerResponse,
  type AutofixFleetCollisionGroupSummary,
} from './watch-fleet-audit';

export type {
  AutofixFleetAuditEntry,
  AutofixFleetAuditTriggerResponse,
  AutofixFleetCollisionGroupSummary,
};

export type WatchFleetMode = 'auto' | 'ask';

export interface WatchFleetPreferences {
  mode: WatchFleetMode;
  auditOnStart: boolean;
  strict?: boolean;
}

export const WATCH_FLEET_PREFS_STORAGE_KEY =
  'qwen-web-shell:autofix-pr-fleet-prefs:v1';

export const DEFAULT_WATCH_FLEET_PREFERENCES: WatchFleetPreferences = {
  mode: 'auto',
  auditOnStart: false,
};

function resolveStorage(): Storage | null {
  try {
    return typeof globalThis !== 'undefined' &&
      'localStorage' in globalThis &&
      globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

export function loadWatchFleetPreferences(
  storage: Pick<Storage, 'getItem'> | null = resolveStorage(),
): WatchFleetPreferences {
  if (!storage) return { ...DEFAULT_WATCH_FLEET_PREFERENCES };
  try {
    const raw = storage.getItem(WATCH_FLEET_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WATCH_FLEET_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>>;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_WATCH_FLEET_PREFERENCES };
    }
    const mode: WatchFleetMode = parsed['mode'] === 'ask' ? 'ask' : 'auto';
    const auditOnStart = parsed['auditOnStart'] === true;
    return {
      mode,
      auditOnStart,
      ...(parsed['strict'] === true ? { strict: true } : {}),
    };
  } catch {
    return { ...DEFAULT_WATCH_FLEET_PREFERENCES };
  }
}

export function saveWatchFleetPreferences(
  prefs: WatchFleetPreferences,
  storage: Pick<Storage, 'setItem'> | null = resolveStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      WATCH_FLEET_PREFS_STORAGE_KEY,
      JSON.stringify({
        mode: prefs.mode === 'ask' ? 'ask' : 'auto',
        auditOnStart: prefs.auditOnStart === true,
        ...(prefs.strict === true ? { strict: true } : {}),
      }),
    );
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export type AutofixPrFleetItemState =
  | 'running'
  | 'fixing'
  | 'queued'
  | 'watching'
  | 'blocked'
  | 'failed'
  | 'paused'
  | 'idle'
  | 'ended';

const VALID_FLEET_ITEM_STATES = new Set<string>([
  'running',
  'fixing',
  'queued',
  'watching',
  'blocked',
  'failed',
  'paused',
  'idle',
  'ended',
]);

export interface AutofixPrFleetItem {
  prKey: string;
  prNumber?: number;
  prUrl?: string;
  repo?: string;
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  state?: AutofixPrFleetItemState;
  queuePosition?: number;
  autonomous?: boolean;
  needsHuman?: boolean;
  needsHumanCount?: number;
  reason?: string;
}

export interface AutofixPrFleetSnapshot {
  strictSupported?: boolean;
  paused: boolean;
  running: number;
  maxConcurrent: number;
  queued: number;
  items: AutofixPrFleetItem[];
  updatedAt?: string;
  auditing?: AutofixFleetAuditEntry[];
  auditStates?: Record<string, AutofixFleetAuditEntry>;
  collisionGroups?: AutofixFleetCollisionGroupSummary[];
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseFleetItemState(
  value: unknown,
): AutofixPrFleetItemState | undefined {
  const normalized = asNonEmptyString(value)?.toLowerCase();
  if (!normalized) return undefined;
  if (VALID_FLEET_ITEM_STATES.has(normalized)) {
    return normalized as AutofixPrFleetItemState;
  }
  return undefined;
}

function parseFleetItem(
  raw: unknown,
  defaults: {
    state?: AutofixPrFleetItemState;
    queuePosition?: number;
  } = {},
): AutofixPrFleetItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const explicitPrKey = asNonEmptyString(rec['prKey']);
  const prUrl =
    asNonEmptyString(rec['prUrl']) ??
    asNonEmptyString(rec['url']) ??
    (explicitPrKey ? prKeyToPrUrl(explicitPrKey) : undefined);
  const parsedUrl = prUrl ? parseAutofixPrInput(prUrl) : null;
  const canonicalUrl = parsedUrl?.kind === 'url' ? parsedUrl.url : undefined;
  const repo = asNonEmptyString(rec['repo']);
  const host = asNonEmptyString(rec['host']) ?? 'github.com';
  const rawPrNumber = asNonNegativeInt(rec['prNumber'] ?? rec['pr']);
  const prNumber =
    rawPrNumber && rawPrNumber > 0
      ? rawPrNumber
      : parsedUrl?.kind === 'url'
        ? parsedUrl.number
        : undefined;
  const prKey =
    (canonicalUrl ? normalizePrUrlKey(canonicalUrl) : null) ??
    (repo && prNumber
      ? `${host.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`
      : null);
  if (!prKey) return null;

  const state =
    parseFleetItemState(rec['state'] ?? rec['status']) ?? defaults.state;
  const queuePosition =
    asNonNegativeInt(rec['queuePosition'] ?? rec['position']) ??
    defaults.queuePosition;
  const needsHumanCount = asNonNegativeInt(rec['needsHumanCount']);
  const needsHuman =
    rec['needsHuman'] === true ||
    (Array.isArray(rec['needsHuman']) && rec['needsHuman'].length > 0) ||
    (needsHumanCount !== undefined && needsHumanCount > 0);
  const autonomous =
    typeof rec['autonomous'] === 'boolean'
      ? rec['autonomous']
      : asNonEmptyString(rec['mode'])?.toLowerCase() === 'auto'
        ? true
        : asNonEmptyString(rec['mode'])?.toLowerCase() === 'ask'
          ? false
          : undefined;
  const sessionId = asNonEmptyString(rec['sessionId'] ?? rec['session']);
  const workspaceId = asNonEmptyString(rec['workspaceId']);
  const workspaceCwd = asNonEmptyString(rec['workspaceCwd']);
  const reason = asNonEmptyString(rec['reason'] ?? rec['error']);

  return {
    prKey,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(canonicalUrl ? { prUrl: canonicalUrl } : {}),
    ...(repo ? { repo } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspaceCwd ? { workspaceCwd } : {}),
    ...(state ? { state } : {}),
    ...(queuePosition !== undefined && queuePosition > 0
      ? { queuePosition }
      : {}),
    ...(autonomous !== undefined ? { autonomous } : {}),
    ...(needsHuman ? { needsHuman: true } : {}),
    ...(needsHumanCount !== undefined ? { needsHumanCount } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function parseAutofixPrFleetSnapshot(
  raw: unknown,
): AutofixPrFleetSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const hasSnapshotShape =
    'running' in rec ||
    'activeCount' in rec ||
    'maxConcurrent' in rec ||
    'maxConcurrentRounds' in rec ||
    'concurrencyLimit' in rec ||
    'limit' in rec ||
    'queued' in rec ||
    'queuedCount' in rec ||
    'items' in rec ||
    'watches' in rec;
  if (!hasSnapshotShape) return null;

  const rawItems = Array.isArray(rec['items'])
    ? rec['items']
    : Array.isArray(rec['watches'])
      ? rec['watches']
      : [];
  const items: AutofixPrFleetItem[] = [];
  for (const entry of rawItems) {
    const parsed = parseFleetItem(entry);
    if (parsed) items.push(parsed);
  }
  const rawRunningEntries = Array.isArray(rec['running']) ? rec['running'] : [];
  for (const entry of rawRunningEntries) {
    const parsed = parseFleetItem(entry, { state: 'running' });
    if (parsed) items.push(parsed);
  }
  const rawQueuedEntries = Array.isArray(rec['queued']) ? rec['queued'] : [];
  rawQueuedEntries.forEach((entry, index) => {
    const parsed = parseFleetItem(entry, {
      state: 'queued',
      queuePosition: index + 1,
    });
    if (parsed) items.push(parsed);
  });

  const runningFromItems = items.filter(
    (item) => item.state === 'running' || item.state === 'fixing',
  ).length;
  const queuedFromItems = items.filter(
    (item) => item.state === 'queued',
  ).length;

  const paused = rec['paused'] === true || rec['isPaused'] === true;
  const running = Array.isArray(rec['running'])
    ? rec['running'].length
    : (asNonNegativeInt(rec['running'] ?? rec['activeCount']) ??
      runningFromItems);
  const maxConcurrent =
    asNonNegativeInt(
      rec['maxConcurrentRounds'] ??
        rec['maxConcurrent'] ??
        rec['concurrencyLimit'] ??
        rec['limit'],
    ) ?? Math.max(running, 1);
  const queued = Array.isArray(rec['queued'])
    ? rec['queued'].length
    : (asNonNegativeInt(rec['queued'] ?? rec['queuedCount']) ??
      queuedFromItems);
  const updatedAt = asNonEmptyString(rec['updatedAt'] ?? rec['now']);
  const auditExtensions = parseAutofixFleetAuditExtensions(rec);

  return {
    paused,
    running,
    maxConcurrent,
    queued,
    items,
    ...(updatedAt ? { updatedAt } : {}),
    ...(typeof rec['strictSupported'] === 'boolean'
      ? { strictSupported: rec['strictSupported'] }
      : {}),
    ...auditExtensions,
  };
}

export function indexFleetItemsByPrKey(
  snapshot: AutofixPrFleetSnapshot | null | undefined,
): ReadonlyMap<string, AutofixPrFleetItem> {
  const map = new Map<string, AutofixPrFleetItem>();
  if (!snapshot) return map;
  for (const item of snapshot.items) {
    map.set(item.prKey, item);
  }
  return map;
}

export type WatchFleetDecisionBucket =
  | 'ready_to_merge'
  | 'needs_human'
  | 'fixing'
  | 'auditing'
  | 'queued'
  | 'watching'
  | 'unwatched';

export type WatchFleetFilter =
  | 'all'
  | 'ready_to_merge'
  | 'needs_human'
  | 'auditing'
  | 'active'
  | 'unwatched';

/**
 * PR activity metadata compatible with both `DaemonSessionPrActivity`
 * (lowercase literals) and uppercase GraphQL / fleet payloads.
 */
export interface WatchFleetPrActivityInput
  extends Omit<
    Partial<DaemonSessionPrActivity>,
    'reviewDecision' | 'checks' | 'mergeable' | 'mergeStateStatus'
  > {
  reviewDecision?: string | null;
  checks?: string;
  mergeable?: string;
  mergeStateStatus?: string;
}

export interface OpenPrFleetInput {
  prNumber: number;
  prUrl: string;
  prState?: string;
  repo?: string;
  title?: string;
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  /** Workspace whose watch list supplied a watch-backed row. */
  watchListCwd?: string;
  canStart?: boolean;
  headSha?: string;
  activity?: WatchFleetPrActivityInput;
  watchEntry?: IndexedAutofixPrWatch;
  fleetItem?: AutofixPrFleetItem;
  auditEntry?: AutofixFleetAuditEntry;
  collisionGroup?: AutofixFleetCollisionGroupSummary;
  pendingStart?: boolean;
  localQueued?: boolean;
}

export interface ClassifiedFleetPr {
  prKey: string;
  prNumber: number;
  prUrl: string;
  repo?: string;
  title?: string;
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  watchListCwd?: string;
  canStart: boolean;
  headSha?: string;
  bucket: WatchFleetDecisionBucket;
  isActivelyWatched: boolean;
  isQueued: boolean;
  isAutonomous: boolean;
  hasConflict: boolean;
  hasFailingVerification?: boolean;
  /** True when the target workspace's fresh `/pr-links` snapshot has not been confirmed. */
  prLinksUnconfirmed?: boolean;
  needsHumanCount: number;
  queuePosition?: number;
  fleetState?: AutofixPrFleetItemState;
  watchEntry?: IndexedAutofixPrWatch;
  fleetItem?: AutofixPrFleetItem;
  auditEntry?: AutofixFleetAuditEntry;
  collisionGroup?: AutofixFleetCollisionGroupSummary;
  activity?: WatchFleetPrActivityInput;
  pendingStart: boolean;
}

function normalizeLower(value: string | null | undefined): string {
  return value ? value.trim().toLowerCase() : '';
}

function isApprovedDecision(value: string | null | undefined): boolean {
  return normalizeLower(value) === 'approved';
}

function isChecksPassing(value: string | undefined): boolean {
  const normalized = normalizeLower(value);
  return normalized === 'passing' || normalized === 'success';
}

function isMergeableClean(value: string | undefined): boolean {
  return normalizeLower(value) === 'mergeable';
}

function isMergeStateReady(value: string | undefined): boolean {
  const normalized = normalizeLower(value);
  return (
    normalized === '' || normalized === 'clean' || normalized === 'has_hooks'
  );
}

function getCurrentHeadVerificationStatus(
  activity: WatchFleetPrActivityInput | undefined,
  effectiveHeadSha: string | undefined,
): string {
  const verification = activity?.verification;
  if (!verification) return '';
  if (!matchesHexShaPrefix(verification.headSha, effectiveHeadSha)) {
    return '';
  }
  return normalizeLower(verification.status);
}

function isVerificationFailingForHead(
  activity: WatchFleetPrActivityInput | undefined,
  effectiveHeadSha: string | undefined,
): boolean {
  return (
    getCurrentHeadVerificationStatus(activity, effectiveHeadSha) === 'failed'
  );
}

function isVerificationBlockingReadyToMerge(
  activity: WatchFleetPrActivityInput | undefined,
  effectiveHeadSha: string | undefined,
): boolean {
  const status = getCurrentHeadVerificationStatus(activity, effectiveHeadSha);
  return (
    status === 'failed' ||
    status === 'running' ||
    status === 'inconclusive' ||
    status === 'incomplete'
  );
}

function isMergeConflicting(
  mergeable: string | undefined,
  mergeStateStatus: string | undefined,
): boolean {
  return (
    normalizeLower(mergeable) === 'conflicting' ||
    normalizeLower(mergeStateStatus) === 'dirty'
  );
}

function hasZeroUnresolvedThreads(
  activity: WatchFleetPrActivityInput | undefined,
): boolean {
  if (!activity || activity.unresolvedReviewThreadsTruncated === true) {
    return false;
  }
  if (activity.unresolvedReviewThreads !== undefined) {
    return activity.unresolvedReviewThreads === 0;
  }
  // The wire omits a zero thread count
  // (`pr-watch-observation.ts` normalizes 0 to undefined and the persisted
  // validators reject a literal 0), so treat absence as zero only when a
  // comment/thread observation is fresh — the same conservative rule
  // `getPrAttention` applies before assuming zero unresolved threads.
  if (activity.commentsObservedAt === undefined) return false;
  const observed = activity.observedAt ? Date.parse(activity.observedAt) : NaN;
  const comments = Date.parse(activity.commentsObservedAt);
  return (
    Number.isFinite(observed) &&
    Number.isFinite(comments) &&
    comments >= observed
  );
}

export function isFleetPrVerificationBlocked(
  item: Pick<
    ClassifiedFleetPr,
    'headSha' | 'activity' | 'watchEntry' | 'hasFailingVerification'
  >,
): boolean {
  const effectiveHeadSha =
    item.activity?.headSha ?? item.headSha ?? item.watchEntry?.watch.headSha;
  return (
    item.hasFailingVerification === true ||
    isVerificationBlockingReadyToMerge(item.activity, effectiveHeadSha)
  );
}

export function classifyPrDecisionBucket(input: {
  activity?: WatchFleetPrActivityInput;
  watchEntry?: IndexedAutofixPrWatch;
  fleetItem?: AutofixPrFleetItem;
  auditEntry?: AutofixFleetAuditEntry;
  headSha?: string;
  pendingStart?: boolean;
  localQueued?: boolean;
}): WatchFleetDecisionBucket {
  const {
    activity,
    watchEntry,
    fleetItem,
    auditEntry,
    headSha,
    pendingStart,
    localQueued,
  } = input;
  const phase =
    watchEntry?.phase === 'fixing'
      ? 'fixing'
      : (watchEntry?.watch.health ?? watchEntry?.phase);
  const fleetState = fleetItem?.state;
  const effectiveHeadSha =
    activity?.headSha ?? headSha ?? watchEntry?.watch.headSha;
  const applicableAudit = getApplicableAuditEntry(auditEntry, effectiveHeadSha);

  const needsHumanCount = Math.max(
    watchEntry?.needsHumanCount ?? 0,
    fleetItem?.needsHumanCount ?? 0,
    fleetItem?.needsHuman ? 1 : 0,
  );
  const hasConflict = isMergeConflicting(
    activity?.mergeable,
    activity?.mergeStateStatus,
  );
  const hasFailingVerification = isVerificationFailingForHead(
    activity,
    effectiveHeadSha,
  );
  const verificationBlocksReadyToMerge = isVerificationBlockingReadyToMerge(
    activity,
    effectiveHeadSha,
  );
  const isFleetBlockedOrFailed =
    fleetState === 'blocked' || fleetState === 'failed';

  if (
    needsHumanCount > 0 ||
    hasConflict ||
    hasFailingVerification ||
    isFleetBlockedOrFailed ||
    phase === 'needs_human' ||
    phase === 'abandonedFix' ||
    applicableAudit?.phase === 'needs_human'
  ) {
    return 'needs_human';
  }

  if (
    phase === 'fixing' ||
    fleetState === 'fixing' ||
    fleetState === 'running'
  ) {
    return 'fixing';
  }

  if (applicableAudit && isAuditActivePhase(applicableAudit.phase)) {
    return 'auditing';
  }

  if (
    fleetState === 'queued' ||
    localQueued === true ||
    pendingStart === true
  ) {
    return 'queued';
  }

  const isDraft =
    activity?.isDraft === true ||
    normalizeLower(activity?.mergeStateStatus) === 'draft';
  const strict =
    watchEntry?.watch.strict === true ||
    watchEntry?.strictInOtherClone === true ||
    auditEntry?.strict === true;
  const headMismatch =
    strict &&
    [headSha, watchEntry?.watch.headSha].some(
      (sha) => sha && normalizeLower(sha) !== normalizeLower(effectiveHeadSha),
    );
  const auditBlocksReadyToMerge =
    (strict && watchEntry?.cloneHeadMismatch === true) ||
    headMismatch ||
    isAuditBlockingReadyToMerge(auditEntry, effectiveHeadSha, strict);

  if (
    !auditBlocksReadyToMerge &&
    !verificationBlocksReadyToMerge &&
    !isDraft &&
    isApprovedDecision(activity?.reviewDecision) &&
    isChecksPassing(activity?.checks) &&
    hasZeroUnresolvedThreads(activity) &&
    isMergeableClean(activity?.mergeable) &&
    isMergeStateReady(activity?.mergeStateStatus)
  ) {
    return 'ready_to_merge';
  }

  if (phase === 'paused' || phase === 'degraded' || phase === 'stalled')
    return 'needs_human';

  if (phase === 'completed') return 'unwatched';

  if (
    phase === 'initializing' ||
    phase === 'watching' ||
    fleetState === 'watching' ||
    fleetState === 'paused' ||
    applicableAudit?.phase === 'findings_dispatched'
  ) {
    return 'watching';
  }

  return 'unwatched';
}

const BUCKET_SORT_ORDER: Record<WatchFleetDecisionBucket, number> = {
  needs_human: 0,
  ready_to_merge: 1,
  fixing: 2,
  auditing: 3,
  queued: 4,
  watching: 5,
  unwatched: 6,
};

export function classifyOpenPrFleet(
  inputs: ReadonlyArray<OpenPrFleetInput>,
  defaultAutonomous = false,
): ClassifiedFleetPr[] {
  const byKey = new Map<string, ClassifiedFleetPr>();
  for (const input of inputs) {
    if (!isPrOpenForAutofix(input.prState)) continue;
    const parsed = parseAutofixPrInput(input.prUrl);
    if (!parsed || parsed.kind !== 'url') continue;
    const prKey = normalizePrUrlKey(parsed.url);
    if (!prKey) continue;

    const watchPhaseValue = input.watchEntry?.phase;
    const health = input.watchEntry?.watch.health;
    if (watchPhaseValue === 'merged' || watchPhaseValue === 'closed') continue;

    const fleetState = input.fleetItem?.state;
    const needsHumanCount = Math.max(
      input.watchEntry?.needsHumanCount ?? 0,
      input.fleetItem?.needsHumanCount ?? 0,
      input.fleetItem?.needsHuman ? 1 : 0,
    );
    const hasConflict = isMergeConflicting(
      input.activity?.mergeable,
      input.activity?.mergeStateStatus,
    );
    const effectiveHeadSha =
      input.activity?.headSha ??
      input.headSha ??
      input.watchEntry?.watch.headSha;
    const hasFailingVerification = isVerificationFailingForHead(
      input.activity,
      effectiveHeadSha,
    );
    const bucket = classifyPrDecisionBucket({
      activity: input.activity,
      watchEntry: input.watchEntry,
      fleetItem: input.fleetItem,
      auditEntry: input.auditEntry,
      headSha: input.headSha,
      pendingStart: input.pendingStart,
      localQueued: input.localQueued,
    });

    const healthInactive =
      health === 'stalled' ||
      health === 'degraded' ||
      health === 'paused' ||
      health === 'needs_human' ||
      health === 'completed';
    const isActivelyWatched =
      input.watchEntry?.phase === 'fixing' ||
      (health
        ? health === 'initializing' ||
          health === 'watching' ||
          health === 'fixing'
        : input.watchEntry !== undefined &&
          isWatchActivePhase(input.watchEntry.phase)) ||
      fleetState === 'running' ||
      fleetState === 'fixing' ||
      (!healthInactive &&
        (fleetState === 'watching' || fleetState === 'paused')) ||
      bucket === 'auditing';
    const isQueued = fleetState === 'queued' || input.localQueued === true;
    const isAutonomous =
      input.fleetItem?.autonomous ??
      (!health && (isActivelyWatched || isQueued) ? defaultAutonomous : false);

    const candidate: ClassifiedFleetPr = {
      prKey,
      prNumber:
        Number.isSafeInteger(input.prNumber) && input.prNumber > 0
          ? input.prNumber
          : parsed.number,
      prUrl: parsed.url,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.workspaceCwd ? { workspaceCwd: input.workspaceCwd } : {}),
      ...(input.watchListCwd ? { watchListCwd: input.watchListCwd } : {}),
      canStart: input.canStart !== false,
      ...(effectiveHeadSha ? { headSha: effectiveHeadSha } : {}),
      bucket,
      isActivelyWatched,
      isQueued,
      isAutonomous,
      hasConflict,
      hasFailingVerification,
      needsHumanCount,
      ...(input.fleetItem?.queuePosition !== undefined
        ? { queuePosition: input.fleetItem.queuePosition }
        : {}),
      ...(fleetState ? { fleetState } : {}),
      ...(input.watchEntry ? { watchEntry: input.watchEntry } : {}),
      ...(input.fleetItem ? { fleetItem: input.fleetItem } : {}),
      ...(input.auditEntry ? { auditEntry: input.auditEntry } : {}),
      ...(input.collisionGroup ? { collisionGroup: input.collisionGroup } : {}),
      ...(input.activity ? { activity: input.activity } : {}),
      pendingStart: input.pendingStart === true,
    };

    const existing = byKey.get(prKey);
    if (
      !existing ||
      BUCKET_SORT_ORDER[candidate.bucket] < BUCKET_SORT_ORDER[existing.bucket]
    ) {
      byKey.set(prKey, candidate);
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const order = BUCKET_SORT_ORDER[a.bucket] - BUCKET_SORT_ORDER[b.bucket];
    if (order !== 0) return order;
    return b.prNumber - a.prNumber;
  });
}

export interface WatchFleetBucketCounts {
  all: number;
  readyToMerge: number;
  needsHuman: number;
  auditing: number;
  active: number;
  fixing: number;
  queued: number;
  watching: number;
  unwatched: number;
}

export function summarizeWatchFleetBuckets(
  items: ReadonlyArray<ClassifiedFleetPr>,
): WatchFleetBucketCounts {
  let readyToMerge = 0;
  let needsHuman = 0;
  let auditing = 0;
  let fixing = 0;
  let queued = 0;
  let watching = 0;
  let unwatched = 0;

  for (const item of items) {
    switch (item.bucket) {
      case 'ready_to_merge':
        readyToMerge += 1;
        break;
      case 'needs_human':
        needsHuman += 1;
        break;
      case 'auditing':
        auditing += 1;
        break;
      case 'fixing':
        fixing += 1;
        break;
      case 'queued':
        queued += 1;
        break;
      case 'watching':
        watching += 1;
        break;
      case 'unwatched':
        unwatched += 1;
        break;
    }
  }

  return {
    all: items.length,
    readyToMerge,
    needsHuman,
    auditing,
    active: fixing + auditing + queued + watching,
    fixing,
    queued,
    watching,
    unwatched,
  };
}

export function matchesWatchFleetFilter(
  bucket: WatchFleetDecisionBucket,
  filter: WatchFleetFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'ready_to_merge':
      return bucket === 'ready_to_merge';
    case 'needs_human':
      return bucket === 'needs_human';
    case 'auditing':
      return bucket === 'auditing';
    case 'active':
      return (
        bucket === 'fixing' ||
        bucket === 'auditing' ||
        bucket === 'queued' ||
        bucket === 'watching'
      );
    case 'unwatched':
      return bucket === 'unwatched';
  }
}

/**
 * Select all open PRs eligible for one-click "Watch all open PRs":
 * excludes already-active watches, queued items, in-flight starts, and PRs in
 * workspaces where watching cannot be started.
 */
export function selectBatchWatchTargets(
  items: ReadonlyArray<ClassifiedFleetPr>,
): ClassifiedFleetPr[] {
  return items.filter(
    (item) =>
      item.canStart &&
      !item.watchEntry?.watch.health &&
      item.watchEntry?.phase !== 'idle' &&
      !item.isActivelyWatched &&
      !item.isQueued &&
      !item.pendingStart,
  );
}
