/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionSummary,
  DaemonStatusReportIssue,
} from '@qwen-code/sdk/daemon';
import { normalizePrUrlKey } from '../../utils/autofixPrWatches';
import { classifyEventInboxItem } from './event-inbox-attention-groups';
import {
  deriveSessionPrSummary,
  getSessionIdentity,
  isLiveVoiceCard,
  type OverviewPrSignalKind,
  type OverviewPrSummary,
  type SessionCard,
  type SessionIdentity,
} from '../overview/overview-model';
import type {
  EventInboxFilter,
  EventInboxItem,
  EventInboxKind,
  EventInboxSeverity,
  EventInboxTab,
  ResolvedInboxItem,
} from './event-inbox-types';

export const EVENT_INBOX_FILTERS: readonly EventInboxFilter[] = [
  'all',
  'blocking',
  'error',
  'completed',
  'pr',
  'ops',
];

export const MAX_RESOLVED_EVENTS = 200;
export const MAX_ACK_ENTRIES = 500;
export const DEFAULT_INBOX_SPLIT_RATIO = 0.4;
export const MIN_INBOX_SPLIT_RATIO = 0.3;
export const MAX_INBOX_SPLIT_RATIO = 0.6;
export const INBOX_WIDE_BREAKPOINT_PX = 960;

const SPLIT_RATIO_STORAGE_KEY = 'qwen-web-shell-event-inbox-split-ratio';
export const ACK_STORAGE_KEY = 'qwen-web-shell-event-inbox-acks-v1';
export const INBOX_ACKS_CHANGED_EVENT = 'qwen:event-inbox-acks-changed';

export interface StoredAckEntry {
  fingerprint: string;
  ackedAt: number;
  handledKeys?: readonly string[];
  correlationKey?: string;
}

export type EventInboxAckMap = Record<string, StoredAckEntry>;

let memoryAckMap: EventInboxAckMap = {};
let useMemoryAckMap = false;

interface PreviousCardSnapshot {
  status: SessionCard['status'];
  hasActivePrompt: boolean;
  hasRunningBackgroundTasks: boolean;
  prSignalKind?: OverviewPrSignalKind;
  prNumber?: number;
  updatedAt?: string;
}

export interface LiveCompletedRecord {
  occurredAt: number;
  durationMs?: number;
}

export interface EventInboxEngineState {
  cardsInitialized: boolean;
  issuesInitialized: boolean;
  previousCards: Record<string, PreviousCardSnapshot>;
  runningSinceByEntity: Record<string, number>;
  liveCompletedByEntity: Record<string, LiveCompletedRecord>;
  /** All currently active events (including acked ones before filtering). */
  rawActiveById: Record<string, EventInboxItem>;
  /** Active events visible after fingerprint-aware ack filtering, sorted. */
  activeItems: EventInboxItem[];
  /** Bounded history of auto-resolved and acknowledged events (newest first). */
  resolvedItems: ResolvedInboxItem[];
}

export const SEVERITY_RANK: Record<EventInboxSeverity, number> = {
  p0: 0,
  p1: 1,
  p2: 2,
};

const KIND_RANK: Record<EventInboxKind, number> = {
  permission_requested: 0,
  question_asked: 1,
  sub_session_failed: 2,
  turn_errored: 3,
  daemon_issue: 4,
  pr_attention: 5,
  sub_session_completed: 6,
  turn_completed: 7,
  pr_ready_to_merge: 8,
  pr_merged_cleanup: 9,
  background_running: 10,
  session_idle_resident: 11,
};

export function createInitialEventInboxEngineState(): EventInboxEngineState {
  return {
    cardsInitialized: false,
    issuesInitialized: false,
    previousCards: {},
    runningSinceByEntity: {},
    liveCompletedByEntity: {},
    rawActiveById: {},
    activeItems: [],
    resolvedItems: [],
  };
}

export function clampInboxSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_INBOX_SPLIT_RATIO;
  return Math.min(
    MAX_INBOX_SPLIT_RATIO,
    Math.max(MIN_INBOX_SPLIT_RATIO, ratio),
  );
}

export function readInboxSplitRatio(): number {
  if (typeof window === 'undefined') return DEFAULT_INBOX_SPLIT_RATIO;
  try {
    const raw = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return DEFAULT_INBOX_SPLIT_RATIO;
    return clampInboxSplitRatio(Number(raw));
  } catch {
    return DEFAULT_INBOX_SPLIT_RATIO;
  }
}

export function writeInboxSplitRatio(ratio: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      SPLIT_RATIO_STORAGE_KEY,
      String(clampInboxSplitRatio(ratio)),
    );
  } catch {
    // localStorage can be unavailable in private or embedded hosts.
  }
}

