/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr fix-start` and `fix-end`: the attempt of a fix agent the
// session runs in the background (Section 6.14). The session opens it as it
// launches the agent, refreshes the marker's time while the attempt lives,
// and the round that goes on when the agent ends claims it. While the marker
// is fresh, the helpers that would act on the worktree or the PR refuse and
// the gate stays quiet.

import { lstatSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { lstat as lstatAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  assertWatching,
  autofixPrPaths,
  isRegularFile,
  NO_FOLLOW,
  readGateCursor,
  readRegularFile,
  readRegularFileAsync,
  resolveWatchRoot,
  requireState,
  recordActivity,
  TASK_OPTION,
  taskArg,
  withWatchLock,
  type AutofixPrPaths,
} from './state.js';
import { AutofixPrRefusal } from './refusal.js';

export interface AutofixPrFixAttempt {
  version: 1;
  attempt: string;
  /** The watch's task when the attempt started. */
  task: string;
  /** The head the attempt started from. */
  head: string;
  startedAt: string;
}

/** The session refreshes the marker every 30 seconds and drops the attempt
 * once a refresh is a minute late (`FIX_HEARTBEAT_MS` and
 * `FIX_HEARTBEAT_LATE_MS` in core): fresh while the attempt may be live. */
export const FIX_FRESH_MS = 90_000;
/** The session stops the agent at 240 minutes, and the round may claim the
 * attempt until 250 (`FIX_TIME_LIMIT_MS` and `FIX_CLAIM_DEADLINE_MS` in
 * core). This bound must stay above that deadline: a claimable attempt read
 * as left behind would be removed by the next `sync`. The five minutes over
 * it leave room for the clocks. A marker kept fresh for longer is no
 * attempt of the session's. */
export const FIX_MAX_AGE_MS = 255 * 60_000;
/** How far ahead of this clock another's may run. */
const CLOCK_SKEW_MS = 60_000;
/** How old a round's snapshot may be when its fix starts. */
export const FIX_SNAPSHOT_MAX_AGE_MS = 30 * 60_000;

// The session makes the id: `randomBytes(6)`, in hex.
const ATTEMPT_RE = /^[0-9a-f]{12}$/;

function assertAttemptId(attempt: string): void {
  if (!ATTEMPT_RE.test(attempt)) {
    throw new TypeError(
      `--attempt must be the id the session opened the attempt with, got ${JSON.stringify(attempt)}`,
    );
  }
}

function isFixAttempt(value: unknown): value is AutofixPrFixAttempt {
  const v = value as Partial<AutofixPrFixAttempt> | null;
  return (
    typeof v === 'object' &&
    v !== null &&
    v.version === 1 &&
    typeof v.attempt === 'string' &&
    ATTEMPT_RE.test(v.attempt) &&
    typeof v.task === 'string' &&
    typeof v.head === 'string' &&
    typeof v.startedAt === 'string' &&
    Number.isFinite(Date.parse(v.startedAt))
  );
}

/**
 * The marker as it is on disk: absent (null), or present with its attempt —
 * null when it is not one, which is never fresh — and its modification time.
 */
export function readFixMarker(
  paths: AutofixPrPaths,
): { attempt: AutofixPrFixAttempt | null; mtimeMs: number } | null {
  const stat = lstatSync(paths.fixPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) return { attempt: null, mtimeMs: stat.mtimeMs };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularFile(paths.fixPath) ?? 'null');
  } catch {
    parsed = null;
  }
  return {
    attempt: isFixAttempt(parsed) ? parsed : null,
    mtimeMs: stat.mtimeMs,
  };
}

export async function readFixMarkerAsync(
  paths: AutofixPrPaths,
): Promise<{ attempt: AutofixPrFixAttempt | null; mtimeMs: number } | null> {
  let stat;
  try {
    stat = await lstatAsync(paths.fixPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile()) return { attempt: null, mtimeMs: stat.mtimeMs };
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readRegularFileAsync(paths.fixPath)) ?? 'null');
  } catch {
    parsed = null;
  }
  return {
    attempt: isFixAttempt(parsed) ? parsed : null,
    mtimeMs: stat.mtimeMs,
  };
}

/**
 * The attempt whose agent is working in the worktree: a marker the session
 * refreshed just now, of an attempt that started neither ahead of this
 * clock nor longer ago than any attempt lives. Anything else is a marker
 * its session left behind when it ended.
 */
export function fixInFlight(
  paths: AutofixPrPaths,
  now = Date.now(),
): AutofixPrFixAttempt | null {
  return freshAttempt(readFixMarker(paths), now);
}

/** The attempt of a marker read already, when it is fresh. */
export function freshAttempt(
  marker: ReturnType<typeof readFixMarker>,
  now = Date.now(),
): AutofixPrFixAttempt | null {
  if (!marker?.attempt) return null;
  const started = Date.parse(marker.attempt.startedAt);
  const fresh =
    marker.mtimeMs <= now + CLOCK_SKEW_MS &&
    now - marker.mtimeMs <= FIX_FRESH_MS &&
    started <= now + CLOCK_SKEW_MS &&
    now - started < FIX_MAX_AGE_MS;
  return fresh ? marker.attempt : null;
}

/** Refuses while a fix agent works in the PR's worktree. */
export function assertNoFixInFlight(
  paths: AutofixPrPaths,
  prNumber: number,
  now = Date.now(),
): void {
  const attempt = fixInFlight(paths, now);
  if (!attempt) return;
  throw new AutofixPrRefusal(
    'fix_in_flight',
    `a fix agent is working in PR #${prNumber}'s worktree (attempt ` +
      `${attempt.attempt}, started ${attempt.startedAt}); its round goes on ` +
      `when it ends. In the session that runs it, /autofix-pr stop ` +
      `${prNumber} stops it; it ends by itself within 255 minutes, and one ` +
      `its session gave up on within 90 seconds.`,
  );
}

