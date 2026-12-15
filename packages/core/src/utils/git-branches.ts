/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { isValidGitSha, isValidRefName } from './gitDirect.js';
import { hasVerifiableInode } from './file-identity.js';
import { createDebugLogger } from './debugLogger.js';

const debugLogger = createDebugLogger('GIT_BRANCHES');

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const MAX_RECENT_BRANCHES = 20;
const MAX_REFLOG_ENTRIES = 200;

export interface GitBranchInfo {
  name: string;
  isHead: boolean;
  upstream?: string;
  /**
   * `true` when the configured upstream ref no longer exists (git's
   * `[gone]` tracking state, e.g. after the remote branch was deleted and
   * pruned). `upstream` still names the configured ref in that case.
   */
  upstreamGone?: boolean;
  ahead: number;
  behind: number;
  /**
   * Where `git push` would push, by git's own resolution
   * (`branch.<name>.pushRemote` / `remote.pushDefault` / the upstream via
   * `push.default`). Absent when git cannot resolve a push destination.
   * Differs from `upstream` in triangular (fork) workflows.
   */
  pushTarget?: string;
  /** Commits ahead of the push target; absent when `pushTarget` is. */
  pushAhead?: number;
  /** Commits behind the push target; absent when `pushTarget` is. */
  pushBehind?: number;
  /**
   * Push destination resolves but its ref does not exist yet (`git push`
   * would create the remote branch). `pushAhead`/`pushBehind` are absent.
   */
  pushGone?: boolean;
  /** Unix epoch seconds of the branch tip commit. */
  commitDate: number;
  commitSubject: string;
}

export interface GitTagInfo {
  name: string;
  /** Unix epoch seconds of the tag (annotated) or tagged commit (lightweight). */
  date: number;
  subject: string;
}

export interface GitBranchesResult {
  local: GitBranchInfo[];
  remote: GitBranchInfo[];
  tags: GitTagInfo[];
  recent: string[];
  head: string;
  detached: boolean;
}

const GIT_ENV_VARS_TO_CLEAR = [
  'GH_REPO',
  'SSH_ASKPASS',
  'XDG_CONFIG_HOME',
  'PREFIX',
  'EDITOR',
  'VISUAL',
  'PAGER',
];

const NORMALIZED_GIT_ENV_VARS_TO_CLEAR = new Set(
  GIT_ENV_VARS_TO_CLEAR.map((key) => key.toLowerCase()),
);
// The ambient transport credentials `gitRemoteEnv()` restores, and the ones
// the simple-git loader allowlists: v4's guard deletes every other ambient
// guarded key, so an operator's SSH identity would otherwise vanish for the
// clients that never set `.env()`.
export const REMOTE_GIT_TRANSPORT_KEYS = [
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
] as const;
const NORMALIZED_REMOTE_GIT_TRANSPORT_KEYS = new Set(
  REMOTE_GIT_TRANSPORT_KEYS.map((key) => key.toLowerCase()),
);
// The operator-set variables gitEnv() restores after the scrub. Exported so
// the simple-git loader's allowlist derives from the same list instead of
// hand-copying it: a key added here must reach the v4 environment guard too,
// or every `.env(gitEnv())` spawn throws for operators who export it.
export const GIT_METADATA_RESTORE_KEYS = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
] as const;
const GIT_METADATA_KEYS = new Set(
  GIT_METADATA_RESTORE_KEYS.map((key) => key.toLowerCase()),
);

// Transport names git ships helpers for: `ext` is deny-by-default but
// re-enableable from config files, `fd` is allowed by default and needs no
// installed binary. The open `git-remote-<name>` space is closed at the
// write gate (EXECUTING_HELPER_URL in git-remotes.ts), not here — an
// operator-listed helper name is a deliberate allow and is preserved.
const HELPER_PROTOCOLS = new Set(['ext', 'fd']);

export function gitEnv(
  base?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const source = base ?? process.env;
  const env = { ...source };
  for (const key of Object.keys(env)) {
    const normalizedKey = key.toLowerCase();
    if (
      // Survives the scrub so the normalization below can see it.
      normalizedKey !== 'git_allow_protocol' &&
      (NORMALIZED_GIT_ENV_VARS_TO_CLEAR.has(normalizedKey) ||
        normalizedKey.startsWith('git_'))
    ) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(source)) {
    if (GIT_METADATA_KEYS.has(key.toLowerCase())) env[key] = value;
  }
  // GIT_ALLOW_PROTOCOL is git's only protocol control that OVERRIDES
  // config-file policy, so deleting it outright would hand a
  // workspace-controlled `protocol.<name>.allow` the final say: a repo the
  // user did not author can pair `url = ext::…` with
  // `protocol.ext.allow = always`, and an operator's restrictive inherited
  // list is the deny that stops it. Keep an inherited list but strip the
  // helper-executing entries; a list that filters to empty stays set
  // (deny-all) rather than becoming undefined (config decides).
  const inheritedAllow = env['GIT_ALLOW_PROTOCOL'];
  if (inheritedAllow !== undefined) {
    env['GIT_ALLOW_PROTOCOL'] = inheritedAllow
      .split(':')
      .filter((p) => !HELPER_PROTOCOLS.has(p.trim().toLowerCase()))
      .join(':');
  }
  env['LC_ALL'] = 'C';
  env['LANG'] = 'C';
  return env;
}

export function gitRemoteEnv(
  base?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const source = base ?? process.env;
  const env = gitEnv(source);
  for (const [key, value] of Object.entries(source)) {
    if (NORMALIZED_REMOTE_GIT_TRANSPORT_KEYS.has(key.toLowerCase()))
      env[key] = value;
  }
  return env;
}

/**
 * Run git and hand each NUL-separated record to `onRecord` as it arrives.
 *
 * For output whose size follows the repository rather than the question —
 * the index is the one that matters here. `execFile` buffers the whole of it
 * and fails past `maxBuffer`, which on a safety check reads as "nothing
 * found"; this holds only the record being read, and stops the moment
 * `onRecord` says it has seen enough.
 *
 * Records are bytes. git writes a path as the bytes it is, and `-z` output
 * does not quote it, so decoding the stream before splitting it replaces a
 * byte that is not UTF-8 and hands the reader a path that names some other
 * file. A reader decodes what it needs, and can tell when that failed.
 *
 * Settles exactly once: `true` when the reader stopped early, `false` when
 * git finished without it, a rejection when git failed, timed out, or the
 * reader threw — including on the last record, which has no separator after
 * it and so is only seen once git has closed.
 */
export function streamGitRecords(
  cwd: string,
  args: string[],
  onRecord: (record: Buffer) => boolean,
  env?: Readonly<Record<string, string | undefined>>,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve(true);
      return;
    }
    const child = spawn('git', args, {
      cwd,
      env: gitEnv(env),
      windowsHide: true,
    });
    let settled = false;
    const onAbort = () => settle(() => resolve(true));
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      child.kill('SIGKILL');
      outcome();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    // The subcommand, for messages: the arguments begin with `-c` pairs.
    const subcommand =
      args.find((arg, i) => !arg.startsWith('-') && args[i - 1] !== '-c') ??
      'git';
    const timer = setTimeout(
      () => settle(() => reject(new Error(`git ${subcommand} timed out`))),
      options.timeoutMs ?? GIT_TIMEOUT_MS,
    );
    // Whether the reader has seen enough — or, when it threw, the throw.
    const deliver = (record: Buffer): boolean => {
      try {
        if (!onRecord(record)) return false;
        settle(() => resolve(true));
      } catch (err) {
        settle(() => reject(err));
      }
      return true;
    };
    let pending: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let at = pending.indexOf(0);
      while (at !== -1) {
        const record = pending.subarray(0, at);
        pending = pending.subarray(at + 1);
        if (deliver(record)) return;
        at = pending.indexOf(0);
      }
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // Bounded: a failure's first words are what a caller reports.
      if (stderr.length < 8192) stderr += chunk;
    });
    child.on('error', (err) => settle(() => reject(err)));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        settle(() =>
          reject(
            new Error(
              stderr.trim() ||
                `git ${subcommand} exited with ${code ?? signal}`,
            ),
          ),
        );
        return;
      }
      // A final record with no separator after it still counts.
      if (pending.length > 0 && deliver(pending)) return;
      settle(() => resolve(false));
    });
  });
}

/**
 * Both streams, for the handful of subcommands that report on stderr.
 *
 * `git worktree prune -v` is one: everything it says it would remove goes to
 * stderr, so a caller reading only stdout is told nothing at all.
 */
export function runGitCapture(
  cwd: string,
  args: string[],
  env?: Readonly<Record<string, string | undefined>>,
  maxBuffer: number = GIT_MAX_BUFFER,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: ['push', 'pull', 'fetch'].includes(args[0] ?? '')
      ? gitRemoteEnv(env)
      : gitEnv(env),
  }).then(({ stdout, stderr }) => ({ stdout, stderr }));
}

export function runGit(
  cwd: string,
  args: string[],
  env?: Readonly<Record<string, string | undefined>>,
  maxBuffer?: number,
): Promise<string> {
  return runGitCapture(cwd, args, env, maxBuffer).then(({ stdout }) => stdout);
}

const SEPARATOR = '\x00';

const LOCAL_BRANCH_FORMAT =
  '%(refname)%00%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)%00%(subject)%00%(symref)%00%(push:short)%00%(push:track,nobracket)%00';

// Remote branches and tags never have HEAD, upstream, or push tracking info in
// Git; omitting those atoms avoids evaluating tracking fields across thousands
// of remote/tag refs while keeping the exact 11-field NUL layout for parsing.
const REMOTE_AND_TAG_FORMAT =
  '%(refname)%00%(refname:short)%00%00%00%00%(committerdate:unix)%00%(subject)%00%(symref)%00%00%00%(creatordate:unix)';

const COMBINED_REFS_MAX_BUFFER = 32 * 1024 * 1024;

/**
 * List all local branches, remote branches, tags, and recent branches for
 * the repository at `cwd`. Runs local-branch tracking and remote/tag ref
 * listing in parallel alongside `git reflog` for recency.
 */
export async function fetchGitBranches(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitBranchesResult> {
  const [localRaw, remoteAndTagsRaw, reflogRaw] = await Promise.all([
    runGit(
      cwd,
      ['for-each-ref', `--format=${LOCAL_BRANCH_FORMAT}`, 'refs/heads/'],
      env,
      COMBINED_REFS_MAX_BUFFER,
    ),
    runGit(
      cwd,
      [
        'for-each-ref',
        `--format=${REMOTE_AND_TAG_FORMAT}`,
        'refs/remotes/',
        'refs/tags/',
      ],
      env,
      COMBINED_REFS_MAX_BUFFER,
    ),
    runGit(
      cwd,
      ['reflog', 'show', '--format=%gs', `-${MAX_REFLOG_ENTRIES}`],
      env,
    ).catch(() => ''),
  ]);

  const refsRaw =
    localRaw && remoteAndTagsRaw
      ? `${localRaw}\n${remoteAndTagsRaw}`
      : localRaw || remoteAndTagsRaw;
  const { local, remote, tags, headFromRefs } = parseForEachRefOutput(refsRaw);

  let head = headFromRefs ?? '';
  let detached = false;
  if (!head) {
    // Only detached HEADs and unborn branches lack a `%(HEAD) === '*'` row in
    // `refs/heads/`; resolve those lazily instead of spawning `symbolic-ref` on
    // every normal-branch read.
    const headTrimmed = (
      await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'], env).catch(
        () => '',
      )
    ).trim();
    if (headTrimmed) {
      head = headTrimmed;
    } else {
      detached = true;
      head = await getDetachedHead(cwd, env);
    }
  }

  const recent = parseRecentBranches(reflogRaw, detached ? '' : head);

  return {
    local,
    remote,
    tags,
    recent,
    head,
    detached,
  };
}

