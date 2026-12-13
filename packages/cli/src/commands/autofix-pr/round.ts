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
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  CI_LOG_BUDGET_MS,
  DEFAULT_CI_LOG_LINES,
  fetchCiLog,
} from './ci-log.js';
import { assertNoFixInFlight } from './fix.js';
import { runPush, type PushOutcome } from './push.js';
import { AutofixPrRefusal, refusalOf, type RefusalLine } from './refusal.js';
import { runReply, type ReplyOutcome } from './reply.js';
import { takeSnapshot, type Snapshot, type SnapshotEvent } from './snapshot.js';
import {
  assertPositiveInteger,
  assertWatching,
  autofixPrPaths,
  MAX_PUSHES,
  requireState,
  resolveWatchRoot,
  statePaths,
  TASK_OPTION,
  taskArg,
  type AutofixPrState,
} from './state.js';
import { runSync, type SyncOutcome } from './sync.js';

const EXCERPT_MAX_CHARS = 200;
const MAX_SUMMARY_EVENTS = 100;
const DEFAULT_POST_RETRY_DELAY_MS = 1_500;
const DEFAULT_RESOLVE_RETRY_DELAY_MS = 2_000;

const TRANSIENT_RESOLVE_REASONS = new Set([
  'head_mismatch',
  'recheck_failed',
  'request_failed',
]);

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
    }
  | {
      status: 'rerun';
      reason: string;
    };

export interface RoundBeginArgs {
  pr: number;
  task?: string;
  discard?: boolean;
  lines?: number;
}

export interface RoundBeginOutcome {
  action: Snapshot['action'] | 'blocked';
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
  eventCount: number;
  eventTypes: Array<SnapshotEvent['type']>;
  events: RoundEventSummary[];
  eventsTotal?: number;
  eventsOmitted?: number;
  ciLogs: Record<string, RoundCiLogEntry>;
  truncated?: string[];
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
): RoundWatchSummary {
  const paths = statePaths(root, state);
  return {
    worktreePath: paths.worktreePath,
    remote: state.remote,
    baseRefName: state.baseRefName,
    headRefName: state.headRefName,
    pushTarget: state.pushTarget,
    inPlace: state.inPlace === true,
    preparedAt: state.preparedAt ?? null,
    pushes: state.pushCount ?? 0,
    maxPushes: MAX_PUSHES,
  };
}

function syncForRoundBegin(
  pr: number,
  inPlace: boolean,
  explicitDiscard: boolean,
  task: string | undefined,
): { sync: SyncOutcome; autoDiscarded: boolean } {
  let autoDiscarded = false;
  let sync: SyncOutcome;
  try {
    sync = runSync(pr, explicitDiscard, task);
  } catch (err) {
    if (
      !inPlace &&
      !explicitDiscard &&
      err instanceof AutofixPrRefusal &&
      err.code === 'worktree_dirty'
    ) {
      autoDiscarded = true;
      sync = runSync(pr, true, task);
    } else {
      throw err;
    }
  }
  if (
    !inPlace &&
    !explicitDiscard &&
    !autoDiscarded &&
    (sync.action === 'merge' || !sync.synced || (sync.unpushed ?? 0) > 0)
  ) {
    // The first sync cleared any stale fix marker on disk, so carry its
    // abandonedFix forward onto the discard outcome.
    const priorAbandonedFix = sync.abandonedFix;
    const discarded = runSync(pr, true, task);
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

export async function runRoundBegin(
  args: RoundBeginArgs,
): Promise<RoundBeginOutcome> {
  assertPositiveInteger(args.pr, 'pr');
  const lines = args.lines ?? DEFAULT_CI_LOG_LINES;
  assertPositiveInteger(lines, '--lines');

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
  );
  let moved = sync.moved;
  let abandonedFix = sync.abandonedFix;
  let resyncAttempts = 1;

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

  let taken = takeSnapshot({ pr: args.pr, task: args.task });
  if (taken.snapshot.action === 'resync') {
    resyncAttempts = 2;
    const second = syncForRoundBegin(args.pr, inPlace, false, args.task);
    sync = second.sync;
    moved = moved || second.sync.moved;
    autoDiscarded = autoDiscarded || second.autoDiscarded;
    abandonedFix = abandonedFix ?? second.sync.abandonedFix;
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
    taken = takeSnapshot({ pr: args.pr, task: args.task });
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
    const deadlineMs = Date.now() + CI_LOG_BUDGET_MS;
    for (const [runId, entry] of runJobs) {
      const directJobIds =
        entry.complete && entry.ids.length > 0 ? entry.ids : undefined;
      try {
        const log = await fetchCiLog(
          args.pr,
          runId,
          lines,
          args.task,
          directJobIds,
          deadlineMs,
        );
        ciLogs[String(runId)] = {
          status: 'ok',
          path: log.path,
          jobs: log.jobs,
          ...(log.unavailableJobs.length > 0
            ? { unavailableJobs: log.unavailableJobs }
            : {}),
        };
      } catch (err) {
        if (err instanceof AutofixPrRefusal && err.code === 'no_failed_job') {
          ciLogs[String(runId)] = { status: 'rerun', reason: err.message };
        } else {
          throw err;
        }
      }
    }
  }

  const allEvents = taken.snapshot.events;
  const summarized = allEvents.slice(0, MAX_SUMMARY_EVENTS).map(summarizeEvent);
  const eventsOmitted = Math.max(0, allEvents.length - summarized.length);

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
    synced: sync.synced,
    moved,
    ...(sync.unpushed !== undefined ? { unpushed: sync.unpushed } : {}),
    ...(sync.dropped !== undefined ? { dropped: sync.dropped } : {}),
    ...(autoDiscarded ? { autoDiscarded: true as const } : {}),
    ...(abandonedFix ? { abandonedFix } : {}),
    ...(resyncAttempts > 1 ? { resyncAttempts } : {}),
    watch: watchSummaryOf(root, latestState),
  };
}