export function readInboxAckMap(): EventInboxAckMap {
  if (typeof window === 'undefined') return memoryAckMap;
  if (useMemoryAckMap) return memoryAckMap;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(ACK_STORAGE_KEY);
  } catch {
    return memoryAckMap;
  }
  if (!raw) {
    memoryAckMap = {};
    return memoryAckMap;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    memoryAckMap = {};
    return memoryAckMap;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    memoryAckMap = {};
    return memoryAckMap;
  }
  const result: EventInboxAckMap = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (
      key !== '__proto__' &&
      value &&
      typeof value === 'object' &&
      typeof (value as StoredAckEntry).fingerprint === 'string' &&
      typeof (value as StoredAckEntry).ackedAt === 'number' &&
      Number.isFinite((value as StoredAckEntry).ackedAt)
    ) {
      const handledKeys = (value as StoredAckEntry).handledKeys;
      const correlationKey = (value as StoredAckEntry).correlationKey;
      result[key] = {
        fingerprint: (value as StoredAckEntry).fingerprint,
        ackedAt: (value as StoredAckEntry).ackedAt,
        ...(Array.isArray(handledKeys)
          ? {
              handledKeys: handledKeys.filter(
                (item): item is string => typeof item === 'string',
              ),
            }
          : {}),
        ...(typeof correlationKey === 'string' && correlationKey.length > 0
          ? { correlationKey }
          : {}),
      };
    }
  }
  memoryAckMap = result;
  return result;
}

export function pruneInboxAckMap(ackMap: EventInboxAckMap): EventInboxAckMap {
  const entries = Object.entries(ackMap);
  if (entries.length <= MAX_ACK_ENTRIES) return ackMap;
  entries.sort((a, b) => b[1].ackedAt - a[1].ackedAt);
  return Object.fromEntries(entries.slice(0, MAX_ACK_ENTRIES));
}

export function writeInboxAckMap(ackMap: EventInboxAckMap): void {
  const pruned = pruneInboxAckMap(ackMap);
  memoryAckMap = pruned;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ACK_STORAGE_KEY, JSON.stringify(pruned));
    useMemoryAckMap = false;
  } catch {
    // localStorage can be unavailable in private or embedded hosts.
    useMemoryAckMap = true;
  }
  window.dispatchEvent(new Event(INBOX_ACKS_CHANGED_EVENT));
}

export function makeEventInboxId(
  entityKey: string,
  kind: EventInboxKind,
): string {
  return `${entityKey}\0${kind}`;
}

export function daemonIssueInboxKey(issue: DaemonStatusReportIssue): {
  entityKey: string;
  id: string;
  fingerprint: string;
} {
  const entityKey = `daemon-issue:${issue.code}:${issue.section ?? ''}`;
  return {
    entityKey,
    id: makeEventInboxId(entityKey, 'daemon_issue'),
    fingerprint: `issue:${issue.severity}:${issue.message}`,
  };
}

export function sessionErrorInboxKey(
  identity: string,
  parentSessionId: string | undefined,
  updatedAt: string | undefined,
): { kind: EventInboxKind; id: string; fingerprint: string } {
  const kind: EventInboxKind = parentSessionId
    ? 'sub_session_failed'
    : 'turn_errored';
  return {
    kind,
    id: makeEventInboxId(identity, kind),
    fingerprint: `err:${updatedAt ?? ''}`,
  };
}

export function buildPrAttentionCorrelationKey(
  workspaceCwd: string,
  summary: Pick<OverviewPrSummary, 'prUrl' | 'prNumber'>,
  fallbackEntityKey: string,
): string {
  const repository = normalizePrUrlKey(summary.prUrl ?? '');
  if (!repository) return JSON.stringify(['session', fallbackEntityKey]);
  const workspaceKey = workspaceCwd || fallbackEntityKey;
  return JSON.stringify([workspaceKey, 'pr', repository]);
}

export function prAttentionInboxKey(
  session: SessionIdentity,
  summary: Pick<
    OverviewPrSummary,
    | 'prUrl'
    | 'prNumber'
    | 'kind'
    | 'count'
    | 'headSha'
    | 'attentionKeys'
    | 'attentionComplete'
    | 'attentionReasons'
  >,
): { entityKey: string; id: string; fingerprint: string } {
  const entityKey = getSessionIdentity(session);
  const prKey = normalizePrUrlKey(summary.prUrl ?? '') ?? summary.prNumber;
  const headSuffix = summary.headSha ? `:${summary.headSha}` : '';
  const attentionSuffix =
    summary.attentionComplete && summary.attentionKeys?.length
      ? `:keys:${[...summary.attentionKeys].sort().join(',')}`
      : summary.attentionReasons?.length
        ? `:snapshot:${summary.attentionReasons
            .map(({ kind, state, key }) => `${kind}:${state}:${key}`)
            .sort()
            .join(',')}`
        : '';
  return {
    entityKey,
    id: makeEventInboxId(entityKey, 'pr_attention'),
    fingerprint: `pr:${prKey}:${summary.kind}:${summary.count ?? 0}${headSuffix}${attentionSuffix}`,
  };
}