function parseBranchParts(parts: readonly string[]): GitBranchInfo {
  const name = parts[1] ?? '';
  const isHead = parts[2] === '*';
  const upstream = parts[3] || undefined;
  const track = parts[4] ?? '';
  const commitDate = parseInt(parts[5] ?? '0', 10) || 0;
  const commitSubject = parts[6] ?? '';

  let ahead = 0;
  let behind = 0;
  const aheadMatch = /ahead (\d+)/.exec(track);
  const behindMatch = /behind (\d+)/.exec(track);
  if (aheadMatch) ahead = parseInt(aheadMatch[1], 10);
  if (behindMatch) behind = parseInt(behindMatch[1], 10);
  // `%(upstream:track,nobracket)` prints `gone` when the upstream is
  // configured but its ref is missing; ahead/behind are meaningless then.
  const upstreamGone = upstream !== undefined && /\bgone\b/.test(track);

  // Push-side counterpart: `%(push)` is git's own answer to "where
  // would `git push` go", honoring pushRemote/pushDefault — the same
  // resolution a plain `git push` uses, so no precedence is re-derived
  // here. Empty when unresolvable (e.g. `push.default` cannot pick).
  const pushTarget = parts[8] || undefined;
  const pushTrack = parts[9] ?? '';
  const pushGone = pushTarget !== undefined && /\bgone\b/.test(pushTrack);
  let pushAhead: number | undefined;
  let pushBehind: number | undefined;
  if (pushTarget !== undefined && !pushGone) {
    const pa = /ahead (\d+)/.exec(pushTrack);
    const pb = /behind (\d+)/.exec(pushTrack);
    pushAhead = pa ? parseInt(pa[1], 10) : 0;
    pushBehind = pb ? parseInt(pb[1], 10) : 0;
  }

  return {
    name,
    isHead,
    upstream,
    ...(upstreamGone ? { upstreamGone } : {}),
    ahead,
    behind,
    ...(pushTarget !== undefined ? { pushTarget } : {}),
    ...(pushAhead !== undefined ? { pushAhead } : {}),
    ...(pushBehind !== undefined ? { pushBehind } : {}),
    ...(pushGone ? { pushGone } : {}),
    commitDate,
    commitSubject,
  };
}

function parseForEachRefOutput(raw: string): {
  local: GitBranchInfo[];
  remote: GitBranchInfo[];
  tags: GitTagInfo[];
  headFromRefs: string | undefined;
} {
  const local: GitBranchInfo[] = [];
  const remote: GitBranchInfo[] = [];
  const tags: GitTagInfo[] = [];
  let headFromRefs: string | undefined;
  if (!raw) return { local, remote, tags, headFromRefs };

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const parts = line.split(SEPARATOR);
    const fullRef = parts[0] ?? '';
    if (fullRef.startsWith('refs/tags/')) {
      tags.push({
        name: parts[1] ?? '',
        date: parseInt(parts[10] ?? '0', 10) || 0,
        subject: parts[6] ?? '',
      });
      continue;
    }
    // Filter symbolic refs (e.g. origin/HEAD → origin/main) by their symref
    // target rather than by a /HEAD name suffix, which would also remove
    // legitimate user branches like feature/HEAD.
    if (parts[7]) continue;
    if (fullRef.startsWith('refs/heads/')) {
      const branch = parseBranchParts(parts);
      if (branch.isHead) headFromRefs = branch.name;
      local.push(branch);
    } else if (fullRef.startsWith('refs/remotes/')) {
      remote.push(parseBranchParts(parts));
    }
  }

  // Matches `--sort=-creatordate` with stable refname tie-breaking.
  tags.sort((a, b) => b.date - a.date);
  return { local, remote, tags, headFromRefs };
}

function parseRecentBranches(reflogRaw: string, currentHead: string): string[] {
  if (!reflogRaw.trim()) return [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const line of reflogRaw.trim().split('\n')) {
    // reflog messages for checkouts look like:
    //   "checkout: moving from X to Y"
    if (!line.startsWith('checkout: moving from ')) continue;
    const idx = line.indexOf(' to ');
    if (idx === -1) continue;
    const branch = line.slice(idx + 4);
    if (
      branch &&
      !seen.has(branch) &&
      branch !== currentHead &&
      !/^[0-9a-f]{7,40}$/.test(branch)
    ) {
      seen.add(branch);
      result.push(branch);
      if (result.length >= MAX_RECENT_BRANCHES) break;
    }
  }
  return result;
}

async function getDetachedHead(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  try {
    const sha = await runGit(cwd, ['rev-parse', '--short', 'HEAD'], env);
    return sha.trim();
  } catch {
    return '';
  }
}

/**
 * Whether `value` is safe to pass to git as a checkout target or branch start
 * point: a plausible ref name (branch, tag, or short/full SHA) that cannot be
 * mistaken for a git option (`-f`, `--patch`, `--output=…`) or a pathspec (`.`)
 * that `git checkout` would act on destructively.
 */
export function isValidCheckoutRef(value: string): boolean {
  const ref = value.trim();
  if (!ref || ref.startsWith('-')) return false;
  // 'HEAD' is a valid checkout target/start point even though
  // isValidRefName rejects it as a branch name.
  if (ref === 'HEAD') return true;
  return isValidRefName(ref) || isValidGitSha(ref);
}

export interface GitCheckoutResult {
  branch: string;
  detached: boolean;
  /**
   * SHA of the auto-stash entry kept by a successful `stash` checkout.
   * The entry holds the user's pre-switch changes; it is never restored
   * automatically, because switching branches is deliberate. A failure
   * whose entry survives with a known SHA (a failed restore, or a
   * parked-operation refusal after the push) carries the same field on
   * GitCheckoutFailure, not on this result.
   */
  stashSha?: string;
}

export interface GitCheckoutOptions {
  /**
   * Stash local changes (including untracked files) before checking out.
   * The entry is kept after a successful switch and reported by SHA; a
   * failed checkout restores it when HEAD did not move, and keeps it
   * (reporting the completed switch) when a post-checkout hook refused
   * after the move. A parked-operation refusal after the push succeeded
   * also keeps the entry and reports its SHA. Mutually exclusive with
   * `force`.
   */
  stash?: boolean;
  /**
   * Discard all local changes (tracked modifications and untracked files)
   * and check out. Destructive, so git validates the ref and discards in
   * one atomic step: a switch git refuses discards nothing. Ignored files
   * are kept under the TARGET branch's ignore rules — a file ignored only
   * on the source branch is untracked residue on the target and is
   * removed. Mutually exclusive with `stash`.
   */
  force?: boolean;
}

export type GitCheckoutFailureCode =
  | 'operation_in_progress'
  | 'force_unsupported'
  | 'checkout_failed';

/**
 * A stash or force checkout that was refused, or failed after the
 * repository was put back into a known state. `code` is stable for
 * clients; `message` carries git's own detail and, when the auto-stash
 * could not be restored, the entry that still holds the user's changes.
 * `stashSha` names that kept entry as data, so clients can render its
 * whereabouts as a standing warning rather than a dismissible error.
 */
export class GitCheckoutFailure extends Error {
  readonly code: GitCheckoutFailureCode;
  readonly stashSha?: string;

  constructor(
    code: GitCheckoutFailureCode,
    message: string,
    stashSha?: string,
  ) {
    super(message);
    this.name = 'GitCheckoutFailure';
    this.code = code;
    this.stashSha = stashSha;
  }
}

/**
 * Checkout a branch, tag, or revision. Returns the resulting HEAD state.
 * Throws on dirty tree or invalid ref. With `stash` or `force`, resolves
 * a dirty working tree the way a user would in a terminal — stash around
 * the switch, or discard and switch — mirroring the pull resolutions.
 */
export async function gitCheckout(
  cwd: string,
  ref: string,
  opts?: GitCheckoutOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  if (!isValidCheckoutRef(ref)) {
    throw new Error(`invalid checkout ref: ${ref}`);
  }
  if (opts?.stash && opts?.force) {
    throw new Error('stash and force are mutually exclusive');
  }
  if (opts?.force) return forceCheckout(cwd, ref, env);
  if (opts?.stash) return stashCheckout(cwd, ref, env);
  return runCheckout(cwd, ref, env);
}