/**
 * Removes a marker its session left behind, and says when that attempt
 * started (null when the marker named none). A fresh marker is kept.
 */
export function clearAbandonedFix(
  paths: AutofixPrPaths,
  now = Date.now(),
): { startedAt: string | null } | null {
  const marker = readFixMarker(paths);
  if (!marker || fixInFlight(paths, now)) return null;
  // Recursive: a directory planted under the name is no attempt either.
  rmSync(paths.fixPath, { force: true, recursive: true });
  // Its round's snapshot goes with it: no later attempt starts from that.
  if (isRegularFile(paths.snapshotPath)) rmSync(paths.snapshotPath);
  return { startedAt: marker.attempt?.startedAt ?? null };
}

/** Where the round writes its brief: beside the state file. */
export function briefPath(paths: AutofixPrPaths, prNumber: number): string {
  return join(dirname(paths.statePath), `autofix-pr-${prNumber}-brief.md`);
}

/** Where a claimed attempt's snapshot goes: no later attempt takes it. */
export function fixSnapshotPath(
  paths: AutofixPrPaths,
  prNumber: number,
): string {
  return join(
    dirname(paths.statePath),
    `autofix-pr-${prNumber}-fix-snapshot.json`,
  );
}

/** The active round's prepared snapshot path: `snapshot.json`, or the
 * background-fix claimed copy when `fix-end` moved it. */
export function roundSnapshotPath(
  paths: AutofixPrPaths,
  prNumber: number,
): string {
  return isRegularFile(paths.snapshotPath)
    ? paths.snapshotPath
    : fixSnapshotPath(paths, prNumber);
}

/** The `roundId`, `headSha` and `readAt` (epoch ms) recorded on the current
 * round's prepared snapshot, or nulls when missing or unreadable. `readAt` is
 * when the round started: it is what binds local evidence — a reflog entry,
 * say — to this round rather than to any earlier one. */
export function readRoundSnapshot(
  paths: AutofixPrPaths,
  prNumber: number,
): { roundId: string | null; headSha: string | null; readAt: number | null } {
  const empty = { roundId: null, headSha: null, readAt: null };
  const path = roundSnapshotPath(paths, prNumber);
  if (!isRegularFile(path)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      roundId?: unknown;
      headSha?: unknown;
      readAt?: unknown;
    } | null;
    const readAt =
      typeof parsed?.readAt === 'string' ? Date.parse(parsed.readAt) : NaN;
    return {
      roundId:
        typeof parsed?.roundId === 'string' && parsed.roundId.length > 0
          ? parsed.roundId
          : null,
      headSha:
        typeof parsed?.headSha === 'string' &&
        /^[0-9a-f]{40,64}$/.test(parsed.headSha)
          ? parsed.headSha
          : null,
      readAt: Number.isFinite(readAt) ? readAt : null,
    };
  } catch {
    return empty;
  }
}

