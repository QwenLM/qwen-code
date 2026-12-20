/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr status`: what each watch of this clone recorded, read from
// its files alone — no lock and no GitHub call — so `/autofix-pr status` and
// `/autofix-pr resume` see every watch, whichever session owns it.

import { existsSync, readdirSync, statSync } from 'node:fs';
import {
  access as accessAsync,
  readdir as readdirAsync,
  stat as statAsync,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { CommandModule } from 'yargs';
import { statSigAsync } from '../../serve/stat-cache-utils.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { unsavedWork } from './cleanup.js';
import {
  untrustedCheckoutGit,
  untrustedGitfile,
  untrustedSubmodules,
} from './worktree.js';
import { DEFAULT_EVERY } from './schedule.js';
import {
  assertPositiveInteger,
  autofixPrPaths,
  cloneWorktreeRoots,
  currentSessionId,
  isRegularFile,
  isRegularFileAsync,
  readGateCursor,
  readGateCursorAsync,
  readState,
  readStateAsync,
  sameRepository,
  statePaths,
  trustAnchor,
  vouchedScanRoots,
  vouchedScanRootsAsync,
  type AutofixPrGateCursor,
  type AutofixPrSavedWatchOptions,
  type AutofixPrState,
  type AutofixPrWatchOptions,
  type NeedsHumanItem,
} from './state.js';
import {
  loadWatchProfile,
  resolveEffectiveMaxPushes,
  userWatchProfileSettingsPath,
} from './watch-profile.js';
import {
  fixInFlight,
  fixSnapshotPath,
  freshAttempt,
  readFixMarker,
  readFixMarkerAsync,
} from './fix.js';

export interface WatchStatus {
  pr: number;
  repo: string;
  host: string;
  url: string;
  headRefName: string;
  pushTarget: string;
  headSha: string;
  pushes: number;
  maxPushes: number;
  /** The session that owns the watch; '' when prepared outside one. */
  session: string;
  /** When `prepare` made the watch, or null for one from before it said. */
  preparedAt: string | null;
  thisSession: boolean;
  /** The last run of the watch's own gate (one with its session) that read
   * the PR, or null before the first. */
  lastCheck: string | null;
  /** `lastCheck` is within two of the watch's intervals: a gate, of this
   * session or another, is likely still running. */
  checkedRecently: boolean;
  /** The last round's prepared snapshot, or null before the first. */
  lastRound: string | null;
  /** The PR was merged or closed when the gate last read it, and the watch
   * was not cleaned up. As of `lastCheck`: the PR may have been reopened. */
  stopped: 'merged' | 'closed' | null;
  /** The scheduled task `schedule` recorded; null for `--once`. */
  watch: AutofixPrWatchOptions | null;
  /** Watch settings kept when `cleanup` ended a watch while preserving its
   * worktree, without the ended `task` id. */
  lastWatch?: AutofixPrSavedWatchOptions;
  /** A `cleanup` that kept the worktree ended the watch: when and why. */
  ended: { at: string; reason: string } | null;
  activity?: AutofixPrState['activity'];
  needsHuman: NeedsHumanItem[];
  worktreePath: string;
  worktreeExists: boolean;
  /** `prepare --in-place`: the watch fixes in the user's own checkout
   * (`worktreePath`), so `worktreeWork` is what that checkout holds. */
  inPlace: boolean;
  /** `prepare --autonomous`: set when autonomous execution is active. */
  autonomous?: true;
  strict?: boolean;
  /** Every git directory a command in the worktree reads — its own and
   * each checked-out submodule's — is one the clone keeps, outside the
   * worktree; read from the files (Section 6.12 of the design). */
  gitTrusted: boolean;
  /** What the worktree (or its branch) holds that the PR does not, as
   * `cleanup` judges it without asking the remote, or null. A round that
   * starts on it discards it. */
  worktreeWork: string | null;
  /** The attempt of a fix agent run in the background, or null: while
   * `fresh` it has not ended — its agent works in the worktree, or has
   * ended (finished or stopped) and the round may still claim it — and the
   * round's helpers refuse; otherwise its session left it behind (Section 6.14). */
  fix: {
    attempt: string | null;
    startedAt: string | null;
    fresh: boolean;
  } | null;
}

export interface StatusOutcome {
  /** When this was read, for comparing `lastCheck` with. */
  now: string;
  watches: WatchStatus[];
  /** State files that could not be read, with the reason. */
  unreadable?: Array<{ pr: number; error: string }>;
}

export interface WatchTimeInputs {
  every: number;
  lastCheck: string | null;
  fixMarker: ReturnType<typeof readFixMarker>;
}

export interface ObservedWatchFileSig {
  path: string;
  followSymlinks: boolean;
  sig: string;
}

export interface StatusAsyncSnapshot {
  outcome: StatusOutcome;
  /** Time inputs 1:1 with `outcome.watches` for cache-hit recomputation. */
  watchTimeInputs: WatchTimeInputs[];
  /**
   * Pre-read stat signatures of watch files and worktree paths for cache
   * validation, including a `missing` signature for each `preScanNames` entry
   * this read's own enumeration did not return.
   */
  observedFileSigs: ObservedWatchFileSig[];
  /**
   * False when a stat observation hit an unexpected error, or when a
   * non-primary root the caller handed in could not be listed — such a root
   * contributes neither a watch nor a signature to compare on the next hit.
   */
  cacheable: boolean;
}

export function refreshWatchStatusTime<
  T extends Pick<WatchStatus, 'checkedRecently' | 'fix'>,
>(watch: T, inputs: WatchTimeInputs, nowMs: number): T {
  return {
    ...watch,
    checkedRecently:
      inputs.lastCheck !== null &&
      nowMs - Date.parse(inputs.lastCheck) < 2 * inputs.every * 60_000,
    fix:
      watch.fix === null
        ? null
        : {
            ...watch.fix,
            fresh: freshAttempt(inputs.fixMarker, nowMs) !== null,
          },
  };
}

// The name `autofixPrPaths` gives it: no leading zero.
export const STATE_FILE_RE = /^autofix-pr-([1-9]\d*)-state\.json$/;

/** The gate cursor of this watch, or null. The cursor outlives a watch
 * (`cleanup` keeps it), so it may be another repository's PR of the same
 * number, or what the gate saw before this watch was prepared — a PR
 * closed then, and reopened since; one that cannot be read says nothing
 * about the watch. */
function cursorOf(
  path: string,
  state: { host: string; owner: string; repo: string; preparedAt?: string },
): AutofixPrGateCursor | null {
  try {
    const cursor = isRegularFile(path) ? readGateCursor(path) : null;
    if (!cursor || !sameRepository(cursor, state)) return null;
    if (
      state.preparedAt !== undefined &&
      statSync(path).mtimeMs < Date.parse(state.preparedAt)
    ) {
      return null;
    }
    return cursor;
  } catch {
    return null;
  }
}

function latest(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return a ?? b;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function fixOf(
  paths: ReturnType<typeof autofixPrPaths>,
  now: number,
): WatchStatus['fix'] {
  const marker = readFixMarker(paths);
  if (!marker) return null;
  return {
    attempt: marker.attempt?.attempt ?? null,
    startedAt: marker.attempt?.startedAt ?? null,
    fresh: fixInFlight(paths, now) !== null,
  };
}

function modifiedAt(path: string): string | null {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return null;
  }
}

async function existsAsync(filePath: string): Promise<boolean> {
  try {
    await accessAsync(filePath);
    return true;
  } catch {
    return false;
  }
}

async function modifiedAtAsync(filePath: string): Promise<string | null> {
  try {
    return (await statAsync(filePath)).mtime.toISOString();
  } catch {
    return null;
  }
}

async function cursorOfAsync(
  filePath: string,
  state: { host: string; owner: string; repo: string; preparedAt?: string },
): Promise<AutofixPrGateCursor | null> {
  try {
    const cursor = (await isRegularFileAsync(filePath))
      ? await readGateCursorAsync(filePath)
      : null;
    if (!cursor || !sameRepository(cursor, state)) return null;
    if (
      state.preparedAt !== undefined &&
      (await statAsync(filePath)).mtimeMs < Date.parse(state.preparedAt)
    ) {
      return null;
    }
    return cursor;
  } catch {
    return null;
  }
}

async function observeFileSigAsync(
  filePath: string,
  followSymlinks: boolean,
): Promise<{ sig: string; ok: boolean }> {
  try {
    return { sig: await statSigAsync(filePath, followSymlinks), ok: true };
  } catch {
    return { sig: '', ok: false };
  }
}

export function runStatus(args: {
  pr?: number;
  /** false skips `worktreeWork` (null), a git scan of the worktree. */
  work?: boolean;
  /** false runs no git command at all: `worktreeWork` is null and
   * `gitTrusted` false, unchecked. The daemon's listing runs on its own
   * thread, where a git command that hangs would hold every request. */
  git?: boolean;
  /** Scan only this worktree's `.qwen/tmp`, not the whole clone. By default
   * every worktree of the clone is scanned, so a watch is found whichever of
   * them holds it. */
  root?: string;
  /** Scan exactly these worktrees' `.qwen/tmp`, running no git command to
   * find them: the daemon enumerates the clone's worktrees itself, on its
   * own short timeout, and passes them here. Takes precedence over `root`. */
  roots?: string[];
  /** Whose watches are `thisSession`: by default, the session this runs in
   * (`QWEN_CODE_SESSION_ID`); null for none. */
  session?: string | null;
  /** Caller already ran {@link vouchedScanRootsAsync} over `roots`; skip
   * redundant synchronous re-vouching on the daemon event loop. */
  preVouched?: boolean;
}): StatusOutcome {
  if (args.pr !== undefined) assertPositiveInteger(args.pr, 'PR number');
  const roots =
    args.roots ??
    (args.root !== undefined ? [args.root] : cloneWorktreeRoots());
  // Only genuine, non-nested worktrees of this clone are read: a watch
  // worktree's own `.qwen/tmp` or a foreign repository at a stale entry must
  // not forge a watch.
  const scanRoots =
    args.preVouched && args.roots ? roots : vouchedScanRoots(roots);
  const primary = scanRoots[0];
  // The worktree whose `.qwen/tmp` holds each PR's state. Git forbids one
  // branch in two worktrees, so a PR's watch lives in at most one; a stale
  // state file left in another loses to the one with a live worktree.
  const rootByPr = new Map<number, string>();
  for (const root of scanRoots) {
    const tmp = join(root, '.qwen', 'tmp');
    let found: number[];
    try {
      found = (existsSync(tmp) ? readdirSync(tmp) : [])
        .map((name) => STATE_FILE_RE.exec(name)?.[1])
        .filter((n): n is string => n !== undefined)
        .map(Number)
        .filter((n) => Number.isSafeInteger(n) && n > 0)
        .filter((n) => args.pr === undefined || n === args.pr);
    } catch (err) {
      // The primary root's read failure is a real diagnostic, not an empty
      // listing — surface it. A sibling worktree's `.qwen/tmp` may be a
      // regular file or inaccessible (ENOTDIR/EACCES); that root holds no
      // readable watch, and one bad sibling must not abort the listing of
      // every other worktree's watches (a 500 for the whole clone via daemon).
      if (root === primary) throw err;
      continue;
    }
    for (const pr of found) {
      const prev = rootByPr.get(pr);
      if (
        prev === undefined ||
        (!existsSync(autofixPrPaths(prev, pr).worktreePath) &&
          existsSync(autofixPrPaths(root, pr).worktreePath))
      ) {
        rootByPr.set(pr, root);
      }
    }
  }
  const numbers = [...rootByPr.keys()].sort((a, b) => a - b);
  const session =
    args.session === undefined ? currentSessionId() : args.session;
  const now = Date.now();
  const outcome: StatusOutcome = {
    now: new Date(now).toISOString(),
    watches: [],
  };
  const profile = loadWatchProfile();
  for (const pr of numbers) {
    const root = rootByPr.get(pr)!;
    const paths = autofixPrPaths(root, pr);
    try {
      if (!isRegularFile(paths.statePath)) {
        throw new Error(`${paths.statePath} is not a regular file`);
      }
      const state = readState(paths.statePath);
      if (!state) continue;
      // Every helper finds a watch by its file's number.
      if (state.prNumber !== pr) {
        throw new Error(
          `${paths.statePath} is the state of PR #${state.prNumber}`,
        );
      }
      const cursor = cursorOf(paths.gatePath, state);
      const lastCheck = isRegularFile(paths.checkedPath)
        ? modifiedAt(paths.checkedPath)
        : null;
      const every = state.watch?.every ?? DEFAULT_EVERY;
      const watchPaths = statePaths(root, state);
      outcome.watches.push({
        pr,
        repo: `${state.owner}/${state.repo}`,
        host: state.host,
        url: `https://${state.host}/${state.owner}/${state.repo}/pull/${pr}`,
        headRefName: state.headRefName,
        pushTarget: state.pushTarget,
        headSha: state.lastKnownHeadSha,
        pushes: state.pushCount ?? 0,
        maxPushes: resolveEffectiveMaxPushes(state, profile),
        session: state.sessionId,
        preparedAt: state.preparedAt ?? null,
        thisSession: state.sessionId === session,
        lastCheck,
        checkedRecently:
          lastCheck !== null &&
          now - Date.parse(lastCheck) < 2 * every * 60_000,
        // A claimed attempt took its round's snapshot.
        lastRound: latest(
          modifiedAt(paths.snapshotPath),
          modifiedAt(fixSnapshotPath(paths, pr)),
        ),
        stopped: cursor?.stopped ?? null,
        watch: state.watch ?? null,
        ...(state.lastWatch ? { lastWatch: state.lastWatch } : {}),
        ended: state.ended ?? null,
        ...(state.activity ? { activity: state.activity } : {}),
        needsHuman: state.needsHuman ?? [],
        // The recorded path goes stale when the clone moves; this one does
        // not — except an in-place watch's, which is the user's checkout
        // the state names, not a path the PR number derives.
        worktreePath: watchPaths.worktreePath,
        worktreeExists: existsSync(watchPaths.worktreePath),
        inPlace: state.inPlace === true,
        ...(state.autonomous === true ? { autonomous: true as const } : {}),
        ...(state.strict === true ? { strict: true } : {}),
        // Trust is anchored to the genuine clone recorded for the watch, never
        // to a discovered worktree whose `.git` a round's code could rewrite.
        // Only asked when git checks run — the daemon's `git: false` listing
        // runs no git.
        gitTrusted:
          args.git !== false &&
          existsSync(watchPaths.worktreePath) &&
          ((state.inPlace
            ? untrustedCheckoutGit(watchPaths.worktreePath, trustAnchor(state))
            : untrustedGitfile(watchPaths.worktreePath, trustAnchor(state))) ??
            untrustedSubmodules(
              watchPaths.worktreePath,
              trustAnchor(state),
            )) === null,
        worktreeWork:
          args.work === false || args.git === false
            ? null
            : unsavedWork(
                watchPaths,
                [state.lastKnownHeadSha, ...state.pushedShas],
                undefined,
                trustAnchor(state),
                state.inPlace === true,
              ),
        fix: fixOf(paths, now),
      });
    } catch (err) {
      const message = (err as Error).message;
      (outcome.unreadable ??= []).push({
        pr,
        // Whatever went wrong, it names the file and the way out.
        error: message.includes('cleanup')
          ? message
          : `${paths.statePath}: ${message}; \`qwen autofix-pr cleanup ${pr} --force\` discards it.`,
      });
    }
  }
  return outcome;
}

