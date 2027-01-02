/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
  SendToSubSessionRequest,
} from '@qwen-code/sdk/daemon';
import { isSubSessionSourceType } from '../../constants/sessions';
import {
  isSubSessionIssueBucket,
  resolveSubSessionTaskBucket,
} from '../panels/sub-session-fleet-model';
import {
  getSessionIdentity,
  type SessionCard,
  type SessionCardStatus,
} from './overview-model';

export const SUB_SESSION_PARENT_TASK_CHECK_BUDGET = 24;
export const SUB_SESSION_TASK_POLL_MS = 10_000;

export type SubSessionsFilter =
  | 'all'
  | 'running'
  | 'waiting'
  | 'error'
  | 'prAttention'
  | 'prMerged';

export const SUB_SESSIONS_FILTERS: readonly SubSessionsFilter[] = [
  'all',
  'running',
  'waiting',
  'error',
  'prAttention',
  'prMerged',
];

export type SubSessionTaskUnknownReason =
  | 'unsupported'
  | 'loading'
  | 'budget'
  | 'unavailable'
  | 'not-recorded'
  | 'ambiguous-parent'
  | 'contact-lost';

export type SubSessionTaskKind =
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled'
  | 'unknown';

export interface SubSessionTaskState {
  kind: SubSessionTaskKind;
  task?: DaemonSessionSubSessionTaskStatus;
  unknownReason?: SubSessionTaskUnknownReason;
  taskCount?: number;
}

export type SubSessionParentTaskState =
  | 'loading'
  | 'ready'
  | 'unsupported'
  | 'error';

export interface SubSessionParentTaskSnapshot {
  state: SubSessionParentTaskState;
  tasks?: readonly DaemonSessionSubSessionTaskStatus[];
  updatedAt?: number;
  error?: string;
}

export type SubSessionTaskSnapshots = ReadonlyMap<
  string,
  SubSessionParentTaskSnapshot
>;

export interface SubSessionParentCandidate {
  key: string;
  sessionId: string;
  workspaceCwd: string;
  label: string;
  updatedAt?: string;
}

export interface SubSessionTaskLookupPlan {
  parents: readonly SubSessionParentCandidate[];
  candidateKeys: ReadonlySet<string>;
  budgetExcludedParentKeys: ReadonlySet<string>;
  ambiguousParentSessionIds: ReadonlySet<string>;
  referencedParentCount: number;
  skippedDiscoveryCount: number;
}

export type SubSessionParentKind =
  | 'known'
  | 'ambiguous'
  | 'missing'
  | 'unknown';

export interface SubSessionParentRef {
  kind: SubSessionParentKind;
  sessionId?: string;
  workspaceCwd?: string;
  card?: SessionCard;
  /** Parent task-route key; set when the parent's workspace is known. */
  key?: string;
}

export interface SubSessionRow {
  key: string;
  sessionId: string;
  label: string;
  card?: SessionCard;
  workspaceCwd: string;
  daemonLink?: string;
  workspaceId?: string;
  workspaceGeneration?: string;
  parent: SubSessionParentRef;
  parentGroupKey: string;
  workspaceGroupKey: string;
  sessionStatus: SessionCardStatus | 'unknown';
  task: SubSessionTaskState;
  branch?: string;
  hasPrNeedsAction: boolean;
  hasPrMergedPendingCleanup: boolean;
  prSummary?: SessionCard['prSummary'];
  updatedAt?: string;
  activityAt: number;
  isCurrent: boolean;
}

export interface SubSessionParentGroup {
  key: string;
  parent: SubSessionParentRef;
  rows: SubSessionRow[];
}

export interface SubSessionWorkspaceGroup {
  key: string;
  workspaceCwd: string;
  daemonLink?: string;
  parentGroups: SubSessionParentGroup[];
}

export interface SubSessionRowCounts {
  all: number;
  running: number;
  waiting: number;
  error: number;
  prAttention: number;
  prMerged: number;
}

export function getSubSessionParentTaskKey(
  workspaceCwd: string,
  sessionId: string,
): string {
  return `${workspaceCwd}\0${sessionId}`;
}