async function runCheckout(
  cwd: string,
  ref: string,
  env?: Readonly<Record<string, string | undefined>>,
  force = false,
): Promise<GitCheckoutResult> {
  // `-f` lets git itself validate the ref and discard tracked changes in
  // one atomic step: a checkout it refuses (unresolvable ref, a branch
  // occupied by another worktree, a skip-worktree conflict) leaves the
  // tree untouched, and untracked files in the way are overwritten.
  const forceFlag = force ? ['-f'] : [];
  // A remote-tracking ref (remote/branch) needs more than a bare
  // `git checkout <branch>`: with two remotes carrying the same branch name
  // the bare name is ambiguous ("matched multiple remote tracking branches"),
  // and checking out the remote ref directly detaches HEAD. When no local
  // branch of that name exists yet, create one tracking the exact remote ref
  // so a fork layout (origin + upstream) lands on the clicked commit.
  const isRemoteTracking = await runGit(
    cwd,
    ['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`],
    env,
  )
    .then(() => true)
    .catch(() => false);
  if (isRemoteTracking) {
    const localName = ref.slice(ref.indexOf('/') + 1);
    if (!isValidCheckoutRef(localName)) {
      throw new Error(
        `invalid local branch name derived from remote ref: ${localName}`,
      );
    }
    const hasLocal = await runGit(
      cwd,
      ['show-ref', '--verify', '--quiet', `refs/heads/${localName}`],
      env,
    )
      .then(() => true)
      .catch(() => false);
    if (hasLocal) {
      await runGit(cwd, ['checkout', ...forceFlag, localName, '--'], env);
    } else if (force) {
      // Bind the tracking branch BEFORE discarding: `checkout -f --track`
      // rewrites the index and worktree to the target tree first and only
      // then fails a tracking bind git cannot set up (a stale
      // remote-tracking ref whose remote was removed or whose fetch
      // refspec was narrowed), leaving a half-switched tree on the old
      // branch. `branch --track` fails harmlessly before any checkout;
      // the forced checkout of the new local branch then validates and
      // discards atomically like every other forced switch. A bind that
      // succeeds but whose checkout then refuses leaves the new branch
      // pointing at the clicked commit — non-destructive, and the retry
      // target.
      await runGit(cwd, ['branch', '--track', localName, ref], env);
      await runGit(cwd, ['checkout', '-f', localName, '--'], env);
    } else {
      // `--track` forces commit-ish interpretation of the verified
      // remote-tracking ref, so no pathspec terminator is needed.
      await runGit(cwd, ['checkout', '--track', ref], env);
    }
    const head = (
      await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'], env)
    ).trim();
    return { branch: head, detached: false };
  }
  // `--` terminates options/pathspecs so a validated ref can never be
  // reinterpreted as a path (e.g. `.` wiping the working tree).
  await runGit(cwd, ['checkout', ...forceFlag, ref, '--'], env);
  const headRaw = await runGit(
    cwd,
    ['symbolic-ref', '--short', 'HEAD'],
    env,
  ).catch(() => '');
  const trimmed = headRaw.trim();
  if (trimmed) {
    return { branch: trimmed, detached: false };
  }
  const sha = await runGit(cwd, ['rev-parse', '--short', 'HEAD'], env);
  return { branch: sha.trim(), detached: true };
}

/**
 * Create a new branch and check it out. Throws if the branch already exists
 * or the working tree is dirty.
 */
export async function gitCreateBranch(
  cwd: string,
  name: string,
  startPoint?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  if (!isValidRefName(name) || name.startsWith('-')) {
    throw new Error(`invalid branch name: ${name}`);
  }
  const args = ['checkout', '-b', name];
  if (startPoint) {
    if (!isValidCheckoutRef(startPoint)) {
      throw new Error(`invalid start point: ${startPoint}`);
    }
    args.push(startPoint);
  }
  args.push('--');
  // `git checkout -b` creates the ref and switches HEAD before running the
  // post-checkout hook. If that hook fails the call throws even though the
  // workspace is already on the new branch; capture the previous HEAD so we
  // can roll the half-created branch back instead of leaving it in place.
  const originalRef = (
    await runGit(
      cwd,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      env,
    ).catch(() => '')
  ).trim();
  const originalCommit = originalRef
    ? ''
    : (await runGit(cwd, ['rev-parse', 'HEAD'], env).catch(() => '')).trim();
  // The commit the new branch starts from: the resolved startPoint when given,
  // otherwise the current HEAD. Used on rollback to detect commits a failing
  // post-checkout hook may have created on the new branch.
  const startCommit = (
    await runGit(
      cwd,
      ['rev-parse', '--verify', `${startPoint || 'HEAD'}^{commit}`],
      env,
    ).catch(() => '')
  ).trim();
  try {
    await runGit(cwd, args, env);
  } catch (err) {
    const nowOn = (
      await runGit(
        cwd,
        ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        env,
      ).catch(() => '')
    ).trim();
    if (nowOn === name) {
      if (originalRef) {
        await runGit(cwd, ['checkout', originalRef, '--'], env).catch(() => {});
      } else if (originalCommit) {
        await runGit(
          cwd,
          ['checkout', '--detach', originalCommit, '--'],
          env,
        ).catch(() => {});
      }
      // A failing post-checkout hook may have created commits on the new
      // branch (the ref points at them). Deleting the branch would discard
      // those commits, so keep the branch when its HEAD has moved past the
      // start commit instead of force-deleting it.
      const newHead = (
        await runGit(cwd, ['rev-parse', `refs/heads/${name}`], env).catch(
          () => '',
        )
      ).trim();
      if (newHead && newHead !== startCommit) {
        debugLogger.warn(
          `gitCreateBranch: keeping branch "${name}" because it contains commits created after checkout (likely by a failing post-checkout hook)`,
        );
      } else {
        await runGit(cwd, ['branch', '-D', name], env).catch(() => {});
      }
    }
    throw err;
  }
  return { branch: name, detached: false };
}

export interface GitPushResult {
  success: boolean;
  output: string;
}

/**
 * Push the current branch. When `setUpstream` is requested and the branch
 * already has an upstream, a plain `git push` is used so the configured
 * remote is preserved. Only when no upstream exists does it fall back to
 * `--set-upstream <remote> <branch>`, resolving the push remote with Git's
 * precedence (branch.<name>.pushRemote, remote.pushDefault,
 * branch.<name>.remote, sole remote, then origin).
 */
export async function gitPush(
  cwd: string,
  opts?: { setUpstream?: boolean; force?: boolean },
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPushResult> {
  const args = ['push'];
  if (opts?.force) args.push('--force-with-lease');
  if (opts?.setUpstream) {
    let branch: string;
    try {
      branch = (
        await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'], env)
      ).trim();
    } catch {
      throw new Error(
        'cannot push with --set-upstream in detached HEAD state; check out a branch first',
      );
    }
    // If the branch already tracks an upstream, push without rewriting it.
    const hasUpstream = await runGit(
      cwd,
      ['rev-parse', '--abbrev-ref', `${branch}@{u}`],
      env,
    ).catch(() => '');
    if (hasUpstream.trim()) {
      const output = await runGit(cwd, args, env);
      return { success: true, output: output.trim() };
    }
    // No upstream — resolve the push remote using Git's precedence:
    // branch.<name>.pushRemote, then remote.pushDefault, then the branch's
    // pull remote, then the sole configured remote, then `origin`. Pushing
    // with the pull remote when a push remote is configured would publish to
    // the wrong repository (e.g. the shared upstream instead of a fork).
    let remote = (
      await runGit(cwd, ['config', `branch.${branch}.pushRemote`], env).catch(
        () => '',
      )
    ).trim();
    if (!remote) {
      remote = (
        await runGit(cwd, ['config', 'remote.pushDefault'], env).catch(() => '')
      ).trim();
    }
    if (!remote) {
      remote = (
        await runGit(cwd, ['config', `branch.${branch}.remote`], env).catch(
          () => '',
        )
      ).trim();
    }
    if (!remote) {
      const remotes = (
        await runGit(cwd, ['remote'], env).catch(() => '')
      ).trim();
      const remoteList = remotes ? remotes.split('\n') : [];
      remote = remoteList.length === 1 ? (remoteList[0] ?? 'origin') : 'origin';
    }
    args.push('--set-upstream', remote, branch);
  }
  const output = await runGit(cwd, args, env);
  return { success: true, output: output.trim() };
}

export interface GitPullResult {
  success: boolean;
  output: string;
  /**
   * Present and true when the pull succeeded but restoring the auto-stashed
   * changes failed (a conflict, or an incoming file at an untracked path).
   * Git keeps the stash entry, so nothing is lost; `output` carries git's
   * notice and the entry's SHA.
   */
  stashRestoreConflict?: boolean;
  /**
   * Present and true when the pull and restore succeeded but a stash entry
   * was kept on the stack (a failed drop, or a displaced entry that needs
   * recovering); `output` carries the notice and `stashSha` the entry.
   */
  stashKept?: boolean;
  /**
   * SHA of the kept auto-stash entry when `stashRestoreConflict` or
   * `stashKept` is set.
   */
  stashSha?: string;
}

export interface GitPullOptions {
  rebase?: boolean;
  fetchOnly?: boolean;
  /**
   * Stash local changes (including untracked files) before pulling and
   * restore them afterwards, so a dirty working tree does not block the
   * update. Mutually exclusive with `force`.
   */
  stash?: boolean;
  /**
   * Discard all local changes (tracked modifications and untracked files;
   * ignored files are kept) before pulling. Destructive, so the update is
   * validated first: it is refused unless it is a fast-forward, and nothing
   * is discarded for an update that could not be applied. Mutually
   * exclusive with `stash`.
   */
  force?: boolean;
}

export type GitPullFailureCode =
  | 'operation_in_progress'
  | 'force_unsupported'
  | 'diverged'
  | 'pull_failed';

/**
 * A stash or force pull that was refused, or failed after the repository
 * was put back into a known state. `code` is stable for clients; `message`
 * carries git's own detail and, when the auto-stash could not be restored,
 * the entry that still holds the user's changes.
 */
export class GitPullFailure extends Error {
  readonly code: GitPullFailureCode;

  constructor(code: GitPullFailureCode, message: string) {
    super(message);
    this.name = 'GitPullFailure';
    this.code = code;
  }
}

const AUTO_STASH_MESSAGE = 'qwen-code: auto-stash before pull';

// Sequencer states a stash or discard would silently destroy: `git stash
// push` and `git reset --hard` both clear MERGE_HEAD / CHERRY_PICK_HEAD /
// REVERT_HEAD (a resolved-but-uncommitted merge, pick or revert lives only
// there), and a stopped rebase or am parks in the rebase directories. The
// plain pull is not guarded — git itself refuses to merge in these states.
const OPERATION_STATE_PATHS: ReadonlyArray<readonly [string, string]> = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase or am'],
];

function gitDetail(err: unknown): string {
  if (err && typeof err === 'object' && ('stdout' in err || 'stderr' in err)) {
    const e = err as { stdout?: string; stderr?: string };
    const detail = `${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim();
    if (detail) return detail;
    // Some git commands exit silently against a stale lock; say so rather
    // than surfacing only the command line.
    return 'git exited without diagnostic output; a stale lock file (e.g. .git/index.lock) or another git process is the usual cause';
  }
  return err instanceof Error ? err.message : String(err);
}

function exitCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
}

/**
 * Exit code of a failed pull for recovery purposes. A pull killed without
 * a numeric code — our own 30s timeout (`killed`), an external or OOM kill
 * (`signal`) — may already have written MERGE_HEAD or the rebase dir, so
 * it counts as 1 (state possibly created); the tip-identity check still
 * decides whether that state is actually the pull's own.
 */
function pullExitCode(err: unknown): number | undefined {
  const code = exitCode(err);
  if (code !== undefined) return code;
  const e = err as { killed?: boolean; signal?: unknown } | null;
  if (e && (e.killed === true || typeof e.signal === 'string')) return 1;
  return undefined;
}

/** Absolute paths of the given `--git-path` names, in order. */
async function gitPaths(
  cwd: string,
  names: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  const args = ['rev-parse'];
  for (const name of names) args.push('--git-path', name);
  return (await runGit(cwd, args, env))
    .trim()
    .split('\n')
    .map((line) => path.resolve(cwd, line));
}

/**
 * Name of the git operation currently parked in this worktree, if any.
 * Resolved through `--git-path` so linked worktrees and a branch that
 * happens to be named `MERGE_HEAD` cannot mislead it.
 */
async function operationInProgress(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const paths = await gitPaths(
    cwd,
    OPERATION_STATE_PATHS.map(([statePath]) => statePath),
    env,
  );
  for (let i = 0; i < OPERATION_STATE_PATHS.length; i++) {
    if (fs.existsSync(paths[i]!)) return OPERATION_STATE_PATHS[i]![1];
  }
  return undefined;
}

/**
 * Refuse while an operation is parked. Called immediately before every
 * command that would absorb or destroy that state (`stash push`, `reset
 * --hard`), so the window in which a terminal can park one unseen is the
 * command itself. `action` names the blocked operation in the message;
 * the checkout flows convert the typed failure to their own class.
 */
async function refuseOperationInProgress(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  action = 'update',
): Promise<void> {
  const operation = await operationInProgress(cwd, env);
  if (operation) {
    throw new GitPullFailure(
      'operation_in_progress',
      `cannot ${action}: a ${operation} is in progress; finish or abort it from a terminal first`,
    );
  }
}

/**
 * SHA of the upstream tip of `ref` (the checked-out branch by default), or
 * '' when it does not resolve.
 */
async function upstreamSha(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  ref = '',
): Promise<string> {
  try {
    return (
      await runGit(
        cwd,
        ['rev-parse', '--verify', '--quiet', `${ref}@{upstream}`],
        env,
      )
    ).trim();
  } catch {
    return '';
  }
}

function readTrimmed(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Abort the merge or rebase a failed `git pull` left behind — and only that
 * one. Provenance comes from git itself: when a merge or rebase already
 * exists, `git pull` exits 128 before touching the tree, so a state that
 * is present after an exit of 1 (git attempted the integration and stopped
 * on conflicts) was created by the pull. The state must also point at the
 * upstream tip the pull integrated. Anything else — a merge a terminal
 * parked meanwhile, whatever its tip — is left alone; the caller then
 * reports the stash entry as kept. Best-effort: a probe failure aborts
 * nothing, so the caller still reaches its typed failure.
 */
async function abortOwnPullState(
  cwd: string,
  pullExitCode: number | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  if (pullExitCode !== 1) return;
  try {
    const [mergeHead, rebaseMergeDir, rebaseApplyDir] = await gitPaths(
      cwd,
      ['MERGE_HEAD', 'rebase-merge', 'rebase-apply'],
      env,
    );
    if (fs.existsSync(mergeHead!)) {
      // A merge keeps HEAD on the branch, so its upstream resolves directly.
      const upstream = await upstreamSha(cwd, env);
      if (upstream && readTrimmed(mergeHead!) === upstream) {
        await runGit(cwd, ['merge', '--abort'], env);
      }
      return;
    }
    for (const dir of [rebaseMergeDir!, rebaseApplyDir!]) {
      if (!fs.existsSync(dir)) continue;
      // A rebase detaches HEAD; the branch being replayed is recorded in
      // head-name, and its upstream is what the pull rebased onto.
      const headName = readTrimmed(path.join(dir, 'head-name')).replace(
        /^refs\/heads\//,
        '',
      );
      const upstream = headName ? await upstreamSha(cwd, env, headName) : '';
      if (upstream && readTrimmed(path.join(dir, 'onto')) === upstream) {
        await runGit(cwd, ['rebase', '--abort'], env);
      }
      return;
    }
  } catch {
    // Leave whatever is there; the restore step reports the entry as kept.
  }
}

interface StashEntry {
  sha: string;
  subject: string;
}

async function stashEntries(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<StashEntry[]> {
  const raw = await runGit(cwd, ['stash', 'list', '--format=%H%x00%s'], env);
  return raw
    .split('\n')
    .filter((line) => line.includes('\0'))
    .map((line) => {
      const [sha, subject] = line.split('\0');
      return { sha: sha!, subject: subject ?? '' };
    });
}

/**
 * SHA git reports for a dropped entry (`Dropped refs/stash@{1} (<sha>)`,
 * stable under the `LC_ALL=C` the git env pins). Exported for tests.
 */
export function parseDroppedStashSha(output: string): string | undefined {
  const match = /\(([0-9a-f]{40,64})\)\s*$/m.exec(output.trim());
  return match?.[1];
}

interface StashRestore {
  restored: boolean;
  output: string;
}

async function applyAutoStash(
  cwd: string,
  sha: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const git = (...args: string[]) => runGit(cwd, args, env);
  const [base, staged] = (
    await git('rev-parse', `${sha}^1^{tree}`, `${sha}^2^{tree}`)
  )
    .trim()
    .split('\n');
  // Even with a private index, stash apply --index runs a reset that
  // changes ORIG_HEAD and the HEAD reflog. Restore the two trees separately.
  const apply = ['-c', 'stash.index=false', 'stash', 'apply', '--quiet', sha];
  if (base === staged) {
    await git(...apply);
    return;
  }

  // Hold Git's index lock across the check and the replacement so a
  // concurrent git add cannot be overwritten.
  const index = (
    await git('rev-parse', '--path-format=absolute', '--git-path', 'index')
  ).trimEnd();
  const lock = `${index}.lock`;
  await fs.promises.copyFile(index, lock, fs.constants.COPYFILE_EXCL);
  let conflict: unknown;
  try {
    const changed = await git(
      'diff-index',
      '--cached',
      '--name-only',
      '--ignore-submodules=none',
      'HEAD',
      '--',
    );
    if (changed) throw new Error('the index changed after the auto-stash');

    const withIndex = (...args: string[]) =>
      execFileAsync('git', args, {
        cwd,
        env: { ...gitEnv(env), GIT_INDEX_FILE: lock },
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
      });
    const mergeBase = `${sha}^1`;
    const sides = ['HEAD', `${sha}^2`];
    let indexTree: string;
    try {
      indexTree = await git(
        'merge-tree',
        '--write-tree',
        `--merge-base=${mergeBase}`,
        ...sides,
      );
    } catch (err) {
      // Git before 2.40 rejects --merge-base. Only accept merges that
      // need no file-level conflict resolution on those versions.
      if (exitCode(err) !== 129) throw err;
      await withIndex(
        'read-tree',
        '-i',
        '-m',
        '--trivial',
        '--aggressive',
        mergeBase,
        ...sides,
      );
      indexTree = (await withIndex('write-tree')).stdout;
      await fs.promises.copyFile(index, lock);
    }

    // A merge resolved to HEAD can still be waiting for its commit.
    await refuseOperationInProgress(cwd, env, 'restore staged changes');
    try {
      await withIndex(...apply);
    } catch (err) {
      // Keep unmerged entries so commit-all cannot stage conflict markers.
      // A quiet probe avoids buffering every conflict in a large merge.
      const unmerged = await withIndex(
        'diff-index',
        '--cached',
        '--quiet',
        '--diff-filter=U',
        'HEAD',
        '--',
      ).then(
        () => false,
        (probeError: unknown) => {
          if (exitCode(probeError) !== 1) throw probeError;
          return true;
        },
      );
      if (!unmerged) throw err;
      conflict = err;
    }
    if (!conflict) await withIndex('read-tree', '-i', '-m', indexTree.trim());
    await fs.promises.rename(lock, index);
  } catch (err) {
    await fs.promises.rm(lock, { force: true });
    throw err;
  }
  if (conflict) throw conflict;
}

/**
 * Restore and drop the auto-stash by identity. Never `stash pop`: it takes
 * whatever sits on top of `refs/stash`, which the user's terminal may have
 * pushed to since. A failed apply leaves the entry in place. Git has no
 * identity-addressed drop, so the drop names the slot resolved right before
 * it and then checks the SHA git reports as dropped: if a concurrent push
 * shifted the slots and a different entry went, that entry is stored back
 * and ours is reported as kept. Every step after the apply is best-effort
 * and reports what it could not do, naming the entry by SHA — the changes
 * are in the tree by then, so nothing here may turn into a failure.
 */
async function restoreStash(
  cwd: string,
  sha: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<StashRestore> {
  // A clean apply only prints a `git status` dump, which is noise next to
  // the pull's own output; keep the restore silent unless something is off.
  let output = '';
  try {
    await applyAutoStash(cwd, sha, env);
  } catch (err) {
    // --quiet also suppresses conflict messages. Both apply paths leave
    // the unmerged entries in the real index by the time we get here.
    output = gitDetail(err);
    const e = err as { stdout?: string; stderr?: string };
    if (exitCode(err) === 1 && !e.stdout && !e.stderr) {
      try {
        const paths = await runGit(
          cwd,
          ['diff', '--cached', '--name-only', '--diff-filter=U', '--'],
          env,
        );
        if (paths) output = `CONFLICT: ${paths.trimEnd()}`;
      } catch (listError) {
        output = `stash apply failed and unmerged paths could not be listed:\n${gitDetail(listError)}`;
      }
    }
    return { restored: false, output };
  }
  let entries: StashEntry[];
  try {
    entries = await stashEntries(cwd, env);
  } catch (err) {
    return {
      restored: true,
      output: `restored, but stash entry ${sha} was kept because the stash could not be listed:\n${gitDetail(err)}`,
    };
  }
  const index = entries.findIndex((entry) => entry.sha === sha);
  if (index === -1) return { restored: true, output };
  const slot = `stash@{${index}}`;
  let dropped: string | undefined;
  try {
    dropped = parseDroppedStashSha(
      await runGit(cwd, ['stash', 'drop', slot], env),
    );
  } catch (err) {
    return {
      restored: true,
      output: `restored, but stash entry ${slot} (${sha}) could not be dropped:\n${gitDetail(err)}`,
    };
  }
  if (dropped !== undefined && dropped !== sha) {
    // The slot moved under us; put the other entry back where git can see
    // it and leave ours in place.
    const subject = (
      await runGit(cwd, ['log', '-1', '--format=%s', dropped], env).catch(
        () => '',
      )
    ).trim();
    const storeArgs = ['stash', 'store', '--quiet'];
    if (subject) storeArgs.push('-m', subject);
    storeArgs.push(dropped);
    const stored = await runGit(cwd, storeArgs, env)
      .then(() => true)
      .catch(() => false);
    output = stored
      ? `restored; stash entry ${sha} was kept because the stash changed while dropping it`
      : `restored; stash entry ${sha} was kept because the stash changed while dropping it, and the displaced entry ${dropped} could not be stored back — recover it with: git stash store ${dropped}`;
  }
  return { restored: true, output };
}

function pullArgs(opts?: GitPullOptions): string[] {
  const args = ['pull'];
  if (opts?.rebase) args.push('--rebase');
  return args;
}

/**
 * SHA of the upstream tip, resolved after the flow's own fetch (so a
 * tracking ref pruned earlier is back if the remote branch exists again).
 * A detached HEAD and a configured upstream whose remote branch is gone
 * are typed refusals — nothing has been touched at this point; a branch
 * with no upstream configured fails with git's own message, as a plain
 * pull always has.
 */
async function validatedUpstream(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const sha = await upstreamSha(cwd, env);
  if (sha) return sha;
  let branch: string;
  try {
    branch = (
      await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env)
    ).trim();
  } catch {
    throw new GitPullFailure(
      'pull_failed',
      'cannot update: HEAD is detached; check out a branch from a terminal first',
    );
  }
  const configured = (
    await runGit(
      cwd,
      ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`],
      env,
    ).catch(() => '')
  ).trim();
  if (configured) {
    throw new GitPullFailure(
      'pull_failed',
      'cannot update: the upstream branch no longer exists on the remote; nothing was changed',
    );
  }
  // No upstream is configured: surface git's own message so the route
  // classifies it as it always has.
  await runGit(cwd, ['rev-parse', '--abbrev-ref', '@{upstream}'], env);
  // Reachable only when the upstream appeared between the probes; refuse
  // conservatively instead of proceeding on a tip that was never validated.
  throw new GitPullFailure(
    'pull_failed',
    'cannot update: the upstream branch could not be resolved; nothing was changed',
  );
}

