/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  preflightMergeConflicts,
  type GitConflictPreflightResult,
} from '@qwen-code/qwen-code-core/utils/git-conflict-preflight.js';
import { fetchGitRemotes } from '@qwen-code/qwen-code-core/utils/git-remotes.js';
import { buildPrConflictResolutionPrompt } from '@qwen-code/qwen-code-core/utils/pr-conflict-prompt.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  AutofixConcurrencyGate,
  type AutofixFleetCollisionGroupSummary,
  type AutofixGateEnqueueResult,
  type AutofixGateLease,
} from './autofix-concurrency-gate.js';
import {
  formatPostMergeCloseoutDetails,
  runAutofixPostMergeCloseout,
  type AutofixPostMergeCloseoutReport,
  type UnresolvedReviewThreadsFetchResult,
} from './autofix-post-merge-closeout.js';
import type { AuditAvailableModelsSnapshot } from './autofix-audit-model-router.js';
import {
  AutofixPostFixAuditPipeline,
  formatAuditFindingsFixPrompt,
  type AuditSessionRunner,
  type AutofixAuditEvent,
  type AutofixAuditPipelineSnapshot,
  type AutofixAuditScheduleTarget,
  type ObserveAuditOutcome,
} from './autofix-post-fix-audit.js';
import {
  DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
  type AutofixPrConfig,
} from './pr-watch-config.js';
import type { RepairModelApplyResult } from './pr-repair-model-router.js';
import type {
  PrWatchAuditState,
  PrWatchIdentity,
  PrWatchPendingEntry,
  PrWatchState,
} from './pr-watch-store.js';
import type { SessionArchiveCoordinator } from './session-archive.js';

export type AutofixCentralEventReason =
  | 'ci_failure'
  | 'merge_conflict'
  | 'head_change'
  | 'review_change'
  | 'state_change'
  | 'merge_queue_removed'
  | 'audit_findings';

export interface AutofixCentralEvent {
  prKey: string;
  prNumber: number;
  prUrl: string;
  host: string;
  repo: string;
  sessionId: string;
  workspaceCwd: string;
  worktreePath?: string;
  reason: AutofixCentralEventReason;
  fingerprint: string;
  batchKeys?: string[];
  summary: string;
  /** Optional pre-formatted bounded prompt for `audit_findings` repair rounds. */
  auditFindingsPrompt?: string;
  headSha?: string;
  headRefName?: string;
  baseRefName?: string;
  prState?: 'open' | 'merged' | 'closed';
  detectedAt: string;
}

export type CentralDriverRefusalCode =
  | 'workspace_not_found'
  | 'workspace_untrusted'
  | 'workspace_draining'
  | 'workspace_removed'
  | 'workspace_runtime_unavailable'
  | 'session_dormant';

export type CentralDriverRuntimeResolution =
  | { kind: 'ok'; runtime: WorkspaceRuntime }
  | { kind: 'refused'; code: CentralDriverRefusalCode; message: string };

export type CentralDriverWakeOutcome =
  | { kind: 'restored'; release: () => Promise<void> }
  | { kind: 'gone' }
  | { kind: 'unavailable' };

export interface CentralDriverPromptDeliveryResult {
  deduplicated: boolean;
  /** Resolves once the admitted turn settles so the gate bounds full rounds. */
  settled?: Promise<void>;
  failed?: () => boolean;
  cancelled?: () => boolean;
}

export interface AutofixCentralDriverDeps {
  config: AutofixPrConfig;
  gate?: AutofixConcurrencyGate;
  resolveWorkspaceRuntime: (
    workspaceCwd: string,
  ) => CentralDriverRuntimeResolution;
  isSessionLive: (runtime: WorkspaceRuntime, sessionId: string) => boolean;
  /** Mirrors `serve.sessionPrWatch.wakeDormant` (default true). */
  wakeDormant?: boolean;
  wakeSession: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<CentralDriverWakeOutcome>;
  deliverPrompt: (input: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    promptText: string;
    idempotencyKey: string;
    assertCurrent?: () => void;
    prUrl?: string;
  }) => Promise<CentralDriverPromptDeliveryResult>;
  archiveCoordinator?: () => SessionArchiveCoordinator | undefined;
  ghCwd?: string;
  listUnresolvedReviewThreads?: (input: {
    prUrl: string;
    cwd: string;
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
  }) => Promise<UnresolvedReviewThreadsFetchResult>;
  onCloseoutComplete?: (report: AutofixPostMergeCloseoutReport) => void;
  onSessionGone?: (sessionId: string, prKey: string) => void;
  runReadOnlyAuditSession?: AuditSessionRunner;
  listAuditAvailableModels?: (
    runtime: WorkspaceRuntime,
  ) => Promise<AuditAvailableModelsSnapshot | undefined>;
  persistAuditState?: (
    identity: PrWatchIdentity,
    audit: PrWatchAuditState | undefined,
  ) => Promise<void>;
  onAuditEvent?: (event: AutofixAuditEvent) => void;
  preCompressSession?: (input: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    workspaceCwd: string;
    prKey: string;
  }) => Promise<unknown>;
  applyRepairModel?: (input: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    prKey: string;
    prUrl?: string;
  }) => Promise<RepairModelApplyResult>;
  recordRepairOutcome?: (
    prKey: string,
    outcome: 'succeeded' | 'failed',
  ) => void;
  now?: () => number;
  log?: (message: string) => void;
}

export type AutofixCentralSubmitResult =
  | { status: 'disabled' }
  | { status: 'already_delivered' }
  | { status: 'refused'; code: CentralDriverRefusalCode; message: string }
  | {
      status: 'closeout_dispatched';
      done: Promise<AutofixPostMergeCloseoutReport | undefined>;
    }
  | {
      status: 'started' | 'queued' | 'deduplicated' | 'disposed';
      gateResult: AutofixGateEnqueueResult;
    };

export interface AutofixPrWatchStateRecipient {
  sessionId: string;
  workspaceCwd: string;
  url: string;
  worktreePath?: string;
}

export interface AutofixPrWatchStateObservation {
  strict?: boolean;
  state: PrWatchState;
  recipient: AutofixPrWatchStateRecipient;
  pending: readonly PrWatchPendingEntry[];
}

export interface AutofixWatchObservationOutcome {
  /** Pending entry keys accepted/handled by the central driver (record delivered, skip legacy delivery). */
  handledPendingKeys: Set<string>;
  /** Pending entry keys transiently deferred by the central driver (keep in pending, skip legacy delivery). */
  deferredPendingKeys: Set<string>;
  /** Pending entry keys permanently refused by the central driver (drop without legacy fallback). */
  suppressedPendingKeys: Set<string>;
  reviewTriggered: boolean;
}