export function parseSubSessionParentTaskKey(
  key: string,
): { workspaceCwd: string; sessionId: string } | undefined {
  const separator = key.indexOf('\0');
  if (separator <= 0 || separator === key.length - 1) return undefined;
  return {
    workspaceCwd: key.slice(0, separator),
    sessionId: key.slice(separator + 1),
  };
}

export function isSubSessionCard(
  card: Pick<SessionCard, 'parentSessionId' | 'sourceType'>,
): boolean {
  return (
    card.parentSessionId !== undefined ||
    isSubSessionSourceType(card.sourceType)
  );
}

function cardActivityTime(card: SessionCard | undefined): number {
  if (!card?.updatedAt) return 0;
  const parsed = Date.parse(card.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function taskActivityTime(task: DaemonSessionSubSessionTaskStatus): number {
  return task.endTime ?? task.startTime ?? 0;
}

function localSubSessionKey(workspaceCwd: string, sessionId: string): string {
  return `local\0${workspaceCwd}\0${sessionId}`;
}

function remoteSubSessionKey(
  task: Pick<
    DaemonSessionSubSessionTaskStatus,
    'daemonLink' | 'workspaceCwd' | 'sessionId'
  >,
): string {
  return `remote\0${task.daemonLink ?? ''}\0${task.workspaceCwd}\0${task.sessionId}`;
}

function taskTargetKey(task: DaemonSessionSubSessionTaskStatus): string {
  return task.daemonLink
    ? remoteSubSessionKey(task)
    : localSubSessionKey(task.workspaceCwd, task.sessionId);
}

function compareCardsByUpdatedDesc(a: SessionCard, b: SessionCard): number {
  return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
}

export function collectSubSessionTaskLookupPlan(
  cards: readonly SessionCard[],
  excludedWorkspaceCwds: ReadonlySet<string>,
  budget: number = SUB_SESSION_PARENT_TASK_CHECK_BUDGET,
  lockedWorkspaceCwd?: string,
): SubSessionTaskLookupPlan {
  const lockedCards =
    lockedWorkspaceCwd === undefined
      ? cards
      : cards.filter((card) => card.workspaceCwd === lockedWorkspaceCwd);
  const bySessionId = new Map<string, SessionCard[]>();
  for (const card of lockedCards) {
    const existing = bySessionId.get(card.sessionId);
    if (existing) existing.push(card);
    else bySessionId.set(card.sessionId, [card]);
  }
  const duplicateSessionIds = new Set(
    [...bySessionId.entries()]
      .filter(([, entries]) => entries.length > 1)
      .map(([sessionId]) => sessionId),
  );

  const scopeCards = lockedCards.filter(
    (card) => !excludedWorkspaceCwds.has(card.workspaceCwd),
  );
  const referenced = new Map<string, SubSessionParentCandidate>();
  const ambiguousParentSessionIds = new Set<string>();

  for (const card of scopeCards) {
    if (!isSubSessionCard(card) || !card.parentSessionId) continue;
    const matches = (bySessionId.get(card.parentSessionId) ?? []).filter(
      (parent) => getSessionIdentity(parent) !== getSessionIdentity(card),
    );
    if (matches.length === 1) {
      const parent = matches[0]!;
      const key = getSubSessionParentTaskKey(
        parent.workspaceCwd,
        parent.sessionId,
      );
      if (!referenced.has(key)) {
        referenced.set(key, {
          key,
          sessionId: parent.sessionId,
          workspaceCwd: parent.workspaceCwd,
          label: parent.label,
          updatedAt: parent.updatedAt,
        });
      }
    } else if (matches.length > 1) {
      ambiguousParentSessionIds.add(card.parentSessionId);
    }
  }

  const referencedSorted = [...referenced.values()].sort((a, b) => {
    const byTime = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
    if (byTime !== 0) return byTime;
    return a.key.localeCompare(b.key);
  });
  const includedReferenced = referencedSorted.slice(0, Math.max(budget, 0));
  const remainingBudget = Math.max(budget - includedReferenced.length, 0);

  const discovery = scopeCards
    .filter(
      (card) =>
        card.isLive &&
        !isSubSessionCard(card) &&
        !duplicateSessionIds.has(card.sessionId) &&
        !referenced.has(
          getSubSessionParentTaskKey(card.workspaceCwd, card.sessionId),
        ),
    )
    .sort(compareCardsByUpdatedDesc);
  const includedDiscovery = discovery.slice(0, remainingBudget);

  const parents: SubSessionParentCandidate[] = [
    ...includedReferenced,
    ...includedDiscovery.map((card) => {
      const key = getSubSessionParentTaskKey(card.workspaceCwd, card.sessionId);
      return {
        key,
        sessionId: card.sessionId,
        workspaceCwd: card.workspaceCwd,
        label: card.label,
        updatedAt: card.updatedAt,
      };
    }),
  ];
  const budgetExcludedParentKeys = new Set(
    referencedSorted
      .slice(includedReferenced.length)
      .map((parent) => parent.key),
  );

  return {
    parents,
    candidateKeys: new Set(parents.map((parent) => parent.key)),
    budgetExcludedParentKeys,
    ambiguousParentSessionIds,
    referencedParentCount: referenced.size,
    skippedDiscoveryCount: discovery.length - includedDiscovery.length,
  };
}

interface TaskEntry {
  parentKey: string;
  workspaceCwd: string;
  task: DaemonSessionSubSessionTaskStatus;
}

interface AggregatedTask {
  state: SubSessionTaskState;
  parentKey: string;
}

function selectChosenTaskEntry(
  entries: readonly TaskEntry[],
): TaskEntry | undefined {
  if (entries.length === 0) return undefined;
  const active = entries.filter((entry) => entry.task.status === 'running');
  if (active.length > 0) {
    return active.reduce((newest, entry) =>
      (entry.task.startTime ?? 0) > (newest.task.startTime ?? 0)
        ? entry
        : newest,
    );
  }
  return [...entries].sort(
    (a, b) => taskActivityTime(b.task) - taskActivityTime(a.task),
  )[0];
}

function aggregateTaskEntries(
  entries: readonly TaskEntry[],
  catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>,
): AggregatedTask {
  const chosen = selectChosenTaskEntry(entries)!;
  const taskCount = entries.length;
  const bucket = resolveSubSessionTaskBucket(chosen.task, {
    baseWorkspaceCwd: chosen.workspaceCwd,
    catalogSummaries,
  });
  if (chosen.task.lostContact && isSubSessionIssueBucket(bucket)) {
    return {
      state: {
        kind: 'unknown',
        unknownReason: 'contact-lost',
        task: chosen.task,
        taskCount,
      },
      parentKey: chosen.parentKey,
    };
  }
  return {
    state: {
      kind: bucket,
      task: chosen.task,
      taskCount,
    },
    parentKey: chosen.parentKey,
  };
}

function unknownTaskReason(
  parent: SubSessionParentRef,
  snapshots: SubSessionTaskSnapshots,
  unsupported: boolean,
  plan: SubSessionTaskLookupPlan,
): SubSessionTaskUnknownReason {
  const snapshot =
    parent.kind === 'known' && parent.key
      ? snapshots.get(parent.key)
      : undefined;
  if (snapshot?.state === 'unsupported') return 'unsupported';
  if (unsupported && !snapshot?.tasks) return 'unsupported';
  if (snapshot?.state === 'error') return 'unavailable';
  if (snapshot?.state === 'loading') return 'loading';
  if (snapshot?.state === 'ready') return 'not-recorded';
  if (parent.kind === 'ambiguous') return 'ambiguous-parent';
  if (parent.kind !== 'known' || !parent.key) return 'unavailable';
  if (plan.budgetExcludedParentKeys.has(parent.key)) return 'budget';
  if (plan.candidateKeys.has(parent.key)) return 'loading';
  return 'unavailable';
}

function resolveParent(
  card: SessionCard | undefined,
  taskParentKey: string | undefined,
  cards: readonly SessionCard[],
  bySessionId: ReadonlyMap<string, readonly SessionCard[]>,
  ambiguousParentSessionIds: ReadonlySet<string>,
): SubSessionParentRef {
  if (taskParentKey) {
    const decoded = parseSubSessionParentTaskKey(taskParentKey);
    if (decoded) {
      const parentCard = cards.find(
        (candidate) =>
          getSubSessionParentTaskKey(
            candidate.workspaceCwd,
            candidate.sessionId,
          ) === taskParentKey,
      );
      return {
        kind: 'known',
        sessionId: decoded.sessionId,
        workspaceCwd: decoded.workspaceCwd,
        ...(parentCard ? { card: parentCard } : {}),
        key: taskParentKey,
      };
    }
  }
  if (card?.parentSessionId) {
    const matches = (bySessionId.get(card.parentSessionId) ?? []).filter(
      (parent) => getSessionIdentity(parent) !== getSessionIdentity(card),
    );
    if (
      matches.length === 1 &&
      !ambiguousParentSessionIds.has(card.parentSessionId)
    ) {
      const parent = matches[0]!;
      const key = getSubSessionParentTaskKey(
        parent.workspaceCwd,
        parent.sessionId,
      );
      return {
        kind: 'known',
        sessionId: parent.sessionId,
        workspaceCwd: parent.workspaceCwd,
        card: parent,
        key,
      };
    }
    if (
      matches.length > 1 ||
      ambiguousParentSessionIds.has(card.parentSessionId)
    ) {
      return { kind: 'ambiguous', sessionId: card.parentSessionId };
    }
    return { kind: 'missing', sessionId: card.parentSessionId };
  }
  return { kind: 'unknown' };
}

function parentGroupKeyFor(parent: SubSessionParentRef): string {
  switch (parent.kind) {
    case 'known':
      return `known\0${parent.key ?? ''}`;
    case 'ambiguous':
      return `ambiguous\0${parent.sessionId ?? ''}`;
    case 'missing':
      return `missing\0${parent.sessionId ?? ''}`;
    case 'unknown':
      return 'unknown';
  }
}

function workspaceGroupKeyFor(
  workspaceCwd: string,
  daemonLink: string | undefined,
): string {
  return daemonLink
    ? `remote\0${daemonLink}\0${workspaceCwd}`
    : `local\0${workspaceCwd}`;
}

export interface BuildSubSessionRowsInput {
  cards: readonly SessionCard[];
  excludedWorkspaceCwds: ReadonlySet<string>;
  lockedWorkspaceCwd?: string;
  snapshots: SubSessionTaskSnapshots;
  unsupported: boolean;
  plan: SubSessionTaskLookupPlan;
  catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
}

export function buildSubSessionRows({
  cards,
  excludedWorkspaceCwds,
  lockedWorkspaceCwd,
  snapshots,
  unsupported,
  plan,
  catalogSummaries,
}: BuildSubSessionRowsInput): SubSessionRow[] {
  const lockedCards =
    lockedWorkspaceCwd === undefined
      ? cards
      : cards.filter((card) => card.workspaceCwd === lockedWorkspaceCwd);
  const scopeCards = lockedCards.filter(
    (card) => !excludedWorkspaceCwds.has(card.workspaceCwd),
  );
  const cardByIdentity = new Map(
    lockedCards.map((card) => [getSessionIdentity(card), card]),
  );
  const bySessionId = new Map<string, SessionCard[]>();
  for (const card of lockedCards) {
    const existing = bySessionId.get(card.sessionId);
    if (existing) existing.push(card);
    else bySessionId.set(card.sessionId, [card]);
  }

  const taskEntriesByTarget = new Map<string, TaskEntry[]>();
  for (const [parentKey, snapshot] of snapshots) {
    const parent = parseSubSessionParentTaskKey(parentKey);
    for (const task of snapshot.tasks ?? []) {
      const childWorkspace = task.workspaceCwd || parent?.workspaceCwd || '';
      if (
        lockedWorkspaceCwd !== undefined &&
        childWorkspace !== lockedWorkspaceCwd
      ) {
        continue;
      }
      if (!task.daemonLink && excludedWorkspaceCwds.has(childWorkspace)) {
        continue;
      }
      const key = taskTargetKey({
        ...task,
        workspaceCwd: childWorkspace,
      });
      const entries = taskEntriesByTarget.get(key);
      if (entries)
        entries.push({ parentKey, workspaceCwd: childWorkspace, task });
      else
        taskEntriesByTarget.set(key, [
          { parentKey, workspaceCwd: childWorkspace, task },
        ]);
    }
  }

  const skeleton = new Map<
    string,
    {
      card?: SessionCard;
      task?: DaemonSessionSubSessionTaskStatus;
      taskState?: SubSessionTaskState;
      taskParentKey?: string;
      workspaceCwd: string;
      sessionId: string;
      label: string;
      daemonLink?: string;
      workspaceId?: string;
      workspaceGeneration?: string;
    }
  >();

  for (const card of scopeCards) {
    if (!isSubSessionCard(card)) continue;
    skeleton.set(localSubSessionKey(card.workspaceCwd, card.sessionId), {
      card,
      taskState: undefined,
      workspaceCwd: card.workspaceCwd,
      sessionId: card.sessionId,
      label: card.label,
    });
  }

  for (const [key, entries] of taskEntriesByTarget) {
    const aggregated = aggregateTaskEntries(entries, catalogSummaries);
    const chosen = aggregated.state.task!;
    const workspaceCwd = chosen.workspaceCwd;
    const existing = skeleton.get(key);
    if (existing) {
      existing.task = chosen;
      existing.taskState = aggregated.state;
      existing.taskParentKey = aggregated.parentKey;
      if (chosen.daemonLink) {
        existing.daemonLink = chosen.daemonLink;
        existing.workspaceId = chosen.workspaceId;
        existing.workspaceGeneration = chosen.workspaceGeneration;
      }
      continue;
    }
    const card = chosen.daemonLink
      ? undefined
      : cardByIdentity.get(
          getSessionIdentity({
            workspaceCwd,
            sessionId: chosen.sessionId,
          }),
        );
    if (card && excludedWorkspaceCwds.has(card.workspaceCwd)) continue;
    skeleton.set(key, {
      card,
      task: chosen,
      taskState: aggregated.state,
      taskParentKey: aggregated.parentKey,
      workspaceCwd,
      sessionId: chosen.sessionId,
      label: card?.label || chosen.label.trim() || chosen.sessionId.slice(0, 8),
      daemonLink: chosen.daemonLink,
      workspaceId: chosen.workspaceId,
      workspaceGeneration: chosen.workspaceGeneration,
    });
  }

  const rows: SubSessionRow[] = [];
  for (const [key, entry] of skeleton) {
    const parent = resolveParent(
      entry.card,
      entry.taskParentKey,
      lockedCards,
      bySessionId,
      plan.ambiguousParentSessionIds,
    );
    const task: SubSessionTaskState = entry.taskState ?? {
      kind: 'unknown',
      unknownReason: unknownTaskReason(parent, snapshots, unsupported, plan),
    };
    const workspaceCwd = entry.card?.workspaceCwd ?? entry.workspaceCwd;
    const sessionStatus: SessionCardStatus | 'unknown' =
      entry.card?.status ?? 'unknown';
    const activityAt =
      cardActivityTime(entry.card) ||
      (entry.task ? taskActivityTime(entry.task) : 0);
    const row: SubSessionRow = {
      key,
      sessionId: entry.sessionId,
      label: entry.label,
      ...(entry.card ? { card: entry.card } : {}),
      workspaceCwd,
      ...(entry.daemonLink ? { daemonLink: entry.daemonLink } : {}),
      ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
      ...(entry.workspaceGeneration
        ? { workspaceGeneration: entry.workspaceGeneration }
        : {}),
      parent,
      parentGroupKey: parentGroupKeyFor(parent),
      workspaceGroupKey: workspaceGroupKeyFor(workspaceCwd, entry.daemonLink),
      sessionStatus,
      task,
      ...(entry.card?.gitBranch ? { branch: entry.card.gitBranch } : {}),
      hasPrNeedsAction: entry.card?.hasPrNeedsAction ?? false,
      hasPrMergedPendingCleanup: entry.card?.hasPrMergedPendingCleanup ?? false,
      ...(entry.card?.prSummary ? { prSummary: entry.card.prSummary } : {}),
      ...(entry.card?.updatedAt ? { updatedAt: entry.card.updatedAt } : {}),
      activityAt,
      isCurrent: entry.card?.isCurrent ?? false,
    };
    rows.push(row);
  }
  return rows;
}

export function rowMatchesSubSessionSearch(
  row: SubSessionRow,
  searchQuery: string,
): boolean {
  const query = searchQuery.trim().toLowerCase();
  if (!query) return true;
  const prNumbers =
    row.card?.prs?.map((pr) => `#${pr.number} ${pr.number}`).join(' ') ?? '';
  const parts = [
    row.label,
    row.sessionId,
    row.workspaceCwd,
    row.daemonLink,
    row.branch,
    row.parent.sessionId,
    row.parent.card?.label,
    row.parent.workspaceCwd,
    row.prSummary ? `#${row.prSummary.prNumber}` : undefined,
    prNumbers,
  ];
  return parts.some(
    (part) => typeof part === 'string' && part.toLowerCase().includes(query),
  );
}

export function filterSubSessionRowsBySearch(
  rows: readonly SubSessionRow[],
  searchQuery: string,
): SubSessionRow[] {
  return rows.filter((row) => rowMatchesSubSessionSearch(row, searchQuery));
}

export function matchesSubSessionFilter(
  row: SubSessionRow,
  filter: SubSessionsFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'running':
      return row.sessionStatus === 'running' || row.task.kind === 'running';
    case 'waiting':
      return (
        row.sessionStatus === 'needsApproval' ||
        row.sessionStatus === 'askUserQuestion' ||
        row.task.kind === 'waiting'
      );
    case 'error':
      return (
        row.sessionStatus === 'error' ||
        row.task.kind === 'failed' ||
        row.task.kind === 'interrupted' ||
        (row.task.kind === 'unknown' &&
          row.task.unknownReason === 'contact-lost')
      );
    case 'prAttention':
      return row.hasPrNeedsAction;
    case 'prMerged':
      return row.hasPrMergedPendingCleanup;
  }
}

export function filteredSubSessionRows(
  rows: readonly SubSessionRow[],
  filter: SubSessionsFilter,
): SubSessionRow[] {
  if (filter === 'all') return [...rows];
  return rows.filter((row) => matchesSubSessionFilter(row, filter));
}

export function countSubSessionFilters(
  rows: readonly SubSessionRow[],
): SubSessionRowCounts {
  const counts: SubSessionRowCounts = {
    all: rows.length,
    running: 0,
    waiting: 0,
    error: 0,
    prAttention: 0,
    prMerged: 0,
  };
  for (const row of rows) {
    for (const filter of SUB_SESSIONS_FILTERS) {
      if (filter !== 'all' && matchesSubSessionFilter(row, filter)) {
        counts[filter] += 1;
      }
    }
  }
  return counts;
}

const ROW_PRIORITY = {
  waiting: 0,
  error: 1,
  running: 2,
  unknown: 3,
  completed: 4,
  cancelled: 5,
} as const;

export function getSubSessionRowPriority(row: SubSessionRow): number {
  if (
    row.sessionStatus === 'needsApproval' ||
    row.sessionStatus === 'askUserQuestion' ||
    row.task.kind === 'waiting'
  ) {
    return ROW_PRIORITY.waiting;
  }
  if (
    row.sessionStatus === 'error' ||
    row.task.kind === 'failed' ||
    row.task.kind === 'interrupted' ||
    (row.task.kind === 'unknown' && row.task.unknownReason === 'contact-lost')
  ) {
    return ROW_PRIORITY.error;
  }
  if (row.sessionStatus === 'running' || row.task.kind === 'running') {
    return ROW_PRIORITY.running;
  }
  if (row.task.kind === 'unknown') return ROW_PRIORITY.unknown;
  if (row.task.kind === 'completed') return ROW_PRIORITY.completed;
  return ROW_PRIORITY.cancelled;
}

function compareSubSessionRows(a: SubSessionRow, b: SubSessionRow): number {
  const priority = getSubSessionRowPriority(a) - getSubSessionRowPriority(b);
  if (priority !== 0) return priority;
  if (a.activityAt !== b.activityAt) return b.activityAt - a.activityAt;
  const label = a.label.localeCompare(b.label);
  if (label !== 0) return label;
  return a.key.localeCompare(b.key);
}

function parentLabelForSort(parent: SubSessionParentRef): string {
  return parent.card?.label ?? parent.sessionId ?? '';
}

export function groupSubSessionRows(
  rows: readonly SubSessionRow[],
): SubSessionWorkspaceGroup[] {
  const workspaceGroups = new Map<
    string,
    {
      key: string;
      workspaceCwd: string;
      daemonLink?: string;
      parentGroups: Map<
        string,
        { key: string; parent: SubSessionParentRef; rows: SubSessionRow[] }
      >;
    }
  >();

  for (const row of rows) {
    let workspaceGroup = workspaceGroups.get(row.workspaceGroupKey);
    if (!workspaceGroup) {
      workspaceGroup = {
        key: row.workspaceGroupKey,
        workspaceCwd: row.workspaceCwd,
        ...(row.daemonLink ? { daemonLink: row.daemonLink } : {}),
        parentGroups: new Map(),
      };
      workspaceGroups.set(row.workspaceGroupKey, workspaceGroup);
    }
    let parentGroup = workspaceGroup.parentGroups.get(row.parentGroupKey);
    if (!parentGroup) {
      parentGroup = {
        key: row.parentGroupKey,
        parent: row.parent,
        rows: [],
      };
      workspaceGroup.parentGroups.set(row.parentGroupKey, parentGroup);
    }
    parentGroup.rows.push(row);
  }

  const result: SubSessionWorkspaceGroup[] = [];
  for (const workspaceGroup of workspaceGroups.values()) {
    const parentGroups: SubSessionParentGroup[] = [];
    for (const parentGroup of workspaceGroup.parentGroups.values()) {
      parentGroup.rows.sort(compareSubSessionRows);
      parentGroups.push({
        key: parentGroup.key,
        parent: parentGroup.parent,
        rows: parentGroup.rows,
      });
    }
    parentGroups.sort((a, b) => {
      const aPriority = getSubSessionRowPriority(a.rows[0]!);
      const bPriority = getSubSessionRowPriority(b.rows[0]!);
      if (aPriority !== bPriority) return aPriority - bPriority;
      const aLabel = parentLabelForSort(a.parent);
      const bLabel = parentLabelForSort(b.parent);
      const byLabel = aLabel.localeCompare(bLabel);
      if (byLabel !== 0) return byLabel;
      return a.key.localeCompare(b.key);
    });
    result.push({
      key: workspaceGroup.key,
      workspaceCwd: workspaceGroup.workspaceCwd,
      ...(workspaceGroup.daemonLink
        ? { daemonLink: workspaceGroup.daemonLink }
        : {}),
      parentGroups,
    });
  }
  result.sort((a, b) => {
    const aRemote = a.daemonLink ? 1 : 0;
    const bRemote = b.daemonLink ? 1 : 0;
    if (aRemote !== bRemote) return aRemote - bRemote;
    const byCwd = a.workspaceCwd.localeCompare(b.workspaceCwd);
    if (byCwd !== 0) return byCwd;
    return (a.daemonLink ?? '').localeCompare(b.daemonLink ?? '');
  });
  return result;
}

export function getActiveParentKeysForPolling(
  rows: readonly SubSessionRow[],
): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.parent.kind !== 'known' || !row.parent.key) continue;
    const sessionActive =
      row.sessionStatus === 'running' ||
      row.sessionStatus === 'needsApproval' ||
      row.sessionStatus === 'askUserQuestion' ||
      row.sessionStatus === 'error';
    const taskActive =
      row.task.kind === 'running' || row.task.kind === 'waiting';
    if (sessionActive || taskActive) keys.add(row.parent.key);
  }
  return keys;
}