export function prReadyToMergeInboxKey(
  session: SessionIdentity,
  summary: Pick<OverviewPrSummary, 'prUrl' | 'prNumber'>,
): { entityKey: string; id: string; fingerprint: string } {
  const entityKey = getSessionIdentity(session);
  const prKey = normalizePrUrlKey(summary.prUrl ?? '') ?? summary.prNumber;
  return {
    entityKey,
    id: makeEventInboxId(entityKey, 'pr_ready_to_merge'),
    fingerprint: `pr-ready:${prKey}`,
  };
}

export interface SessionPrEventInboxAckTarget {
  id: string;
  fingerprint: string;
  headSha?: string;
  correlationKey?: string;
  handledKeys?: readonly string[];
}

type PrSession = SessionIdentity & Pick<SessionCard, 'prs'>;

export function inboxPrSummaries(
  session: PrSession,
  primary?: OverviewPrSummary,
) {
  if (primary && (session.prs?.length ?? 0) <= 1) return [primary];
  const summaries: OverviewPrSummary[] = [];
  for (const pr of session.prs ?? []) {
    if (pr.state !== 'open') continue;
    const { hasPrNeedsAction, prSummary } = deriveSessionPrSummary(
      session.sessionId,
      [pr],
    );
    if (hasPrNeedsAction && prSummary) summaries.push(prSummary);
  }
  return summaries;
}

export function buildInboxPrAttention(
  session: PrSession,
  summary: OverviewPrSummary,
  ackMap: Readonly<EventInboxAckMap>,
  previous?: EventInboxEngineState,
) {
  const key = prAttentionInboxKey(session, summary);
  const url = normalizePrUrlKey(summary.prUrl ?? '');
  // Keep existing acknowledgements reachable when bindings change order or disappear.
  if (url) {
    const scoped = `${key.id}\0${url}`;
    const legacy = ackMap[key.id] ?? previous?.rawActiveById[key.id];
    if (
      ackMap[scoped] ||
      (!legacy?.fingerprint.startsWith(`pr:${url}:`) &&
        (previous?.rawActiveById[scoped] ||
          legacy ||
          (session.prs?.length ?? 0) > 1))
    )
      key.id = scoped;
  }
  return {
    ...key,
    kind: 'pr_attention' as const,
    prAttention: {
      correlationKey: buildPrAttentionCorrelationKey(
        session.workspaceCwd,
        summary,
        key.entityKey,
      ),
      currentKeys: summary.attentionKeys ?? [],
      reliable:
        summary.attentionComplete === true && !!summary.attentionKeys?.length,
    },
    prAttentionReasons: summary.attentionReasons,
  };
}

export function prAttentionHandled(
  item: Pick<EventInboxItem, 'prAttention'>,
  ackMap: Readonly<EventInboxAckMap>,
): boolean {
  if (!item.prAttention?.reliable) return false;
  const handled = new Set<string>();
  for (const entry of Object.values(ackMap)) {
    if (entry.correlationKey !== item.prAttention.correlationKey) continue;
    for (const key of entry.handledKeys ?? []) handled.add(key);
  }
  return (
    handled.size > 0 &&
    item.prAttention.currentKeys.every((key) => handled.has(key))
  );
}

export function resolveSessionPrEventInboxAckTarget(
  session: Pick<DaemonSessionSummary, 'sessionId' | 'workspaceCwd' | 'prs'>,
  options?: {
    prUrl?: string;
    includeMergeReady?: boolean;
    expectedHeadSha?: string;
  },
): SessionPrEventInboxAckTarget | null {
  const target = options?.prUrl && normalizePrUrlKey(options.prUrl);
  const { hasPrNeedsAction, prSummary } = deriveSessionPrSummary(
    session.sessionId,
    target
      ? session.prs?.filter((pr) => normalizePrUrlKey(pr.url) === target)
      : session.prs,
  );
  if (!prSummary) return null;
  if (options?.prUrl) {
    const targetKey = normalizePrUrlKey(options.prUrl);
    const summaryKey = normalizePrUrlKey(prSummary.prUrl ?? '');
    if (!targetKey || !summaryKey || targetKey !== summaryKey) return null;
  }
  if (
    options?.expectedHeadSha !== undefined &&
    prSummary.headSha !== options.expectedHeadSha
  ) {
    return null;
  }
  const identity: SessionIdentity = {
    sessionId: session.sessionId,
    workspaceCwd: session.workspaceCwd ?? '',
  };
  const attention = hasPrNeedsAction
    ? buildInboxPrAttention(
        { ...identity, prs: session.prs },
        prSummary,
        readInboxAckMap(),
      )
    : undefined;
  const key =
    attention ??
    (options?.includeMergeReady && prSummary.kind === 'mergeReady'
      ? prReadyToMergeInboxKey(identity, prSummary)
      : undefined);
  if (!key) return null;
  return {
    id: key.id,
    fingerprint: key.fingerprint,
    ...(prSummary.headSha ? { headSha: prSummary.headSha } : {}),
    ...(attention?.prAttention.reliable
      ? {
          correlationKey: attention.prAttention.correlationKey,
          handledKeys: attention.prAttention.currentKeys,
        }
      : {}),
  };
}

