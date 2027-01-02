/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { INBOX_AGENT_EVENT_KINDS } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { INBOX_AGENT_PR_SIGNALS } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { GITHUB_PR_EVENT_KINDS } from './events.js';
import type { TriageEvent } from './triage.js';

export type InboxPrSignal = (typeof INBOX_AGENT_PR_SIGNALS)[number];

export interface InboxPrEvidence {
  eventId: string;
  version: string;
  number?: number;
  url?: string;
  role?: 'create' | 'review' | 'verify' | 'other';
  status: 'pending' | 'human' | 'clear';
  signal?: InboxPrSignal;
  watching?: boolean;
  failingChecks?: readonly string[];
}

export interface InboxSessionEvidence {
  workspaceId: string;
  sessionId: string;
  state: 'busy' | 'waiting' | 'human' | 'idle';
  hasWorktree?: boolean;
  worktreeRemoved?: boolean;
  hasOpenPr?: boolean;
  watching?: boolean;
  title?: string;
  tailExcerpt?: string;
  prs?: readonly InboxPrEvidence[];
}

export interface InboxPlanStats {
  totalEvents: number;
  clusteredCount: number;
  autoCleanCandidates: number;
  suppressedActiveCount: number;
}

export interface InboxPrCluster {
  clusterId: string;
  canonicalUrl: string;
  representativeEventId: string;
  ownerEventIds: string[];
  observerEventIds: string[];
  memberEventIds: string[];
  duplicateEventIds: string[];
}

export interface InboxClusterResult {
  dedupedEvents: TriageEvent[];
  autoCleanEvents: TriageEvent[];
  suppressedEvents: TriageEvent[];
  modelCandidates: TriageEvent[];
  clusteredDuplicates: TriageEvent[];
  clusters: InboxPrCluster[];
  clusterByEventId: ReadonlyMap<string, InboxPrCluster>;
  suppressionReasonByEventId: ReadonlyMap<string, string>;
  stats: InboxPlanStats;
}

const INTERACTION_BLOCKERS = new Set([
  'permission_requested',
  'question_asked',
]);

const ALWAYS_HUMAN_KINDS = new Set([
  'permission_requested',
  'question_asked',
  'pr_ready_to_merge',
  'daemon_issue',
]);

const KNOWN_EVENT_KINDS = new Set<string>([
  ...INBOX_AGENT_EVENT_KINDS,
  'background_running',
  'session_idle_resident',
]);
const OPERATOR_TASK_KINDS = new Set<string>(GITHUB_PR_EVENT_KINDS);

const PR_PATH_SUFFIXES = ['/files', '/commits', '.diff', '.patch'] as const;

const SIGNAL_PRIORITY: Record<InboxPrSignal, number> = {
  mergeReady: 6,
  conflict: 5,
  failingCi: 4,
  changesRequested: 3,
  unresolvedThreads: 2,
  behind: 1,
  merged: 0,
};

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

function normalizePrPath(rawPath: string): string {
  let path = stripTrailingSlashes(rawPath.toLowerCase());
  for (const suffix of PR_PATH_SUFFIXES) {
    if (path.endsWith(suffix)) {
      path = stripTrailingSlashes(path.slice(0, -suffix.length));
      break;
    }
  }
  return path;
}