/**
 * Refuses unless the round prepared a snapshot to fix, at the watch's head
 * and recently, that no attempt claimed yet: an attempt is that round's,
 * not any agent's the session starts at the worktree.
 */
function assertRoundToFix(
  paths: AutofixPrPaths,
  prNumber: number,
  head: string,
  task: string,
): void {
  const stat = lstatSync(paths.snapshotPath, { throwIfNoEntry: false });
  let snapshot: {
    action?: unknown;
    headSha?: unknown;
    task?: unknown;
    readAt?: unknown;
  } | null = null;
  if (stat?.isFile()) {
    try {
      snapshot = JSON.parse(readFileSync(paths.snapshotPath, 'utf8'));
    } catch {
      snapshot = null;
    }
  }
  if (
    !stat ||
    snapshot?.action !== 'fix' ||
    snapshot.headSha !== head ||
    // A round of the watch's task: a `--once` round's fix is its own.
    snapshot.task !== task ||
    Date.now() - stat.mtimeMs > FIX_SNAPSHOT_MAX_AGE_MS
  ) {
    throw new AutofixPrRefusal(
      'no_background_fix',
      `no round of PR #${prNumber} has a fix to start: a fix runs in the ` +
        `background only after the snapshot of a round of the watch's task ` +
        `(action "fix" at the watch's head, within ` +
        `${FIX_SNAPSHOT_MAX_AGE_MS / 60_000} minutes).`,
    );
  }
  // The gate reported what it read after the round's snapshot did: its fire
  // is queued, and its round, run while this fix worked, would find nothing
  // to do and never get the reported events again. A foreground fix keeps
  // it after. A cursor that cannot be read says nothing here.
  let reportedAt = Number.NaN;
  try {
    reportedAt = Date.parse(readGateCursor(paths.gatePath)?.reportedAt ?? '');
  } catch {
    reportedAt = Number.NaN;
  }
  const readAt =
    typeof snapshot.readAt === 'string' ? Date.parse(snapshot.readAt) : NaN;
  if (!(reportedAt <= readAt) && Number.isFinite(reportedAt)) {
    throw new AutofixPrRefusal(
      'no_background_fix',
      `no round of PR #${prNumber} has a fix to start: the gate reported ` +
        `more since the round's snapshot; the fix runs in the foreground.`,
    );
  }
}

export interface FixStartArgs {
  pr: number;
  attempt: string;
}

export function runFixStart(args: FixStartArgs): AutofixPrFixAttempt & {
  marker: string;
} {
  assertAttemptId(args.attempt);
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  return withWatchLock(paths, args.pr, () => {
    const state = requireState(paths.statePath, args.pr);
    assertWatching(state);
    if (state.inPlace) {
      throw new AutofixPrRefusal(
        'no_background_fix',
        `PR #${args.pr} is an in-place watch: its fixes run in the foreground, in the user's checkout, never in the background.`,
      );
    }
    const task = state.watch?.task;
    if (!task) {
      throw new AutofixPrRefusal(
        'no_background_fix',
        `PR #${args.pr} has no scheduled task: a fix runs in the background only in a watch.`,
      );
    }
    // With what the skill reports: how that fix ends.
    assertNoFixInFlight(paths, args.pr);
    // Only a round's sync (or a take-over, or cleanup) removes one its
    // session left behind, and the round then discards what it made.
    if (readFixMarker(paths)) {
      throw new Error(
        `an earlier attempt of PR #${args.pr}'s fix was left behind; the round's sync removes it first.`,
      );
    }
    assertRoundToFix(paths, args.pr, state.lastKnownHeadSha, task);
    const attempt: AutofixPrFixAttempt = {
      version: 1,
      attempt: args.attempt,
      task,
      head: state.lastKnownHeadSha,
      startedAt: new Date().toISOString(),
    };
    atomicWriteFileSync(
      paths.fixPath,
      `${JSON.stringify(attempt, null, 2)}\n`,
      NO_FOLLOW,
    );
    const { reportedLostSnapshotAttempt: _cleared, ...cleanState } = state;
    recordActivity(paths, cleanState, 'fixStarted');
    return { ...attempt, marker: paths.fixPath };
  });
}

export interface FixEndArgs {
  pr: number;
  attempt: string;
  task?: string;
  /** The session ends an attempt no round claims (a launch that failed):
   * the marker goes, and the round's snapshot stays for the round. */
  abandon?: boolean;
  outcome?: 'completed' | 'failed' | 'cancelled';
}