export function acknowledgeSessionPrEventInEventInbox(
  session: Pick<DaemonSessionSummary, 'sessionId' | 'workspaceCwd' | 'prs'>,
  options?: {
    prUrl?: string;
    includeMergeReady?: boolean;
    now?: number;
    expectedHeadSha?: string;
  },
): boolean {
  const target = resolveSessionPrEventInboxAckTarget(session, options);
  if (!target) return false;
  const current = readInboxAckMap();
  if (current[target.id]?.fingerprint === target.fingerprint) return false;
  writeInboxAckMap({
    ...current,
    [target.id]: {
      fingerprint: target.fingerprint,
      ackedAt: options?.now ?? Date.now(),
      ...(target.correlationKey
        ? { correlationKey: target.correlationKey }
        : {}),
      ...(target.handledKeys ? { handledKeys: target.handledKeys } : {}),
    },
  });
  return true;
}

function parseTimestamp(iso: string | undefined, fallback: number): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isRunningLike(
  snapshot: Pick<PreviousCardSnapshot, 'status' | 'hasActivePrompt'>,
): boolean {
  return (
    snapshot.status === 'running' ||
    snapshot.status === 'needsApproval' ||
    snapshot.status === 'askUserQuestion' ||
    snapshot.hasActivePrompt
  );
}

export function compareEventInboxItems(
  left: EventInboxItem,
  right: EventInboxItem,
): number {
  const sevDiff = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
  if (sevDiff !== 0) return sevDiff;
  const kindDiff = KIND_RANK[left.kind] - KIND_RANK[right.kind];
  if (kindDiff !== 0) return kindDiff;
  if (left.isLiveEdge !== right.isLiveEdge) {
    return left.isLiveEdge ? -1 : 1;
  }
  if (left.occurredAt !== right.occurredAt) {
    return right.occurredAt - left.occurredAt;
  }
  if (
    left.kind === 'pr_attention' &&
    right.kind === 'pr_attention' &&
    left.entityKey === right.entityKey
  ) {
    return 0; // Preserve binding order for tied signals, independent of repository names.
  }
  return left.id.localeCompare(right.id);
}

export function isEventAcked(
  item: Pick<EventInboxItem, 'id' | 'ackable' | 'fingerprint' | 'prAttention'>,
  ackMap: Readonly<EventInboxAckMap>,
): boolean {
  if (!item.ackable) return false;
  const entry = ackMap[item.id];
  return (
    entry !== undefined &&
    (entry.fingerprint === item.fingerprint ||
      (!!item.prAttention?.reliable &&
        entry.correlationKey === item.prAttention.correlationKey &&
        item.prAttention.currentKeys.every((key) =>
          entry.handledKeys?.includes(key),
        )))
  );
}

export interface ReconcileEventInboxInput {
  cards: readonly SessionCard[];
  daemonIssues?: readonly DaemonStatusReportIssue[];
  ackMap: Readonly<EventInboxAckMap>;
  now: number;
  /** False while the initial session catalog fetch is still in flight. */
  cardsLoaded?: boolean;
  /** False while the initial daemon status summary has not arrived yet. */
  issuesLoaded?: boolean;
}