export function collectActiveSubSessionParentKeys(
  cards: readonly SessionCard[],
  excludedWorkspaceCwds: ReadonlySet<string>,
  lockedWorkspaceCwd?: string,
): Set<string> {
  const lockedCards =
    lockedWorkspaceCwd === undefined
      ? cards
      : cards.filter((card) => card.workspaceCwd === lockedWorkspaceCwd);
  const bySessionId = new Map<string, SessionCard[]>();
  for (const card of lockedCards) {
    const existing = bySessionId.get(card.sessionId);
    if (existing) existing.push(card);
    else bySessionId.set(card.sessionId, [card]);
  }
  const keys = new Set<string>();
  for (const card of lockedCards) {
    if (excludedWorkspaceCwds.has(card.workspaceCwd)) continue;
    if (card.status === 'idle') continue;
    if (!isSubSessionCard(card) || !card.parentSessionId) continue;
    const matches = (bySessionId.get(card.parentSessionId) ?? []).filter(
      (parent) => getSessionIdentity(parent) !== getSessionIdentity(card),
    );
    if (matches.length === 1) {
      const parent = matches[0]!;
      keys.add(
        getSubSessionParentTaskKey(parent.workspaceCwd, parent.sessionId),
      );
    }
  }
  return keys;
}

export interface SubSessionFollowUpPolicy {
  sendSupported: boolean;
  sendDaemonSupported: boolean;
  connected: boolean;
  callerSessionId?: string;
  callerWorkspaceCwd?: string;
  lockedWorkspaceCwd?: string;
}

