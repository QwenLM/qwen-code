/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type { components } from './generated/managed-agent-api';
import {
  isManagedSessionRunning,
  type ManagedAgentPendingAction,
  type ManagedAgentProvider,
  type ManagedAgentSessionPhase,
  type ManagedAgentSessionSummary,
  type ManagedAgentWorkspace,
  type ManagedSessionWorktree,
  type ManagedSessionWorktreeOptions,
  type ManagedTask,
  type ManagedTaskPage,
} from './managed-agent-provider';
import { inboxTarget } from './managed-inbox-target';
import { getManagedClientId } from './managed-session-storage';
import {
  currentResponseSequence,
  filterPendingResponses,
  recordExpiredDecisions,
} from './managed-response-guard';
import {
  isTerminalTaskStatus,
  normalizeTaskStatus,
} from '../../tasks-core/task-status';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { workspaceLabel } from '../../utils/workspace';
import {
  deriveSessionPrSummary,
  STATUS_FILTERS,
  STATUS_PRIORITY,
  type SessionCard,
  type SessionCardStatus,
  type SessionOverviewFilter,
} from '../overview/overview-model';

export type FleetProviderFilter = 'all' | 'local' | 'managed';

export const FLEET_PROVIDER_FILTERS: readonly FleetProviderFilter[] = [
  'all',
  'local',
  'managed',
];

export const MAX_MANAGED_FLEET_SESSIONS = 50;
export const MAX_ENRICHED_MANAGED_SESSIONS = 24;
export const MANAGED_FLEET_CONCURRENCY = 4;

const MAX_WORKSPACE_PAGES = 10;
const PREVIEW_KEYS = [
  'command',
  'file_path',
  'path',
  'url',
  'query',
  'description',
] as const;

const DEFAULT_BRANCH_NAMES = new Set([
  'main',
  'master',
  'develop',
  'dev',
  'trunk',
  'head',
]);

export interface ManagedFleetTaskPreview {
  readonly taskId: string;
  readonly kind: ManagedTask['kind'];
  readonly state: string;
  readonly childSessionId?: string;
  /** Where a Workspace delegation runs; opening it needs access there. */
  readonly target?: {
    readonly sessionId: string;
    readonly workspaceId: string;
  };
  readonly stopRequested?: boolean;
  readonly updatedAt: number;
}

export interface ManagedFleetTaskBreakdown {
  readonly total: number;
  readonly activeTotal: number;
  readonly failedCount: number;
  readonly childAgents: number;
  readonly backgroundShells: number;
  readonly monitors: number;
  readonly workflows: number;
  readonly delegations: number;
  readonly automationRuns: number;
  readonly channelDeliveries: number;
  readonly other: number;
  readonly hasMore: boolean;
  readonly items: readonly ManagedFleetTaskPreview[];
}

export interface ManagedFleetRecoverySummary {
  readonly state: NonNullable<ManagedAgentSessionSummary['recovery']>['state'];
  readonly reasonCode: string;
  readonly nextTurnAllowed: boolean;
}