/**
 * Push the auto-stash and identify the entry it created by provenance: an
 * entry absent from the pre-push listing whose subject carries this
 * request's label. The label ends in a per-request nonce, so a concurrent
 * request's entry — or a terminal push — can never be adopted even when
 * this request's own push was a no-op ("No local changes to save") because
 * another request stashed the tree first. Returns undefined when there was
 * nothing to stash. `action` and `label` adapt the wording and the entry
 * subject prefix to the calling flow (pull or checkout); the prefix stays
 * user-visible so `git stash list` recovery by message keeps working.
 */
async function pushAutoStash(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  opts?: { action?: string; label?: string },
): Promise<string | undefined> {
  const action = opts?.action ?? 'update';
  const label = opts?.label ?? AUTO_STASH_MESSAGE;
  const subject = `${label} ${randomUUID().slice(0, 8)}`;
  const before = new Set((await stashEntries(cwd, env)).map((e) => e.sha));
  await refuseOperationInProgress(cwd, env, action);
  try {
    await runGit(
      cwd,
      ['stash', 'push', '--include-untracked', '-m', subject],
      env,
    );
  } catch (err) {
    // Nothing was stashed or pulled (git refuses atomically, e.g. on an
    // intent-to-add entry); report why the update was not attempted.
    throw new GitPullFailure(
      'pull_failed',
      `cannot stash the local changes, so the ${action} was not attempted:\n${gitDetail(err)}`,
    );
  }
  let after: StashEntry[];
  try {
    after = await stashEntries(cwd, env);
  } catch (err) {
    // The changes are in the stash but the entry's SHA was never learned:
    // point at it by its message and stop before pulling.
    throw new GitPullFailure(
      'pull_failed',
      `cannot identify the auto-stash entry, so the ${action} was not attempted; your changes are in the entry labelled "${subject}" in git stash list:\n${gitDetail(err)}`,
    );
  }
  const created = after.filter(
    (e) => !before.has(e.sha) && e.subject.endsWith(subject),
  );
  if (created.length > 1) {
    // A nonce collision is not a recovery this flow can reason about;
    // refuse rather than pick someone else's entry.
    throw new GitPullFailure(
      'pull_failed',
      `cannot identify the auto-stash entry uniquely, so the ${action} was not attempted; your changes are in an entry labelled "${subject}" in git stash list`,
    );
  }
  return created.length === 1 ? created[0]!.sha : undefined;
}