interface ReviewCursorSnapshot {
  reviewDecision?: string;
  /**
   * Positive count only: production persists `undefined` both for "never
   * learned" and for an observed zero, so the cursor must not synthesize 0.
   */
  unresolvedReviewThreads?: number;
  digest: string;
}

const MAX_DELIVERED_FINGERPRINTS = 4096;
const MAX_REVIEW_CURSORS = 2048;
const MAX_CLOSED_OUT_PRS = 2048;
const MAX_GONE_SESSIONS = 512;
const SESSION_GONE_REJOIN_MS = 60 * 60 * 1000;

const TRANSIENT_REFUSAL_CODES: ReadonlySet<CentralDriverRefusalCode> = new Set([
  'workspace_draining',
  'workspace_runtime_unavailable',
  'session_dormant',
]);

function isTransientRefusal(code: CentralDriverRefusalCode): boolean {
  return TRANSIENT_REFUSAL_CODES.has(code);
}

/**
 * Strictly resolves an active, trusted workspace runtime for `workspaceCwd`.
 * Never falls back to `registry.primary` for unknown, untrusted, draining,
 * transitioning, blocked, or removed workspaces.
 */
export function resolveStrictWorkspaceRuntime(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
): CentralDriverRuntimeResolution {
  const entry = registry.getEntryByWorkspaceCwd(workspaceCwd);
  if (!entry) {
    return {
      kind: 'refused',
      code: 'workspace_not_found',
      message: `Workspace is not registered: ${workspaceCwd}`,
    };
  }
  if (entry.state === 'removed') {
    return {
      kind: 'refused',
      code: 'workspace_removed',
      message: `Workspace has been removed: ${workspaceCwd}`,
    };
  }
  if (entry.state === 'draining') {
    return {
      kind: 'refused',
      code: 'workspace_draining',
      message: `Workspace is draining: ${workspaceCwd}`,
    };
  }
  if (entry.state !== 'active' || !entry.current) {
    return {
      kind: 'refused',
      code: 'workspace_runtime_unavailable',
      message: `Workspace runtime is not active (state=${entry.state}): ${workspaceCwd}`,
    };
  }
  const runtime = entry.current.runtime;
  if (entry.current.guard.closed || runtime.generationGuard?.closed) {
    return {
      kind: 'refused',
      code: 'workspace_runtime_unavailable',
      message: `Workspace runtime generation is closed: ${workspaceCwd}`,
    };
  }
  if (!runtime.trusted) {
    return {
      kind: 'refused',
      code: 'workspace_untrusted',
      message: `Workspace is untrusted: ${workspaceCwd}`,
    };
  }
  return { kind: 'ok', runtime };
}