export interface RoundFinishArgs {
  pr: number;
  planPath: string;
  task?: string;
  snapshotRound?: string;
  skipPush?: boolean;
  discard?: boolean;
  noPost?: boolean;
  noResolve?: boolean;
}

export interface RoundFinishOutcome {
  phase: 'done' | 'sync' | 'push' | 'discard' | 'reply_failed';
  pushed: boolean;
  sha?: string;
  pushes?: number;
  maxPushes?: number;
  reachedMaxPushes?: boolean;
  replied: boolean;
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

function mergeReplyOutcomes(
  first: ReplyOutcome,
  second: ReplyOutcome,
): ReplyOutcome {
  return {
    posted: [...first.posted, ...second.posted],
    skipped: first.skipped + second.skipped,
    adopted: first.adopted + second.adopted,
    handledCommentIds: first.handledCommentIds + second.handledCommentIds,
    handledChecks: first.handledChecks + second.handledChecks,
    ignoredChecks: first.ignoredChecks + second.ignoredChecks,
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
  let reachedMaxPushes = false;

  if (!args.skipPush) {
    sync = runSync(args.pr, false, args.task);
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

    push = runPush(args.pr, args.task, args.snapshotRound);
    if (!push.pushed) {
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
    pushed = true;
    reachedMaxPushes =
      push.pushes !== undefined &&
      push.maxPushes !== undefined &&
      push.pushes >= push.maxPushes;
  } else if (args.discard) {
    sync = runSync(args.pr, true, args.task);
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

  const replyArgs = {
    pr: args.pr,
    planPath: args.planPath,
    post: !args.noPost,
    resolve: !args.noResolve,
    task: args.task,
  };

  let firstReply: ReplyOutcome;
  let postRetried = false;
  try {
    firstReply = runReply(replyArgs);
  } catch (err) {
    if (isRetryableReplyError(err)) {
      postRetried = true;
      await sleep(retryDelayMs(DEFAULT_POST_RETRY_DELAY_MS));
      try {
        firstReply = runReply(replyArgs);
      } catch (retryErr) {
        if (pushed) {
          return {
            phase: 'reply_failed',
            pushed: true,
            sha: push?.sha,
            pushes: push?.pushes,
            maxPushes: push?.maxPushes,
            reachedMaxPushes,
            sync,
            push,
            replied: false,
            replyError: refusalOf('reply', retryErr),
            postRetried: true,
          };
        }
        throw retryErr;
      }
    } else if (pushed) {
      return {
        phase: 'reply_failed',
        pushed: true,
        sha: push?.sha,
        pushes: push?.pushes,
        maxPushes: push?.maxPushes,
        reachedMaxPushes,
        sync,
        push,
        replied: false,
        replyError: refusalOf('reply', err),
      };
    } else {
      throw err;
    }
  }

  let finalReply = firstReply;
  let resolveRetried = false;
  let resolveRetryError: string | undefined;

  if (
    firstReply.resolveSkipped.some((entry) =>
      TRANSIENT_RESOLVE_REASONS.has(entry.reason),
    )
  ) {
    resolveRetried = true;
    await sleep(retryDelayMs(DEFAULT_RESOLVE_RETRY_DELAY_MS));
    try {
      const secondReply = runReply(replyArgs);
      finalReply = mergeReplyOutcomes(firstReply, secondReply);
    } catch (err) {
      resolveRetryError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    phase: 'done',
    pushed,
    ...(pushed
      ? {
          sha: push?.sha,
          pushes: push?.pushes,
          maxPushes: push?.maxPushes,
          reachedMaxPushes,
        }
      : {}),
    ...(sync ? { sync } : {}),
    ...(push ? { push } : {}),
    replied: true,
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
      }),
  handler: async (argv) => {
    const outcome = await runRoundBegin({
      pr: Number(argv['pr']),
      task: taskArg(argv),
      discard: Boolean(argv['discard']),
      lines:
        argv['lines'] === undefined
          ? DEFAULT_CI_LOG_LINES
          : Number(argv['lines']),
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
      .option('no-post', {
        type: 'boolean',
        default: false,
        describe: 'Record handled items without posting replies on GitHub',
      })
      .option('no-resolve', {
        type: 'boolean',
        default: false,
        describe: 'Post replies without resolving fixed review threads',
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
      skipPush: Boolean(argv['skip-push']),
      discard: Boolean(argv['discard']),
      noPost: Boolean(argv['no-post']),
      noResolve: Boolean(argv['no-resolve']),
    });
    writeStdoutLine(JSON.stringify(outcome));
  },
};
