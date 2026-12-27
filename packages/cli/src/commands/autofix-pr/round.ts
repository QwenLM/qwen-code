/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Composite round helpers for `/autofix-pr`:
// - `round-begin`: ownership check + `sync` (with safe auto-discard of prior
//   worktree leftovers, never in `--in-place`) + `snapshot` (with one `resync`
//   retry) + automatic `ci-log` collection + compact event summary.
// - `round-finish`: `sync` + `push` (unless `--skip-push`) + `reply` with one
//   short-backoff retry for transient post or thread-resolution errors.

import type { CommandModule } from 'yargs';
import { AUTOFIX_PR_TIMEOUT_MS } from '@qwen-code/qwen-code-core/tools/autofix-pr.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  CI_LOG_BUDGET_MS,
  DEFAULT_CI_LOG_LINES,
  extractCiFailureDigest,
  fetchCiLog,
  MAX_DIRECT_JOB_IDS,
  type CiFailureDigest,
} from './ci-log.js';
import { clearRoundBrief, generateRoundBrief } from './brief.js';
import { assertNoFixInFlight } from './fix.js';
import { runPush, type PushOutcome } from './push.js';
import { AutofixPrRefusal, refusalOf, type RefusalLine } from './refusal.js';
import { runReply, type ReplyOutcome } from './reply.js';
import { takeSnapshot, type Snapshot, type SnapshotEvent } from './snapshot.js';
import {
  assertPositiveInteger,
  assertWatching,
  autofixPrPaths,
  isRegularFile,
  readRegularFile,
  requireState,
  resolveWatchRoot,
  statePaths,
  TASK_OPTION,
  taskArg,
  type AutofixPrState,
} from './state.js';
import { runSync, type SyncOutcome } from './sync.js';
import {
  buildAutoCompressSignal,
  classifyKnownCiNoise,
  isProactiveAuditDue,
  loadWatchProfile,
  resolveAuditOnStart,
  resolveEffectiveMaxPushes,
  type AutoCompressSignal,
  type AutofixPrWatchProfile,
  type CiNoiseHint,
} from './watch-profile.js';

const EXCERPT_MAX_CHARS = 200;
const MAX_SUMMARY_EVENTS = 100;
/**
 * The tool kills a helper at `AUTOFIX_PR_TIMEOUT_MS` and returns only what
 * already streamed — and a composite prints nothing until its last line.
 * Every stage budget was sized for a call of its own, so a composite derives
 * one absolute deadline and caps each stage by what the call has left,
 * answering with what it finished rather than being killed mid-stage. The cap
 * is the owner's own constant, never a copy of it: a copy would go on
 * budgeting ten minutes after the owner was lowered, and no stage would reach
 * its budget answer before the kill.
 */
const TOOL_CALL_CAP_MS = AUTOFIX_PR_TIMEOUT_MS;
/** Left for writing the answer and for the tool's own overhead. */
const ROUND_SAFETY_MS = 30_000;
/**
 * The least time a second full `reply` pass is admitted with. A pass re-reads
 * the PR and every candidate thread before it resolves anything, so one
 * admitted with less cannot finish even those reads, and the composite would
 * be killed with its answer — the pushed SHA included — unprinted. An estimate
 * of that floor, not a bound on the pass: `reply`'s own posting and resolve
 * calls are not yet capped by the deadline it is handed.
 */
const RETRY_PASS_MIN_MS = 30_000;
const BUDGET_REASON =
  'the round used its call time budget; run the remaining helper in a fresh call';
const DEFAULT_POST_RETRY_DELAY_MS = 1_500;
const DEFAULT_RESOLVE_RETRY_DELAY_MS = 2_000;

/**
 * Reasons a second `reply` may resolve what the first could not: the head
 * moved, or re-reading the thread failed in transport. `request_failed` is
 * retryable only when `reply` itself judged the transport error transient —
 * a revoked token or a 403 fails identically on a second full pass.
 */
const ALWAYS_RETRYABLE_RESOLVE_REASONS = new Set([
  'head_mismatch',
  'recheck_failed',
]);

function isRetryableResolveSkip(entry: {
  reason: string;
  transient?: boolean;
}): boolean {
  return (
    ALWAYS_RETRYABLE_RESOLVE_REASONS.has(entry.reason) ||
    (entry.reason === 'request_failed' && entry.transient === true)
  );
}

export interface RoundWatchSummary {
  worktreePath: string;
  remote: string;
  baseRefName: string;
  headRefName: string;
  pushTarget: string;
  inPlace: boolean;
  preparedAt: string | null;
  pushes: number;
  maxPushes: number;
  /** Whether proactive first-round self-audit is enabled for this watch. */
  auditOnStart?: boolean;
  strict?: boolean;
  /** What the watch was started with: the round passes `--no-reply` /
   * `--no-resolve` from here, since it does not call `status` separately. */
  reply: boolean;
  resolve: boolean;
}