export interface ManagedFleetPendingItem {
  readonly inboxTarget?: string;
  readonly provider: 'managed';
  readonly actionId: string;
  readonly kind: 'approval' | 'question';
  /** The session where the action originated (may be a child session). */
  readonly actionSessionId: string;
  /** The top-level Managed session to open so ManagedSessionsPage shows this action. */
  readonly ownerSessionId: string;
  readonly isChildSession: boolean;
  readonly workspaceId?: string;
  readonly workspaceLabel: string;
  readonly sessionTitle: string;
  readonly toolName?: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface ManagedFleetActivitySummary {
  readonly runningTools: number;
  readonly latestToolName?: string;
}

export interface ManagedFleetGitSignal {
  readonly branch?: string;
  readonly baseCommit?: string;
  readonly source: 'worktree' | 'workspace' | 'shared-local';
  readonly worktreeState?: ManagedSessionWorktree['state'];
  readonly worktreeId?: string;
  readonly sharedLocalWorkspaceLabel?: string;
  readonly sharedLocalDirtyCount?: number;
  readonly sharedLocalAhead?: number;
  readonly sharedLocalBehind?: number;
  readonly readOnlyPrs: readonly DaemonSessionPrInfo[];
  readonly hasPrNeedsAction: boolean;
  readonly hasPrMergedPendingCleanup: boolean;
}

export interface ManagedFleetSessionItem {
  readonly provider: 'managed';
  readonly sessionId: string;
  readonly title: string;
  readonly workspaceId?: string;
  readonly workspaceLabel: string;
  readonly cwdRelative?: string;
  readonly phase: ManagedAgentSessionPhase;
  readonly lifecycleStatus?: string;
  readonly status: SessionCardStatus;
  readonly updatedAt: number;
  readonly createdAt: number;
  readonly pendingApprovals: readonly ManagedFleetPendingItem[];
  readonly pendingQuestions: readonly ManagedFleetPendingItem[];
  readonly tasks: ManagedFleetTaskBreakdown;
  readonly tasksUnknown: boolean;
  readonly activity?: ManagedFleetActivitySummary;
  readonly git?: ManagedFleetGitSignal;
  readonly recovery?: ManagedFleetRecoverySummary;
  readonly failureMessage?: string;
  readonly isCurrent: boolean;
}

export interface ManagedFleetSnapshot {
  readonly sessions: readonly ManagedFleetSessionItem[];
  readonly pendingQueue: readonly ManagedFleetPendingItem[];
  readonly workspaces: readonly ManagedAgentWorkspace[];
  readonly corroboratedLocalCwdByWorkspaceId: ReadonlyMap<string, string>;
  readonly canImportLocalDirectory: boolean;
  readonly enrichedSessionCount: number;
  readonly unenrichedSessionIds: ReadonlySet<string>;
  readonly truncated: boolean;
  readonly partialWarnings: readonly string[];
}

export interface FetchManagedFleetOptions {
  readonly pendingOnly?: boolean;
  readonly clientId?: string;
  readonly currentSessionId?: string;
  readonly seededWorkspaces?: readonly ManagedAgentWorkspace[];
  readonly localWorkspaces?: readonly DaemonWorkspaceCapability[];
  readonly localSessions?: readonly SessionCard[];
  /** Read-only local git status reader (zero GitHub API calls). */
  readonly readLocalWorkspaceGit?: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<DaemonWorkspaceGitStatus | undefined>;
  readonly maxEnrichedSessions?: number;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
}

export const EMPTY_MANAGED_TASK_BREAKDOWN: ManagedFleetTaskBreakdown = {
  total: 0,
  activeTotal: 0,
  failedCount: 0,
  childAgents: 0,
  backgroundShells: 0,
  monitors: 0,
  workflows: 0,
  delegations: 0,
  automationRuns: 0,
  channelDeliveries: 0,
  other: 0,
  hasMore: false,
  items: [],
};

export const EMPTY_MANAGED_FLEET_SNAPSHOT: ManagedFleetSnapshot = {
  sessions: [],
  pendingQueue: [],
  workspaces: [],
  corroboratedLocalCwdByWorkspaceId: new Map(),
  canImportLocalDirectory: false,
  enrichedSessionCount: 0,
  unenrichedSessionIds: new Set(),
  truncated: false,
  partialWarnings: [],
};

function sanitizeSingleLine(
  value: string | undefined | null,
  maxChars = 140,
): string {
  if (!value) return '';
  const cleaned = sanitizeControlChars(value).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const units = Array.from(cleaned);
  return units.length <= maxChars
    ? cleaned
    : `${units.slice(0, maxChars - 1).join('')}…`;
}

function formatPreviewSummary(
  safeTool: string,
  snippet: string | undefined,
): string {
  if (!snippet) return safeTool;
  return safeTool ? `${safeTool}: ${snippet}` : snippet;
}

function extractPreviewSnippet(previewText: string): string | undefined {
  try {
    const parsed = JSON.parse(previewText) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const nested =
        record['input'] &&
        typeof record['input'] === 'object' &&
        !Array.isArray(record['input'])
          ? (record['input'] as Record<string, unknown>)
          : record;
      for (const key of PREVIEW_KEYS) {
        const candidate = nested[key];
        if (typeof candidate === 'string' && candidate.trim()) {
          return sanitizeSingleLine(candidate, 100);
        }
      }
    }
    return undefined;
  } catch {
    // Truncated previews are raw UTF-8 JSON prefixes; recover only a known value
    // so the envelope itself never becomes the visible summary.
  }
  for (const key of PREVIEW_KEYS) {
    const match = previewText.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)`));
    if (match?.[1]) {
      const snippet = sanitizeSingleLine(match[1], 100);
      if (snippet) return snippet;
    }
  }
  return undefined;
}

function summarizePermissionPreview(
  toolName: string,
  previewText?: string,
): string {
  const safeTool = sanitizeSingleLine(toolName, 64);
  const snippet = previewText ? extractPreviewSnippet(previewText) : undefined;
  return formatPreviewSummary(safeTool, snippet);
}

export function managedFleetActionKey(item: ManagedFleetPendingItem): string {
  return JSON.stringify([item.actionSessionId, item.actionId]);
}

export function normalizeManagedPendingActions(
  session: ManagedAgentSessionSummary,
  resolvedWorkspaceLabel: string,
  actions: readonly ManagedAgentPendingAction[],
  nowMs: number = Date.now(),
): ManagedFleetPendingItem[] {
  const sessionTitle =
    sanitizeSingleLine(session.title, 120) || session.sessionId;
  return actions
    .filter((action) => action.expiresAt > nowMs)
    .map((action): ManagedFleetPendingItem => {
      const isQuestion = action.kind === 'question';
      const toolName = sanitizeSingleLine(action.toolName, 64) || undefined;
      const summary = isQuestion
        ? sanitizeSingleLine(action.questions[0]?.prompt, 120) ||
          toolName ||
          action.actionId
        : summarizePermissionPreview(
            action.toolName,
            action.inputPreview?.text,
          ) || action.actionId;
      return {
        provider: 'managed',
        actionId: action.actionId,
        inboxTarget: inboxTarget(action, session.sessionId),
        kind: isQuestion ? 'question' : 'approval',
        actionSessionId: action.sessionId,
        ownerSessionId: session.sessionId,
        isChildSession: action.sessionId !== session.sessionId,
        workspaceId: session.workspace?.workspaceId,
        workspaceLabel: resolvedWorkspaceLabel,
        sessionTitle,
        toolName,
        summary,
        createdAt: action.createdAt ?? session.updatedAt ?? session.createdAt,
        expiresAt: action.expiresAt,
      };
    })
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function summarizeManagedTasks(
  page: ManagedTaskPage | undefined,
): ManagedFleetTaskBreakdown {
  if (!page) return EMPTY_MANAGED_TASK_BREAKDOWN;
  const hasMore = page.hasMore === true || Boolean(page.nextCursor);
  if (page.data.length === 0 && !page.activeChildCount) {
    return { ...EMPTY_MANAGED_TASK_BREAKDOWN, hasMore };
  }

  let activeChildAgents = 0;
  let activeBackgroundShells = 0;
  let activeMonitors = 0;
  let activeWorkflows = 0;
  let activeDelegations = 0;
  let activeAutomationRuns = 0;
  let activeChannelDeliveries = 0;
  let activeOther = 0;
  let failedCount = 0;

  const previews: ManagedFleetTaskPreview[] = [];

  for (const task of page.data) {
    const normalizedState = normalizeTaskStatus(task.state);
    const terminal = isTerminalTaskStatus(normalizedState);
    const blocked = normalizedState === 'recovery_blocked';
    if (normalizedState === 'failed' || blocked) {
      failedCount += 1;
    }
    if (!terminal && !blocked) {
      switch (task.kind) {
        case 'child_agent':
          activeChildAgents += 1;
          break;
        case 'background_shell':
          activeBackgroundShells += 1;
          break;
        case 'monitor':
          activeMonitors += 1;
          break;
        case 'workflow':
          activeWorkflows += 1;
          break;
        case 'session_delegation':
          activeDelegations += 1;
          break;
        case 'automation_run':
          activeAutomationRuns += 1;
          break;
        case 'channel_delivery':
          activeChannelDeliveries += 1;
          break;
        default:
          activeOther += 1;
          break;
      }
    }
    previews.push({
      taskId: task.taskId,
      kind: task.kind,
      state: normalizedState,
      childSessionId: task.childSessionId,
      ...(task.targetSessionId && task.targetWorkspaceId
        ? {
            target: {
              sessionId: task.targetSessionId,
              workspaceId: task.targetWorkspaceId,
            },
          }
        : {}),
      stopRequested: task.stopRequested,
      updatedAt: task.settledAt ?? task.startedAt ?? task.createdAt,
    });
  }

  // Server-authoritative nonterminal child count covers pages beyond the first fetch.
  const childAgents = Math.max(activeChildAgents, page.activeChildCount ?? 0);
  const activeTotal =
    childAgents +
    activeBackgroundShells +
    activeMonitors +
    activeWorkflows +
    activeDelegations +
    activeAutomationRuns +
    activeChannelDeliveries +
    activeOther;

  previews.sort((a, b) => {
    const aActive =
      !isTerminalTaskStatus(a.state) && a.state !== 'recovery_blocked' ? 0 : 1;
    const bActive =
      !isTerminalTaskStatus(b.state) && b.state !== 'recovery_blocked' ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return b.updatedAt - a.updatedAt;
  });

  return {
    total: Math.max(page.data.length, activeTotal),
    activeTotal,
    failedCount,
    childAgents,
    backgroundShells: activeBackgroundShells,
    monitors: activeMonitors,
    workflows: activeWorkflows,
    delegations: activeDelegations,
    automationRuns: activeAutomationRuns,
    channelDeliveries: activeChannelDeliveries,
    other: activeOther,
    hasMore,
    items: previews.slice(0, 6),
  };
}

export function summarizeManagedActivity(
  page: components['schemas']['ManagedDiagnosticActivityPage'] | undefined,
): ManagedFleetActivitySummary | undefined {
  if (!page || page.kind !== 'tools' || page.items.length === 0) {
    return undefined;
  }
  let runningTools = 0;
  let latestRunningTool: string | undefined;
  let latestRunningAt = -1;

  for (const item of page.items) {
    if (item.execution === 'running' || item.execution === 'not_started') {
      runningTools += 1;
      if (item.requestedAt >= latestRunningAt) {
        latestRunningAt = item.requestedAt;
        latestRunningTool = sanitizeSingleLine(item.toolName, 64) || undefined;
      }
    }
  }

  if (runningTools === 0) return undefined;
  return {
    runningTools,
    latestToolName: latestRunningTool,
  };
}

export function deriveManagedFleetStatus(
  session: ManagedAgentSessionSummary,
  pendingApprovals: readonly ManagedFleetPendingItem[],
  pendingQuestions: readonly ManagedFleetPendingItem[],
  tasks: ManagedFleetTaskBreakdown,
): SessionCardStatus {
  if (pendingApprovals.length > 0) return 'needsApproval';
  if (pendingQuestions.length > 0) return 'askUserQuestion';
  const recovery = session.recovery;
  if (session.phase === 'failed' || recovery?.state === 'operator_required') {
    return 'error';
  }
  if (
    isManagedSessionRunning(session.phase) ||
    tasks.activeTotal > 0 ||
    (recovery !== undefined && recovery.state !== 'ready')
  ) {
    return 'running';
  }
  if (tasks.failedCount > 0 || session.failure !== undefined) {
    return 'error';
  }
  if (recovery?.nextTurnAllowed === false) {
    return 'error';
  }
  return 'idle';
}

export function isNonDefaultGitBranch(branch: string | undefined): boolean {
  if (!branch) return false;
  const trimmed = branch.trim();
  if (!trimmed) return false;
  return !DEFAULT_BRANCH_NAMES.has(trimmed.toLowerCase());
}

function findSharedLocalWorkspaceCandidate(params: {
  workspace: ManagedAgentWorkspace;
  allManagedWorkspaces: readonly ManagedAgentWorkspace[];
  localWorkspaces: readonly DaemonWorkspaceCapability[];
  canImportLocalDirectory: boolean;
  managedWorkspaceSetComplete?: boolean;
  managedWorktreeOptions?: ManagedSessionWorktreeOptions;
}): DaemonWorkspaceCapability | undefined {
  const {
    workspace,
    allManagedWorkspaces,
    localWorkspaces,
    canImportLocalDirectory,
    managedWorkspaceSetComplete = true,
    managedWorktreeOptions,
  } = params;

  if (!canImportLocalDirectory || !managedWorkspaceSetComplete) {
    return undefined;
  }
  if (!managedWorktreeOptions?.supported) return undefined;
  const trustedLocal = localWorkspaces.filter((item) => item.trusted);
  if (trustedLocal.length === 0) return undefined;

  const targetName = workspace.displayName.trim();
  if (!targetName) return undefined;
  const matchingManaged = allManagedWorkspaces.filter(
    (item) => item.displayName.trim() === targetName,
  );
  const matchingLocal = trustedLocal.filter(
    (item) => workspaceLabel(item).trim() === targetName,
  );
  if (matchingManaged.length !== 1 || matchingLocal.length !== 1) {
    return undefined;
  }
  return matchingLocal[0];
}

/**
 * Matches a Managed workspace to a trusted Local Daemon workspace only when:
 * 1. `localDirectoryImport` is supported, the Managed workspace list is complete,
 *    and exact `displayName` is unique on both sides (zero ambiguity);
 * 2. Managed worktree options are supported and report a branch; and
 * 3. Local git status has a branch that the Managed branch set corroborates.
 *
 * Missing options or local git status fails closed: an unmeasured match must
 * never surface as shared-local truth.
 */
export function resolveSharedLocalWorkspace(params: {
  workspace: ManagedAgentWorkspace;
  allManagedWorkspaces: readonly ManagedAgentWorkspace[];
  localWorkspaces: readonly DaemonWorkspaceCapability[];
  canImportLocalDirectory: boolean;
  managedWorkspaceSetComplete?: boolean;
  managedWorktreeOptions?: ManagedSessionWorktreeOptions;
  localGitByCwd?: ReadonlyMap<string, DaemonWorkspaceGitStatus>;
}): DaemonWorkspaceCapability | undefined {
  const { managedWorktreeOptions, localGitByCwd } = params;
  const candidate = findSharedLocalWorkspaceCandidate(params);
  if (!candidate || !managedWorktreeOptions) return undefined;
  const localGit = localGitByCwd?.get(candidate.cwd);
  if (!localGit?.branch) return undefined;
  const managedBranch = managedWorktreeOptions.currentBranch?.trim();
  const managedBranches = managedWorktreeOptions.branches ?? [];
  const corroborated =
    (Boolean(managedBranch) && managedBranch === localGit.branch) ||
    managedBranches.includes(localGit.branch);
  if (!corroborated) return undefined;
  return candidate;
}

function collectBranchMatchedLocalPrs(
  sharedLocalWorkspaceCwd: string | undefined,
  branch: string | undefined,
  localSessions: readonly SessionCard[] | undefined,
): DaemonSessionPrInfo[] {
  const readOnlyPrs: DaemonSessionPrInfo[] = [];
  if (
    !sharedLocalWorkspaceCwd ||
    !localSessions ||
    localSessions.length === 0 ||
    !isNonDefaultGitBranch(branch)
  ) {
    return readOnlyPrs;
  }
  const seenPrKeys = new Set<string>();
  for (const localSession of localSessions) {
    if (localSession.workspaceCwd !== sharedLocalWorkspaceCwd) continue;
    for (const pr of localSession.prs ?? []) {
      const headBranch = (pr.headRefName ?? localSession.gitBranch)?.trim();
      if (!headBranch || headBranch !== branch) continue;
      const key = `${pr.url || ''}:${pr.number}`;
      if (seenPrKeys.has(key)) continue;
      seenPrKeys.add(key);
      readOnlyPrs.push(pr);
    }
  }
  return readOnlyPrs;
}

export function resolveManagedGitSignal(params: {
  session: ManagedAgentSessionSummary;
  workspaceWorktree?: ManagedSessionWorktree;
  workspaceOptions?: ManagedSessionWorktreeOptions;
  sharedLocalWorkspace?: DaemonWorkspaceCapability;
  sharedLocalGit?: DaemonWorkspaceGitStatus;
  localSessions?: readonly SessionCard[];
}): ManagedFleetGitSignal | undefined {
  const {
    session,
    workspaceWorktree,
    workspaceOptions,
    sharedLocalWorkspace,
    sharedLocalGit,
    localSessions,
  } = params;

  const worktree = session.worktree ?? workspaceWorktree;
  const rawWorktreeBranch = sanitizeSingleLine(worktree?.branch, 120);
  const rawWorkspaceBranch = sanitizeSingleLine(
    workspaceOptions?.currentBranch,
    120,
  );
  const shortCommit = (value: string | null | undefined) => {
    const clean = sanitizeSingleLine(value, 40);
    return clean ? clean.slice(0, 8) : undefined;
  };

  let branch: string | undefined;
  let baseCommit: string | undefined;
  let source: ManagedFleetGitSignal['source'] = 'workspace';

  if (worktree && rawWorktreeBranch) {
    branch = rawWorktreeBranch;
    baseCommit = shortCommit(worktree.baseCommit);
    source = 'worktree';
  } else if (rawWorkspaceBranch) {
    branch = rawWorkspaceBranch;
    baseCommit = shortCommit(workspaceOptions?.baseCommit);
    source = 'workspace';
  } else if (sharedLocalWorkspace && sharedLocalGit?.branch) {
    branch = sanitizeSingleLine(sharedLocalGit.branch, 120) || undefined;
    source = 'shared-local';
  }

  // Only surface main checkout dirty/ahead/behind counters when the session runs
  // on the same shared checkout — never attribute them to an isolated worktree.
  const sameCheckout =
    Boolean(sharedLocalWorkspace) &&
    !worktree &&
    Boolean(sharedLocalGit?.branch) &&
    (!branch || branch === sharedLocalGit?.branch);

  const sharedLocalDirtyCount = sameCheckout
    ? (sharedLocalGit?.staged ?? 0) +
      (sharedLocalGit?.unstaged ?? 0) +
      (sharedLocalGit?.untracked ?? 0) +
      (sharedLocalGit?.conflicted ?? 0)
    : undefined;

  const sharedLocalAhead = sameCheckout ? sharedLocalGit?.ahead : undefined;
  const sharedLocalBehind = sameCheckout ? sharedLocalGit?.behind : undefined;

  // Zero-polling read-only PR reuse: strictly reuse already-loaded Local Daemon
  // PR metadata from the corroborated shared local workspace on exact non-default
  // branch match.
  const readOnlyPrs = collectBranchMatchedLocalPrs(
    sharedLocalWorkspace?.cwd,
    branch,
    localSessions,
  );

  const prDerived = deriveSessionPrSummary(session.sessionId, readOnlyPrs);

  if (
    !branch &&
    !worktree &&
    !sharedLocalWorkspace &&
    readOnlyPrs.length === 0
  ) {
    return undefined;
  }

  return {
    branch,
    baseCommit,
    source,
    worktreeState: worktree?.state,
    worktreeId: worktree?.id,
    sharedLocalWorkspaceLabel: sharedLocalWorkspace
      ? workspaceLabel(sharedLocalWorkspace)
      : undefined,
    sharedLocalDirtyCount,
    sharedLocalAhead,
    sharedLocalBehind,
    readOnlyPrs,
    hasPrNeedsAction: prDerived.hasPrNeedsAction,
    hasPrMergedPendingCleanup: prDerived.hasPrMergedPendingCleanup,
  };
}

/**
 * Re-projects local in-memory PR signals and `isCurrent` onto an existing
 * Managed fleet snapshot with zero Managed or GitHub network calls.
 */
export function reprojectManagedFleetLocalSignals(
  snapshot: ManagedFleetSnapshot,
  params: {
    readonly currentSessionId?: string;
    readonly localSessions?: readonly SessionCard[];
  },
): ManagedFleetSnapshot {
  if (snapshot.sessions.length === 0) return snapshot;
  const { currentSessionId, localSessions } = params;
  const sessions = snapshot.sessions.map((item) => {
    const isCurrent = Boolean(
      currentSessionId && item.sessionId === currentSessionId,
    );
    const sharedCwd = item.workspaceId
      ? snapshot.corroboratedLocalCwdByWorkspaceId.get(item.workspaceId)
      : undefined;
    if (!item.git || !sharedCwd) {
      return item.isCurrent === isCurrent ? item : { ...item, isCurrent };
    }
    const readOnlyPrs = collectBranchMatchedLocalPrs(
      sharedCwd,
      item.git.branch,
      localSessions,
    );
    const prDerived = deriveSessionPrSummary(item.sessionId, readOnlyPrs);
    return {
      ...item,
      isCurrent,
      git: {
        ...item.git,
        readOnlyPrs,
        hasPrNeedsAction: prDerived.hasPrNeedsAction,
        hasPrMergedPendingCleanup: prDerived.hasPrMergedPendingCleanup,
      },
    };
  });
  return { ...snapshot, sessions };
}

export function matchesManagedFleetSearch(
  item: ManagedFleetSessionItem,
  rawQuery: string,
): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  if (item.title.toLowerCase().includes(query)) return true;
  if (item.sessionId.toLowerCase().includes(query)) return true;
  if (item.workspaceLabel.toLowerCase().includes(query)) return true;
  if (item.workspaceId?.toLowerCase().includes(query)) return true;
  if (item.git?.branch?.toLowerCase().includes(query)) return true;
  if (item.git?.readOnlyPrs.some((pr) => `#${pr.number}`.includes(query))) {
    return true;
  }
  if (item.activity?.latestToolName?.toLowerCase().includes(query)) return true;
  if (
    item.pendingApprovals.some(
      (action) =>
        action.summary.toLowerCase().includes(query) ||
        action.toolName?.toLowerCase().includes(query),
    )
  ) {
    return true;
  }
  if (
    item.pendingQuestions.some((action) =>
      action.summary.toLowerCase().includes(query),
    )
  ) {
    return true;
  }
  return false;
}