export function reconcileEventInbox(
  prev: EventInboxEngineState,
  {
    cards,
    daemonIssues = [],
    ackMap,
    now,
    cardsLoaded = true,
    issuesLoaded = true,
  }: ReconcileEventInboxInput,
): EventInboxEngineState {
  const nextPreviousCards: Record<string, PreviousCardSnapshot> = {};
  const nextRunningSince: Record<string, number> = {};
  const nextLiveCompleted: Record<string, LiveCompletedRecord> = {};
  const nextRawActiveById: Record<string, EventInboxItem> = {};

  const labelByWorkspaceSession = new Map<string, string>();
  for (const card of cards) {
    const scope =
      card.sourceType === 'standalone'
        ? 'standalone'
        : `ws:${card.workspaceCwd}`;
    labelByWorkspaceSession.set(`${scope}\0${card.sessionId}`, card.label);
  }

  const upsertEvent = (candidate: EventInboxItem) => {
    const existing = prev.rawActiveById[candidate.id];
    if (existing) {
      const fingerprintChanged = existing.fingerprint !== candidate.fingerprint;
      nextRawActiveById[candidate.id] = {
        ...candidate,
        occurredAt: fingerprintChanged
          ? candidate.occurredAt
          : Math.max(existing.occurredAt, candidate.occurredAt),
        isLiveEdge: existing.isLiveEdge || candidate.isLiveEdge,
        occurrences: fingerprintChanged
          ? existing.occurrences + 1
          : existing.occurrences,
        previousPrSignal:
          candidate.previousPrSignal ?? existing.previousPrSignal,
      };
    } else {
      nextRawActiveById[candidate.id] = candidate;
    }
  };

  for (const card of cards) {
    const entityKey = getSessionIdentity(card);
    const prevSnap = prev.previousCards[entityKey];
    const cardTimestamp = parseTimestamp(card.updatedAt, now);
    const isChild = Boolean(card.parentSessionId);
    const parentScope =
      card.sourceType === 'standalone'
        ? 'standalone'
        : `ws:${card.workspaceCwd}`;
    const parentLabel = card.parentSessionId
      ? labelByWorkspaceSession.get(`${parentScope}\0${card.parentSessionId}`)
      : undefined;

    nextPreviousCards[entityKey] = {
      status: card.status,
      hasActivePrompt: card.hasActivePrompt === true,
      hasRunningBackgroundTasks: card.hasRunningBackgroundTasks,
      prSignalKind: card.prSummary?.kind,
      prNumber: card.prSummary?.prNumber,
      updatedAt: card.updatedAt,
    };

    const currentlyRunningLike = isRunningLike(nextPreviousCards[entityKey]);
    if (currentlyRunningLike) {
      nextRunningSince[entityKey] = prev.runningSinceByEntity[entityKey] ?? now;
    }

    // Live edge: running -> idle without error surfaces as turn_completed / sub_session_completed.
    let completedRecord: LiveCompletedRecord | undefined =
      prev.liveCompletedByEntity[entityKey];
    if (currentlyRunningLike || card.status === 'error') {
      completedRecord = undefined;
    } else if (
      prev.cardsInitialized &&
      prevSnap &&
      isRunningLike(prevSnap) &&
      card.status === 'idle'
    ) {
      const startedAt = prev.runningSinceByEntity[entityKey];
      completedRecord = {
        occurredAt: now,
        durationMs:
          startedAt !== undefined ? Math.max(0, now - startedAt) : undefined,
      };
    }
    if (completedRecord) {
      nextLiveCompleted[entityKey] = completedRecord;
    }

    // 1. P0: Waiting for permission approval.
    if (card.status === 'needsApproval') {
      const edgeTriggered =
        prev.cardsInitialized &&
        prevSnap !== undefined &&
        prevSnap.status !== 'needsApproval';
      upsertEvent({
        id: makeEventInboxId(entityKey, 'permission_requested'),
        entityKey,
        kind: 'permission_requested',
        severity: 'p0',
        inInbox: true,
        ackable: false,
        fingerprint: `perm:${card.updatedAt ?? ''}`,
        occurredAt: edgeTriggered ? now : cardTimestamp,
        isLiveEdge: edgeTriggered,
        occurrences: 1,
        card,
        parentLabel,
      });
    }

    // 2. P0: Waiting for user question answer.
    if (card.status === 'askUserQuestion') {
      const edgeTriggered =
        prev.cardsInitialized &&
        prevSnap !== undefined &&
        prevSnap.status !== 'askUserQuestion';
      upsertEvent({
        id: makeEventInboxId(entityKey, 'question_asked'),
        entityKey,
        kind: 'question_asked',
        severity: 'p0',
        inInbox: true,
        ackable: false,
        fingerprint: `question:${card.updatedAt ?? ''}`,
        occurredAt: edgeTriggered ? now : cardTimestamp,
        isLiveEdge: edgeTriggered,
        occurrences: 1,
        card,
        parentLabel,
      });
    }

    // 3. P0: Turn error (distinguish sub-session failure from primary session failure).
    if (card.status === 'error') {
      const { kind, id, fingerprint } = sessionErrorInboxKey(
        entityKey,
        card.parentSessionId,
        card.updatedAt,
      );
      const edgeTriggered =
        prev.cardsInitialized &&
        prevSnap !== undefined &&
        prevSnap.status !== 'error';
      upsertEvent({
        id,
        entityKey,
        kind,
        severity: 'p0',
        inInbox: true,
        ackable: true,
        fingerprint,
        occurredAt: edgeTriggered ? now : cardTimestamp,
        isLiveEdge: edgeTriggered,
        occurrences: 1,
        card,
        parentLabel,
      });
    }

    // 4. P1: Live completion edge (running -> idle without error).
    if (completedRecord) {
      const kind: EventInboxKind = isChild
        ? 'sub_session_completed'
        : 'turn_completed';
      upsertEvent({
        id: makeEventInboxId(entityKey, kind),
        entityKey,
        kind,
        severity: 'p1',
        inInbox: true,
        ackable: true,
        fingerprint: `completed:${completedRecord.occurredAt}`,
        occurredAt: completedRecord.occurredAt,
        isLiveEdge: true,
        occurrences: 1,
        durationMs: completedRecord.durationMs,
        card,
        parentLabel,
      });
    }

    // 5. P1 / P2: Bound PR signals (needs action, merged cleanup, merge ready).
    const prKey =
      card.prSummary &&
      (normalizePrUrlKey(card.prSummary.prUrl ?? '') ??
        card.prSummary.prNumber);
    const prSignalChanged =
      prev.cardsInitialized &&
      prevSnap !== undefined &&
      prevSnap.prSignalKind !== card.prSummary?.kind;
    if (card.hasPrNeedsAction && card.prSummary) {
      for (const summary of inboxPrSummaries(card, card.prSummary)) {
        const prAttention = buildInboxPrAttention(card, summary, ackMap, prev);
        const bucket = classifyEventInboxItem(prAttention);
        const inInbox =
          bucket === 'needs_action' || bucket === 'needs_confirmation';
        upsertEvent({
          ...prAttention,
          severity: bucket === 'needs_action' ? 'p1' : 'p2',
          inInbox,
          ackable: inInbox,
          occurredAt: prSignalChanged ? now : cardTimestamp,
          isLiveEdge: prSignalChanged,
          occurrences: 1,
          previousPrSignal: prSignalChanged
            ? prevSnap?.prSignalKind
            : undefined,
          card:
            summary === card.prSummary ? card : { ...card, prSummary: summary },
          parentLabel,
        });
      }
    } else if (card.hasPrMergedPendingCleanup && card.prSummary) {
      upsertEvent({
        id: makeEventInboxId(entityKey, 'pr_merged_cleanup'),
        entityKey,
        kind: 'pr_merged_cleanup',
        severity: 'p2',
        inInbox: true,
        ackable: true,
        fingerprint: `pr-merged:${prKey}`,
        occurredAt: prSignalChanged ? now : cardTimestamp,
        isLiveEdge: prSignalChanged,
        occurrences: 1,
        previousPrSignal: prSignalChanged ? prevSnap?.prSignalKind : undefined,
        card,
        parentLabel,
      });
    } else if (card.prSummary?.kind === 'mergeReady') {
      const prReady = prReadyToMergeInboxKey(card, card.prSummary);
      upsertEvent({
        id: prReady.id,
        entityKey,
        kind: 'pr_ready_to_merge',
        severity: 'p1',
        inInbox: true,
        ackable: true,
        fingerprint: prReady.fingerprint,
        occurredAt: prSignalChanged ? now : cardTimestamp,
        isLiveEdge: prSignalChanged,
        occurrences: 1,
        previousPrSignal: prSignalChanged ? prevSnap?.prSignalKind : undefined,
        card,
        parentLabel,
      });
    }

    // 6. P2 (All Activity tab): Background tasks or actively running turns.
    if (card.hasRunningBackgroundTasks || card.status === 'running') {
      upsertEvent({
        id: makeEventInboxId(entityKey, 'background_running'),
        entityKey,
        kind: 'background_running',
        severity: 'p2',
        inInbox: false,
        ackable: true,
        fingerprint: `bg:${card.status}:${card.hasRunningBackgroundTasks ? 1 : 0}:${card.pendingPromptCount}`,
        occurredAt: cardTimestamp,
        isLiveEdge: false,
        occurrences: 1,
        card,
        parentLabel,
      });
    }

    // 7. P2 (All Activity tab): Idle session still resident in daemon memory.
    if (
      card.isLive &&
      !card.isCurrent &&
      !isLiveVoiceCard(card) &&
      card.status === 'idle' &&
      !card.hasActivePrompt &&
      !card.hasRunningBackgroundTasks
    ) {
      upsertEvent({
        id: makeEventInboxId(entityKey, 'session_idle_resident'),
        entityKey,
        kind: 'session_idle_resident',
        severity: 'p2',
        inInbox: false,
        ackable: true,
        fingerprint: `idle-live:${card.updatedAt ?? ''}`,
        occurredAt: cardTimestamp,
        isLiveEdge: false,
        occurrences: 1,
        card,
        parentLabel,
      });
    }
  }

  // 8. Daemon-level operational issues (e.g. channel_restore_failed).
  for (const issue of daemonIssues) {
    const { entityKey, id, fingerprint } = daemonIssueInboxKey(issue);
    const edgeTriggered = prev.issuesInitialized && !prev.rawActiveById[id];
    upsertEvent({
      id,
      entityKey,
      kind: 'daemon_issue',
      severity: issue.severity === 'error' ? 'p0' : 'p1',
      inInbox: true,
      ackable: true,
      fingerprint,
      occurredAt: edgeTriggered
        ? now
        : (prev.rawActiveById[id]?.occurredAt ?? now),
      isLiveEdge: edgeTriggered,
      occurrences: 1,
      daemonIssue: issue,
    });
  }

  // Auto-resolve actionable inbox events whose condition no longer holds.
  // Ambient activity entries (`inInbox: false`, such as `background_running`)
  // are omitted so every completed turn does not flood Resolved with noise.
  const newlyResolved: ResolvedInboxItem[] = [];
  for (const [id, oldItem] of Object.entries(prev.rawActiveById)) {
    const domainInitialized =
      oldItem.kind === 'daemon_issue'
        ? prev.issuesInitialized
        : prev.cardsInitialized;
    if (
      domainInitialized &&
      oldItem.inInbox &&
      !nextRawActiveById[id] &&
      !isEventAcked(oldItem, ackMap)
    ) {
      newlyResolved.push({
        item: oldItem,
        resolvedAt: now,
        reason: 'auto_resolved',
      });
    }
  }

  // Rehydrate live ignores after reload, using current cards rather than stale snapshots.
  const byId = new Map<string, ResolvedInboxItem>();
  for (const item of Object.values(nextRawActiveById)) {
    if (isEventAcked(item, ackMap)) {
      byId.set(item.id, {
        item,
        reason: 'acked',
        resolvedAt: ackMap[item.id].ackedAt,
      });
    }
  }
  // A shared acknowledgement can outlive the session that wrote it.
  const covered = new Set(
    [...byId.values()].map(({ item }) => item.prAttention?.correlationKey),
  );
  for (const item of Object.values(nextRawActiveById)) {
    const key = item.prAttention?.correlationKey;
    if (!key || covered.has(key) || !prAttentionHandled(item, ackMap)) continue;
    const owner = Object.entries(ackMap).find(
      ([, entry]) => entry.correlationKey === key,
    );
    if (!owner) continue;
    covered.add(key);
    byId.set(item.id, { item, reason: 'acked', resolvedAt: owner[1].ackedAt });
  }
  for (const entry of [...newlyResolved, ...prev.resolvedItems]) {
    if (
      entry.item.prAttention &&
      covered.has(entry.item.prAttention.correlationKey)
    )
      continue;
    if (
      !byId.has(entry.item.id) &&
      !nextRawActiveById[entry.item.id] &&
      (entry.reason === 'auto_resolved' || isEventAcked(entry.item, ackMap))
    ) {
      byId.set(entry.item.id, entry);
    }
  }
  const resolvedItems = [...byId.values()]
    .sort((a, b) => b.resolvedAt - a.resolvedAt)
    .slice(0, MAX_RESOLVED_EVENTS);

  const activeItems = Object.values(nextRawActiveById)
    .filter(
      (item) =>
        !isEventAcked(item, ackMap) && !prAttentionHandled(item, ackMap),
    )
    .sort(compareEventInboxItems);

  return {
    cardsInitialized: prev.cardsInitialized || cardsLoaded || cards.length > 0,
    issuesInitialized:
      prev.issuesInitialized || issuesLoaded || daemonIssues.length > 0,
    previousCards: nextPreviousCards,
    runningSinceByEntity: nextRunningSince,
    liveCompletedByEntity: nextLiveCompleted,
    rawActiveById: nextRawActiveById,
    activeItems,
    resolvedItems,
  };
}