async function stashPull(
  cwd: string,
  opts: GitPullOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPullResult> {
  await refuseOperationInProgress(cwd, env);
  await runGit(cwd, ['fetch', '--prune'], env);
  await validatedUpstream(cwd, env);
  const stashed = await pushAutoStash(cwd, env);

  let output: string;
  try {
    output = (await runGit(cwd, pullArgs(opts), env)).trim();
  } catch (err) {
    const detail = gitDetail(err);
    await abortOwnPullState(cwd, pullExitCode(err), env);
    if (stashed === undefined) {
      // Nothing to restore, but the update still failed under the stash
      // flow — report it as such so the client shows git's reason instead
      // of re-offering the same resolution.
      throw new GitPullFailure('pull_failed', `update failed:\n${detail}`);
    }
    const restore = await restoreStash(cwd, stashed, env);
    // The kept-entry notice, when there is one, leads: it is what the user
    // needs first, and the route caps the message length.
    throw new GitPullFailure(
      'pull_failed',
      restore.restored
        ? `update failed; your local changes were restored${restore.output ? ` (${restore.output})` : ''}:\n${detail}`
        : `update failed and your local changes could not be restored automatically; they are kept in stash entry ${stashed}:\n${restore.output}\n${detail}`,
    );
  }
  if (stashed === undefined) return { success: true, output };
  const restore = await restoreStash(cwd, stashed, env);
  if (restore.restored) {
    if (restore.output === '') return { success: true, output };
    // The restore left a notice — the entry could not be dropped, or a
    // displaced entry needs recovering. Mark the result so the client can
    // keep that notice visible; it is the only record of where the
    // entries went.
    return {
      success: true,
      stashKept: true,
      stashSha: stashed,
      output: `${output}\n${restore.output}`.trim(),
    };
  }
  return {
    success: true,
    stashRestoreConflict: true,
    stashSha: stashed,
    output:
      `${output}\nrestoring your local changes failed; they are kept in stash entry ${stashed}:\n${restore.output}`.trim(),
  };
}

async function forcePull(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPullResult> {
  await refuseOperationInProgress(cwd, env);
  const toplevel = (
    await runGit(cwd, ['rev-parse', '--show-toplevel'], env)
  ).trim();
  if (
    (await fs.promises.realpath(cwd)) !== (await fs.promises.realpath(toplevel))
  ) {
    // `git reset --hard` acts on the whole repository, so a discard issued
    // from a workspace below the root would also erase changes outside it.
    throw new GitPullFailure(
      'force_unsupported',
      'cannot discard changes: the workspace is a subdirectory of its repository, so discarding would also reset changes outside the workspace; resolve them from a terminal',
    );
  }
  // Validate before destroying anything: fetch (pruning, so a branch deleted
  // on the remote does not pass the check on its stale tracking ref), then
  // refuse unless the update is a fast-forward. A diverged branch would need
  // a merge that could stop on conflicts after the local changes were gone.
  await runGit(cwd, ['fetch', '--prune'], env);
  const validated = await validatedUpstream(cwd, env);
  try {
    await runGit(cwd, ['merge-base', '--is-ancestor', 'HEAD', validated], env);
  } catch (err) {
    if (exitCode(err) === 1) {
      throw new GitPullFailure(
        'diverged',
        'cannot discard and update: the branch has diverged from its upstream; merge or rebase the local commits from a terminal first',
      );
    }
    throw err;
  }
  await refuseOperationInProgress(cwd, env);
  await runGit(cwd, ['reset', '--hard'], env);
  await runGit(cwd, ['clean', '-fd'], env);
  // Integrate exactly the commit that was validated, by SHA: `git pull`
  // would fetch again, and even the symbolic `@{upstream}` can move under a
  // concurrent fetch — either could turn the validated fast-forward into a
  // refusal after the local changes are already gone. A fast-forward is
  // the same commit whether merged or rebased, so the `rebase` option has
  // nothing to add here.
  let output: string;
  try {
    output = await runGit(cwd, ['merge', '--ff-only', validated], env);
  } catch (err) {
    // A validated fast-forward can still be refused — e.g. a tracked file
    // carrying the skip-worktree bit survives reset+clean and blocks the
    // checkout. Type it: the raw text would send the route's classifier
    // back to dirty_working_tree and the panel would loop on a discard
    // that can never succeed.
    throw new GitPullFailure(
      'pull_failed',
      `discard applied, but the update failed:\n${gitDetail(err)}`,
    );
  }
  return { success: true, output: output.trim() };
}

/**
 * Pull (fetch + merge) or fetch-only from the remote.
 *
 * Without `stash` or `force` this is a plain `git pull`, exactly as before:
 * ambient git configuration applies and a dirty working tree is refused by
 * git. The two options are the resolutions the branch picker offers for
 * that refusal and mirror what a user would do in a terminal — stash around
 * the pull, or discard and pull — with the repository returned to a known
 * state whenever the update itself fails.
 */
export async function gitPull(
  cwd: string,
  opts?: GitPullOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPullResult> {
  if (opts?.stash && opts?.force) {
    throw new Error('stash and force are mutually exclusive');
  }
  if (opts?.fetchOnly && (opts?.stash || opts?.force)) {
    // A fetch-only request has nothing to stash around or discard for;
    // refuse rather than silently dropping the resolution the caller
    // asked for.
    throw new Error('fetchOnly cannot be combined with stash or force');
  }
  if (opts?.fetchOnly) {
    const output = await runGit(cwd, ['fetch', '--all', '--prune'], env);
    return { success: true, output: output.trim() };
  }
  if (opts?.force) return forcePull(cwd, env);
  if (opts?.stash) return stashPull(cwd, opts, env);
  const output = await runGit(cwd, pullArgs(opts), env);
  return { success: true, output: output.trim() };
}

const CHECKOUT_AUTO_STASH_MESSAGE = 'qwen-code: auto-stash before checkout';

/**
 * The shared stash helpers type their refusals as GitPullFailure; the
 * checkout flows surface the same codes under their own class so the
 * route's contract stays checkout-specific.
 */
function asCheckoutFailure(err: unknown): GitCheckoutFailure {
  if (err instanceof GitPullFailure) {
    // The shared helpers only emit operation_in_progress and pull_failed;
    // map the pull-specific code onto the checkout contract instead of
    // widening it with codes a checkout can never produce.
    const code: GitCheckoutFailureCode =
      err.code === 'operation_in_progress'
        ? 'operation_in_progress'
        : 'checkout_failed';
    return new GitCheckoutFailure(code, err.message);
  }
  throw err;
}

async function refuseCheckoutOperationInProgress(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  try {
    await refuseOperationInProgress(cwd, env, 'checkout');
  } catch (err) {
    throw asCheckoutFailure(err);
  }
}

/**
 * Branch name and commit of HEAD. A switch can move the branch pointer
 * without moving the commit (a ref at the current commit), so the commit
 * alone cannot tell a completed switch from a pre-touch refusal. An empty
 * sha means the probe failed (or HEAD is unborn): identity comparisons
 * must not trust it.
 */
async function headState(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<{ branch: string; sha: string }> {
  const branch = (
    await runGit(
      cwd,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      env,
    ).catch(() => '')
  ).trim();
  const sha = (
    await runGit(cwd, ['rev-parse', 'HEAD'], env).catch(() => '')
  ).trim();
  return { branch, sha };
}

/**
 * Whether HEAD now sits where `runCheckout(ref)` would have landed: the
 * stripped local name for a remote-tracking ref (both its arms create or
 * reuse that branch), the branch itself for a local or DWIM-created name,
 * or the ref's commit for a detached target (tag, SHA, full ref — git
 * detaches HEAD for those). `checkout HEAD`
 * discards in place, so HEAD must not have moved at all. Post-hoc
 * attribution only — git's own checkout remains the authority that
 * performs the switch; a resolution diverging from git's can under-report
 * a completed switch but never discards for a refused one.
 */
async function headAtCheckoutTarget(
  cwd: string,
  ref: string,
  before: { branch: string; sha: string },
  after: { branch: string; sha: string },
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  if (ref === 'HEAD') {
    return (
      after.sha !== '' &&
      after.branch === before.branch &&
      after.sha === before.sha
    );
  }
  const isRemoteTracking = await runGit(
    cwd,
    ['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`],
    env,
  )
    .then(() => true)
    .catch(() => false);
  if (isRemoteTracking) {
    const localName = ref.slice(ref.indexOf('/') + 1);
    return after.branch !== '' && after.branch === localName;
  }
  if (after.branch !== '' && after.branch === ref) return true;
  if (after.branch === '' && after.sha !== '') {
    const target = (
      await runGit(
        cwd,
        ['rev-parse', '--verify', `${ref}^{commit}`],
        env,
      ).catch(() => '')
    ).trim();
    return target !== '' && target === after.sha;
  }
  return false;
}

/**
 * SHA-256 of the tracked tree's patch against HEAD, blob ids included: a
 * hook rewriting a file changes it even when the status codes stay the
 * same. Streamed and hashed incrementally — the patch follows the size of
 * the workspace's edits, and buffering it would fail past maxBuffer on a
 * multi-MB tracked change, silently disabling the completion witness
 * exactly where it is needed. null means the probe failed (or timed out);
 * a completion witness must not trust it.
 */
function trackedDiff(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  return new Promise((resolve) => {
    // Detached so a timed-out probe can kill the whole process group:
    // the git wrapper may have children of its own (a shim's sleep, a
    // diff driver), and killing only the wrapper would orphan them.
    const child = spawn(
      'git',
      ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--no-color'],
      { cwd, env: gitEnv(env), windowsHide: true, detached: true },
    );
    const hash = createHash('sha256');
    let settled = false;
    const settle = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      if (!settled) hash.update(chunk);
    });
    child.stderr.resume();
    child.on('error', () => settle(null));
    child.on('close', (code) => {
      if (settled) return;
      settle(code === 0 ? hash.digest('hex') : null);
    });
  });
}

const SWITCH_COMPLETED_FAILURE =
  'switched, but the checkout reported a failure (a post-checkout hook may have refused)';

async function forceCheckout(
  cwd: string,
  ref: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  const toplevel = (
    await runGit(cwd, ['rev-parse', '--show-toplevel'], env)
  ).trim();
  if (
    (await fs.promises.realpath(cwd)) !== (await fs.promises.realpath(toplevel))
  ) {
    // A forced checkout acts on the whole repository, so a discard issued
    // from a workspace below the root would also erase changes outside it.
    throw new GitCheckoutFailure(
      'force_unsupported',
      'cannot discard changes: the workspace is a subdirectory of its repository, so discarding would also reset changes outside the workspace; resolve them from a terminal',
    );
  }
  // git validates the ref and discards tracked changes in one atomic step
  // (`checkout -f`): a switch it refuses — an unresolvable ref, a branch
  // occupied by another worktree, a skip-worktree conflict, DWIM disabled
  // by checkout.guess — leaves the tree untouched, so nothing is ever
  // discarded for a doomed switch. No hand-written ref preflight: git's
  // own resolution (remote config, refspecs, DWIM) is the authority.
  // The completion probes are read-only; the parked-operation guard stays
  // the LAST statement before the destructive command, so a merge parked
  // while the probes run is still refused.
  const headBefore = await headState(cwd, env);
  const wasDirty =
    (
      await runGit(
        cwd,
        ['status', '--porcelain', '--untracked-files=no'],
        env,
      ).catch(() => '')
    ).trim() !== '';
  const trackedBefore = await trackedDiff(cwd, env);
  await refuseCheckoutOperationInProgress(cwd, env);
  let result: GitCheckoutResult;
  try {
    result = await runCheckout(cwd, ref, env, true);
  } catch (err) {
    // A post-checkout hook can refuse AFTER git discarded the changes and
    // moved HEAD. Attribute the completion to the requested target: HEAD
    // must now sit where this checkout would have landed, so a concurrent
    // actor moving HEAD elsewhere — or a failed identity probe — cannot
    // certify a switch git refused, and the residue clean cannot run for
    // it. The identity change witnesses the move; a target HEAD already
    // sits on (same branch, same commit, HEAD itself) discards without
    // changing the identity, so the tracked tree must witness the reset:
    // either it went dirty->clean, or its diff against HEAD changed (a
    // refusing hook that re-dirties a tracked file turns the clean-tree
    // read off, but the user's edit is still gone from the diff). A
    // pre-touch refusal leaves the diff byte-identical, so it never
    // qualifies; only a hook restoring the user's exact edit bytes stays
    // indistinguishable. Identity evidence is trusted only when both
    // probes resolved a commit.
    const headAfter = await headState(cwd, env);
    const nowClean =
      (
        await runGit(
          cwd,
          ['status', '--porcelain', '--untracked-files=no'],
          env,
        ).catch(() => '?')
      ).trim() === '';
    const trackedAfter = await trackedDiff(cwd, env);
    const trackedDirtChanged =
      trackedBefore !== null &&
      trackedAfter !== null &&
      trackedBefore !== trackedAfter;
    const atTarget = await headAtCheckoutTarget(
      cwd,
      ref,
      headBefore,
      headAfter,
      env,
    );
    const identityChanged =
      headBefore.branch !== headAfter.branch ||
      headBefore.sha !== headAfter.sha;
    const identityTrusted = headBefore.sha !== '' && headAfter.sha !== '';
    if (
      atTarget &&
      ((identityTrusted && identityChanged) ||
        (wasDirty && (nowClean || trackedDirtChanged)))
    ) {
      await runGit(cwd, ['clean', '-fd'], env).catch(() => undefined);
      throw new GitCheckoutFailure(
        'checkout_failed',
        `${SWITCH_COMPLETED_FAILURE}:\n${gitDetail(err)}`,
      );
    }
    throw new GitCheckoutFailure(
      'checkout_failed',
      `cannot discard and switch:\n${gitDetail(err)}`,
    );
  }
  // The forced checkout overwrites untracked files in its way but leaves
  // other untracked residue behind; remove it (ignored files are kept).
  try {
    await runGit(cwd, ['clean', '-fd'], env);
  } catch (err) {
    throw new GitCheckoutFailure(
      'checkout_failed',
      `switched, but removing untracked files failed:\n${gitDetail(err)}`,
    );
  }
  return result;
}

async function stashCheckout(
  cwd: string,
  ref: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  await refuseCheckoutOperationInProgress(cwd, env);
  let stashed: string | undefined;
  try {
    stashed = await pushAutoStash(cwd, env, {
      action: 'checkout',
      label: CHECKOUT_AUTO_STASH_MESSAGE,
    });
  } catch (err) {
    throw asCheckoutFailure(err);
  }
  const headBefore = await headState(cwd, env);
  // The guard stays the last statement before the checkout: a merge parked
  // while the identity probe runs must still be refused. The push already
  // succeeded and the tree is clean, so the refusal must name the kept
  // entry — it is the only record of the user's changes.
  try {
    await refuseCheckoutOperationInProgress(cwd, env);
  } catch (err) {
    if (stashed !== undefined) {
      // Name the entry ahead of the detail: the route bounds the
      // client-visible message. A raw probe failure is typed here too —
      // the entry exists and is the only record of the user's changes,
      // so it must reach the client even when the guard itself failed
      // untyped.
      const code =
        err instanceof GitCheckoutFailure ? err.code : 'checkout_failed';
      const detail = err instanceof Error ? err.message : String(err);
      throw new GitCheckoutFailure(
        code,
        `your local changes are kept in stash entry ${stashed}; ${detail}`,
        stashed,
      );
    }
    throw err;
  }
  let result: GitCheckoutResult;
  try {
    result = await runCheckout(cwd, ref, env);
  } catch (err) {
    const detail = gitDetail(err);
    // A post-checkout hook can refuse AFTER git moved HEAD. Restoring the
    // entry then would apply the old branch's changes onto the branch the
    // user just switched to (and a clean apply would drop the only record
    // of them), so keep the entry and report the completed switch instead.
    // Any HEAD move keeps the entry — unlike force, no destructive step
    // hangs on attributing the move to this call, and restoring onto a
    // moved HEAD is the hazard.
    const headAfter = await headState(cwd, env);
    if (
      headBefore.branch !== headAfter.branch ||
      headBefore.sha !== headAfter.sha
    ) {
      // Name the kept entry ahead of the git detail: the route bounds the
      // client-visible message, and the entry is the user's only record.
      throw new GitCheckoutFailure(
        'checkout_failed',
        stashed === undefined
          ? `${SWITCH_COMPLETED_FAILURE}:\n${detail}`
          : `${SWITCH_COMPLETED_FAILURE}; your local changes are kept in stash entry ${stashed}:\n${detail}`,
        stashed,
      );
    }
    if (stashed === undefined) {
      // Nothing to restore, but the checkout still failed under the stash
      // flow — report git's reason instead of re-offering the resolution.
      throw new GitCheckoutFailure(
        'checkout_failed',
        `checkout failed:\n${detail}`,
      );
    }
    const restore = await restoreStash(cwd, stashed, env);
    // A non-empty notice on a successful restore means the entry survived
    // (the listing or drop failed, or a displaced entry was stored back):
    // report its SHA whenever it is still on the stack, not only when the
    // apply itself failed.
    const entryKept = !restore.restored || restore.output !== '';
    throw new GitCheckoutFailure(
      'checkout_failed',
      restore.restored
        ? `checkout failed; your local changes were restored${restore.output ? ` (${restore.output})` : ''}:\n${detail}`
        : `checkout failed and your local changes could not be restored automatically; they are kept in stash entry ${stashed}:\n${restore.output}\n${detail}`,
      entryKept ? stashed : undefined,
    );
  }
  // The entry is kept: restoring the old branch's changes onto the new one
  // is the user's call, not a side effect of switching.
  return stashed === undefined ? result : { ...result, stashSha: stashed };
}

export interface GitCommitResult {
  sha: string;
  subject: string;
}

export interface GitCommitOptions {
  /** Stage every working-tree change (including untracked files) first. */
  all?: boolean;
  /**
   * Repo-root-relative paths to stage and commit, leaving every other change
   * (staged or not) untouched. Either side of a rename selects the pair, so
   * the deletion and the addition always land in the same commit.
   */
  paths?: readonly string[];
  /** Checked deletion rows whose paths must still be deleted. */
  deletedPaths?: readonly string[];
  /** Checked untracked rows at the source of a rename. */
  recreatedPaths?: readonly string[];
}

/**
 * Git reads `*`, `?` and `[]` in a pathspec as glob wildcards, so a selection
 * naming a file that literally contains one would also match its neighbours.
 * `:(literal)` turns that off. `top` anchors the path at the repository root,
 * which is where the caller's selection comes from: `fetchGitDiff` pins its
 * keys to `findGitRoot(cwd)`, while git otherwise resolves a pathspec against
 * the current directory. Without it a workspace bound below the root sends a
 * root-relative path that matches nothing.
 */
function literalPathspec(path: string): string {
  return `:(top,literal)${path}`;
}

function literalPathspecs(paths: readonly string[]): string[] {
  return paths.map(literalPathspec);
}

async function hasHead(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  try {
    await runGit(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], env);
    return true;
  } catch {
    return false;
  }
}

function normalizeCommitPaths(paths: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') {
      throw new Error('invalid commit path: expected a string');
    }
    if (
      !raw ||
      // A newline is legal in a POSIX filename and the diff listing offers
      // such files preselected; the pathspec is passed as one argv element, so
      // it survives. `\0` cannot, because argv is NUL-terminated.
      raw.includes('\0') ||
      raw.startsWith('/') ||
      // A Windows absolute path is a drive letter followed by a separator.
      // Requiring it keeps git-legal root-level POSIX names like `a:b.txt`
      // — which the diff listing offers preselected — committable.
      /^[a-zA-Z]:[/\\]/.test(raw)
    ) {
      throw new Error(`invalid commit path: "${raw}"`);
    }
    const parts = raw.split('/');
    if (parts.some((part) => part === '..' || part === '.git')) {
      throw new Error(`invalid commit path: "${raw}"`);
    }
    const cleaned = parts
      .filter((part) => part !== '' && part !== '.')
      .join('/');
    if (!cleaned) {
      throw new Error(`invalid commit path: "${raw}"`);
    }
    if (!normalized.includes(cleaned)) normalized.push(cleaned);
  }
  return normalized;
}