export type RoundEventSummary =
  | {
      type: 'ci_failed';
      check: string;
      key?: string;
      runId: number | null;
      jobId?: number;
      url: string | null;
      startupFailure?: true;
      exhausted?: true;
    }
  | {
      type: 'review_thread';
      threadId: string;
      replyTo: number | null;
      path: string;
      line: number | null;
      outdated: boolean;
      commentCount: number;
      commentIds: string[];
      author: string;
      trust: string;
      excerpt: string;
    }
  | {
      type: 'review';
      id: string;
      author: string;
      trust: string;
      state: string;
      deferredOnly?: true;
      url: string;
      excerpt: string;
    }
  | {
      type: 'issue_comment';
      id: string;
      author: string;
      trust: string;
      url: string;
      excerpt: string;
    }
  | {
      type: 'untrusted_comment';
      id: string;
      author: string;
      url: string;
    }
  | { type: 'conflict' }
  | { type: 'ci_pending'; checks: string[] }
  | { type: 'merged' | 'closed' }
  | { type: 'head_moved_externally'; sha: string }
  | {
      type: 'abandoned_fix';
      startedAt: string | null;
    };

export type RoundCiLogEntry =
  | {
      status: 'ok';
      path: string;
      jobs: string[];
      unavailableJobs?: string[];
      failureDigest?: CiFailureDigest;
    }
  | {
      status: 'rerun';
      reason: string;
    }
  | {
      status: 'unavailable';
      reason: string;
    };

export interface RoundBeginArgs {
  pr: number;
  task?: string;
  discard?: boolean;
  lines?: number;
  /** Disable automatic fix brief generation (`--no-brief`). */
  noBrief?: boolean;
  /** Optional observed context usage ratio (0..1) from runtime/caller. */
  contextRatio?: number;
}

export interface RoundBeginOutcome {
  action: Snapshot['action'] | 'blocked' | 'budget';
  pr: number;
  repo: string;
  host: string;
  url: string;
  title?: string;
  isDraft?: boolean;
  headSha: string;
  baseBehind?: boolean;
  lagging?: boolean;
  roundId?: string;
  snapshotPath?: string;
  briefPath?: string;
  eventCount: number;
  eventTypes: Array<SnapshotEvent['type']>;
  events: RoundEventSummary[];
  eventsTotal?: number;
  eventsOmitted?: number;
  ciLogs: Record<string, RoundCiLogEntry>;
  truncated?: string[];
  /** True when `auditOnStart` is enabled on a fresh first round with no
   * external CI failures or review comments yet. */
  proactiveAuditDue?: true;
  /** Lightweight classification hints for known external CI noise. */
  ciNoiseHints?: CiNoiseHint[];
  /** Context-compression threshold and recommendation for runtime & UI. */
  autoCompressRecommended?: AutoCompressSignal;
  synced: boolean;
  moved: boolean;
  unpushed?: number;
  dropped?: number;
  autoDiscarded?: true;
  abandonedFix?: SyncOutcome['abandonedFix'];
  resyncAttempts?: number;
  reason?: string;
  syncAction?: SyncOutcome['action'];
  watch: RoundWatchSummary;
}