export function applyAckToEngineState(
  state: EventInboxEngineState,
  itemsToAck: readonly EventInboxItem[],
  now: number,
): {
  nextState: EventInboxEngineState;
  ackPatch: EventInboxAckMap;
} {
  const ackableItems = itemsToAck.filter((item) => item.ackable);
  if (ackableItems.length === 0) {
    return { nextState: state, ackPatch: {} };
  }
  const ackPatch: EventInboxAckMap = {};
  const ackedIds = new Set<string>();
  const resolvedAdditions: ResolvedInboxItem[] = [];
  for (const item of ackableItems) {
    ackPatch[item.id] = { fingerprint: item.fingerprint, ackedAt: now };
    ackedIds.add(item.id);
    resolvedAdditions.push({
      item,
      resolvedAt: now,
      reason: 'acked',
    });
  }
  return {
    nextState: {
      ...state,
      activeItems: state.activeItems.filter((item) => !ackedIds.has(item.id)),
      resolvedItems: [
        ...resolvedAdditions,
        ...state.resolvedItems.filter(({ item }) => !ackedIds.has(item.id)),
      ].slice(0, MAX_RESOLVED_EVENTS),
    },
    ackPatch,
  };
}

export function matchesEventInboxFilter(
  item: EventInboxItem,
  filter: EventInboxFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'blocking':
      return (
        item.kind === 'permission_requested' ||
        item.kind === 'question_asked' ||
        item.severity === 'p0'
      );
    case 'error':
      return (
        item.kind === 'turn_errored' ||
        item.kind === 'sub_session_failed' ||
        item.kind === 'daemon_issue'
      );
    case 'completed':
      return (
        item.kind === 'turn_completed' || item.kind === 'sub_session_completed'
      );
    case 'pr':
      return (
        item.kind === 'pr_attention' ||
        item.kind === 'pr_merged_cleanup' ||
        item.kind === 'pr_ready_to_merge'
      );
    case 'ops':
      return (
        item.kind === 'daemon_issue' ||
        item.kind === 'background_running' ||
        item.kind === 'session_idle_resident'
      );
    default:
      return true;
  }
}