/** Split `git status --porcelain -z` output into entries, pairing rename halves. */
function parseStatusEntries(output: string): Array<{
  path: string;
  oldPath?: string;
  copied?: boolean;
  untracked?: boolean;
}> {
  const tokens = output.split('\0');
  const entries: ReturnType<typeof parseStatusEntries> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    if (xy.includes('R') || xy.includes('C')) {
      // A rename or copy entry is `XY newpath\0oldpath\0`.
      const oldPath = tokens[i + 1];
      i++;
      // A copy leaves its source in place, so it carries no pre-image to
      // guard: the old path is not a deletion this commit publishes.
      entries.push({ path: token.slice(3), oldPath, copied: xy.includes('C') });
    } else {
      entries.push({ path: token.slice(3), untracked: xy === '??' });
    }
  }
  return entries;
}

/**
 * Whether anything occupies `relPath` under `root` — a regular file, a
 * symlink, or a symlink whose target is gone (which `existsSync` would wave
 * through by following the dead link). `relPath` is repo-root-relative and
 * `/`-separated, matching every other path this module reads from git.
 */
function lstatOrNull(root: string, relPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(path.join(root, ...relPath.split('/')));
  } catch {
    return null;
  }
}

function assertRecreatedPath(root: string, file: string): void {
  const stats = lstatOrNull(root, file);
  if (!stats?.isFile() || stats.nlink !== 1) {
    throw new Error(`cannot commit: recreated file ${file} has changed`);
  }
}