/**
 * Non-blocking async equivalent of `runStatus({ git: false })` for the daemon
 * HTTP listing path. Reads `.qwen/tmp` directories and watch state/gate/fix
 * files asynchronously without blocking the Node.js event loop, and returns
 * pre-read file signatures plus time inputs so the daemon can safely cache
 * unchanged listings.
 */
export async function runStatusAsync(args: {
  pr?: number;
  roots: string[];
  session?: string | null;
  preVouched?: boolean;
  /**
   * Watch-state names the caller observed per root before this read. Any of
   * those names this read's own enumeration does not return gets a signature,
   * so a file that vanished mid-read cannot be cached as if it had never been
   * there and stay hidden until the caller's ceiling.
   */
  preScanNames?: ReadonlyMap<string, readonly string[]>;
}): Promise<StatusAsyncSnapshot> {
  if (args.pr !== undefined) assertPositiveInteger(args.pr, 'PR number');
  const scanRoots = args.preVouched
    ? args.roots
    : await vouchedScanRootsAsync(args.roots);
  const primary = scanRoots[0];

  const observedMap = new Map<string, ObservedWatchFileSig>();
  let cacheable = true;
  const recordSig = async (
    filePath: string,
    followSymlinks: boolean,
  ): Promise<string | null> => {
    const key = `${followSymlinks ? '1' : '0'}:${filePath}`;
    const existing = observedMap.get(key);
    if (existing) return existing.sig;
    const obs = await observeFileSigAsync(filePath, followSymlinks);
    if (!obs.ok) {
      cacheable = false;
      return null;
    }
    observedMap.set(key, { path: filePath, followSymlinks, sig: obs.sig });
    return obs.sig;
  };

  const rootByPr = new Map<number, string>();
  for (const root of scanRoots) {
    const tmp = join(root, '.qwen', 'tmp');
    let names: string[] = [];
    try {
      names = await readdirAsync(tmp);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && root === primary) throw err;
      // A non-primary root is handed in only because the caller saw watch
      // state there. Failing to list it means this snapshot no longer matches
      // that observation. `names` stays empty, so the pipeline below finds
      // nothing and the missing-signature block records the refusal's evidence.
      if (root !== primary) cacheable = false;
    }
    const expectedNames = args.preScanNames?.get(root);
    if (expectedNames) {
      const returned = new Set(names);
      for (const name of expectedNames) {
        if (!returned.has(name)) {
          // Record the `missing` sentinel directly instead of re-stat'ing: if
          // the file reappeared between `readdir` and `lstat` (or the two
          // disagreed transiently), re-stat'ing would store the present
          // signature and serve a listing omitting the watch until the ceiling.
          const missingPath = join(tmp, name);
          const missingKey = `0:${missingPath}`;
          if (!observedMap.has(missingKey)) {
            observedMap.set(missingKey, {
              path: missingPath,
              followSymlinks: false,
              sig: 'missing',
            });
          }
        }
      }
    }
    const found = names
      .map((name) => STATE_FILE_RE.exec(name)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0)
      .filter((n) => args.pr === undefined || n === args.pr);
    for (const pr of found) {
      const prev = rootByPr.get(pr);
      if (prev === undefined) {
        rootByPr.set(pr, root);
        continue;
      }
      const prevWtPath = autofixPrPaths(prev, pr).worktreePath;
      const nextWtPath = autofixPrPaths(root, pr).worktreePath;
      const [prevSig, nextSig] = await Promise.all([
        recordSig(prevWtPath, true),
        recordSig(nextWtPath, true),
      ]);
      const prevExists =
        prevSig !== null
          ? prevSig !== 'missing'
          : await existsAsync(prevWtPath);
      const nextExists =
        nextSig !== null
          ? nextSig !== 'missing'
          : await existsAsync(nextWtPath);
      if (!prevExists && nextExists) {
        rootByPr.set(pr, root);
      }
    }
  }

  const numbers = [...rootByPr.keys()].sort((a, b) => a - b);
  const session =
    args.session === undefined ? currentSessionId() : args.session;
  const now = Date.now();
  const outcome: StatusOutcome = {
    now: new Date(now).toISOString(),
    watches: [],
  };
  const watchTimeInputs: WatchTimeInputs[] = [];
  const profile = loadWatchProfile();
  await recordSig(userWatchProfileSettingsPath(), true);

  for (const pr of numbers) {
    const root = rootByPr.get(pr)!;
    const paths = autofixPrPaths(root, pr);
    const claimedSnapshotPath = fixSnapshotPath(paths, pr);
    // Capture pre-read stat signatures for every file backing this PR so any
    // concurrent or subsequent edit invalidates a cached entry.
    await Promise.all([
      recordSig(paths.statePath, false),
      recordSig(paths.gatePath, false),
      recordSig(paths.checkedPath, false),
      recordSig(paths.snapshotPath, true),
      recordSig(claimedSnapshotPath, true),
      recordSig(paths.fixPath, false),
    ]);
    try {
      if (!(await isRegularFileAsync(paths.statePath))) {
        throw new Error(`${paths.statePath} is not a regular file`);
      }
      const state = await readStateAsync(paths.statePath);
      if (!state) continue;
      if (state.prNumber !== pr) {
        throw new Error(
          `${paths.statePath} is the state of PR #${state.prNumber}`,
        );
      }
      const watchPaths = statePaths(root, state);
      const [
        cursor,
        checkedIsRegular,
        snapshotMtime,
        fixSnapshotMtime,
        worktreeSig,
        fixMarker,
      ] = await Promise.all([
        cursorOfAsync(paths.gatePath, state),
        isRegularFileAsync(paths.checkedPath),
        modifiedAtAsync(paths.snapshotPath),
        modifiedAtAsync(claimedSnapshotPath),
        recordSig(watchPaths.worktreePath, true),
        readFixMarkerAsync(paths),
      ]);
      const lastCheck = checkedIsRegular
        ? await modifiedAtAsync(paths.checkedPath)
        : null;
      const worktreeExists =
        worktreeSig !== null
          ? worktreeSig !== 'missing'
          : await existsAsync(watchPaths.worktreePath);
      const every = state.watch?.every ?? DEFAULT_EVERY;
      outcome.watches.push({
        pr,
        repo: `${state.owner}/${state.repo}`,
        host: state.host,
        url: `https://${state.host}/${state.owner}/${state.repo}/pull/${pr}`,
        headRefName: state.headRefName,
        pushTarget: state.pushTarget,
        headSha: state.lastKnownHeadSha,
        pushes: state.pushCount ?? 0,
        maxPushes: resolveEffectiveMaxPushes(state, profile),
        session: state.sessionId,
        preparedAt: state.preparedAt ?? null,
        thisSession: state.sessionId === session,
        lastCheck,
        checkedRecently:
          lastCheck !== null &&
          now - Date.parse(lastCheck) < 2 * every * 60_000,
        lastRound: latest(snapshotMtime, fixSnapshotMtime),
        stopped: cursor?.stopped ?? null,
        watch: state.watch ?? null,
        ...(state.lastWatch ? { lastWatch: state.lastWatch } : {}),
        ended: state.ended ?? null,
        ...(state.activity ? { activity: state.activity } : {}),
        needsHuman: state.needsHuman ?? [],
        worktreePath: watchPaths.worktreePath,
        worktreeExists,
        inPlace: state.inPlace === true,
        ...(state.autonomous === true ? { autonomous: true as const } : {}),
        ...(state.strict === true ? { strict: true } : {}),
        gitTrusted: false,
        worktreeWork: null,
        fix: fixMarker
          ? {
              attempt: fixMarker.attempt?.attempt ?? null,
              startedAt: fixMarker.attempt?.startedAt ?? null,
              fresh: freshAttempt(fixMarker, now) !== null,
            }
          : null,
      });
      watchTimeInputs.push({ every, lastCheck, fixMarker });
    } catch (err) {
      const message = (err as Error).message;
      (outcome.unreadable ??= []).push({
        pr,
        error: message.includes('cleanup')
          ? message
          : `${paths.statePath}: ${message}; \`qwen autofix-pr cleanup ${pr} --force\` discards it.`,
      });
    }
  }

  return {
    outcome,
    watchTimeInputs,
    observedFileSigs: [...observedMap.values()],
    cacheable,
  };
}

export const statusCommand: CommandModule = {
  command: 'status [pr]',
  describe:
    "List this clone's watches from their files: head, pushes, owning session, last check and round, and what needs a human",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        describe: 'Only this PR',
      })
      .option('work', {
        type: 'boolean',
        default: true,
        describe:
          'Say what each worktree holds that the PR does not (--no-work skips that git scan, for a quick ownership check)',
      }),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runStatus({
          pr: argv['pr'] === undefined ? undefined : Number(argv['pr']),
          work: argv['work'] !== false,
        }),
      ),
    );
  },
};