export function matchesWorkspaceScope(
  item: EventInboxItem,
  workspaceFilter: string,
): boolean {
  if (workspaceFilter === '__all__') return true;
  if (item.daemonIssue) return true;
  if (workspaceFilter === '__standalone__') {
    return item.card?.sourceType === 'standalone';
  }
  return (
    item.card?.sourceType !== 'standalone' &&
    item.card?.workspaceCwd === workspaceFilter
  );
}

export function matchesSearchQuery(
  item: EventInboxItem,
  query: string,
  workspaceNameForCwd?: (cwd: string) => string,
): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const haystacks: string[] = [item.kind];
  if (item.card) {
    haystacks.push(
      item.card.label,
      item.card.sessionId,
      item.card.workspaceCwd,
    );
    if (item.card.gitBranch) haystacks.push(item.card.gitBranch);
    if (item.parentLabel) haystacks.push(item.parentLabel);
    if (workspaceNameForCwd && item.card.workspaceCwd) {
      haystacks.push(workspaceNameForCwd(item.card.workspaceCwd));
    }
    if (item.card.prSummary) {
      haystacks.push(
        `#${item.card.prSummary.prNumber}`,
        item.card.prSummary.kind,
      );
    }
    for (const pr of item.card.prs ?? []) {
      if (
        item.kind === 'pr_attention' &&
        item.card.prSummary?.prUrl &&
        pr.url !== item.card.prSummary.prUrl
      )
        continue;
      haystacks.push(`#${pr.number}`, pr.url, pr.headRefName ?? '');
    }
  }
  if (item.daemonIssue) {
    haystacks.push(
      item.daemonIssue.code,
      item.daemonIssue.message,
      item.daemonIssue.section ?? '',
    );
  }
  return haystacks.some((value) => value.toLowerCase().includes(trimmed));
}

