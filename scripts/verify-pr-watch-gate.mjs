#!/usr/bin/env node

/**
 * Gate wrapper for `/verify-pr <n> --watch`.
 *
 * The scheduled-task gate runs this in a fresh shell. It does the jobs the bare
 * probe cannot:
 *
 * 1. **Filter.** The probe prints JSON for any transition — a new comment or a
 *    failed check yields `action: "fix"` while the head is unchanged. The
 *    scheduler hands every non-empty gate output to the model, so a watch that
 *    forwards those spends turns on events a verification round does not act
 *    on. Only a moved head (`resync`) and `stop` (merged/closed) pass.
 * 2. **Ownership.** `autofix-pr snapshot --gate` keeps one cursor per PR, so a
 *    second watcher on the same PR consumes the events this one needs — the
 *    first consumer wins and the loser never wakes, including for `stop`. Setup
 *    refuses an existing cursor or prepared state, and reserves the PR in an
 *    ownership file with an atomic create, so two sessions racing a read-only
 *    check cannot both install before either probe has run.
 *
 * Usage:
 *   node verify-pr-watch-gate.mjs <pr> --repo <owner>/<repo> [--cli <qwen>]
 *   node verify-pr-watch-gate.mjs <pr> --check [--claim] [--state-root <dir>]
 *   node verify-pr-watch-gate.mjs <pr> --release [--reset-cursor] [--repo <owner>/<repo>] [--state-root <dir>]
 *
 * `--check` exits 3 when another consumer owns the PR; `--claim` reserves it.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entry-point.js';
import {
  readState,
  recordDelivery,
  statePath,
} from './verify-pr-watch-state.mjs';

export { isEntryPoint } from './lib/entry-point.js';

const SCRIPT_CLONE = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * `complete` is false when git could not answer the NUL-separated listing
 * (pre-2.36): the newline fallback yields the main worktree only, which locates
 * the root but must never authorise a clone-wide guard. Recovering sibling
 * roots by line-parsing is forbidden — a path may contain a newline — so
 * callers fail closed instead of treating a main-only list as authoritative.
 */
function listCloneWorktrees(dir) {
  if (!dir) return { roots: [], complete: false };
  const nul = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (nul.status === 0) {
    return {
      roots: nul.stdout
        .split('\0')
        .filter((entry) => entry.startsWith('worktree '))
        .map((entry) => entry.slice('worktree '.length))
        .filter((entry) => entry !== ''),
      complete: true,
    };
  }
  const plain = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (plain.status !== 0) return { roots: [], complete: false };
  const first = plain.stdout
    .split('\n')
    .find((line) => line.startsWith('worktree '));
  return {
    roots: first ? [first.slice('worktree '.length).trim()] : [],
    complete: false,
  };
}

function resolveMainWorktree(dir) {
  return listCloneWorktrees(dir).roots[0] ?? null;
}

/** A worktree root carries `.git` as a directory (main) or a gitfile (linked). */
function hasGitMarker(dir) {
  try {
    return (
      lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined
    );
  } catch {
    return false;
  }
}

function sameRealpath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function checkProbeWorktree(dir) {
  if (!dir)
    return { ok: false, mainRoot: null, worktrees: [], complete: false };
  const { roots, complete } = listCloneWorktrees(dir);
  const mainRoot = roots[0] ?? null;
  if (!mainRoot) return { ok: false, mainRoot: null, worktrees: [], complete };
  return {
    ok: sameRealpath(dir, mainRoot),
    mainRoot,
    worktrees: roots,
    complete,
  };
}

function sameRepo(a, b) {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    a.trim().toLowerCase() === b.trim().toLowerCase()
  );
}

/** The probe's action values that justify a model turn. */
export const PASSING_ACTIONS = new Set(['resync', 'stop']);

/**
 * Keeps the probe's line only when the head moved or the watch must stop.
 * Empty input stays empty; output that is not the probe's JSON is returned
 * unchanged, because swallowing it would hide a probe that changed its shape.
 */
export function filterGateOutput(text) {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    PASSING_ACTIONS.has(parsed.action)
  ) {
    return trimmed;
  }
  return '';
}

/**
 * Extracts the moved head SHA from a `resync` gate payload, or null for any
 * other action or malformed payload.
 */