export function matchesManagedFleetFilter(
  item: ManagedFleetSessionItem,
  filter: SessionOverviewFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'attention':
      return (
        item.status === 'needsApproval' ||
        item.status === 'askUserQuestion' ||
        item.status === 'error'
      );
    case 'error':
      return item.status === 'error';
    case 'running':
      return item.status === 'running';
    case 'background':
      return item.tasks.activeTotal > 0;
    case 'prAttention':
      return item.git?.hasPrNeedsAction === true;
    case 'prMerged':
      return item.git?.hasPrMergedPendingCleanup === true;
    case 'idle':
      return (
        item.status === 'idle' &&
        !item.tasksUnknown &&
        !item.tasks.hasMore &&
        item.tasks.activeTotal === 0 &&
        item.tasks.failedCount === 0
      );
  }
}

export function countManagedFleetFilters(
  items: readonly ManagedFleetSessionItem[],
): Record<SessionOverviewFilter, number> {
  const counts = Object.fromEntries(
    STATUS_FILTERS.map((filter) => [filter, 0]),
  ) as Record<SessionOverviewFilter, number>;
  for (const item of items) {
    for (const filter of STATUS_FILTERS) {
      if (matchesManagedFleetFilter(item, filter)) {
        counts[filter] += 1;
      }
    }
  }
  return counts;
}