export function selectTabItems(
  state: EventInboxEngineState,
  tab: EventInboxTab,
): EventInboxItem[] {
  if (tab === 'inbox') {
    return state.activeItems.filter((item) => item.inInbox);
  }
  if (tab === 'all') {
    return state.activeItems;
  }
  return state.resolvedItems.map((entry) => entry.item);
}

export function countEventInboxTabs(
  state: EventInboxEngineState,
): Record<EventInboxTab, number> {
  let inbox = 0;
  for (const item of state.activeItems) {
    if (item.inInbox) inbox += 1;
  }
  return {
    inbox,
    all: state.activeItems.length,
    resolved: state.resolvedItems.length,
  };
}

export function countEventInboxFilters(
  items: readonly EventInboxItem[],
): Record<EventInboxFilter, number> {
  const counts: Record<EventInboxFilter, number> = {
    all: items.length,
    blocking: 0,
    error: 0,
    completed: 0,
    pr: 0,
    ops: 0,
  };
  for (const item of items) {
    for (const filter of EVENT_INBOX_FILTERS) {
      if (filter !== 'all' && matchesEventInboxFilter(item, filter)) {
        counts[filter] += 1;
      }
    }
  }
  return counts;
}

export interface InboxQueueNavigation {
  index: number;
  total: number;
  previousId?: string;
  nextId?: string;
}

export function resolveInboxNavigation(
  items: readonly Pick<EventInboxItem, 'id'>[],
  selectedId: string | undefined,
): InboxQueueNavigation {
  const total = items.length;
  if (!selectedId || total === 0) {
    return {
      index: -1,
      total,
      nextId: items[0]?.id,
    };
  }
  const index = items.findIndex((item) => item.id === selectedId);
  if (index === -1) {
    return {
      index: -1,
      total,
      nextId: items[0]?.id,
    };
  }
  return {
    index,
    total,
    previousId: index > 0 ? items[index - 1]?.id : undefined,
    nextId: index + 1 < total ? items[index + 1]?.id : undefined,
  };
}

/**
 * Picks the next visible event whose `entityKey` differs from `excludedEntityKey`,
 * so archiving a session with multiple inbox events never re-mounts the session
 * being archived.
 */
export function resolveNextEventExcludingEntity(
  items: readonly Pick<EventInboxItem, 'id' | 'entityKey'>[],
  selectedId: string | undefined,
  excludedEntityKey: string,
): string | undefined {
  const remaining = items.filter(
    (item) => item.entityKey !== excludedEntityKey,
  );
  if (remaining.length === 0) return undefined;
  const currentIndex = selectedId
    ? items.findIndex((item) => item.id === selectedId)
    : -1;
  if (currentIndex === -1) return remaining[0]?.id;
  for (let i = currentIndex + 1; i < items.length; i += 1) {
    if (items[i]!.entityKey !== excludedEntityKey) {
      return items[i]!.id;
    }
  }
  return remaining[remaining.length - 1]?.id;
}