export type SubSessionFollowUpBlockedReason =
  | 'capability-missing'
  | 'linked-capability-missing'
  | 'no-caller-session'
  | 'workspace-locked'
  | 'self-target'
  | 'remote-unavailable'
  | 'session-unavailable';

export type SubSessionFollowUpAvailability =
  | { available: true }
  | { available: false; reason: SubSessionFollowUpBlockedReason };

export function getSubSessionFollowUpAvailability(
  row: SubSessionRow,
  policy: SubSessionFollowUpPolicy,
): SubSessionFollowUpAvailability {
  if (!policy.sendSupported) {
    return { available: false, reason: 'capability-missing' };
  }
  if (
    !policy.connected ||
    !policy.callerSessionId ||
    !policy.callerWorkspaceCwd
  ) {
    return { available: false, reason: 'no-caller-session' };
  }
  if (row.daemonLink) {
    if (!policy.sendDaemonSupported) {
      return { available: false, reason: 'linked-capability-missing' };
    }
    if (policy.lockedWorkspaceCwd) {
      return { available: false, reason: 'workspace-locked' };
    }
    if (!row.workspaceCwd) {
      return { available: false, reason: 'remote-unavailable' };
    }
    if (
      row.parent.kind !== 'known' ||
      !row.parent.sessionId ||
      row.parent.sessionId !== policy.callerSessionId
    ) {
      return { available: false, reason: 'remote-unavailable' };
    }
    return { available: true };
  }
  if (row.card?.sourceType === 'standalone' || !row.workspaceCwd) {
    return { available: false, reason: 'session-unavailable' };
  }
  if (
    policy.lockedWorkspaceCwd &&
    row.workspaceCwd !== policy.lockedWorkspaceCwd
  ) {
    return { available: false, reason: 'workspace-locked' };
  }
  if (
    row.workspaceCwd === policy.callerWorkspaceCwd &&
    row.sessionId === policy.callerSessionId
  ) {
    return { available: false, reason: 'self-target' };
  }
  return { available: true };
}

export function buildSubSessionFollowUpRequest(
  row: SubSessionRow,
  policy: SubSessionFollowUpPolicy,
  prompt: string,
): SendToSubSessionRequest | undefined {
  const trimmed = prompt.trim();
  if (!trimmed) return undefined;
  if (!getSubSessionFollowUpAvailability(row, policy).available) {
    return undefined;
  }
  if (row.daemonLink) {
    return {
      prompt: trimmed,
      daemon: row.daemonLink,
      workspace: row.workspaceCwd,
      targetSessionId: row.sessionId,
    };
  }
  return {
    prompt: trimmed,
    targetSessionId: row.sessionId,
    ...(row.workspaceCwd !== policy.callerWorkspaceCwd
      ? { workspace: row.workspaceCwd }
      : {}),
  };
}