function refuseOccupiedDeletion(root: string, deleted: string): void {
  if (lstatOrNull(root, deleted) !== null) {
    throw new Error(
      `cannot commit: ${deleted} is staged for deletion, but a file now sits at that path`,
    );
  }
}

/**
 * Resolve the caller's selection against what git actually sees. A selection
 * can name a path that is already committed as-is (toggled on, then reverted),
 * which `git add -- <path>` rejects with "did not match any files". Rename
 * halves are paired here so the caller only has to send one side.
 *
 * Pairing reads `git diff HEAD`, the same view the checklist renders. The index
 * alone can still report a rename for two rows the checklist listed separately
 * (a staged rename whose worktree copy was rewritten below git's rename
 * threshold), and pairing those would record a deletion the user never
 * selected.
 */
async function resolveCommitPaths(
  cwd: string,
  paths: string[],
  env: Readonly<Record<string, string | undefined>> | undefined,
  staged: Readonly<StagedIndexChanges>,
  recreated: ReadonlySet<string>,
): Promise<string[]> {
  const output = await runGit(
    cwd,
    [
      'status',
      '--porcelain',
      '-z',
      // The checklist enumerates untracked files, so the resolver must too:
      // `status.showUntrackedFiles=no` would hide a selected new file and turn
      // a valid selection into "none of the selected paths have changes".
      '-uall',
      '--',
      ...literalPathspecs(paths),
    ],
    env,
  );
  const entries = parseStatusEntries(output);
  const untracked = new Set(
    entries.filter((entry) => entry.untracked).map((entry) => entry.path),
  );
  for (const file of recreated) {
    if (!untracked.has(file)) {
      throw new Error(`cannot commit: recreated file ${file} has changed`);
    }
  }
  if (entries.length === 0) {
    throw new Error('cannot commit: none of the selected paths have changes');
  }
  const selected = new Set(paths);
  // The selection can name a directory prefix, and a rename only exists when
  // its two halves are recorded in one commit, so a pair is reached when the
  // selection names either half directly or through such a prefix.
  const selectedOrPrefix = (p: string) =>
    selected.has(p) ||
    [...selected].some((s) => p.startsWith(s.endsWith('/') ? s : s + '/'));
  const seen = new Set<string>();
  const resolved: string[] = [];
  const push = (p: string) => {
    if (!seen.has(p)) {
      seen.add(p);
      resolved.push(p);
    }
  };
  const preImageCandidates: Array<{ path: string; oldPath: string }> = [];
  for (const entry of entries) {
    if (entry.oldPath) {
      if (recreated.has(entry.oldPath) && !selectedOrPrefix(entry.path)) {
        continue;
      }
      if (!selectedOrPrefix(entry.path) && !selectedOrPrefix(entry.oldPath)) {
        continue;
      }
      push(entry.path);
      // A copy's source is still in the tree and the checklist lists it as its
      // own row, so it is named here only when the selection reaches it — never
      // as a pre-image, since nothing about the copy deletes it.
      if (entry.copied) {
        if (selectedOrPrefix(entry.oldPath)) push(entry.oldPath);
        continue;
      }
      // The status pair's `oldPath` is only named when the selection reaches
      // it too: `status` pairs a staged rename even when the worktree copy was
      // rewritten past git's rename threshold — the checklist then shows two
      // independent rows, and naming the pre-image from the index pair alone
      // would record a deletion the user never selected.
      if (selectedOrPrefix(entry.oldPath)) {
        push(entry.oldPath);
        preImageCandidates.push({ path: entry.path, oldPath: entry.oldPath });
      }
      continue;
    }
    push(entry.path);
  }
  // A directory prefix can match entries whose paths are not themselves in the
  // selection, and a rename whose halves are both outside it is dropped above,
  // so the loop can leave nothing behind. `[]` is truthy, so returning it would
  // send `git commit --` an empty pathspec and commit the whole index.
  if (resolved.length === 0) {
    throw new Error('cannot commit: none of the selected paths have changes');
  }
  // A rename only exists when its two halves are recorded in one commit, so
  // the pre-image is named too. The pairing view is the checklist's own —
  // `git diff HEAD` without a forced `-M`, so a repo with `diff.renames=false`
  // keeps its two independent rows un-paired — and `--no-relative` keeps the
  // paths repo-root-relative under `diff.relative`.
  // `commit -- <old path>` takes the working-tree content of every path it
  // names, so refuse rather than publish whatever now sits at the old path.
  // An unborn HEAD has nothing to rename against and `HEAD` does not resolve.
  if (!(await hasHead(cwd, env))) return resolved;
  const diffOutput = await runGit(
    cwd,
    ['diff', '--name-status', '-z', '--no-relative', '--diff-filter=R', 'HEAD'],
    env,
  );
  const root = (
    await runGit(cwd, ['rev-parse', '--show-toplevel'], env).catch(() => '')
  ).trim();
  for (const file of recreated) assertRecreatedPath(root || cwd, file);
  const tokens = diffOutput.split('\0');
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    if (!tokens[i].startsWith('R')) continue;
    const oldPath = tokens[i + 1];
    const newPath = tokens[i + 2];
    if (!selectedOrPrefix(newPath) && !selectedOrPrefix(oldPath)) continue;
    if (recreated.has(oldPath) && !selectedOrPrefix(newPath)) continue;
    for (const p of [newPath, oldPath]) push(p);
    if (!recreated.has(oldPath)) {
      refuseOccupiedPreImage(root || cwd, oldPath, newPath);
    }
  }
  // A staged rename this view no longer pairs — its post-image was rewritten
  // past the similarity threshold, or the repo sets `diff.renames=false` —
  // still carries its pre-image in `git status`, whose pair names the deletion
  // the user selected. Skipping the guard there would stage and publish
  // whatever recreated the old path in place of that deletion.
  for (const pair of preImageCandidates) {
    if (!recreated.has(pair.oldPath)) {
      refuseOccupiedPreImage(root || cwd, pair.oldPath, pair.path);
    }
  }
  // Neither leg above sees a rename in a repo that sets `status.renames=false`:
  // `status` reports the two halves unpaired, so there is no `oldPath` to
  // carry, and `git diff HEAD` cannot pair them either. The index still records
  // the rename, so guard its pre-image here — independently of both configs.
  // Like the status leg above, this only guards; it adds no paths, so a
  // selection that does not reach the old path commits exactly what it did
  // before, and the deletion it never selected stays uncommitted.
  for (const pair of staged.renamed) {
    if (!selectedOrPrefix(pair.oldPath) || recreated.has(pair.oldPath))
      continue;
    refuseOccupiedPreImage(root || cwd, pair.oldPath, pair.newPath);
  }
  // A plain staged deletion has no rename entry to pair, so the loops above
  // never see it — yet `commit -- <path>` reads the deletion from the index
  // and takes whatever now sits at that path from the worktree, publishing an
  // occupant in place of the deletion the user selected.
  for (const deleted of staged.deleted) {
    if (selectedOrPrefix(deleted) && !recreated.has(deleted)) {
      refuseOccupiedDeletion(root || cwd, deleted);
    }
  }
  return resolved;
}

/**
 * What the index records for the caller's selection beyond a plain edit: the
 * paths it has deleted, and the renames it has paired.
 */
interface StagedIndexChanges {
  /** Paths the index has deleted (status `D`). */
  deleted: Set<string>;
  /** Renames the index has recorded (status `R`), pre-image first. */
  renamed: Array<{ oldPath: string; newPath: string }>;
}

/**
 * The index's own view of the caller's selection. A staged deletion is absent
 * from both `ls-files --cached` and `--others`, so it is invisible to the
 * status listing `resolveCommitPaths` works from — and its rename pairs do not
 * depend on `status.renames` or on `git diff HEAD` being able to pair them.
 */