export function extractDeliveredHead(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.action !== 'resync') {
    return null;
  }
  const sha =
    typeof parsed.headSha === 'string'
      ? parsed.headSha
      : Array.isArray(parsed.events)
        ? parsed.events.find(
            (e) =>
              e?.type === 'head_moved_externally' && typeof e.sha === 'string',
          )?.sha
        : null;
  return typeof sha === 'string' && /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
}

/**
 * Resolves the state root for gate pre-delivery from the script's own clone
 * (or an explicit `--state-root`), refusing to fall back to `process.cwd()`.
 */
export function resolveDeliveryRoot(
  stateRoot = null,
  scriptClone = SCRIPT_CLONE,
) {
  if (stateRoot) {
    return { root: resolve(stateRoot), reason: null };
  }
  const scriptRoot = resolveMainWorktree(scriptClone);
  if (scriptRoot) {
    return { root: scriptRoot, reason: null };
  }
  return { root: null, reason: `${scriptClone} is not a git worktree` };
}

/**
 * Filters probe output and pre-records a delivered `resync` head in
 * `deferredHeads` before emitting output to wake the model. Fail-open on state
 * lock/I/O errors so a transient contention never suppresses an
 * already-consumed cursor event.
 */
export function deliverGateOutput(
  text,
  { stateRoot = null, pr = null, repo = null, emit = null } = {},
) {
  const kept = filterGateOutput(text);
  const head = extractDeliveredHead(kept);
  if (head && stateRoot && Number.isInteger(pr) && pr > 0) {
    try {
      const res = recordDelivery(stateRoot, { pr, head, repo });
      if (res?.repoMismatch) {
        process.stderr.write(
          `verify-pr watch: pre-delivery skipped for ${head} (state belongs to ${res.recordedRepo}${repo ? `, not ${repo}` : ''})\n`,
        );
      } else if (res?.invalidRepo) {
        process.stderr.write(
          `verify-pr watch: pre-delivery skipped for ${head} (invalid --repo ${repo})\n`,
        );
      } else if (res?.locked) {
        process.stderr.write(
          `verify-pr watch: pre-delivery skipped for ${head} (state lock held)\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `verify-pr watch: could not pre-record delivered head ${head}: ${error.message}\n`,
      );
    }
  }
  if (kept !== '' && typeof emit === 'function') {
    emit(kept);
  }
  return kept;
}

/** File names `autofix-pr` uses under `.qwen/tmp` for one PR. */
export function ownedStateFiles(prNumber) {
  return [
    `autofix-pr-${prNumber}-gate.json`,
    `autofix-pr-${prNumber}-state.json`,
  ];
}

/**
 * Returns the files that show another consumer already watches this PR, under
 * `<stateRoot>/.qwen/tmp`. An empty array means the watch may install.
 */
export function conflictingStateFiles(stateRoot, prNumber) {
  const tmp = join(stateRoot, '.qwen', 'tmp');
  return ownedStateFiles(prNumber)
    .map((name) => join(tmp, name))
    .filter((path) => existsSync(path));
}

function pathIdentity(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function mergeConflictPaths(base, extra) {
  const out = [...base];
  const seen = new Set(base.map(pathIdentity));
  for (const path of extra) {
    const key = pathIdentity(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

function normalizeRootKey(path) {
  const key = pathIdentity(path).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function filterNonNestedWorktrees(worktrees) {
  const tmpRoots = new Set();
  for (const other of worktrees) {
    tmpRoots.add(normalizeRootKey(join(other, '.qwen', 'tmp')));
  }
  return worktrees.filter((root) => {
    let cur = normalizeRootKey(root);
    while (true) {
      if (tmpRoots.has(cur)) return false;
      const parent = dirname(cur);
      if (parent === cur) return true;
      cur = parent;
    }
  });
}

/**
 * Returns every regular `autofix-pr-<pr>-state.json` across the clone's
 * non-nested worktrees, mirroring `vouchedScanRoots` / `isRegularFile` in
 * `autofix-pr/state.ts`. `autofix-pr snapshot --gate` resolves state
 * clone-wide by PR number, so a regular state file in any non-nested worktree
 * means Autofix owns this PR's shared cursor — unless that watch has ended.
 * Cleanup keeps the file of a finished watch, so blocking on mere existence
 * would silence Verify for that PR permanently; `authority()` already treats
 * `ended` as not active, and this mirrors it.
 */
export function cloneAutofixStateFiles(worktrees, prNumber) {
  const [, stateName] = ownedStateFiles(prNumber);
  const found = [];
  for (const root of filterNonNestedWorktrees(worktrees)) {
    const candidate = join(root, '.qwen', 'tmp', stateName);
    let stat;
    try {
      stat = lstatSync(candidate, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (stat?.isFile() !== true) continue;
    try {
      if (JSON.parse(readFileSync(candidate, 'utf8'))?.ended) continue;
    } catch {
      // An unreadable or malformed state still claims the cursor: fail closed.
    }
    found.push(candidate);
  }
  return mergeConflictPaths([], found);
}

/** This watch's own reservation, distinct from the probe cursor it protects. */
export function ownershipPath(stateRoot, prNumber) {
  return join(
    stateRoot,
    '.qwen',
    'tmp',
    `verify-pr-watch-${prNumber}.owner.json`,
  );
}

export function readOwnership(stateRoot, prNumber) {
  try {
    return JSON.parse(readFileSync(ownershipPath(stateRoot, prNumber), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Reserves the PR for this install. `wx` makes the create atomic, so of two
 * sessions racing here exactly one wins. An existing claim is never taken over:
 * deciding from a timestamp that a claim is stale is itself a race — two
 * sessions can both judge it stale and both write — and a claim left by a dead
 * setup is released explicitly with `--release` instead.
 */
export function claimOwnership(stateRoot, prNumber, now = Date.now()) {
  const path = ownershipPath(stateRoot, prNumber);
  mkdirSync(join(stateRoot, '.qwen', 'tmp'), { recursive: true });
  const payload = `${JSON.stringify(
    {
      version: 1,
      pr: prNumber,
      claimedAt: new Date(now).toISOString(),
      pid: process.pid,
    },
    null,
    2,
  )}\n`;
  try {
    writeFileSync(path, payload, { flag: 'wx' });
    return { ok: true, path };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { ok: false, path, existing: readOwnership(stateRoot, prNumber) };
  }
}

/** Drops the reservation; setup failures and task deletion both call this. */
export function releaseOwnership(stateRoot, prNumber) {
  try {
    unlinkSync(ownershipPath(stateRoot, prNumber));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Releases a `verify-pr` ownership claim and its probe gate cursor so a
 * `verify-pr` watch can be stopped cleanly or migrated/re-created in place.
 * Unlinks the cursor before releasing the claim so an unlink failure keeps
 * ownership intact for retry, reads the cursor's last `headSha` before
 * unlinking, and refuses when an `autofix-pr` prepared state file exists,
 * when a gate cursor exists without a `verify-pr` claim, when the cursor's
 * or watch state's repository identity disagrees with `--repo` / recorded
 * state, or when repository identity cannot be verified (cursor names a repo
 * with no `--repo` or readable watch-state repo, or watch state is unreadable
 * with no `--repo` while a cursor is present).
 */
export function resetWatchCursor(stateRoot, prNumber, repo = null) {
  const tmp = join(stateRoot, '.qwen', 'tmp');
  const [gateName, stateName] = ownedStateFiles(prNumber);
  const gateFile = join(tmp, gateName);
  const stateFile = join(tmp, stateName);
  const ownerFile = ownershipPath(stateRoot, prNumber);
  if (existsSync(stateFile)) {
    return { ok: false, reason: 'autofix-state', conflict: stateFile };
  }
  if (!existsSync(ownerFile)) {
    if (existsSync(gateFile)) {
      return { ok: false, reason: 'unclaimed-cursor', conflict: gateFile };
    }
    return {
      ok: true,
      released: false,
      cursorRemoved: false,
      cursorHead: null,
    };
  }
  const gateStat = lstatSync(gateFile, { throwIfNoEntry: false });
  const hasGateFile = gateStat !== undefined;
  let cursorHead = null;
  let cursorRepo = null;
  try {
    if (gateStat?.isFile()) {
      const parsed = JSON.parse(readFileSync(gateFile, 'utf8'));
      if (typeof parsed?.headSha === 'string' && parsed.headSha.trim() !== '') {
        cursorHead = parsed.headSha.trim();
      }
      if (
        typeof parsed?.owner === 'string' &&
        parsed.owner.trim() !== '' &&
        typeof parsed?.repo === 'string' &&
        parsed.repo.trim() !== ''
      ) {
        cursorRepo = `${parsed.owner.trim()}/${parsed.repo.trim()}`;
      }
    }
  } catch {
    // Missing or unreadable cursor still proceeds to unlink; omit head/repo note.
  }
  const callerRepo =
    typeof repo === 'string' && repo.trim() !== '' ? repo.trim() : null;
  let stateRepo = null;
  let stateUnreadable = false;
  try {
    const state = readState(stateRoot, prNumber);
    if (typeof state?.repo === 'string' && state.repo.trim() !== '') {
      stateRepo = state.repo.trim();
    }
  } catch {
    // Corrupt/unreadable watch state must not crash cursor reset, but remember
    // it existed so an omitted --repo cannot treat a live cursor as verified.
    stateUnreadable = true;
  }
  const expectedRepo = callerRepo ?? stateRepo;
  if (
    (cursorRepo && !expectedRepo) ||
    (stateUnreadable && !callerRepo && hasGateFile)
  ) {
    return {
      ok: false,
      reason: 'repo-unverifiable',
      conflict: cursorRepo ? gateFile : statePath(stateRoot, prNumber),
      recordedRepo: cursorRepo,
      stateUnreadable,
    };
  }
  if (cursorRepo && expectedRepo && !sameRepo(cursorRepo, expectedRepo)) {
    return {
      ok: false,
      reason: 'repo-mismatch',
      conflict: gateFile,
      recordedRepo: cursorRepo,
      expectedRepo,
    };
  }
  if (callerRepo && stateRepo && !sameRepo(callerRepo, stateRepo)) {
    return {
      ok: false,
      reason: 'repo-mismatch',
      conflict: statePath(stateRoot, prNumber),
      recordedRepo: stateRepo,
      expectedRepo: callerRepo,
    };
  }
  let cursorRemoved = false;
  try {
    unlinkSync(gateFile);
    cursorRemoved = true;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      return {
        ok: false,
        reason: 'cursor-unlink-failed',
        conflict: gateFile,
        error: error.message,
      };
    }
  }
  const released = releaseOwnership(stateRoot, prNumber);
  return { ok: true, released, cursorRemoved, cursorHead };
}

/** Every file that blocks installation: probe state plus a live claim. */
export function checkConflicts(stateRoot, prNumber) {
  const conflicts = conflictingStateFiles(stateRoot, prNumber);
  const owner = ownershipPath(stateRoot, prNumber);
  if (existsSync(owner)) conflicts.push(owner);
  return conflicts;
}

/** The clone's main worktree, which is where the probe keeps its cursor. */
export function mainWorktree(cwd = process.cwd()) {
  return resolveMainWorktree(cwd) ?? cwd;
}

function parseArgs(argv) {
  const out = {
    pr: null,
    repo: null,
    cli: 'qwen',
    check: false,
    claim: false,
    release: false,
    resetCursor: false,
    stateRoot: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') out.check = true;
    else if (arg === '--claim') out.claim = true;
    else if (arg === '--release') out.release = true;
    else if (arg === '--reset-cursor') out.resetCursor = true;
    else if (arg === '--repo') {
      const value = argv[++i];
      if (
        typeof value !== 'string' ||
        value.trim() === '' ||
        value.startsWith('-')
      ) {
        throw new Error('usage: --repo requires <owner>/<repo>');
      }
      out.repo = value;
    } else if (arg === '--cli') {
      const value = argv[++i];
      if (
        typeof value !== 'string' ||
        value.trim() === '' ||
        value.startsWith('-')
      ) {
        throw new Error('usage: --cli requires a command or path');
      }
      // Pinning the probe child's cwd to the main git worktree must not
      // silently change where a caller-supplied relative path resolves; leave
      // bare PATH commands and absolute paths untouched.
      out.cli =
        !isAbsolute(value) && (value.includes('/') || value.includes('\\'))
          ? resolve(value)
          : value;
    } else if (arg === '--state-root') {
      const value = argv[++i];
      if (
        typeof value !== 'string' ||
        value.trim() === '' ||
        value.startsWith('-') ||
        !isAbsolute(value)
      ) {
        throw new Error('usage: --state-root must be an absolute path');
      }
      out.stateRoot = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`usage: unknown option ${arg}`);
    } else if (out.pr === null) out.pr = Number(arg);
    else {
      throw new Error(`usage: unexpected argument ${arg}`);
    }
  }
  if (!Number.isInteger(out.pr) || out.pr <= 0) {
    throw new Error(
      'usage: verify-pr-watch-gate.mjs <pr> [--repo <owner>/<repo>] [--cli <qwen>] [--check [--claim]] [--release [--reset-cursor]]',
    );
  }
  if (out.resetCursor && !out.release) {
    throw new Error('usage: --reset-cursor requires --release');
  }
  // Claiming is a check that also reserves; accepting `--claim` alone would
  // otherwise fall through to the probe path and demand `--repo`.
  if (out.claim) out.check = true;
  return out;
}

function refuse(prNumber, conflicts) {
  process.stderr.write(
    `verify-pr watch: PR ${prNumber} already has probe ownership (${conflicts.join(', ')}). ` +
      'One cursor serves one watcher, so installing a second watch here would ' +
      'starve this one of head-moves. Remove the other watch first.\n',
  );
  process.exit(3);
}

function refuseIncompleteEnumeration(prNumber) {
  process.stderr.write(
    `verify-pr watch: cannot enumerate this clone's worktrees for PR ${prNumber} ` +
      '(git worktree list --porcelain -z is unsupported here), so an Autofix watch ' +
      'in a linked worktree could own the shared cursor unseen. Refusing rather ' +
      'than guessing. Upgrade git to 2.36 or newer.\n',
  );
  process.exit(3);
}

function refuseProbeTick(prNumber, conflicts) {
  process.stderr.write(
    `verify-pr watch: skipping probe tick for PR ${prNumber} because an Autofix watch owns the shared cursor (${conflicts.join(', ')}). ` +
      'Running the Verify probe here would advance that cursor and drop events meant for Autofix. ' +
      'Pause, unlink, or stop this Verify watch, or let the Autofix watch finish before resuming Verify.\n',
  );
  process.exit(3);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`verify-pr watch: ${error.message}\n`);
    process.exit(2);
  }
  const delivery = resolveDeliveryRoot(args.stateRoot);

  if ((args.release || args.check) && !delivery.root) {
    process.stderr.write(
      `verify-pr watch: ${delivery.reason}, so the default state root resolves to a throwaway location; run the helper from the trusted clone or pass --state-root <trusted main worktree>\n`,
    );
    process.exit(2);
  }
  const root = delivery.root;

  if (args.release) {
    if (args.resetCursor) {
      const res = resetWatchCursor(root, args.pr, args.repo);
      if (!res.ok) {
        const detail =
          res.reason === 'autofix-state'
            ? `PR ${args.pr} has prepared autofix-pr state (${res.conflict}); refusing to reset another consumer's cursor (run plain --release to drop only this watch's claim)`
            : res.reason === 'repo-mismatch'
              ? `PR ${args.pr} belongs to ${res.recordedRepo}, not ${res.expectedRepo} (${res.conflict}); refusing to reset another repository's cursor (run plain --release to drop only this watch's claim)`
              : res.reason === 'repo-unverifiable'
                ? res.recordedRepo
                  ? `PR ${args.pr} probe cursor belongs to ${res.recordedRepo} (${res.conflict}), and ${res.stateUnreadable ? 'watch state is unreadable with no --repo supplied' : 'no --repo or watch-state repo was supplied to verify it'}; refusing to reset an unverified cursor (pass --repo <owner>/<repo> to confirm or run plain --release to drop only this watch's claim)`
                  : `PR ${args.pr} watch state is unreadable (${res.conflict}) and no --repo was supplied; refusing to reset an unverified cursor (pass --repo <owner>/<repo> to confirm or run plain --release to drop only this watch's claim)`
                : res.reason === 'cursor-unlink-failed'
                  ? `PR ${args.pr} failed to remove probe cursor (${res.conflict}): ${res.error}`
                  : `PR ${args.pr} has a probe cursor (${res.conflict}) with no verify-pr claim; refusing to reset a cursor this watch did not claim (if a prior plain --release orphaned it, confirm no autofix-pr watch is active and remove ${res.conflict} manually)`;
        process.stderr.write(`verify-pr watch: ${detail}\n`);
        process.exit(3);
      }
      const parts = [
        res.released ? `released PR ${args.pr}` : `no claim for PR ${args.pr}`,
      ];
      if (res.cursorRemoved) {
        parts.push(
          res.cursorHead
            ? `removed probe cursor (last head ${res.cursorHead})`
            : 'removed probe cursor',
        );
      }
      process.stderr.write(`verify-pr watch: ${parts.join('; ')}\n`);
      return;
    }
    const released = releaseOwnership(root, args.pr);
    process.stderr.write(
      released
        ? `verify-pr watch: released PR ${args.pr}\n`
        : `verify-pr watch: no claim for PR ${args.pr}\n`,
    );
    return;
  }

  if (args.check) {
    const { roots: worktrees, complete } = listCloneWorktrees(root);
    // A root with no `.git` is simply not a clone, so there is nothing to
    // scan clone-wide. A root that *is* a clone but whose worktrees could not
    // be enumerated — git absent from the scheduled shell's PATH, or a
    // dubious-ownership refusal — must not read as "no clone": an Autofix
    // owner in a linked worktree would be invisible while the claim is written.
    if (!complete && (worktrees.length > 0 || hasGitMarker(root)))
      refuseIncompleteEnumeration(args.pr);
    const cloneStates = worktrees.some((wt) => sameRealpath(wt, root))
      ? cloneAutofixStateFiles(worktrees, args.pr)
      : [];
    if (args.claim) {
      const conflicts = mergeConflictPaths(
        conflictingStateFiles(root, args.pr),
        cloneStates,
      );
      if (conflicts.length > 0) refuse(args.pr, conflicts);
      const claim = claimOwnership(root, args.pr);
      if (!claim.ok) refuse(args.pr, [claim.path]);
      process.stderr.write(
        `verify-pr watch: claimed PR ${args.pr} at ${claim.path}\n`,
      );
    } else {
      // A read-only check reports an existing claim too; it runs before any
      // install, so it must not look installable just because no probe has
      // written its cursor yet.
      const conflicts = mergeConflictPaths(
        checkConflicts(root, args.pr),
        cloneStates,
      );
      if (conflicts.length > 0) refuse(args.pr, conflicts);
    }
    return;
  }

  if (!args.repo) {
    process.stderr.write(
      'verify-pr watch: --repo <owner>/<repo> is required unless --check/--release is used\n',
    );
    process.exit(2);
  }
  const probeRoot = checkProbeWorktree(delivery.root);
  if (!probeRoot.ok) {
    const detail =
      delivery.reason ??
      (probeRoot.mainRoot
        ? `${delivery.root} is not the repository's main git worktree (main worktree is ${probeRoot.mainRoot})`
        : `${delivery.root} is not a git worktree`);
    process.stderr.write(
      `verify-pr watch: ${detail}; refusing to run probe without the repository's main git worktree root (run the helper from the trusted clone or pass --state-root <trusted main worktree>)\n`,
    );
    process.exit(2);
  }
  if (!probeRoot.complete) refuseIncompleteEnumeration(args.pr);
  const autofixConflicts = cloneAutofixStateFiles(probeRoot.worktrees, args.pr);
  if (autofixConflicts.length > 0) refuseProbeTick(args.pr, autofixConflicts);
  const probe = spawnSync(
    args.cli,
    ['autofix-pr', 'snapshot', String(args.pr), '--gate', '--repo', args.repo],
    { encoding: 'utf8', cwd: delivery.root },
  );
  if (probe.status !== 0) {
    if (probe.stderr) process.stderr.write(probe.stderr);
    else if (probe.error) {
      process.stderr.write(
        `verify-pr watch: failed to spawn probe (${args.cli}): ${probe.error.message}\n`,
      );
    }
    // A failing probe is reported by the scheduler once per streak; its
    // failure must not look like a quiet tick.
    process.exit(probe.status ?? 1);
  }
  deliverGateOutput(probe.stdout ?? '', {
    stateRoot: delivery.root,
    pr: args.pr,
    repo: args.repo,
    emit: (line) => process.stdout.write(`${line}\n`),
  });
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