function summarizeText(body: string, maxChars = EXCERPT_MAX_CHARS): string {
  const normalized = body.replace(/\s+/g, ' ').trim();
  const chars = [...normalized];
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join('')}…`;
}

export function summarizeEvent(event: SnapshotEvent): RoundEventSummary {
  switch (event.type) {
    case 'ci_failed':
      return {
        type: 'ci_failed',
        check: event.check,
        ...(event.key !== undefined ? { key: event.key } : {}),
        runId: event.runId,
        ...(event.jobId !== undefined ? { jobId: event.jobId } : {}),
        url: event.url,
        ...(event.startupFailure ? { startupFailure: true as const } : {}),
        ...(event.exhausted ? { exhausted: true as const } : {}),
      };
    case 'review_thread': {
      const latest = event.comments.at(-1);
      return {
        type: 'review_thread',
        threadId: event.threadId,
        replyTo: event.replyTo,
        path: event.path,
        line: event.line,
        outdated: event.outdated,
        commentCount: event.comments.length,
        commentIds: event.comments.map((c) => c.id),
        author: latest?.author ?? '',
        trust: latest?.trust ?? '',
        excerpt: summarizeText(latest?.body ?? ''),
      };
    }
    case 'review':
      return {
        type: 'review',
        id: event.id,
        author: event.author,
        trust: event.trust,
        state: event.state,
        ...(event.deferredOnly ? { deferredOnly: true as const } : {}),
        url: event.url,
        excerpt: summarizeText(event.body),
      };
    case 'issue_comment':
      return {
        type: 'issue_comment',
        id: event.id,
        author: event.author,
        trust: event.trust,
        url: event.url,
        excerpt: summarizeText(event.body),
      };
    case 'untrusted_comment':
      return {
        type: 'untrusted_comment',
        id: event.id,
        author: event.author,
        url: event.url,
      };
    case 'conflict':
      return { type: 'conflict' };
    case 'ci_pending':
      return { type: 'ci_pending', checks: event.checks };
    case 'merged':
      return { type: 'merged' };
    case 'closed':
      return { type: 'closed' };
    case 'head_moved_externally':
      return { type: 'head_moved_externally', sha: event.sha };
    case 'abandoned_fix':
      return {
        type: 'abandoned_fix',
        startedAt: event.startedAt,
      };
    default: {
      const unknown: never = event;
      return unknown;
    }
  }
}

function watchSummaryOf(
  root: string,
  state: AutofixPrState,
  profile: AutofixPrWatchProfile = loadWatchProfile(),
): RoundWatchSummary {
  const paths = statePaths(root, state);
  const auditOnStart = resolveAuditOnStart(state, profile);
  return {
    worktreePath: paths.worktreePath,
    remote: state.remote,
    baseRefName: state.baseRefName,
    headRefName: state.headRefName,
    pushTarget: state.pushTarget,
    inPlace: state.inPlace === true,
    preparedAt: state.preparedAt ?? null,
    pushes: state.pushCount ?? 0,
    maxPushes: resolveEffectiveMaxPushes(state, profile),
    ...(auditOnStart ? { auditOnStart: true } : {}),
    ...(state.strict === true ? { strict: true } : {}),
    reply: state.watch?.reply !== false,
    resolve: state.watch?.resolve !== false,
  };
}

function syncForRoundBegin(
  pr: number,
  inPlace: boolean,
  explicitDiscard: boolean,
  task: string | undefined,
  deadlineMs: number,
): { sync: SyncOutcome; autoDiscarded: boolean } {
  let autoDiscarded = false;
  let sync: SyncOutcome;
  try {
    sync = runSync(pr, explicitDiscard, task, deadlineMs);
  } catch (err) {
    if (
      !inPlace &&
      !explicitDiscard &&
      err instanceof AutofixPrRefusal &&
      err.code === 'worktree_dirty'
    ) {
      autoDiscarded = true;
      sync = runSync(pr, true, task, deadlineMs);
    } else {
      throw err;
    }
  }
  if (
    !inPlace &&
    !explicitDiscard &&
    !autoDiscarded &&
    !sync.timedOut &&
    Date.now() < deadlineMs &&
    (sync.action === 'merge' || !sync.synced || (sync.unpushed ?? 0) > 0)
  ) {
    // The first sync cleared any stale fix marker on disk, so carry its
    // abandonedFix forward onto the discard outcome.
    const priorAbandonedFix = sync.abandonedFix;
    const discarded = runSync(pr, true, task, deadlineMs);
    autoDiscarded = true;
    sync = {
      ...discarded,
      ...(priorAbandonedFix && !discarded.abandonedFix
        ? { abandonedFix: priorAbandonedFix }
        : {}),
    };
  }
  return { sync, autoDiscarded };
}

function blockedOutcome(
  root: string,
  state: AutofixPrState,
  sync: SyncOutcome,
  autoDiscarded: boolean,
  abandonedFix: SyncOutcome['abandonedFix'],
  resyncAttempts: number,
): RoundBeginOutcome {
  const repo = `${state.owner}/${state.repo}`;
  return {
    action: 'blocked',
    pr: state.prNumber,
    repo,
    host: state.host,
    url: `https://${state.host}/${repo}/pull/${state.prNumber}`,
    headSha: sync.headSha,
    eventCount: 0,
    eventTypes: [],
    events: [],
    ciLogs: {},
    synced: false,
    moved: sync.moved,
    ...(sync.unpushed !== undefined ? { unpushed: sync.unpushed } : {}),
    ...(sync.dropped !== undefined ? { dropped: sync.dropped } : {}),
    ...(autoDiscarded ? { autoDiscarded: true as const } : {}),
    ...(abandonedFix ? { abandonedFix } : {}),
    ...(resyncAttempts > 1 ? { resyncAttempts } : {}),
    ...(sync.reason ? { reason: sync.reason } : {}),
    ...(sync.action ? { syncAction: sync.action } : {}),
    watch: watchSummaryOf(root, state),
  };
}

/** The call's own time ran out before the snapshot: report the sync it did
 * finish, so the next call goes on from there instead of losing it. */
function budgetOutcome(
  root: string,
  state: AutofixPrState,
  sync: SyncOutcome,
  autoDiscarded: boolean,
  abandonedFix: SyncOutcome['abandonedFix'],
  resyncAttempts: number,
): RoundBeginOutcome {
  return {
    ...blockedOutcome(
      root,
      state,
      sync,
      autoDiscarded,
      abandonedFix,
      resyncAttempts,
    ),
    action: 'budget',
    synced: sync.synced,
    reason: BUDGET_REASON,
  };
}