async function readStagedIndexChanges(
  cwd: string,
  paths: string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<StagedIndexChanges> {
  const changes: StagedIndexChanges = { deleted: new Set(), renamed: [] };
  if (!(await hasHead(cwd, env))) return changes;
  const indexChanges = await runGit(
    cwd,
    [
      'diff',
      '--cached',
      '--name-status',
      '-z',
      // Under `diff.relative` and a workspace bound below the repository root
      // this prints cwd-relative names, which match no root-relative selection
      // — the pathspec does not change that. `status` and `ls-files` are
      // pinned to the root elsewhere; this read has to be too.
      '--no-relative',
      '--',
      ...literalPathspecs(paths),
    ],
    env,
  );
  const tokens = indexChanges.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!/^[A-Z](?:\d+)?$/.test(status)) continue;
    if (status.startsWith('R')) {
      changes.renamed.push({
        oldPath: tokens[i + 1] ?? '',
        newPath: tokens[i + 2] ?? '',
      });
      i += 2;
    } else if (status.startsWith('C')) {
      // A copy leaves its source in place, so there is no pre-image to guard.
      i += 2;
    } else if (status.startsWith('D')) {
      changes.deleted.add(tokens[i + 1] ?? '');
      i++;
    } else if (i + 1 < tokens.length) {
      i++;
    }
  }
  return changes;
}

/**
 * Refuse to commit when a path the commit will name as a deletion holds a file
 * instead. `commit -- <old path>` takes the working-tree content of every path
 * it names, so an occupant would be published in place of the deletion.
 */
function refuseOccupiedPreImage(
  root: string,
  oldPath: string,
  newPath: string,
): void {
  // `oldPath` is repo-root-relative, so the pre-image check resolves it
  // against the repository root — a workspace bound below the root would never
  // see the occupant through `cwd`. A case-only rename reads as occupied on a
  // case-folding filesystem even though nothing sits at the old path — the
  // occupant is the rename's own post-image. Decide that by file identity
  // rather than by folding the names: on a case-sensitive filesystem a
  // squatter at the old spelling is a different file and must still be
  // refused. `lstat` over `existsSync` keeps a dangling symlink at the old path
  // a squatter too.
  const oldStat = lstatOrNull(root, oldPath);
  if (oldStat === null) return;
  const newStat = lstatOrNull(root, newPath);
  // On FAT/exFAT/SMB every file reports `ino === 0`, so two unrelated files on
  // one device compare equal and the exemption would wave an occupant through.
  // Treat a zero inode as unverifiable and refuse.
  const sameIdentity =
    newStat !== null &&
    hasVerifiableInode(oldStat.ino) &&
    oldStat.dev === newStat.dev &&
    oldStat.ino === newStat.ino;
  // A case-folding filesystem resolves the old spelling to the post-image
  // through one directory entry, so it carries one link. A second link means
  // the same inode was published at the old name too (`cp -al`, `rsync -H`, a
  // package store), and `commit -- <oldPath>` would take its bytes from the
  // worktree as a modification — publishing the occupant and dropping the
  // deletion the user selected.
  if (sameIdentity && oldStat.nlink <= 1) return;
  throw new Error(
    `cannot commit: ${oldPath} was renamed to ${newPath}, but a file now sits at the old path`,
  );
}

/**
 * Commit changes. With `all: true`, stages every change in the working tree
 * (including untracked files) via `git add -A` before committing, so the
 * commit matches what the UI displays. With `paths`, stages and commits only
 * those files; anything else that was staged stays staged.
 */
export async function gitCommit(
  cwd: string,
  message: string,
  opts?: GitCommitOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCommitResult> {
  if (opts?.all && opts.paths) {
    throw new Error('all and paths are mutually exclusive');
  }
  const paths = opts?.paths ? normalizeCommitPaths(opts.paths) : undefined;
  if (paths && paths.length === 0) {
    throw new Error('cannot commit: no paths selected');
  }
  const deletedPaths = normalizeCommitPaths(opts?.deletedPaths ?? []);
  const recreated = new Set(normalizeCommitPaths(opts?.recreatedPaths ?? []));
  if (
    [...deletedPaths, ...recreated].some((file) => !paths?.includes(file)) ||
    deletedPaths.some((file) => recreated.has(file))
  ) {
    throw new Error('commit path states must describe distinct selected paths');
  }
  // `git commit -- <paths>` is a partial commit, which git refuses outright
  // while a merge, cherry-pick, revert or rebase is parked. Say so here
  // instead of surfacing git's raw fatal, and point at the whole-index commit
  // that does work in that state.
  if (paths) {
    const operation = await operationInProgress(cwd, env);
    if (operation) {
      throw new Error(
        `cannot commit selected paths: a ${operation} is in progress; commit everything to finish it`,
      );
    }
  }
  // `resolveCommitPaths` can reach a staged deletion only through a rename
  // pair; a plain one (`git rm`, no rename involved) appears there as a
  // status `D` and is dropped. `commit -- <path>` then takes whatever content
  // now sits at that path from the worktree and publishes it as a rewrite,
  // silently replacing the deletion the user selected. Ask the index instead.
  const staged = paths
    ? await readStagedIndexChanges(cwd, paths, env)
    : { deleted: new Set<string>(), renamed: [] };
  const selection = paths
    ? await resolveCommitPaths(cwd, paths, env, staged, recreated)
    : undefined;
  const stagesEverything = opts?.all === true;
  // Snapshot the index before staging so a failed commit (e.g. a rejecting
  // pre-commit hook) can restore the user's original staging instead of
  // leaving the staged changes behind.
  let savedIndex: string | null = null;
  if (stagesEverything || selection) {
    const tree = (
      await runGit(cwd, ['write-tree'], env).catch(() => '')
    ).trim();
    if (tree) {
      savedIndex = tree;
    } else {
      // write-tree fails on an unmerged index; add -A would destroy the
      // conflict state with no way to roll back.
      const unmerged = (
        await runGit(cwd, ['ls-files', '--unmerged'], env)
      ).trim();
      if (unmerged) {
        throw new Error(
          'cannot stage changes: unresolved merge conflicts in the index',
        );
      }
      throw new Error(
        'cannot stage changes: failed to snapshot index (write-tree failed)',
      );
    }
  }
  try {
    if (stagesEverything) {
      await runGit(cwd, ['add', '-A'], env);
      await runGit(cwd, ['commit', '-m', message], env);
    } else if (selection) {
      // `add -A` is scoped by the pathspec so it also records deletions
      // (a plain `add` refuses a path that no longer exists) while leaving
      // everything else the caller staged untouched. The pathspec on `commit`
      // then keeps work staged outside the selection out of this commit. A
      // rename's pre-image is already in the index, so only the new path is
      // staged; `commit` still records the deletion from the index diff.
      const stageable = await runGit(
        cwd,
        [
          'ls-files',
          '--full-name',
          '--cached',
          '--others',
          '-z',
          '--',
          ...literalPathspecs(selection),
        ],
        env,
      );
      const known = new Set(
        stageable.split('\0').filter((line) => line !== ''),
      );
      // A staged deletion sits in neither listing — removed from the index,
      // absent from the worktree — yet `commit -- <path>` records it from the
      // index, so a selection of staged removals must not read as empty. The
      // same index view names a staged rename's pre-image, which the commit
      // below has to keep naming even when a case-folding filesystem resolves
      // the old path to the post-image on disk. It is re-read here rather than
      // reused from `resolveCommitPaths` because the resolver's view predates
      // staging and this lists `selection`, which the resolver may have widened
      // with rename halves.
      const stagedNow = await readStagedIndexChanges(cwd, selection, env);
      const indexDeleted = stagedNow.deleted;
      const indexRenamedOld = new Set(
        stagedNow.renamed.map((pair) => pair.oldPath),
      );
      const worktreeDeleted = await runGit(
        cwd,
        [
          'ls-files',
          '--full-name',
          '--deleted',
          '-z',
          '--',
          ...literalPathspecs(selection),
        ],
        env,
      );
      const selectedDeletions = new Set([
        ...deletedPaths,
        ...indexDeleted,
        ...worktreeDeleted.split('\0').filter(Boolean),
      ]);
      const existing = selection.filter((p) => known.has(p));
      // `resolveCommitPaths` ran before staging, and staging is what can empty
      // the selection — a rename whose halves the resolver dropped, or a path
      // that only differs by case on a case-insensitive filesystem. Committing
      // with nothing stageable and no staged index change would hand git a
      // path with nothing to commit.
      if (
        existing.length === 0 &&
        indexDeleted.size === 0 &&
        indexRenamedOld.size === 0
      ) {
        throw new Error(
          'cannot commit: none of the selected paths have changes',
        );
      }
      // A path the index has already deleted cannot be handed to `add -A` —
      // its pathspec matches nothing — and needs no staging anyway.
      if (existing.length > 0) {
        await runGit(
          cwd,
          ['add', '-A', '--', ...literalPathspecs(existing)],
          env,
        );
      }
      // `commit -- <path>` records only the paths it names, so a staged
      // deletion and a staged rename's pre-image must stay in the list even
      // though neither exists in the worktree: their content is already in
      // the index, and dropping them would silently leave the removal out of
      // the commit. Naming a path the worktree no longer has is safe — the
      // occupancy guards below (`refuseOccupiedPreImage`,
      // `assertRecreatedPath`) refuse the commit when something new sits at
      // that name, rather than letting `commit` read it as content.
      const root = (
        await runGit(cwd, ['rev-parse', '--show-toplevel'], env)
      ).trim();
      const commitPaths = selection.filter(
        (p) =>
          known.has(p) ||
          indexDeleted.has(p) ||
          indexRenamedOld.has(p) ||
          !fs.existsSync(path.join(root || cwd, ...p.split('/'))),
      );
      // The guards in `resolveCommitPaths` read the worktree before staging,
      // and `commit --` reads it again below. Anything written in between — the
      // agent shell and a build both write here — would be published in place
      // of the deletion the user selected. Re-assert the same guards against
      // the `stagedNow` view, last thing before the commit, to narrow that
      // window to the few operations below.
      for (const file of recreated) assertRecreatedPath(root || cwd, file);
      for (const pair of stagedNow.renamed) {
        if (!recreated.has(pair.oldPath)) {
          refuseOccupiedPreImage(root || cwd, pair.oldPath, pair.newPath);
        }
      }
      for (const deleted of selectedDeletions) {
        if (!recreated.has(deleted))
          refuseOccupiedDeletion(root || cwd, deleted);
      }
      await runGit(
        cwd,
        ['commit', '-m', message, '--', ...literalPathspecs(commitPaths)],
        env,
      );
    } else {
      await runGit(cwd, ['commit', '-m', message], env);
    }
  } catch (err) {
    if (savedIndex) {
      await runGit(cwd, ['read-tree', savedIndex], env).catch((rollbackErr) => {
        // A failed rollback leaves the staged result in place; surface it so
        // the stale index can be diagnosed instead of failing silently.
        // eslint-disable-next-line no-console
        console.error('git index rollback failed:', rollbackErr);
      });
    }
    throw err;
  }
  const sha = (await runGit(cwd, ['rev-parse', '--short', 'HEAD'], env)).trim();
  const subject = (await runGit(cwd, ['log', '-1', '--format=%s'], env)).trim();
  return { sha, subject };
}