export function canonicalPrUrlKey(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const path = normalizePrPath(parsed.pathname);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}`;
  } catch {
    const hashIndex = trimmed.indexOf('#');
    const withoutHash =
      hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
    const queryIndex = withoutHash.indexOf('?');
    const withoutQuery =
      queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
    return normalizePrPath(withoutQuery);
  }
}

export function dedupeInboxEvents(
  events: readonly TriageEvent[],
): TriageEvent[] {
  const latest = new Map<string, TriageEvent>();
  for (const event of events) {
    const previous = latest.get(event.id);
    if (
      !previous ||
      previous.occurredAt < event.occurredAt ||
      (previous.occurredAt === event.occurredAt &&
        INTERACTION_BLOCKERS.has(event.kind))
    ) {
      latest.set(event.id, event);
    }
  }
  return [...latest.values()];
}

export function matchEventPrEvidence(
  event: Pick<TriageEvent, 'id' | 'version'>,
  evidence?: InboxSessionEvidence,
): InboxPrEvidence | undefined {
  const matches = evidence?.prs?.filter(
    (item) => item.eventId === event.id && item.version === event.version,
  );
  return matches?.length === 1 ? matches[0] : undefined;
}

function validEvidenceFor(
  event: TriageEvent,
  evidence?: InboxSessionEvidence,
): InboxSessionEvidence | undefined {
  if (!evidence || !event.workspaceId || !event.sessionId) return undefined;
  if (
    evidence.workspaceId !== event.workspaceId ||
    evidence.sessionId !== event.sessionId
  ) {
    return undefined;
  }
  return evidence;
}

export function isHardBlockerEvent(
  event: TriageEvent,
  evidence?: InboxSessionEvidence,
  pr?: InboxPrEvidence,
): boolean {
  if (ALWAYS_HUMAN_KINDS.has(event.kind)) return true;
  if (!KNOWN_EVENT_KINDS.has(event.kind)) return true;
  if (!evidence) return true;
  if (evidence.state === 'human') return true;
  if (event.kind.startsWith('pr_') && !pr) return true;
  if (event.kind === 'pr_merged_cleanup' && pr?.status === 'human') return true;
  return false;
}

export function sessionHasOpenPr(evidence?: InboxSessionEvidence): boolean {
  if (!evidence) return false;
  if (evidence.hasOpenPr === true) return true;
  return Boolean(
    evidence.prs?.some(
      (item) =>
        item.role !== 'review' &&
        item.role !== 'verify' &&
        item.signal !== 'merged' &&
        item.status !== 'clear',
    ),
  );
}

export function effectiveWatching(
  event: TriageEvent,
  evidence?: InboxSessionEvidence,
  pr?: InboxPrEvidence,
): boolean | undefined {
  if (event.kind === 'pr_attention' && pr?.watching !== undefined) {
    return pr.watching;
  }
  return evidence?.watching;
}

function isAutoCleanCandidate(
  event: TriageEvent,
  evidence?: InboxSessionEvidence,
  pr?: InboxPrEvidence,
): boolean {
  if (event.kind !== 'pr_merged_cleanup') return false;
  if (!event.workspaceId || !event.sessionId) return false;
  if (!evidence || !pr) return false;
  if (evidence.state !== 'idle' || evidence.watching !== false) return false;
  if (sessionHasOpenPr(evidence)) return false;
  if (evidence.hasWorktree && evidence.worktreeRemoved !== true) return false;
  if (pr.status === 'human') return false;
  return (
    pr.signal === 'merged' || (pr.signal === undefined && pr.status === 'clear')
  );
}

function suppressionReason(
  event: TriageEvent,
  evidence?: InboxSessionEvidence,
  pr?: InboxPrEvidence,
): string | undefined {
  if (isHardBlockerEvent(event, evidence, pr)) return undefined;
  if (!evidence) return undefined;
  if (event.kind === 'pr_merged_cleanup' && sessionHasOpenPr(evidence)) {
    return 'Session has open pull request';
  }
  if (
    event.kind === 'pr_attention' &&
    pr &&
    (pr.role === 'review' || pr.role === 'verify')
  ) {
    return `Observer role PR (${pr.role})`;
  }
  if (evidence.state === 'busy') return 'Original session busy';
  if (evidence.state === 'waiting') return 'Original session waiting';
  if (effectiveWatching(event, evidence, pr) === true) {
    return 'Session already watching';
  }
  return undefined;
}

function rolePriority(role?: InboxPrEvidence['role']): number {
  if (role === 'create') return 3;
  if (role === 'review' || role === 'verify') return 1;
  return 2;
}

function eventPriorityTier(
  event: TriageEvent,
  evidence?: InboxSessionEvidence,
  pr?: InboxPrEvidence,
): number {
  if (INTERACTION_BLOCKERS.has(event.kind)) return 100;
  if (evidence?.state === 'human') return 90;
  if (event.kind === 'pr_ready_to_merge') return 85;
  if (event.kind === 'daemon_issue') return 80;
  if (!KNOWN_EVENT_KINDS.has(event.kind)) return 10;
  if (!evidence || (event.kind.startsWith('pr_') && !pr)) return 15;
  if (event.kind === 'pr_attention') return 60;
  if (event.kind === 'turn_errored' || event.kind === 'sub_session_failed')
    return 50;
  if (event.kind === 'pr_merged_cleanup') return 40;
  if (
    event.kind === 'sub_session_completed' ||
    event.kind === 'turn_completed'
  ) {
    return 30;
  }
  return 20;
}

interface EventEntry {
  event: TriageEvent;
  evidence?: InboxSessionEvidence;
  pr?: InboxPrEvidence;
}

function compareEntry(a: EventEntry, b: EventEntry): number {
  return (
    eventPriorityTier(b.event, b.evidence, b.pr) -
      eventPriorityTier(a.event, a.evidence, a.pr) ||
    rolePriority(b.pr?.role) - rolePriority(a.pr?.role) ||
    (b.pr?.signal ? SIGNAL_PRIORITY[b.pr.signal] : -1) -
      (a.pr?.signal ? SIGNAL_PRIORITY[a.pr.signal] : -1) ||
    b.event.occurredAt - a.event.occurredAt ||
    a.event.id.localeCompare(b.event.id)
  );
}

export function clusterInboxEvents(
  events: readonly TriageEvent[],
  evidenceByEventId: ReadonlyMap<string, InboxSessionEvidence | undefined>,
): InboxClusterResult {
  const dedupedEvents = dedupeInboxEvents(events);
  const autoCleanEvents: TriageEvent[] = [];
  const suppressedEvents: TriageEvent[] = [];
  const suppressionReasonByEventId = new Map<string, string>();
  const remaining: EventEntry[] = [];

  for (const event of dedupedEvents) {
    if (OPERATOR_TASK_KINDS.has(event.kind)) continue;
    const evidence = validEvidenceFor(event, evidenceByEventId.get(event.id));
    const pr = matchEventPrEvidence(event, evidence);

    if (isAutoCleanCandidate(event, evidence, pr)) {
      autoCleanEvents.push(event);
      continue;
    }

    const reason = suppressionReason(event, evidence, pr);
    if (reason) {
      suppressedEvents.push(event);
      suppressionReasonByEventId.set(event.id, reason);
      continue;
    }

    remaining.push({ event, evidence, pr });
  }

  const prBuckets = new Map<string, EventEntry[]>();
  const candidateEntries: EventEntry[] = [];

  for (const entry of remaining) {
    const canonicalUrl =
      !INTERACTION_BLOCKERS.has(entry.event.kind) &&
      entry.evidence?.state !== 'human' &&
      entry.pr?.url
        ? canonicalPrUrlKey(entry.pr.url)
        : '';
    if (!canonicalUrl) {
      candidateEntries.push(entry);
      continue;
    }
    const bucket = prBuckets.get(canonicalUrl) ?? [];
    bucket.push(entry);
    prBuckets.set(canonicalUrl, bucket);
  }

  const clusters: InboxPrCluster[] = [];
  const clusterByEventId = new Map<string, InboxPrCluster>();
  const clusteredDuplicates: TriageEvent[] = [];

  for (const [canonicalUrl, members] of prBuckets) {
    if (members.length === 1) {
      candidateEntries.push(members[0]);
      continue;
    }
    members.sort(compareEntry);
    const representative = members[0];
    const duplicates = members.slice(1);
    const ownerEventIds: string[] = [];
    const observerEventIds: string[] = [];
    for (const member of members) {
      if (member.pr?.role === 'review' || member.pr?.role === 'verify') {
        observerEventIds.push(member.event.id);
      } else {
        ownerEventIds.push(member.event.id);
      }
    }
    const cluster: InboxPrCluster = {
      clusterId: createHash('sha256').update(canonicalUrl).digest('hex'),
      canonicalUrl,
      representativeEventId: representative.event.id,
      ownerEventIds,
      observerEventIds,
      memberEventIds: members.map((member) => member.event.id),
      duplicateEventIds: duplicates.map((member) => member.event.id),
    };
    clusters.push(cluster);
    for (const member of members) {
      clusterByEventId.set(member.event.id, cluster);
    }
    candidateEntries.push(representative);
    for (const duplicate of duplicates) {
      clusteredDuplicates.push(duplicate.event);
    }
  }

  candidateEntries.sort(compareEntry);
  const modelCandidates = candidateEntries.map((entry) => entry.event);

  return {
    dedupedEvents,
    autoCleanEvents,
    suppressedEvents,
    modelCandidates,
    clusteredDuplicates,
    clusters,
    clusterByEventId,
    suppressionReasonByEventId,
    stats: {
      totalEvents: dedupedEvents.length,
      clusteredCount: clusteredDuplicates.length,
      autoCleanCandidates: autoCleanEvents.length,
      suppressedActiveCount: suppressedEvents.length,
    },
  };
}