export function canonicalPrKey(pr: {
  host: string;
  repo: string;
  number: number;
}): string {
  return `${pr.host.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
}

export function computeReviewCursor(state: PrWatchState): ReviewCursorSnapshot {
  const reviewDecision = state.reviewDecision;
  const rawUnresolved = state.unresolvedReviewThreads;
  const unresolvedReviewThreads =
    typeof rawUnresolved === 'number' &&
    Number.isFinite(rawUnresolved) &&
    rawUnresolved > 0
      ? rawUnresolved
      : undefined;
  const payload = JSON.stringify([
    reviewDecision ?? null,
    unresolvedReviewThreads ?? null,
  ]);
  const digest = createHash('sha256')
    .update(payload)
    .digest('hex')
    .slice(0, 16);
  return {
    reviewDecision,
    unresolvedReviewThreads,
    digest,
  };
}

/**
 * Substantive review deltas only. A bare timestamp/comment-id change is not
 * actionable: the observation re-stamps `commentsChangedAt` on unstable comment
 * samples (including the round's own posted comment) and the store omits a
 * zero/unknown thread count, so those signals either self-trigger or fire on
 * pre-existing threads learned on the first successful read.
 */
function hasActionableReviewDelta(
  previous: ReviewCursorSnapshot,
  next: ReviewCursorSnapshot,
): boolean {
  if (
    next.reviewDecision === 'changes_requested' &&
    previous.reviewDecision !== 'changes_requested'
  ) {
    return true;
  }
  if (
    previous.unresolvedReviewThreads !== undefined &&
    next.unresolvedReviewThreads !== undefined &&
    next.unresolvedReviewThreads > previous.unresolvedReviewThreads
  ) {
    return true;
  }
  return false;
}

function normalizeRepositoryHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

function parsePrRepositoryFromUrl(
  prUrl: string,
): { host: string; repoPath: string } | undefined {
  try {
    const url = new URL(prUrl);
    const match = /^\/([^/]+)\/([^/]+)\/pull\/\d+(?:\/.*)?$/i.exec(
      url.pathname,
    );
    if (!match?.[1] || !match[2]) return undefined;
    return {
      host: normalizeRepositoryHost(url.hostname),
      repoPath: `${match[1]}/${match[2]}`.toLowerCase().replace(/\.git$/i, ''),
    };
  } catch {
    return undefined;
  }
}

function parseRemoteRepositoryUrl(
  fetchUrl: string,
): { host: string; repoPath: string } | undefined {
  const trimmed = fetchUrl.trim();
  if (!trimmed) return undefined;
  let host: string;
  let repoPath: string;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      host = normalizeRepositoryHost(url.hostname);
      repoPath = url.pathname.replace(/^\/+/, '');
    } catch {
      return undefined;
    }
  } else {
    const match = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
    if (!match?.[1] || !match[2]) return undefined;
    host = normalizeRepositoryHost(match[1]);
    repoPath = match[2].replace(/^\/+/, '');
  }
  repoPath = repoPath.replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!host || !repoPath) return undefined;
  return { host, repoPath: repoPath.toLowerCase() };
}

async function resolveAutofixConflictBaseRefs(
  event: AutofixCentralEvent,
  env: NodeJS.ProcessEnv | undefined,
): Promise<string[]> {
  if (!event.baseRefName) return [];
  const target = parsePrRepositoryFromUrl(event.prUrl);
  if (!target) return [];
  const remotes = await fetchGitRemotes(
    event.worktreePath ?? event.workspaceCwd,
    env,
  );
  const candidates: string[] = [];
  for (const remote of remotes) {
    const preferredFetchUrl =
      typeof remote.effectiveFetchUrl === 'string' &&
      remote.effectiveFetchUrl.trim()
        ? remote.effectiveFetchUrl
        : remote.fetchUrl;
    if (!preferredFetchUrl) continue;
    const parsed = parseRemoteRepositoryUrl(preferredFetchUrl);
    if (
      parsed !== undefined &&
      parsed.host === target.host &&
      parsed.repoPath === target.repoPath
    ) {
      candidates.push(`refs/remotes/${remote.name}/${event.baseRefName}`);
    }
  }
  return candidates;
}

function matchesPreflightHeadSha(
  actual: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected) return false;
  const first = typeof actual === 'string' ? actual.trim() : '';
  const second = expected.trim();
  if (!first || !second) return false;
  const hexShaRe = /^[0-9a-f]{7,64}$/i;
  if (!hexShaRe.test(first) || !hexShaRe.test(second)) return false;
  const actualLower = first.toLowerCase();
  const expectedLower = second.toLowerCase();
  return (
    actualLower.startsWith(expectedLower) ||
    expectedLower.startsWith(actualLower)
  );
}

export function formatAutofixCentralPrompt(
  event: AutofixCentralEvent,
  preflight?: GitConflictPreflightResult,
  resolvedBaseRef?: string,
): string {
  if (event.reason === 'audit_findings' && event.auditFindingsPrompt) {
    return event.auditFindingsPrompt;
  }
  if (event.reason === 'merge_conflict') {
    const headMatches = matchesPreflightHeadSha(
      preflight?.headSha,
      event.headSha,
    );
    const trustedPreflight =
      resolvedBaseRef && headMatches ? preflight : undefined;
    const trustedBaseRef =
      resolvedBaseRef && headMatches ? resolvedBaseRef : undefined;
    const header = [
      `[Daemon Central PR Watch] Actionable update detected for ${event.prKey} (${event.prUrl}).`,
      `Reason: ${event.reason}`,
      ...(event.headSha ? [`Head SHA: ${event.headSha}`] : []),
      `Summary: ${event.summary}`,
      '',
      buildPrConflictResolutionPrompt(
        {
          number: event.prNumber,
          url: event.prUrl,
          headRefName: event.headRefName?.trim() || trustedPreflight?.headRef,
          baseRefName: trustedBaseRef ?? event.baseRefName,
          ...(trustedBaseRef ? { baseRefResolved: true } : {}),
          ...(trustedPreflight && 'behindCount' in trustedPreflight
            ? { behindCount: trustedPreflight.behindCount }
            : {}),
          ...(trustedPreflight?.partialCloneFilter
            ? { partialCloneFilter: trustedPreflight.partialCloneFilter }
            : {}),
          ...(trustedPreflight?.status === 'conflicting'
            ? {
                conflictedFiles: trustedPreflight.conflictedFiles,
                conflictedFilesTotal: trustedPreflight.totalConflictedFiles,
                conflictedFilesTruncated: trustedPreflight.truncated,
              }
            : {}),
          ...(trustedPreflight?.status === 'unavailable' &&
          trustedPreflight.reason === 'shallow_unrelated_histories'
            ? { shallowUnrelatedHistories: true }
            : {}),
        },
        'en',
      ),
      '',
      'Run this as one bounded autofix round and report status. Do not create a recurring keepalive cron; the daemon central PR watch scheduler owns ongoing monitoring.',
    ];
    return header.join('\n');
  }
  const lines = [
    `[Daemon Central PR Watch] Actionable update detected for ${event.prKey} (${event.prUrl}).`,
    `Reason: ${event.reason}`,
    ...(event.headSha ? [`Head SHA: ${event.headSha}`] : []),
    `Summary: ${event.summary}`,
    '',
    'Run one bounded autofix round for this pull request (inspect the failure/conflict/review change, apply fixes if needed, verify, and report status). Do not create a recurring keepalive cron; the daemon central PR watch scheduler owns ongoing monitoring.',
  ];
  return lines.join('\n');
}

function formatMergedNotificationPrompt(input: {
  prKey: string;
  prUrl: string;
  headSha?: string;
  report?: AutofixPostMergeCloseoutReport;
}): string {
  const lines = [
    `[Daemon Central PR Watch] Pull request merged: ${input.prKey} (${input.prUrl}).`,
    ...(input.headSha ? [`Merged head SHA: ${input.headSha}`] : []),
    '',
    input.report
      ? formatPostMergeCloseoutDetails(input.report)
      : 'Post-merge closeout report was already recorded.',
    '',
    'This is a post-merge notification only; do not start another autofix round.',
  ];
  return lines.join('\n');
}

function roundScope(
  prKey: string,
  recipient: Pick<AutofixCentralEvent, 'workspaceCwd' | 'sessionId'>,
  task?: string,
): string {
  return JSON.stringify([
    prKey,
    recipient.workspaceCwd,
    recipient.sessionId,
    task,
  ]);
}

function buildIdempotencyKey(dedupeKey: string): string {
  const digest = createHash('sha256').update(dedupeKey).digest('hex');
  return `autofix-central:${digest}`;
}

function mergedNotificationMarker(
  prKey: string,
  sessionId: string,
  headSha?: string,
): string {
  return `${prKey}\u0000${sessionId}\u0000merged\u0000${headSha ?? ''}`;
}

function buildMergedNotificationIdempotencyKey(
  prKey: string,
  sessionId: string,
  headSha?: string,
): string {
  const digest = createHash('sha256')
    .update(mergedNotificationMarker(prKey, sessionId, headSha))
    .digest('hex');
  return `autofix-central-merged:${digest}`;
}

function rememberBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Daemon-side central PR watch driver.
 *
 * Consumes batched PR observation/drain state without pinning resident per-PR
 * cron sessions. Actionable changes flow through `AutofixConcurrencyGate`,
 * enforce strict workspace trust and active runtime isolation (never falling
 * back to primary), wake dormant sessions on demand, deliver idempotent prompts,
 * and trigger post-merge closeout on merged PRs without blocking the drain
 * tick on slow GitHub/git work.
 */
export class AutofixCentralDriver {
  readonly gate: AutofixConcurrencyGate;
  private readonly auditPipeline: AutofixPostFixAuditPipeline;
  private readonly config: AutofixPrConfig;
  private readonly deps: AutofixCentralDriverDeps;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private wakeDormant: boolean;

  private readonly deliveredFingerprints = new Map<string, number>();
  private readonly reviewCursors = new Map<string, ReviewCursorSnapshot>();
  private readonly closedOutPrKeys = new Map<string, number>();
  private readonly lastCloseoutReports = new Map<
    string,
    AutofixPostMergeCloseoutReport
  >();
  private readonly inFlightCloseouts = new Map<
    string,
    Promise<AutofixPostMergeCloseoutReport | undefined>
  >();
  private readonly goneSessions = new Map<string, number>();
  private readonly lastObserved = new Map<
    string,
    {
      state: PrWatchState;
      recipient: AutofixPrWatchStateRecipient;
      strict?: boolean;
    }
  >();
  private collisionGroupByPrKey = new Map<string, string>();

  constructor(deps: AutofixCentralDriverDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.wakeDormant = deps.wakeDormant !== false;
    this.gate =
      deps.gate ??
      new AutofixConcurrencyGate({
        maxConcurrentRounds: deps.config.maxConcurrentRounds,
        centralDriverEnabled: deps.config.centralDriver,
        now: this.now,
        onLeaseExpired: (entry) => {
          this.log(
            `Autofix central driver: lease expired for ${entry.prKey} (session ${entry.sessionId}); slot released`,
          );
        },
        onRunnerError: (entry, error) => {
          this.log(
            `Autofix central driver: round failed for ${entry.prKey}: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      });
    this.gate.setCentralDriverEnabled(deps.config.centralDriver);
    this.auditPipeline = new AutofixPostFixAuditPipeline({
      config: deps.config.audit ?? DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
      resolveWorkspaceRuntime: deps.resolveWorkspaceRuntime,
      ...(deps.runReadOnlyAuditSession
        ? { runReadOnlyAuditSession: deps.runReadOnlyAuditSession }
        : {}),
      ...(deps.listAuditAvailableModels
        ? { listAvailableModels: deps.listAuditAvailableModels }
        : {}),
      ...(deps.persistAuditState
        ? { persistAuditState: deps.persistAuditState }
        : {}),
      ...(deps.onAuditEvent ? { onAuditEvent: deps.onAuditEvent } : {}),
      onFindingsFixRequest: (request) => {
        const result = this.submitEvent({
          prKey: request.prKey,
          prNumber: request.identity.number,
          prUrl: request.prUrl,
          host: request.identity.host,
          repo: request.identity.repo,
          sessionId: request.sessionId,
          workspaceCwd: request.workspaceCwd,
          ...(request.worktreePath
            ? { worktreePath: request.worktreePath }
            : {}),
          reason: 'audit_findings',
          fingerprint: `audit_findings:${request.headSha}:r${request.round}`,
          summary: request.summary,
          auditFindingsPrompt: formatAuditFindingsFixPrompt(request),
          headSha: request.headSha,
          ...(request.headRefName ? { headRefName: request.headRefName } : {}),
          ...(request.baseRefName ? { baseRefName: request.baseRefName } : {}),
          prState: 'open',
          detectedAt: new Date(this.now()).toISOString(),
        });
        if (
          result.status === 'started' ||
          result.status === 'queued' ||
          result.status === 'deduplicated' ||
          result.status === 'already_delivered'
        ) {
          return { accepted: true };
        }
        return {
          accepted: false,
          reason:
            result.status === 'refused'
              ? `${result.code}: ${result.message}`
              : result.status,
        };
      },
      now: this.now,
      log: this.log,
    });
  }

  isEnabled(): boolean {
    return this.config.centralDriver;
  }

  /** Updates dormant-session wake behavior when `serve.sessionPrWatch.wakeDormant` hot-reloads. */
  setWakeDormant(wakeDormant: boolean): void {
    this.wakeDormant = wakeDormant !== false;
  }

  /** Read-only audit state for a single canonical `prKey` (for Fleet views). */
  getAuditState(prKey: string): PrWatchAuditState | undefined {
    return this.auditPipeline.getAuditState(prKey);
  }

  /** Read-only snapshot of post-fix audit pipeline status across watched PRs. */
  getAuditSnapshot(): AutofixAuditPipelineSnapshot {
    return this.auditPipeline.getSnapshot();
  }

  /** Latest observed watch state + recipient for a canonical `prKey`. */
  getObservedPrWatch(prKey: string):
    | {
        state: PrWatchState;
        recipient: AutofixPrWatchStateRecipient;
        strict?: boolean;
      }
    | undefined {
    return this.lastObserved.get(prKey);
  }

  /** Updates detected hotspot collision clusters on both driver and gate. */
  updateHotspotCollisions(
    groupKeyByPrKey: ReadonlyMap<string, string>,
    collisionGroups: readonly AutofixFleetCollisionGroupSummary[],
  ): void {
    this.collisionGroupByPrKey = new Map(groupKeyByPrKey);
    this.gate.setCollisionGroups(collisionGroups);
  }

  /** Requests an on-demand post-fix audit via the underlying audit pipeline. */
  triggerManualAudit(
    input: AutofixAuditScheduleTarget & { readonly force: boolean },
  ): ObserveAuditOutcome {
    return this.auditPipeline.triggerManualAudit(input);
  }

  /** Waits until all active/queued audits and persistence writes settle. */
  waitForAuditIdle(): Promise<void> {
    return this.auditPipeline.waitForIdle();
  }

  /** True while a session recently failed with a permanent-gone wake outcome. */
  isSessionGone(sessionId: string): boolean {
    const at = this.goneSessions.get(sessionId);
    if (at === undefined) return false;
    if (this.now() - at >= SESSION_GONE_REJOIN_MS) {
      this.goneSessions.delete(sessionId);
      return false;
    }
    return true;
  }

  private isConfigured(): boolean {
    return this.config.configured !== false;
  }

  private markSessionGone(sessionId: string, prKey: string): void {
    rememberBounded(
      this.goneSessions,
      sessionId,
      this.now(),
      MAX_GONE_SESSIONS,
    );
    this.deps.onSessionGone?.(sessionId, prKey);
  }

  private closeoutKey(prKey: string, workspaceCwd: string): string {
    return `${prKey}\u0000${workspaceCwd}`;
  }

  private isCloseoutDone(prKey: string, workspaceCwd: string): boolean {
    return this.closedOutPrKeys.has(this.closeoutKey(prKey, workspaceCwd));
  }

  private enqueueEvent(
    request: {
      prKey: string;
      sessionId: string;
      workspaceCwd: string;
      reason: string;
    },
    runner: (lease: AutofixGateLease) => Promise<void>,
  ): AutofixCentralSubmitResult {
    const collisionGroupKey = this.collisionGroupByPrKey.get(request.prKey);
    const gateResult = this.gate.enqueue(
      {
        prKey: request.prKey,
        sessionId: request.sessionId,
        workspaceCwd: request.workspaceCwd,
        reason: request.reason,
        ...(collisionGroupKey ? { collisionGroupKey } : {}),
      },
      runner,
    );
    return {
      status: gateResult.status,
      gateResult,
    };
  }

  /**
   * Submits an actionable PR event into the bounded concurrency gate.
   * Merged transitions are routed to post-merge closeout instead of repair.
   */
  submitEvent(event: AutofixCentralEvent): AutofixCentralSubmitResult {
    if (
      event.prState === 'merged' ||
      (event.reason === 'state_change' && /\bmerged\b/i.test(event.summary))
    ) {
      return {
        status: 'closeout_dispatched',
        done: this.handleMergedPr({
          prKey: event.prKey,
          prNumber: event.prNumber,
          prUrl: event.prUrl,
          sessionId: event.sessionId,
          workspaceCwd: event.workspaceCwd,
          worktreePath: event.worktreePath,
          headRefName: event.headRefName,
          baseRefName: event.baseRefName,
          expectedHeadSha: event.headSha,
        }),
      };
    }

    if (!this.config.centralDriver) {
      return { status: 'disabled' };
    }

    const task = this.gate.registeredOwner?.(event.prKey)?.task;
    const scope = roundScope(event.prKey, event, task);
    const dedupeKey = `${scope}\u0000${event.fingerprint}`;
    if (this.deliveredFingerprints.has(dedupeKey)) {
      return { status: 'already_delivered' };
    }

    const preCheck = this.deps.resolveWorkspaceRuntime(event.workspaceCwd);
    if (preCheck.kind === 'refused') {
      this.log(
        `Autofix central driver: refused ${event.prKey} before enqueue (${preCheck.code}): ${preCheck.message}`,
      );
      return {
        status: 'refused',
        code: preCheck.code,
        message: preCheck.message,
      };
    }
    if (
      !this.wakeDormant &&
      !this.deps.isSessionLive(preCheck.runtime, event.sessionId)
    ) {
      return {
        status: 'refused',
        code: 'session_dormant',
        message: `Session is dormant and wakeDormant is false: ${event.sessionId}`,
      };
    }

    const isCurrent = () => {
      if (!this.gate.registeredOwner) return true;
      const owner = this.gate.registeredOwner(event.prKey);
      if (!owner) return task === undefined;
      return (
        owner.scheduler === 'central' &&
        owner.task === task &&
        owner.workspaceId === preCheck.runtime.workspaceId &&
        owner.sessionId === event.sessionId
      );
    };
    if (!isCurrent()) return { status: 'disabled' };
    return this.enqueueEvent(event, async (lease) => {
      const assertCurrent = () => {
        preCheck.runtime.generationGuard?.assertOpen();
        if (lease.isReleased() || !isCurrent()) {
          throw new Error(
            'Autofix deferred: stale round or different scheduler',
          );
        }
      };
      await this.executeBoundedRound(event, scope, assertCurrent);
    });
  }

  /**
   * Routes a merged-PR notification through the gate: awaits the closeout
   * report (deduped by `handleMergedPr`) and admits one bounded notification
   * prompt to the owning session. The delivered marker is written only after
   * prompt admission succeeds.
   */
  private submitMergedNotification(
    state: PrWatchState,
    recipient: AutofixPrWatchStateRecipient,
    prKey: string,
  ): AutofixCentralSubmitResult {
    if (!this.config.centralDriver) {
      return { status: 'disabled' };
    }
    const markerKey = mergedNotificationMarker(
      prKey,
      recipient.sessionId,
      state.headSha,
    );
    if (this.deliveredFingerprints.has(markerKey)) {
      return { status: 'already_delivered' };
    }
    const preCheck = this.deps.resolveWorkspaceRuntime(recipient.workspaceCwd);
    if (preCheck.kind === 'refused') {
      this.log(
        `Autofix central driver: refused merged notification for ${prKey} before enqueue (${preCheck.code}): ${preCheck.message}`,
      );
      return {
        status: 'refused',
        code: preCheck.code,
        message: preCheck.message,
      };
    }
    if (
      !this.wakeDormant &&
      !this.deps.isSessionLive(preCheck.runtime, recipient.sessionId)
    ) {
      return {
        status: 'refused',
        code: 'session_dormant',
        message: `Session is dormant and wakeDormant is false: ${recipient.sessionId}`,
      };
    }

    return this.enqueueEvent(
      {
        prKey,
        sessionId: recipient.sessionId,
        workspaceCwd: recipient.workspaceCwd,
        reason: 'state_change',
      },
      async (lease) => {
        if (lease.isReleased()) return;
        if (this.deliveredFingerprints.has(markerKey)) return;

        const resolved = this.deps.resolveWorkspaceRuntime(
          recipient.workspaceCwd,
        );
        if (resolved.kind === 'refused') {
          this.log(
            `Autofix central driver: refused merged notification for ${prKey} after slot acquire (${resolved.code}): ${resolved.message}`,
          );
          return;
        }
        const runtime = resolved.runtime;
        runtime.generationGuard?.assertOpen();
        const assertCurrent = () => {
          runtime.generationGuard?.assertOpen();
          if (lease.isReleased()) {
            throw new Error('Autofix deferred: stale merged notification');
          }
        };

        let wakeRelease: (() => Promise<void>) | undefined;
        try {
          if (!this.deps.isSessionLive(runtime, recipient.sessionId)) {
            if (!this.wakeDormant) return;
            const wake = await this.deps.wakeSession(
              runtime,
              recipient.sessionId,
            );
            if (wake.kind === 'gone') {
              this.markSessionGone(recipient.sessionId, prKey);
              this.log(
                `Autofix central driver: session ${recipient.sessionId} gone for merged notification ${prKey}`,
              );
              return;
            }
            if (wake.kind !== 'restored') {
              this.log(
                `Autofix central driver: session ${recipient.sessionId} unavailable for merged notification ${prKey}`,
              );
              return;
            }
            wakeRelease = wake.release;
          }

          if (lease.isReleased()) return;
          runtime.generationGuard?.assertOpen();

          const report =
            (await this.handleMergedPr({
              prKey,
              prNumber: state.pr.number,
              prUrl: recipient.url,
              sessionId: recipient.sessionId,
              workspaceCwd: recipient.workspaceCwd,
              worktreePath: recipient.worktreePath,
              headRefName: state.headRefName,
              baseRefName: state.baseRefName,
              expectedHeadSha: state.headSha,
            })) ??
            this.lastCloseoutReports.get(
              this.closeoutKey(prKey, recipient.workspaceCwd),
            );
          if (lease.isReleased()) return;

          assertCurrent();
          const delivery = await this.deps.deliverPrompt({
            runtime,
            sessionId: recipient.sessionId,
            promptText: formatMergedNotificationPrompt({
              prKey,
              prUrl: recipient.url,
              headSha: state.headSha,
              report,
            }),
            idempotencyKey: buildMergedNotificationIdempotencyKey(
              prKey,
              recipient.sessionId,
              state.headSha,
            ),
            assertCurrent,
            prUrl: recipient.url,
          });
          await delivery.settled;
          if (delivery.failed?.()) return;
          rememberBounded(
            this.deliveredFingerprints,
            markerKey,
            this.now(),
            MAX_DELIVERED_FINGERPRINTS,
          );

          if (wakeRelease) {
            const releaseFn = wakeRelease;
            wakeRelease = undefined;
            await releaseFn().catch(() => {});
          }
        } finally {
          if (wakeRelease) {
            await wakeRelease().catch(() => {});
          }
        }
      },
    );
  }

  /**
   * Handles a merged PR via the post-merge closeout engine, strictly validating
   * workspace trust/runtime state and deduplicating repeated ticks per
   * `(prKey, workspaceCwd)` (not per session).
   */
  async handleMergedPr(input: {
    prKey: string;
    prNumber: number;
    prUrl: string;
    sessionId: string;
    workspaceCwd: string;
    worktreePath?: string;
    headRefName?: string;
    baseRefName?: string;
    expectedHeadSha?: string;
  }): Promise<AutofixPostMergeCloseoutReport | undefined> {
    const closeoutKey = this.closeoutKey(input.prKey, input.workspaceCwd);
    if (this.closedOutPrKeys.has(closeoutKey)) {
      return undefined;
    }
    const existing = this.inFlightCloseouts.get(closeoutKey);
    if (existing) {
      return existing;
    }

    const resolved = this.deps.resolveWorkspaceRuntime(input.workspaceCwd);
    if (resolved.kind === 'refused') {
      this.log(
        `Autofix post-merge closeout: refused ${input.prKey} (${resolved.code}): ${resolved.message}`,
      );
      return undefined;
    }

    const promise = (async (): Promise<
      AutofixPostMergeCloseoutReport | undefined
    > => {
      try {
        const report = await runAutofixPostMergeCloseout(
          {
            prKey: input.prKey,
            prNumber: input.prNumber,
            prUrl: input.prUrl,
            sessionId: input.sessionId,
            workspaceCwd: input.workspaceCwd,
            worktreePath: input.worktreePath,
            headRefName: input.headRefName,
            baseRefName: input.baseRefName,
            expectedHeadSha: input.expectedHeadSha,
            mode: this.config.onMerged,
            deleteMergedBranch: this.config.deleteMergedBranch,
          },
          {
            runtime: resolved.runtime,
            archiveCoordinator: this.deps.archiveCoordinator?.(),
            ghCwd: this.deps.ghCwd,
            listUnresolvedReviewThreads: this.deps.listUnresolvedReviewThreads,
            now: this.now,
            log: this.log,
          },
        );
        const hasError =
          report.unresolvedThreadsStatus === 'error' ||
          report.bindingSync.status === 'error' ||
          report.worktreeCloseout.status === 'error' ||
          report.branchCleanup.status === 'error';
        rememberBounded(
          this.lastCloseoutReports,
          closeoutKey,
          report,
          MAX_CLOSED_OUT_PRS,
        );
        if (!hasError) {
          rememberBounded(
            this.closedOutPrKeys,
            closeoutKey,
            this.now(),
            MAX_CLOSED_OUT_PRS,
          );
        }
        this.deps.onCloseoutComplete?.(report);
        return report;
      } catch (error) {
        this.log(
          `Autofix post-merge closeout: failed for ${input.prKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      } finally {
        this.inFlightCloseouts.delete(closeoutKey);
      }
    })();

    this.inFlightCloseouts.set(closeoutKey, promise);
    return promise;
  }

  private fireCloseout(
    state: PrWatchState,
    recipient: AutofixPrWatchStateRecipient,
    prKey: string,
  ): void {
    void this.handleMergedPr({
      prKey,
      prNumber: state.pr.number,
      prUrl: recipient.url,
      sessionId: recipient.sessionId,
      workspaceCwd: recipient.workspaceCwd,
      worktreePath: recipient.worktreePath,
      headRefName: state.headRefName,
      baseRefName: state.baseRefName,
      expectedHeadSha: state.headSha,
    }).catch((error) => {
      this.log(
        `Autofix post-merge closeout: dispatch failed for ${prKey}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /**
   * Processes one observed `PrWatchState` and its pending transitions during a
   * `pr-watch-drain` tick without awaiting slow closeout/GitHub work inline.
   */
  async handlePrWatchState(
    observation: AutofixPrWatchStateObservation,
  ): Promise<AutofixWatchObservationOutcome> {
    const { state, recipient, pending } = observation;
    const prKey = canonicalPrKey(state.pr);
    const handledPendingKeys = new Set<string>();
    const deferredPendingKeys = new Set<string>();
    const suppressedPendingKeys = new Set<string>();
    let reviewTriggered = false;
    if (!this.isConfigured()) {
      return {
        handledPendingKeys,
        deferredPendingKeys,
        suppressedPendingKeys,
        reviewTriggered,
      };
    }

    const mergedState = state.state === 'merged';
    const hasMergedTransition = pending.some(
      (entry) =>
        entry.type === 'state_change' &&
        (state.state === 'merged' || /\bmerged\b/i.test(entry.summary)),
    );

    if (mergedState || hasMergedTransition) {
      this.auditPipeline.cancelForPr(prKey, 'pr_merged');
      this.lastObserved.delete(prKey);
      this.fireCloseout(state, recipient, prKey);
      this.reviewCursors.delete(prKey);
      if (!this.config.centralDriver) {
        // Closeout-only opt-in: leave pending entries to the legacy path,
        // where pr-watch-drain suppresses forced-but-unsubscribed types.
        return {
          handledPendingKeys,
          deferredPendingKeys,
          suppressedPendingKeys,
          reviewTriggered,
        };
      }
      if (this.config.onMerged === 'notify_only') {
        const stateChangeKeys: string[] = [];
        for (const entry of pending) {
          if (entry.type === 'state_change') {
            stateChangeKeys.push(entry.key);
          } else {
            suppressedPendingKeys.add(entry.key);
          }
        }
        if (stateChangeKeys.length > 0) {
          const markerKey = mergedNotificationMarker(
            prKey,
            recipient.sessionId,
            state.headSha,
          );
          if (this.deliveredFingerprints.has(markerKey)) {
            for (const key of stateChangeKeys) handledPendingKeys.add(key);
          } else {
            const result = this.submitMergedNotification(
              state,
              recipient,
              prKey,
            );
            this.mapMergedNotificationResult(
              result,
              stateChangeKeys,
              handledPendingKeys,
              deferredPendingKeys,
              suppressedPendingKeys,
            );
          }
        }
        return {
          handledPendingKeys,
          deferredPendingKeys,
          suppressedPendingKeys,
          reviewTriggered,
        };
      }
      // safe_closeout: state_change entries are recorded only once the
      // closeout memo commits; other merged-PR transitions are moot.
      const closeoutDone = this.isCloseoutDone(prKey, recipient.workspaceCwd);
      for (const entry of pending) {
        if (entry.type !== 'state_change') {
          suppressedPendingKeys.add(entry.key);
        } else if (closeoutDone) {
          handledPendingKeys.add(entry.key);
        } else {
          deferredPendingKeys.add(entry.key);
        }
      }
      return {
        handledPendingKeys,
        deferredPendingKeys,
        suppressedPendingKeys,
        reviewTriggered,
      };
    }

    if (state.state === 'closed') {
      this.auditPipeline.cancelForPr(prKey, 'pr_closed');
      this.lastObserved.delete(prKey);
      if (this.config.centralDriver) {
        for (const entry of pending) {
          suppressedPendingKeys.add(entry.key);
        }
        this.reviewCursors.delete(prKey);
      }
      return {
        handledPendingKeys,
        deferredPendingKeys,
        suppressedPendingKeys,
        reviewTriggered,
      };
    }

    rememberBounded(
      this.lastObserved,
      prKey,
      { state, recipient, ...(observation.strict ? { strict: true } : {}) },
      MAX_REVIEW_CURSORS,
    );

    if (!this.config.centralDriver) {
      return {
        handledPendingKeys,
        deferredPendingKeys,
        suppressedPendingKeys,
        reviewTriggered,
      };
    }

    const batch: Array<
      Omit<PrWatchPendingEntry, 'type'> & { type: AutofixCentralEventReason }
    > = [];
    const scope = roundScope(
      prKey,
      recipient,
      this.gate.registeredOwner?.(prKey)?.task,
    );
    const delivered = (key: string) =>
      this.deliveredFingerprints.has(`${scope}\u0000${key}`);
    let reviewPendingSubmitted = false;
    let reviewPendingBatched = false;
    for (const entry of pending) {
      // Informational check states do not start automated repair rounds:
      // approval-gated workflows wait on a human maintainer rather than code
      // fixes, and green/no-checks transitions have nothing to repair.
      if (
        entry.type === 'checks_awaiting_approval' ||
        entry.type === 'checks_passed' ||
        entry.type === 'no_checks'
      ) {
        suppressedPendingKeys.add(entry.key);
        continue;
      }
      const isReviewStatePending =
        entry.type === 'review_changes_requested' ||
        entry.type === 'unresolved_review_threads' ||
        entry.type === 'new_comment';
      const reason: AutofixCentralEventReason =
        entry.type === 'review_changes_requested' ||
        entry.type === 'unresolved_review_threads' ||
        entry.type === 'new_comment'
          ? 'review_change'
          : entry.type;
      if (isReviewStatePending) reviewPendingSubmitted = true;
      if (delivered(entry.key)) handledPendingKeys.add(entry.key);
      else {
        if (isReviewStatePending) reviewPendingBatched = true;
        batch.push({ ...entry, type: reason });
      }
    }

    // Detect substantive review / unresolved-thread changes for open PRs
    // without modifying the persisted PrWatchState schema. The first
    // observation seeds the cursor silently so daemon cold starts do not wake
    // quiet PRs. When a proven pending review/thread transition was already
    // handled above this tick, advance the cursor without submitting a second
    // duplicate round.
    const nextCursor = computeReviewCursor(state);
    const prevCursor = this.reviewCursors.get(prKey);
    let rememberReviewCursor = true;
    if (
      !reviewPendingSubmitted &&
      prevCursor &&
      hasActionableReviewDelta(prevCursor, nextCursor)
    ) {
      const reviewSummaryParts: string[] = [];
      if (nextCursor.reviewDecision === 'changes_requested') {
        reviewSummaryParts.push('reviewDecision=changes_requested');
      }
      if (
        nextCursor.unresolvedReviewThreads !== undefined &&
        prevCursor.unresolvedReviewThreads !== undefined &&
        nextCursor.unresolvedReviewThreads > prevCursor.unresolvedReviewThreads
      ) {
        reviewSummaryParts.push(
          `unresolvedReviewThreads=${prevCursor.unresolvedReviewThreads}->${nextCursor.unresolvedReviewThreads}`,
        );
      }
      const key = `review:${state.headSha ?? ''}:${nextCursor.digest}`;
      if (!delivered(key)) {
        rememberReviewCursor = false;
        batch.push({
          type: 'review_change',
          key,
          summary:
            reviewSummaryParts.join(', ') || 'PR review activity updated',
          detectedAt:
            state.commentsObservedAt ??
            state.observedAt ??
            new Date(this.now()).toISOString(),
        });
      }
    }
    const first = batch[0];
    if (first) {
      const keys = batch.map((entry) => entry.key);
      const result = this.submitEvent({
        prKey,
        prNumber: state.pr.number,
        prUrl: recipient.url,
        host: state.pr.host,
        repo: state.pr.repo,
        sessionId: recipient.sessionId,
        workspaceCwd: recipient.workspaceCwd,
        worktreePath: recipient.worktreePath,
        reason: first.type,
        fingerprint: keys.length === 1 ? first.key : JSON.stringify(keys),
        batchKeys: keys,
        summary: batch
          .map((entry) => `${entry.type}: ${entry.summary}`)
          .join('; '),
        headSha: state.headSha ?? first.headSha,
        headRefName: state.headRefName,
        baseRefName: state.baseRefName,
        prState: state.state,
        detectedAt: first.detectedAt,
      });
      const permanent =
        result.status === 'refused' && !isTransientRefusal(result.code);
      reviewTriggered =
        (reviewPendingBatched || !rememberReviewCursor) &&
        (result.status === 'started' || result.status === 'queued');
      if (permanent) rememberReviewCursor = true;
      for (const entry of pending) {
        if (
          !handledPendingKeys.has(entry.key) &&
          !suppressedPendingKeys.has(entry.key)
        ) {
          (permanent ? suppressedPendingKeys : deferredPendingKeys).add(
            entry.key,
          );
        }
      }
    }
    if (rememberReviewCursor) {
      rememberBounded(
        this.reviewCursors,
        prKey,
        nextCursor,
        MAX_REVIEW_CURSORS,
      );
    }

    const gateSnapshot = this.gate.getSnapshot();
    const hasRepairInGate =
      gateSnapshot.running.some((entry) => entry.prKey === prKey) ||
      gateSnapshot.queued.some((entry) => entry.prKey === prKey);
    const hasActionablePending = pending.some(
      (entry) =>
        !handledPendingKeys.has(entry.key) &&
        !suppressedPendingKeys.has(entry.key),
    );
    const hasActionableIssue =
      hasRepairInGate ||
      hasActionablePending ||
      !rememberReviewCursor ||
      reviewTriggered ||
      state.checks === 'failing' ||
      state.mergeable === 'conflicting';
    this.auditPipeline.observePrState({
      ...(observation.strict ? { strict: true } : {}),
      prKey,
      state,
      recipient,
      hasActionableIssue,
    });

    return {
      handledPendingKeys,
      deferredPendingKeys,
      suppressedPendingKeys,
      reviewTriggered,
    };
  }

  private mapMergedNotificationResult(
    result: AutofixCentralSubmitResult,
    keys: readonly string[],
    handled: Set<string>,
    deferred: Set<string>,
    suppressed: Set<string>,
  ): void {
    if (result.status === 'already_delivered') {
      for (const key of keys) handled.add(key);
      return;
    }
    if (result.status === 'refused') {
      const bucket = isTransientRefusal(result.code) ? deferred : suppressed;
      for (const key of keys) bucket.add(key);
      return;
    }
    for (const key of keys) deferred.add(key);
  }

  dispose(): void {
    this.auditPipeline.dispose();
    this.gate.dispose();
  }

  private async executeBoundedRound(
    event: AutofixCentralEvent,
    scope: string,
    assertCurrent: () => void,
  ): Promise<void> {
    assertCurrent();
    const dedupeKey = `${scope}\u0000${event.fingerprint}`;
    if (this.deliveredFingerprints.has(dedupeKey)) return;

    const resolved = this.deps.resolveWorkspaceRuntime(event.workspaceCwd);
    if (resolved.kind === 'refused') {
      this.log(
        `Autofix central driver: refused ${event.prKey} after slot acquire (${resolved.code}): ${resolved.message}`,
      );
      return;
    }

    const runtime = resolved.runtime;
    runtime.generationGuard?.assertOpen();

    let wakeRelease: (() => Promise<void>) | undefined;
    try {
      if (!this.deps.isSessionLive(runtime, event.sessionId)) {
        if (!this.wakeDormant) {
          this.log(
            `Autofix central driver: session ${event.sessionId} dormant (wakeDormant=false) for ${event.prKey}; deferring round`,
          );
          return;
        }
        const wake = await this.deps.wakeSession(runtime, event.sessionId);
        if (wake.kind === 'gone') {
          this.markSessionGone(event.sessionId, event.prKey);
          this.log(
            `Autofix central driver: session ${event.sessionId} gone for ${event.prKey}; skipping round`,
          );
          return;
        }
        if (wake.kind !== 'restored') {
          this.log(
            `Autofix central driver: session ${event.sessionId} ${wake.kind} for ${event.prKey}; skipping round`,
          );
          return;
        }
        wakeRelease = wake.release;
      }

      runtime.generationGuard?.assertOpen();
      assertCurrent();
      if (this.deps.preCompressSession) {
        await this.deps
          .preCompressSession({
            runtime,
            sessionId: event.sessionId,
            workspaceCwd: event.workspaceCwd,
            prKey: event.prKey,
          })
          .catch(() => undefined);
        runtime.generationGuard?.assertOpen();
        assertCurrent();
      }
      if (this.deps.applyRepairModel) {
        const modelResult = await this.deps.applyRepairModel({
          runtime,
          sessionId: event.sessionId,
          prKey: event.prKey,
          prUrl: event.prUrl,
        });
        runtime.generationGuard?.assertOpen();
        assertCurrent();
        if (!modelResult.applied && modelResult.reason !== 'unconfigured') {
          this.log(
            `Autofix central driver: repair model switch failed for ${event.prKey} (${modelResult.reason}): ${modelResult.message}; deferring round`,
          );
          return;
        }
      }
      let conflictPreflight: GitConflictPreflightResult | undefined;
      let conflictBaseRef: string | undefined;
      if (event.reason === 'merge_conflict') {
        const candidates = await resolveAutofixConflictBaseRefs(
          event,
          runtime.env?.effectiveEnv,
        ).catch(() => []);
        for (const candidate of candidates) {
          const result = await preflightMergeConflicts(
            event.worktreePath ?? event.workspaceCwd,
            {
              baseRef: candidate,
              timeoutMs: 5_000,
              env: runtime.env?.effectiveEnv,
            },
          ).catch(() => undefined);
          const candidateLabel = candidate.replace(/^refs\/remotes\//, '');
          if (
            result?.baseRef === candidateLabel &&
            matchesPreflightHeadSha(result.headSha, event.headSha)
          ) {
            conflictBaseRef = candidate;
            conflictPreflight = result;
            break;
          }
        }
        if (candidates.length > 0) {
          runtime.generationGuard?.assertOpen();
          assertCurrent();
        }
      }
      const delivery = await this.deps.deliverPrompt({
        runtime,
        assertCurrent,
        sessionId: event.sessionId,
        promptText: formatAutofixCentralPrompt(
          event,
          conflictPreflight,
          conflictBaseRef,
        ),
        idempotencyKey: buildIdempotencyKey(dedupeKey),
        prUrl: event.prUrl,
      });

      if (
        event.reason === 'ci_failure' ||
        event.reason === 'merge_conflict' ||
        event.reason === 'review_change'
      ) {
        this.auditPipeline.recordRepairDispatched({
          prKey: event.prKey,
          identity: {
            host: event.host,
            repo: event.repo,
            number: event.prNumber,
          },
          preFixHeadSha: event.headSha,
        });
      }

      // Detach the temporary wake client right after prompt admission so the
      // session returns to idle-reapable state as soon as this turn finishes.
      if (wakeRelease) {
        const releaseFn = wakeRelease;
        wakeRelease = undefined;
        await releaseFn().catch(() => {});
      }

      try {
        await delivery.settled;
      } catch (error) {
        this.deliveredFingerprints.delete(dedupeKey);
        this.deps.recordRepairOutcome?.(event.prKey, 'failed');
        throw error;
      }
      if (delivery.failed?.()) {
        this.deliveredFingerprints.delete(dedupeKey);
        if (!delivery.cancelled?.()) {
          this.deps.recordRepairOutcome?.(event.prKey, 'failed');
        }
        return;
      }
      if (!delivery.deduplicated) {
        this.deps.recordRepairOutcome?.(event.prKey, 'succeeded');
      }
      rememberBounded(
        this.deliveredFingerprints,
        dedupeKey,
        this.now(),
        MAX_DELIVERED_FINGERPRINTS,
      );
      for (const key of event.batchKeys ?? [event.fingerprint]) {
        rememberBounded(
          this.deliveredFingerprints,
          `${scope}\u0000${key}`,
          this.now(),
          MAX_DELIVERED_FINGERPRINTS,
        );
      }
    } finally {
      if (wakeRelease) {
        await wakeRelease().catch(() => {});
      }
    }
  }
}