export async function runRoundBegin(
  args: RoundBeginArgs,
): Promise<RoundBeginOutcome> {
  assertPositiveInteger(args.pr, 'pr');
  const lines = args.lines ?? DEFAULT_CI_LOG_LINES;
  assertPositiveInteger(lines, '--lines');
  const deadline = Date.now() + TOOL_CALL_CAP_MS - ROUND_SAFETY_MS;

  const root = resolveWatchRoot(args.pr);
  const paths = autofixPrPaths(root, args.pr);
  const initialState = requireState(paths.statePath, args.pr);
  assertWatching(initialState, args.task);
  assertNoFixInFlight(paths, args.pr);

  const inPlace = initialState.inPlace === true;
  if (args.discard === true && inPlace) {
    throw new Error(
      `--discard is not allowed for an --in-place watch (PR #${args.pr}): this checkout belongs to the user.`,
    );
  }

  let { sync, autoDiscarded } = syncForRoundBegin(
    args.pr,
    inPlace,
    Boolean(args.discard),
    args.task,
    deadline,
  );
  let moved = sync.moved;
  let abandonedFix = sync.abandonedFix;
  let resyncAttempts = 1;

  // Budget / timeout first: `sync` bounds its submodule fetches by both its
  // own 180 s budget and the call deadline, so a fetch it ran out of time for
  // answers the same `synced: false` real breakage does. Classifying that as
  // `blocked` would end a healthy watch over one call; `budget` keeps the
  // sync and retries in a fresh one.
  if (sync.timedOut === true || Date.now() >= deadline) {
    return budgetOutcome(
      root,
      requireState(paths.statePath, args.pr),
      sync,
      autoDiscarded,
      abandonedFix,
      resyncAttempts,
    );
  }

  if (!sync.synced) {
    const latestState = requireState(paths.statePath, args.pr);
    return blockedOutcome(
      root,
      latestState,
      sync,
      autoDiscarded,
      abandonedFix,
      resyncAttempts,
    );
  }
  let taken = takeSnapshot({
    pr: args.pr,
    task: args.task,
    deadlineMs: deadline,
  });
  if (taken.snapshot.action === 'resync') {
    resyncAttempts = 2;
    const second = syncForRoundBegin(
      args.pr,
      inPlace,
      false,
      args.task,
      deadline,
    );
    sync = second.sync;
    moved = moved || second.sync.moved;
    autoDiscarded = autoDiscarded || second.autoDiscarded;
    abandonedFix = abandonedFix ?? second.sync.abandonedFix;
    if (sync.timedOut === true || Date.now() >= deadline) {
      return budgetOutcome(
        root,
        requireState(paths.statePath, args.pr),
        { ...sync, moved },
        autoDiscarded,
        abandonedFix,
        resyncAttempts,
      );
    }
    if (!sync.synced) {
      const latestState = requireState(paths.statePath, args.pr);
      return blockedOutcome(
        root,
        latestState,
        { ...sync, moved },
        autoDiscarded,
        abandonedFix,
        resyncAttempts,
      );
    }
    taken = takeSnapshot({
      pr: args.pr,
      task: args.task,
      deadlineMs: deadline,
    });
  }

  const latestState = requireState(paths.statePath, args.pr);
  const repo = `${latestState.owner}/${latestState.repo}`;
  const ciLogs: Record<string, RoundCiLogEntry> = {};

  if (taken.snapshot.action === 'fix') {
    const runJobs = new Map<number, { ids: number[]; complete: boolean }>();
    for (const event of taken.snapshot.events) {
      if (
        event.type === 'ci_failed' &&
        event.runId !== null &&
        !event.startupFailure &&
        !event.exhausted
      ) {
        let entry = runJobs.get(event.runId);
        if (!entry) {
          entry = { ids: [], complete: true };
          runJobs.set(event.runId, entry);
        }
        if (event.jobId !== undefined) {
          if (!entry.ids.includes(event.jobId)) entry.ids.push(event.jobId);
        } else {
          entry.complete = false;
        }
      }
    }
    // The logs share the call with the sync and the snapshot: they get what
    // is left of it, never a budget sized for a call of their own.
    const deadlineMs = Math.min(deadline, Date.now() + CI_LOG_BUDGET_MS);
    for (const [runId, entry] of runJobs) {
      if (Date.now() >= deadlineMs) {
        ciLogs[String(runId)] = {
          status: 'unavailable',
          reason: BUDGET_REASON,
        };
        continue;
      }
      // Past the direct-fetch cap the listing reads the run instead: it has
      // no such cap, and refusing here would cost the round every log of a
      // wide matrix.
      const directJobIds =
        entry.complete &&
        entry.ids.length > 0 &&
        entry.ids.length <= MAX_DIRECT_JOB_IDS
          ? entry.ids
          : undefined;
      try {
        const log = await fetchCiLog(
          args.pr,
          runId,
          lines,
          args.task,
          directJobIds,
          deadlineMs,
        );
        let failureDigest = log.failureDigest;
        if (!failureDigest) {
          try {
            if (isRegularFile(log.path)) {
              const rawLog = readRegularFile(log.path);
              if (rawLog) {
                const extracted = extractCiFailureDigest(rawLog, log.jobs);
                if (extracted.failedJobs.length > 0) {
                  failureDigest = extracted;
                }
              }
            }
          } catch {
            // Digest extraction is advisory; keep the saved log entry.
          }
        }
        ciLogs[String(runId)] = {
          status: 'ok',
          path: log.path,
          jobs: log.jobs,
          ...(log.unavailableJobs.length > 0
            ? { unavailableJobs: log.unavailableJobs }
            : {}),
          ...(failureDigest && failureDigest.failedJobs.length > 0
            ? { failureDigest }
            : {}),
        };
      } catch (err) {
        if (err instanceof AutofixPrRefusal) {
          if (err.code === 'no_failed_job') {
            ciLogs[String(runId)] = { status: 'rerun', reason: err.message };
          } else {
            // A refusal about the watch itself (ended, taken over, replaced
            // task) is not this run's business to swallow.
            throw err;
          }
        } else {
          // The snapshot, its roundId and its events are already persisted.
          // A transport failure or an unwritable log path costs this run's
          // log, not the round: report it degraded, as a job whose log could
          // not be read already is.
          ciLogs[String(runId)] = {
            status: 'unavailable',
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }
  }

  const allEvents = taken.snapshot.events;
  const summarized = allEvents.slice(0, MAX_SUMMARY_EVENTS).map(summarizeEvent);
  const eventsOmitted = Math.max(0, allEvents.length - summarized.length);
  const profile = loadWatchProfile();
  const proactiveAuditDue = isProactiveAuditDue(
    latestState,
    taken.snapshot,
    profile,
  );
  const ciNoiseHints = classifyKnownCiNoise(allEvents, ciLogs);
  const autoCompressRecommended = buildAutoCompressSignal(
    profile,
    args.contextRatio,
  );
  const watch = watchSummaryOf(root, latestState, profile);
  let briefPath: string | undefined;
  if (args.noBrief !== true) {
    try {
      if (taken.snapshot.action === 'fix') {
        briefPath =
          generateRoundBrief({
            root,
            state: latestState,
            worktreePath: watch.worktreePath,
            headSha: taken.snapshot.headSha,
            snapshotPath: taken.snapshotPath,
            baseBehind: taken.snapshot.baseBehind,
            events: allEvents,
            ciLogs,
          }) ?? undefined;
      }
    } catch {
      // The snapshot and CI logs are already persisted; an unwritable or
      // missing brief target leaves `briefPath` unset instead of failing the round.
    }
    if (briefPath === undefined) {
      try {
        clearRoundBrief(root, latestState);
      } catch {
        // Best-effort stale cleanup must not fail the round.
      }
    }
  }

  return {
    action: taken.snapshot.action,
    pr: latestState.prNumber,
    repo,
    host: latestState.host,
    url:
      taken.snapshot.url ||
      `https://${latestState.host}/${repo}/pull/${latestState.prNumber}`,
    ...(taken.snapshot.title !== undefined
      ? { title: taken.snapshot.title }
      : {}),
    isDraft: taken.snapshot.isDraft,
    headSha: taken.snapshot.headSha,
    ...(taken.snapshot.baseBehind ? { baseBehind: true } : {}),
    ...(taken.snapshot.lagging ? { lagging: true } : {}),
    roundId: taken.roundId,
    snapshotPath: taken.snapshotPath,
    ...(briefPath !== undefined ? { briefPath } : {}),
    eventCount: allEvents.length,
    eventTypes: [...new Set(allEvents.map((e) => e.type))],
    events: summarized,
    ...(eventsOmitted > 0
      ? { eventsTotal: allEvents.length, eventsOmitted }
      : {}),
    ciLogs,
    ...(taken.snapshot.truncated.length > 0
      ? { truncated: taken.snapshot.truncated }
      : {}),
    ...(proactiveAuditDue ? { proactiveAuditDue: true as const } : {}),
    ...(ciNoiseHints.length > 0 ? { ciNoiseHints } : {}),
    autoCompressRecommended,
    synced: sync.synced,
    moved,
    ...(sync.unpushed !== undefined ? { unpushed: sync.unpushed } : {}),
    ...(sync.dropped !== undefined ? { dropped: sync.dropped } : {}),
    ...(autoDiscarded ? { autoDiscarded: true as const } : {}),
    ...(abandonedFix ? { abandonedFix } : {}),
    ...(resyncAttempts > 1 ? { resyncAttempts } : {}),
    watch,
  };
}

export interface RoundFinishArgs {
  pr: number;
  planPath: string;
  task?: string;
  snapshotRound?: string;
  adopt?: boolean;
  skipPush?: boolean;
  discard?: boolean;
  noPost?: boolean;
  noResolve?: boolean;
}

export interface RoundFinishOutcome {
  phase: 'done' | 'sync' | 'push' | 'discard' | 'reply_failed' | 'budget';
  pushed: boolean;
  /** The worktree's commit was already on the PR when `sync` ran (e.g. a
   * prior push landed before a timeout whose short `ls-remote` check also
   * timed out), so `round-finish` adopted it and went on to `reply`. */
  adopted?: true;
  sha?: string;
  pushes?: number;
  maxPushes?: number;
  reachedMaxPushes?: boolean;
  replied: boolean;
  watchActive?: boolean;
  action?: string;
  reason?: string;
  sync?: SyncOutcome;
  push?: PushOutcome;
  reply?: ReplyOutcome;
  replyError?: RefusalLine;
  postRetried?: true;
  resolveRetried?: true;
  resolveRetryError?: string;
}

function retryDelayMs(defaultMs: number): number {
  const raw = process.env['AUTOFIX_PR_RETRY_DELAY_MS'];
  if (raw === undefined) return defaultMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultMs;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableReplyError(err: unknown): boolean {
  if (!(err instanceof AutofixPrRefusal)) return true;
  return err.code === 'busy';
}

/** Whether the call still has time for another full `reply` pass. */
function timeForPass(deadline: number): boolean {
  return deadline - Date.now() >= RETRY_PASS_MIN_MS;
}

function mergeReplyOutcomes(
  first: ReplyOutcome,
  second: ReplyOutcome,
): ReplyOutcome {
  return {
    posted: [...first.posted, ...second.posted],
    // `skipped` and `ignoredChecks` count plan entries against the state each
    // pass started from, so the second pass counts the first one's own posts
    // and checks again. Summing them would report a fresh round that posted N
    // replies as having skipped N it never saw; the first pass's view is the
    // one that describes this invocation. The `handled*` counters count only
    // ids fresh against persisted state, so those do sum.
    skipped: first.skipped,
    adopted: first.adopted + second.adopted,
    handledCommentIds: first.handledCommentIds + second.handledCommentIds,
    handledChecks: first.handledChecks + second.handledChecks,
    ignoredChecks: first.ignoredChecks,
    summarySkipped: first.summarySkipped && second.summarySkipped,
    resolvedThreads: [
      ...new Set([...first.resolvedThreads, ...second.resolvedThreads]),
    ],
    resolveSkipped: second.resolveSkipped,
  };
}

export async function runRoundFinish(
  args: RoundFinishArgs,
): Promise<RoundFinishOutcome> {
  assertPositiveInteger(args.pr, 'pr');
  if (!args.planPath) {
    throw new TypeError('<plan> is required.');
  }
  if (args.discard && !args.skipPush) {
    throw new TypeError('--discard can only be used with --skip-push.');
  }
  if (args.adopt && args.skipPush) {
    throw new TypeError('--adopt cannot be used with --skip-push.');
  }
  const deadline = Date.now() + TOOL_CALL_CAP_MS - ROUND_SAFETY_MS;

  const root = resolveWatchRoot(args.pr);
  const paths = autofixPrPaths(root, args.pr);
  const state = requireState(paths.statePath, args.pr);
  assertWatching(state, args.task);
  assertNoFixInFlight(paths, args.pr);

  if (args.discard && state.inPlace === true) {
    throw new Error(
      `--discard is not allowed for an --in-place watch (PR #${args.pr}): this checkout belongs to the user.`,
    );
  }

  let sync: SyncOutcome | undefined;
  let push: PushOutcome | undefined;
  let pushed = false;
  let adopted = false;
  let reachedMaxPushes = false;

  if (!args.skipPush) {
    sync = runSync(args.pr, false, args.task, deadline);
    // As in `round-begin`: a sync truncated by either the call deadline or
    // its own submodule budget is `budget`, not the `sync_blocked` that has
    // the round discard this round's verified fix.
    if (sync.timedOut === true || Date.now() >= deadline) {
      return {
        phase: 'budget',
        pushed: false,
        replied: false,
        sync,
        reason: BUDGET_REASON,
      };
    }
    if (
      !sync.synced ||
      sync.action !== undefined ||
      sync.dropped !== undefined
    ) {
      return {
        phase: 'sync',
        pushed: false,
        replied: false,
        sync,
        action: sync.action ?? (sync.dropped ? 'resync' : 'sync_blocked'),
        ...(sync.reason ? { reason: sync.reason } : {}),
      };
    }

    const adoptPush =
      args.adopt === true ||
      (sync.alreadyOnRemote === true && args.snapshotRound !== undefined);
    push = adoptPush
      ? runPush(args.pr, args.task, args.snapshotRound, deadline, true)
      : runPush(args.pr, args.task, args.snapshotRound, deadline);
    // A push the call's own deadline killed without confirming landed is
    // budget too: the fresh call retries, or adopts the commit through `sync`
    // if the remote took it before the kill and the short landed check itself
    // timed out.
    if (push.action === 'budget') {
      return {
        phase: 'budget',
        pushed: false,
        replied: false,
        sync,
        reason: push.reason ?? BUDGET_REASON,
      };
    }
    if (!push.pushed) {
      // When `push` verified and adopted the already-on-remote commit (or
      // when `sync` saw the worktree's HEAD already on the remote without a
      // `--snapshot-round` to authorize thread resolution), go on to `reply`.
      if (
        push.adopted === true ||
        (!adoptPush &&
          push.action === undefined &&
          sync.alreadyOnRemote === true)
      ) {
        adopted = true;
      } else {
        return {
          phase: 'push',
          pushed: false,
          replied: false,
          sync,
          push,
          ...(push.action ? { action: push.action } : {}),
          ...(push.reason ? { reason: push.reason } : {}),
        };
      }
    } else {
      pushed = true;
      reachedMaxPushes =
        push.pushes !== undefined &&
        push.maxPushes !== undefined &&
        push.pushes >= push.maxPushes;
    }
  } else if (args.discard) {
    sync = runSync(args.pr, true, args.task, deadline);
    // A discard truncated by either the call deadline or sync's own submodule
    // budget is `budget`, never `stop` (which ends a healthy watch) and never
    // falls through to `reply`.
    if (sync.timedOut === true || Date.now() >= deadline) {
      return {
        phase: 'budget',
        pushed: false,
        replied: false,
        sync,
        reason: BUDGET_REASON,
      };
    }
    if (!sync.synced) {
      return {
        phase: 'discard',
        pushed: false,
        replied: false,
        sync,
        action: 'stop',
        ...(sync.reason ? { reason: sync.reason } : {}),
      };
    }
  }

  const commitFields = () =>
    pushed
      ? {
          sha: push?.sha,
          pushes: push?.pushes,
          maxPushes: push?.maxPushes,
          reachedMaxPushes,
        }
      : adopted
        ? { adopted: true as const, sha: push?.sha ?? sync?.headSha }
        : {};

  if (Date.now() >= deadline) {
    return {
      phase: 'budget',
      pushed,
      ...commitFields(),
      ...(sync ? { sync } : {}),
      ...(push ? { push } : {}),
      replied: false,
      reason: BUDGET_REASON,
    };
  }

  const replyArgs = {
    pr: args.pr,
    planPath: args.planPath,
    post: !args.noPost,
    resolve: !args.noResolve,
    task: args.task,
    deadlineMs: deadline,
  };

  // A reply that failed is still owed whether or not a push went out: it is
  // reported under `reply`'s own next step (`retry`, `fix_plan`, …), never
  // as the composite's push-stage `needs_human`.
  const replyFailed = (err: unknown, retried: boolean): RoundFinishOutcome => ({
    phase: 'reply_failed',
    pushed,
    ...commitFields(),
    ...(sync ? { sync } : {}),
    ...(push ? { push } : {}),
    replied: false,
    replyError: refusalOf('reply', err),
    ...(retried ? { postRetried: true as const } : {}),
  });

  let firstReply: ReplyOutcome;
  let postRetried = false;
  try {
    firstReply = runReply(replyArgs);
  } catch (err) {
    if (!isRetryableReplyError(err)) return replyFailed(err, false);
    if (!timeForPass(deadline)) return replyFailed(err, false);
    // The backoff itself spends the call's time: never sleep past the
    // deadline the answer has to be written by.
    await sleep(
      Math.min(
        retryDelayMs(DEFAULT_POST_RETRY_DELAY_MS),
        deadline - Date.now(),
      ),
    );
    if (!timeForPass(deadline)) return replyFailed(err, false);
    postRetried = true;
    try {
      firstReply = runReply(replyArgs);
    } catch (retryErr) {
      return replyFailed(retryErr, true);
    }
  }

  let finalReply = firstReply;
  let resolveRetried = false;
  let resolveRetryError: string | undefined;

  // A retry is a second full pass: it only runs while the call still has
  // time for one, and the first pass's result is never lost either way.
  if (
    firstReply.resolveSkipped.some(isRetryableResolveSkip) &&
    timeForPass(deadline)
  ) {
    await sleep(
      Math.min(
        retryDelayMs(DEFAULT_RESOLVE_RETRY_DELAY_MS),
        deadline - Date.now(),
      ),
    );
    if (timeForPass(deadline)) {
      resolveRetried = true;
      try {
        const secondReply = runReply(replyArgs);
        finalReply = mergeReplyOutcomes(firstReply, secondReply);
      } catch (err) {
        resolveRetryError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  let watchActive = false;
  try {
    const latestState = requireState(paths.statePath, args.pr);
    watchActive =
      (latestState.ended ?? null) === null &&
      Boolean(latestState.watch?.task) &&
      (!args.task || latestState.watch?.task === args.task);
  } catch {
    watchActive = false;
  }

  return {
    phase: 'done',
    pushed,
    ...commitFields(),
    ...(sync ? { sync } : {}),
    ...(push ? { push } : {}),
    replied: true,
    watchActive,
    reply: finalReply,
    ...(postRetried ? { postRetried: true as const } : {}),
    ...(resolveRetried ? { resolveRetried: true as const } : {}),
    ...(resolveRetryError ? { resolveRetryError } : {}),
  };
}

export const roundBeginCommand: CommandModule = {
  command: 'round-begin <pr>',
  describe:
    'Start a round in one step: verify ownership, sync worktree (auto-discarding prior worktree leftovers, never in-place), take snapshot (with one resync retry), fetch failed CI logs, and print a compact summary',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('task', TASK_OPTION)
      .option('discard', {
        type: 'boolean',
        default: false,
        describe:
          'Reset the worktree to the PR head before syncing (refused for --in-place)',
      })
      .option('lines', {
        type: 'number',
        default: DEFAULT_CI_LOG_LINES,
        describe: 'Lines to keep from the end of each failed CI job log',
      })
      .option('brief', {
        type: 'boolean',
        default: true,
        describe:
          'Automatically generate the fix brief markdown file when fixable events exist (--no-brief to disable)',
      })
      .option('context-ratio', {
        type: 'number',
        requiresArg: true,
        describe:
          'Current session context usage ratio (0..1) for auto-compress threshold evaluation',
      }),
  handler: async (argv) => {
    const contextRatio =
      argv['context-ratio'] === undefined
        ? undefined
        : Number(argv['context-ratio']);
    const outcome = await runRoundBegin({
      pr: Number(argv['pr']),
      task: taskArg(argv),
      discard: Boolean(argv['discard']),
      lines:
        argv['lines'] === undefined
          ? DEFAULT_CI_LOG_LINES
          : Number(argv['lines']),
      ...(argv['brief'] === false ? { noBrief: true } : {}),
      ...(contextRatio !== undefined ? { contextRatio } : {}),
    });
    writeStdoutLine(JSON.stringify(outcome));
  },
};

export const roundFinishCommand: CommandModule = {
  command: 'round-finish <pr> <plan>',
  describe:
    'Finish a round in one step: sync and push commits (unless --skip-push), then post replies and resolve fixed threads with built-in transient retry',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .positional('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the reply plan JSON file',
      })
      .option('task', TASK_OPTION)
      .option('snapshot-round', {
        type: 'string',
        requiresArg: true,
        describe:
          'Round id from the initiating snapshot; required to authorize review thread resolution',
      })
      .option('adopt', {
        type: 'boolean',
        default: false,
        describe:
          'Adopt a commit already pushed to the PR branch outside autofix-pr (requires --snapshot-round matching the active round snapshot; fails closed)',
      })
      .option('skip-push', {
        type: 'boolean',
        default: false,
        describe:
          'Skip sync and push (for unverified, no-commit, or rerun-only rounds)',
      })
      .option('discard', {
        type: 'boolean',
        default: false,
        describe:
          'With --skip-push: discard unpushed worktree changes before replying (refused for --in-place)',
      })
      // Declared positive, as `reply` and `schedule` do: yargs' boolean
      // negation turns `--no-post` into `post: false`, so a literal
      // `no-post` option would keep its default and `.strict()` would
      // reject the very spelling the tool emits.
      .option('post', {
        type: 'boolean',
        default: true,
        describe:
          'Post the replies and the summary; --no-post only records what was handled',
      })
      .option('resolve', {
        type: 'boolean',
        default: true,
        describe:
          'Resolve review threads marked fixed in the plan; --no-resolve leaves them open',
      }),
  handler: async (argv) => {
    const snapshotRound =
      typeof argv['snapshot-round'] === 'string'
        ? argv['snapshot-round']
        : undefined;
    const outcome = await runRoundFinish({
      pr: Number(argv['pr']),
      planPath: String(argv['plan']),
      task: taskArg(argv),
      snapshotRound,
      adopt: Boolean(argv['adopt']),
      skipPush: Boolean(argv['skip-push']),
      discard: Boolean(argv['discard']),
      noPost: argv['post'] === false,
      noResolve: argv['resolve'] === false,
    });
    writeStdoutLine(JSON.stringify(outcome));
  },
};