export type FixEndResult =
  | {
      attempt: string;
      head: string;
      startedAt: string;
      /** The snapshot of the round the attempt belongs to. */
      snapshot: string;
      /** The `roundId` recorded on the claimed snapshot (if present). */
      roundId?: string;
      brief: string;
    }
  /** Not claimed: the round's snapshot is gone, so no round goes on from
   * the attempt. Its marker is left to go stale, and the round after it
   * discards and redoes the fix. */
  | { attempt: string; lostSnapshot: true };

export function runFixEnd(args: FixEndArgs): FixEndResult {
  assertAttemptId(args.attempt);
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  return withWatchLock(paths, args.pr, () => {
    const state = requireState(paths.statePath, args.pr);
    assertWatching(state, args.task);
    const marker = readFixMarker(paths);
    if (marker?.attempt?.attempt !== args.attempt) {
      throw new Error(
        `attempt ${args.attempt} of PR #${args.pr}'s fix is not in flight: ` +
          `it was abandoned, or a later round discarded it.`,
      );
    }
    // The round's snapshot, claimed: no later attempt starts from it. Its
    // `--no-reply` and instructions are the session's to say, from what
    // `schedule` printed it, not this file's. Moved before the marker goes,
    // so a move that fails leaves the attempt to the next round's sync.
    const snapshot = fixSnapshotPath(paths, args.pr);
    if (!args.abandon) {
      // Gone, the attempt has no round to go on from: it is left to go
      // stale, and the round after it discards and redoes it.
      if (!isRegularFile(paths.snapshotPath)) {
        if (state.reportedLostSnapshotAttempt !== args.attempt) {
          recordActivity(
            paths,
            { ...state, reportedLostSnapshotAttempt: args.attempt },
            'lostSnapshot',
          );
        }
        return { attempt: args.attempt, lostSnapshot: true };
      }
      rmSync(snapshot, { force: true, recursive: true });
      renameSync(paths.snapshotPath, snapshot);
    }
    rmSync(paths.fixPath, { force: true });
    const outcome = args.abandon ? 'unclaimed' : args.outcome;
    if (outcome) {
      const { reportedLostSnapshotAttempt: _cleared, ...cleanState } = state;
      recordActivity(paths, cleanState, outcome);
    }
    let roundId: string | undefined;
    if (!args.abandon && isRegularFile(snapshot)) {
      try {
        const parsed = JSON.parse(readFileSync(snapshot, 'utf8')) as {
          roundId?: unknown;
        } | null;
        if (typeof parsed?.roundId === 'string' && parsed.roundId.length > 0) {
          roundId = parsed.roundId;
        }
      } catch {
        // Leave roundId omitted when the claimed snapshot cannot be parsed.
      }
    }
    return {
      attempt: marker.attempt.attempt,
      head: marker.attempt.head,
      startedAt: marker.attempt.startedAt,
      snapshot,
      ...(roundId ? { roundId } : {}),
      brief: briefPath(paths, args.pr),
    };
  });
}

const ATTEMPT_OPTION = {
  type: 'string',
  demandOption: true,
  requiresArg: true,
  describe: 'The id the session opened the attempt with',
} as const;

export const fixStartCommand: CommandModule = {
  command: 'fix-start <pr>',
  describe:
    'Open the attempt of a background fix agent (run by the session as it launches the agent)',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('attempt', ATTEMPT_OPTION),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runFixStart({
          pr: Number(argv['pr']),
          attempt: String(argv['attempt']),
        }),
      ),
    );
  },
};

export const fixEndCommand: CommandModule = {
  command: 'fix-end <pr>',
  describe:
    "Claim a background fix's attempt once its agent ended, and print what the rest of the round needs",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('attempt', ATTEMPT_OPTION)
      .option('task', TASK_OPTION)
      .option('outcome', {
        choices: ['completed', 'failed', 'cancelled'] as const,
        hidden: true,
      })
      .option('abandon', {
        type: 'boolean',
        default: false,
        describe:
          "End an attempt no round claims (run by the session): remove the marker, keep the round's snapshot",
      }),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runFixEnd({
          pr: Number(argv['pr']),
          attempt: String(argv['attempt']),
          task: taskArg(argv),
          abandon: Boolean(argv['abandon']),
          outcome:
            argv['outcome'] === 'completed' ||
            argv['outcome'] === 'failed' ||
            argv['outcome'] === 'cancelled'
              ? argv['outcome']
              : undefined,
        }),
      ),
    );
  },
};