export function combineOverviewFilterCounts(
  localCounts: Record<SessionOverviewFilter, number>,
  managedCounts: Record<SessionOverviewFilter, number>,
  providerFilter: FleetProviderFilter,
  hasManagedProvider: boolean,
): Record<SessionOverviewFilter, number> {
  if (!hasManagedProvider || providerFilter === 'local') return localCounts;
  if (providerFilter === 'managed') return managedCounts;
  return Object.fromEntries(
    STATUS_FILTERS.map((filter) => [
      filter,
      localCounts[filter] + managedCounts[filter],
    ]),
  ) as Record<SessionOverviewFilter, number>;
}

export function sortManagedFleetSessions(
  items: readonly ManagedFleetSessionItem[],
): ManagedFleetSessionItem[] {
  return [...items].sort((a, b) => {
    const priorityDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (priorityDiff !== 0) return priorityDiff;
    return b.updatedAt - a.updatedAt;
  });
}

async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      if (signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]!);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
  return results;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

export async function fetchManagedFleetSnapshot(
  provider: ManagedAgentProvider,
  options: FetchManagedFleetOptions = {},
): Promise<ManagedFleetSnapshot> {
  const {
    currentSessionId,
    seededWorkspaces,
    localWorkspaces = [],
    localSessions = [],
    pendingOnly,
    readLocalWorkspaceGit,
    maxEnrichedSessions = MAX_ENRICHED_MANAGED_SESSIONS,
    concurrency = MANAGED_FLEET_CONCURRENCY,
    signal,
  } = options;

  throwIfAborted(signal);
  const clientId = options.clientId ?? getManagedClientId(provider.storageKey);
  const partialWarnings: string[] = [];

  const workspaceBinding = provider.workspaceBinding;
  const [sessionPage, firstWorkspacePage] = await Promise.all([
    provider.listSessions({
      clientId,
      archiveState: 'unarchived',
      limit: MAX_MANAGED_FLEET_SESSIONS,
      signal,
    }),
    workspaceBinding
      ? workspaceBinding
          .list({ clientId, limit: 50, signal })
          .catch((error: unknown) => {
            if (isAbortError(error)) throw error;
            return undefined;
          })
      : Promise.resolve(undefined),
  ]);
  throwIfAborted(signal);

  const workspacesMap = new Map<string, ManagedAgentWorkspace>();
  for (const workspace of seededWorkspaces ?? []) {
    workspacesMap.set(workspace.workspaceId, workspace);
  }

  let workspacesIncomplete = false;
  let canImportLocalDirectory = false;

  if (workspaceBinding) {
    if (!firstWorkspacePage) {
      workspacesIncomplete = true;
    } else {
      let page = firstWorkspacePage;
      let pagesFetched = 0;
      const seenCursors = new Set<string>();
      for (;;) {
        pagesFetched += 1;
        if (page.canImportLocalDirectory === true) {
          canImportLocalDirectory = true;
        }
        for (const workspace of page.data) {
          workspacesMap.set(workspace.workspaceId, workspace);
        }
        if (page.defaultWorkspace) {
          workspacesMap.set(
            page.defaultWorkspace.workspaceId,
            page.defaultWorkspace,
          );
        }
        const nextCursor = page.nextCursor;
        if (!nextCursor) break;
        if (
          pagesFetched >= MAX_WORKSPACE_PAGES ||
          seenCursors.has(nextCursor)
        ) {
          workspacesIncomplete = true;
          break;
        }
        seenCursors.add(nextCursor);
        let nextPage: typeof page | undefined;
        try {
          nextPage = await workspaceBinding.list({
            clientId,
            limit: 50,
            cursor: nextCursor,
            signal,
          });
        } catch (error: unknown) {
          if (isAbortError(error)) throw error;
          workspacesIncomplete = true;
          break;
        }
        throwIfAborted(signal);
        if (!nextPage) {
          workspacesIncomplete = true;
          break;
        }
        page = nextPage;
      }
    }
    if (workspacesIncomplete) partialWarnings.push('workspaces');
  }

  const workspaces = [...workspacesMap.values()];
  const defaultCwdRelativeForWorkspace = (workspaceId: string): string =>
    workspacesMap.get(workspaceId)?.defaultCwdRelative?.trim() || '.';
  const sessionCwdRelative = (session: ManagedAgentSessionSummary): string =>
    session.workspace?.cwdRelative?.trim() ||
    (session.workspace?.workspaceId
      ? defaultCwdRelativeForWorkspace(session.workspace.workspaceId)
      : '.');
  const optionKey = (workspaceId: string, cwdRelative: string) =>
    `${workspaceId}\0${cwdRelative}`;

  const seenActiveSessionIds = new Set<string>();
  const activeSessions = sessionPage.sessions.filter((session) => {
    if (
      session.lifecycleStatus === 'archived' ||
      session.lifecycleStatus === 'deleted'
    ) {
      return false;
    }
    if (seenActiveSessionIds.has(session.sessionId)) return false;
    seenActiveSessionIds.add(session.sessionId);
    return true;
  });

  // Prioritize running sessions first, then most recently updated active sessions.
  const rankedForEnrichment = [...activeSessions].sort((a, b) => {
    const aRunning = isManagedSessionRunning(a.phase) ? 0 : 1;
    const bRunning = isManagedSessionRunning(b.phase) ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
  });
  const enrichedIds = new Set(
    rankedForEnrichment
      .slice(0, pendingOnly ? 0 : Math.max(0, maxEnrichedSessions))
      .map((session) => session.sessionId),
  );
  const unenrichedSessionIds = new Set(
    activeSessions
      .filter((session) => !enrichedIds.has(session.sessionId))
      .map((session) => session.sessionId),
  );

  const referencedWorkspaceIds = [
    ...new Set(
      activeSessions
        .map((session) => session.workspace?.workspaceId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const optionRequests = new Map<
    string,
    { workspaceId: string; cwdRelative: string }
  >();
  for (const workspaceId of referencedWorkspaceIds) {
    const cwdRelative = defaultCwdRelativeForWorkspace(workspaceId);
    optionRequests.set(optionKey(workspaceId, cwdRelative), {
      workspaceId,
      cwdRelative,
    });
  }
  for (const session of activeSessions) {
    const workspaceId = session.workspace?.workspaceId;
    if (!workspaceId) continue;
    const cwdRelative = sessionCwdRelative(session);
    optionRequests.set(optionKey(workspaceId, cwdRelative), {
      workspaceId,
      cwdRelative,
    });
  }

  const worktreeBySessionId = new Map<string, ManagedSessionWorktree>();
  const workspaceOptionsByKey = new Map<
    string,
    ManagedSessionWorktreeOptions
  >();

  if (
    !pendingOnly &&
    provider.sessionWorktrees &&
    referencedWorkspaceIds.length > 0
  ) {
    const worktreesApi = provider.sessionWorktrees;
    let worktreeWarned = false;
    await runBounded(
      referencedWorkspaceIds,
      concurrency,
      signal,
      async (workspaceId) => {
        try {
          const listRes = await worktreesApi.list(workspaceId, {
            clientId,
            signal,
          });
          for (const wt of listRes.data) {
            if (
              wt.state !== 'removed' ||
              !worktreeBySessionId.has(wt.sessionId)
            ) {
              worktreeBySessionId.set(wt.sessionId, wt);
            }
          }
        } catch (error: unknown) {
          if (isAbortError(error)) throw error;
          worktreeWarned = true;
        }
      },
    );
    await runBounded(
      [...optionRequests.values()],
      concurrency,
      signal,
      async (request) => {
        try {
          const optionsRes = await worktreesApi.options(request, {
            clientId,
            signal,
          });
          workspaceOptionsByKey.set(
            optionKey(request.workspaceId, request.cwdRelative),
            optionsRes,
          );
        } catch (error: unknown) {
          if (isAbortError(error)) throw error;
          worktreeWarned = true;
        }
      },
    );
    if (worktreeWarned) partialWarnings.push('worktrees');
  }
  throwIfAborted(signal);

  const defaultOptionsById = new Map<string, ManagedSessionWorktreeOptions>();
  for (const workspaceId of referencedWorkspaceIds) {
    const optionsRes = workspaceOptionsByKey.get(
      optionKey(workspaceId, defaultCwdRelativeForWorkspace(workspaceId)),
    );
    if (optionsRes) defaultOptionsById.set(workspaceId, optionsRes);
  }

  // Optional fusion-mode read-only local git probe, deduplicated per candidate cwd
  // and invoked ONLY for uniquely candidate-matched local workspaces (zero GitHub API).
  const localGitByCwd = new Map<string, DaemonWorkspaceGitStatus>();
  let localGitWarned = false;
  if (!pendingOnly && readLocalWorkspaceGit && localWorkspaces.length > 0) {
    const candidateCwds = new Set<string>();
    for (const workspaceId of referencedWorkspaceIds) {
      const workspace = workspacesMap.get(workspaceId);
      if (!workspace) continue;
      const preMatch = findSharedLocalWorkspaceCandidate({
        workspace,
        allManagedWorkspaces: workspaces,
        localWorkspaces,
        canImportLocalDirectory,
        managedWorkspaceSetComplete: !workspacesIncomplete,
        managedWorktreeOptions: defaultOptionsById.get(workspaceId),
      });
      if (preMatch) candidateCwds.add(preMatch.cwd);
    }
    if (candidateCwds.size > 0) {
      await runBounded([...candidateCwds], concurrency, signal, async (cwd) => {
        try {
          const gitStatus = await readLocalWorkspaceGit(cwd, signal);
          if (gitStatus) {
            localGitByCwd.set(cwd, gitStatus);
          } else {
            localGitWarned = true;
          }
        } catch (error: unknown) {
          if (isAbortError(error)) throw error;
          localGitWarned = true;
        }
      });
    }
  }
  if (localGitWarned) partialWarnings.push('localGit');
  throwIfAborted(signal);

  // Pending approvals/questions are cheap and safety-critical, so they are
  // fetched for every active session. Tasks and activity stay capped per refresh.
  const responseAtStart = currentResponseSequence();
  const actionsBySessionId = new Map<string, ManagedAgentPendingAction[]>();
  const tasksBySessionId = new Map<string, ManagedTaskPage>();
  const activityBySessionId = new Map<
    string,
    components['schemas']['ManagedDiagnosticActivityPage']
  >();

  let actionsWarned = Boolean(
    pendingOnly &&
      activeSessions.some(
        (session) =>
          session.lifecycleStatus !== 'closed' &&
          (!provider.actions || session.capabilities.actions !== true),
      ),
  );
  let tasksWarned = false;
  let activityWarned = false;

  const actionSessions = activeSessions.filter(
    (session) =>
      provider.actions &&
      session.lifecycleStatus !== 'closed' &&
      session.capabilities.actions === true,
  );
  const actionsApi = provider.actions;
  function acceptTarget(
    sessionId: string,
    includeChildren: boolean | undefined,
    actions: ManagedAgentPendingAction[] | undefined,
  ) {
    throwIfAborted(signal);
    try {
      if (!Array.isArray(actions)) {
        actionsWarned = true;
        return;
      }
      recordExpiredDecisions(
        provider,
        actions,
        includeChildren ? undefined : sessionId,
      );
      actionsBySessionId.set(sessionId, actions);
    } catch {
      actionsWarned = true;
    }
  }
  if (actionsApi && actionSessions.length > 0) {
    const groups: ManagedAgentSessionSummary[][] = [];
    let batch: ManagedAgentSessionSummary[] = [];
    const seen = new Set<string>();
    for (const session of actionSessions) {
      if (seen.has(session.sessionId)) continue;
      seen.add(session.sessionId);
      if (
        !actionsApi.listPendingBatch ||
        session.capabilities.actionQueryBatch !== true
      ) {
        groups.push([session]);
        continue;
      }
      if (batch.length === 10) batch = [];
      if (!batch.length) groups.push(batch);
      batch.push(session);
    }
    await runBounded(groups, concurrency, signal, async (group) => {
      const targets = group.map(({ sessionId, capabilities }) => ({
        sessionId,
        ...(capabilities.childAgents === true ? { includeChildren: true } : {}),
      }));
      try {
        if (
          actionsApi.listPendingBatch &&
          group[0]!.capabilities.actionQueryBatch === true
        ) {
          const results = await actionsApi.listPendingBatch(targets, {
            clientId,
            signal,
          });
          for (const { sessionId, includeChildren } of targets) {
            acceptTarget(sessionId, includeChildren, results.get(sessionId));
          }
        } else {
          const { sessionId, ...scope } = targets[0]!;
          acceptTarget(
            sessionId,
            scope.includeChildren,
            await actionsApi.listPending(sessionId, {
              clientId,
              ...scope,
              signal,
            }),
          );
        }
      } catch (error: unknown) {
        if (isAbortError(error)) throw error;
        actionsWarned = true;
      }
    });
  }
  throwIfAborted(signal);

  const sessionsToEnrich = activeSessions.filter((session) =>
    enrichedIds.has(session.sessionId),
  );
  await runBounded(sessionsToEnrich, concurrency, signal, async (session) => {
    const running = isManagedSessionRunning(session.phase);
    const [taskPage, activityPage] = await Promise.all([
      provider.tasks && session.capabilities.tasks === true
        ? provider.tasks
            .list(session.sessionId, { clientId, limit: 50, signal })
            .catch((error: unknown) => {
              if (isAbortError(error)) throw error;
              tasksWarned = true;
              return undefined;
            })
        : Promise.resolve(undefined),
      running &&
      provider.diagnostics?.listActivity &&
      session.capabilities.diagnostics === true
        ? provider.diagnostics
            .listActivity(session.sessionId, {
              clientId,
              kind: 'tools',
              limit: 5,
              signal,
            })
            .catch((error: unknown) => {
              if (isAbortError(error)) throw error;
              activityWarned = true;
              return undefined;
            })
        : Promise.resolve(undefined),
    ]);
    if (taskPage) {
      tasksBySessionId.set(session.sessionId, taskPage);
    }
    if (activityPage) {
      activityBySessionId.set(session.sessionId, activityPage);
    }
  });
  throwIfAborted(signal);

  if (actionsWarned) partialWarnings.push('actions');
  if (tasksWarned) partialWarnings.push('tasks');
  if (activityWarned) partialWarnings.push('activity');

  const workspaceLabelFor = (session: ManagedAgentSessionSummary): string => {
    const workspaceId = session.workspace?.workspaceId;
    const workspace = workspaceId ? workspacesMap.get(workspaceId) : undefined;
    return sanitizeSingleLine(workspace?.displayName, 80) || workspaceId || '';
  };
  const nowMs = Date.now();
  const normalizedActionsBySessionId = new Map<
    string,
    ManagedFleetPendingItem[]
  >();
  const preferredActionByKey = new Map<string, ManagedFleetPendingItem>();
  for (const session of activeSessions) {
    let normalized: ManagedFleetPendingItem[];
    try {
      normalized = normalizeManagedPendingActions(
        session,
        workspaceLabelFor(session),
        filterPendingResponses(
          provider,
          actionsBySessionId.get(session.sessionId) ?? [],
          responseAtStart,
        ),
        nowMs,
      );
    } catch {
      if (!partialWarnings.includes('actions')) partialWarnings.push('actions');
      continue;
    }
    normalizedActionsBySessionId.set(session.sessionId, normalized);
    for (const action of normalized) {
      const key = managedFleetActionKey(action);
      const current = preferredActionByKey.get(key);
      if (!current || (current.isChildSession && !action.isChildSession)) {
        preferredActionByKey.set(key, action);
      }
    }
  }

  const pendingQueue: ManagedFleetPendingItem[] = [];
  const corroboratedLocalCwdByWorkspaceId = new Map<string, string>();
  const items: ManagedFleetSessionItem[] = activeSessions.map((session) => {
    const workspaceId = session.workspace?.workspaceId;
    const workspace = workspaceId ? workspacesMap.get(workspaceId) : undefined;
    const resolvedWorkspaceLabel = workspaceLabelFor(session);
    const normalizedActions = (
      normalizedActionsBySessionId.get(session.sessionId) ?? []
    ).filter(
      (action) =>
        preferredActionByKey.get(managedFleetActionKey(action)) === action,
    );
    const pendingApprovals = normalizedActions.filter(
      (item) => item.kind === 'approval',
    );
    const pendingQuestions = normalizedActions.filter(
      (item) => item.kind === 'question',
    );
    pendingQueue.push(...normalizedActions);

    const taskPage = tasksBySessionId.get(session.sessionId);
    const tasks = summarizeManagedTasks(taskPage);
    const tasksUnknown =
      session.capabilities.tasks === true && taskPage === undefined;
    const activity = summarizeManagedActivity(
      activityBySessionId.get(session.sessionId),
    );
    const status = deriveManagedFleetStatus(
      session,
      pendingApprovals,
      pendingQuestions,
      tasks,
    );

    const cwdRelative = sessionCwdRelative(session);
    const workspaceOptions = workspaceId
      ? workspaceOptionsByKey.get(optionKey(workspaceId, cwdRelative))
      : undefined;
    const workspaceDefaultOptions = workspaceId
      ? defaultOptionsById.get(workspaceId)
      : undefined;
    const sharedLocalWorkspace = workspace
      ? resolveSharedLocalWorkspace({
          workspace,
          allManagedWorkspaces: workspaces,
          localWorkspaces,
          canImportLocalDirectory,
          managedWorkspaceSetComplete: !workspacesIncomplete,
          managedWorktreeOptions: workspaceDefaultOptions,
          localGitByCwd,
        })
      : undefined;
    if (workspaceId && sharedLocalWorkspace) {
      corroboratedLocalCwdByWorkspaceId.set(
        workspaceId,
        sharedLocalWorkspace.cwd,
      );
    }
    const sharedLocalGit = sharedLocalWorkspace
      ? localGitByCwd.get(sharedLocalWorkspace.cwd)
      : undefined;

    const git = resolveManagedGitSignal({
      session,
      workspaceWorktree: worktreeBySessionId.get(session.sessionId),
      workspaceOptions,
      sharedLocalWorkspace,
      sharedLocalGit,
      localSessions,
    });

    const recovery = session.recovery
      ? {
          state: session.recovery.state,
          reasonCode: sanitizeSingleLine(session.recovery.reasonCode, 80) || '',
          nextTurnAllowed: session.recovery.nextTurnAllowed,
        }
      : undefined;

    return {
      provider: 'managed',
      sessionId: session.sessionId,
      title: sanitizeSingleLine(session.title, 120) || session.sessionId,
      workspaceId,
      workspaceLabel: resolvedWorkspaceLabel,
      cwdRelative:
        session.workspace?.cwdRelative && session.workspace.cwdRelative !== '.'
          ? sanitizeSingleLine(session.workspace.cwdRelative, 120)
          : undefined,
      phase: session.phase,
      lifecycleStatus: session.lifecycleStatus,
      status,
      updatedAt: session.updatedAt || session.createdAt,
      createdAt: session.createdAt,
      pendingApprovals,
      pendingQuestions,
      tasks,
      tasksUnknown,
      activity,
      git,
      recovery,
      failureMessage:
        sanitizeSingleLine(session.failure?.message, 140) || undefined,
      isCurrent: Boolean(
        currentSessionId && session.sessionId === currentSessionId,
      ),
    };
  });

  const sortedSessions = sortManagedFleetSessions(items);
  pendingQueue.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'approval' ? -1 : 1;
    return a.createdAt - b.createdAt;
  });

  return {
    sessions: sortedSessions,
    pendingQueue,
    workspaces,
    corroboratedLocalCwdByWorkspaceId,
    canImportLocalDirectory,
    enrichedSessionCount: sessionsToEnrich.length,
    unenrichedSessionIds,
    truncated: Boolean(sessionPage.nextCursor),
    partialWarnings,
  };
}
