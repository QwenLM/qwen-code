/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, type ExecFileException } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  statSync,
} from 'node:fs';
import * as path from 'node:path';
import { findGitRoot } from './gitUtils.js';
import { gitEnv, gitRemoteEnv } from './git-branches.js';
import { createDebugLogger } from './debugLogger.js';
import type {
  SessionPrCommentActivity,
  SessionPrMergeStateStatus,
  SessionPrState,
} from '../services/session-pr-service.js';

const debugLogger = createDebugLogger('GITHUB_PRS');

const GH_TIMEOUT_MS = 10_000;
const GH_KILL_GRACE_MS = 1_000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
const GH_MAX_BUFFER = 16 * 1024 * 1024;
// Wire-safety bound for raw gh stderr. The route re-sanitizes workspace paths
// and re-truncates to GITHUB_PR_ERROR_MESSAGE_MAX, so a path that straddles the
// display boundary is still whole here and gets redacted before it is cut.
const GH_ERROR_RAW_MAX = 4096;

interface ActiveGhSubprocess {
  terminate: (graceMs?: number) => Promise<void>;
}

const ACTIVE_GH_SUBPROCESSES_KEY = Symbol.for(
  '@qwen-code/qwen-code-core/active-gh-subprocesses',
);

function getActiveGhSubprocesses(): Set<ActiveGhSubprocess> {
  const holder = globalThis as Record<
    symbol,
    Set<ActiveGhSubprocess> | undefined
  >;
  let set = holder[ACTIVE_GH_SUBPROCESSES_KEY];
  if (!set) {
    set = new Set<ActiveGhSubprocess>();
    holder[ACTIVE_GH_SUBPROCESSES_KEY] = set;
  }
  return set;
}

const activeGhSubprocesses = getActiveGhSubprocesses();

function createAbortError(): ExecFileException {
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  }) as ExecFileException;
}

export interface TrackedGhExecOptions {
  cwd?: string;
  timeout: number;
  maxBuffer?: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  killGraceMs?: number;
}

export interface TrackedGhExecResult {
  error: ExecFileException | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
}

/**
 * Run a short-lived `gh`/`git` subprocess via `execFile` while tracking its
 * OS child handle so timeout, `AbortSignal`, and daemon shutdown/re-exec can
 * escalate SIGTERM → SIGKILL and wait for libuv to reap the child (`exit` /
 * `error`) before returning.
 */
export function execTrackedGhSubprocess(
  file: string,
  args: readonly string[],
  options: TrackedGhExecOptions,
): Promise<TrackedGhExecResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      error: createAbortError(),
      stdout: '',
      stderr: '',
      aborted: true,
    });
  }
  const killGraceMs =
    options.killGraceMs !== undefined && Number.isFinite(options.killGraceMs)
      ? Math.min(MAX_NODE_TIMEOUT_MS, Math.max(0, options.killGraceMs))
      : GH_KILL_GRACE_MS;
  const execOpts = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    timeout: options.timeout,
    ...(options.maxBuffer !== undefined
      ? { maxBuffer: options.maxBuffer }
      : {}),
    windowsHide: true,
    encoding: 'utf8' as const,
    env: options.env,
  };

  return new Promise((resolve) => {
    let settled = false;
    let aborted = false;
    let exited = false;
    let abortHandler: (() => void) | undefined;
    let killEscalationTimer: NodeJS.Timeout | undefined;
    let killEscalationDeadline = Infinity;
    let timeoutEscalationTimer: NodeJS.Timeout | undefined;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((res) => {
      resolveExit = res;
    });

    const clearKillTimer = (): void => {
      if (killEscalationTimer !== undefined) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
      killEscalationDeadline = Infinity;
    };

    const clearTimeoutTimer = (): void => {
      if (timeoutEscalationTimer !== undefined) {
        clearTimeout(timeoutEscalationTimer);
        timeoutEscalationTimer = undefined;
      }
    };

    const finish = (result: TrackedGhExecResult): void => {
      if (settled) return;
      settled = true;
      clearKillTimer();
      clearTimeoutTimer();
      if (abortHandler) {
        options.signal?.removeEventListener('abort', abortHandler);
        abortHandler = undefined;
      }
      resolve(result);
    };

    let activeEntry: ActiveGhSubprocess | undefined;
    const markExited = (): void => {
      if (exited) return;
      exited = true;
      clearKillTimer();
      if (activeEntry) activeGhSubprocesses.delete(activeEntry);
      resolveExit();
    };

    let child: ReturnType<typeof execFile>;
    try {
      child = execFile(file, args, execOpts, (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : '';
        const err = typeof stderr === 'string' ? stderr : '';
        if (aborted) {
          // Concurrent timeout + abort precedence: once `signal` has aborted
          // before the callback settles, surface `ABORT_ERR` rather than a
          // racing timeout's `killed: true` so callers do not classify a
          // cancellation as a timeout.
          void exitPromise.then(() => {
            finish({
              error: createAbortError(),
              stdout: '',
              stderr: '',
              aborted: true,
            });
          });
          return;
        }
        markExited();
        finish({ error, stdout: out, stderr: err, aborted: false });
      });
    } catch (error) {
      markExited();
      finish({
        error: error as ExecFileException,
        stdout: '',
        stderr: '',
        aborted: false,
      });
      return;
    }

    const isRealChild =
      child !== null &&
      typeof child === 'object' &&
      typeof child.once === 'function' &&
      typeof child.kill === 'function';

    const destroyStdio = (): void => {
      if (!isRealChild) return;
      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Best-effort pipe teardown after SIGKILL escalation.
      }
    };

    const terminate = (graceMs = killGraceMs): Promise<void> => {
      if (!isRealChild || exited) return exitPromise;
      if (child.exitCode !== null || child.signalCode !== null) {
        markExited();
        return exitPromise;
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Already gone; exit listener settles exitPromise.
      }
      const boundedGraceMs = Number.isFinite(graceMs)
        ? Math.min(MAX_NODE_TIMEOUT_MS, Math.max(0, graceMs))
        : GH_KILL_GRACE_MS;
      const deadline = Date.now() + boundedGraceMs;
      if (
        killEscalationTimer === undefined ||
        deadline < killEscalationDeadline
      ) {
        clearKillTimer();
        killEscalationDeadline = deadline;
        killEscalationTimer = setTimeout(() => {
          killEscalationTimer = undefined;
          killEscalationDeadline = Infinity;
          if (exited || child.exitCode !== null || child.signalCode !== null) {
            markExited();
            return;
          }
          try {
            child.kill('SIGKILL');
          } catch {
            // Process may have exited right as the escalation fired.
          }
        }, boundedGraceMs);
        killEscalationTimer.unref?.();
      }
      void exitPromise.then(() => {
        if (!settled) destroyStdio();
      });
      return exitPromise;
    };

    const onAbort = (): void => {
      if (aborted) return;
      aborted = true;
      if (!isRealChild) {
        markExited();
        finish({
          error: createAbortError(),
          stdout: '',
          stderr: '',
          aborted: true,
        });
        return;
      }
      void terminate(killGraceMs).then(() => {
        destroyStdio();
        finish({
          error: createAbortError(),
          stdout: '',
          stderr: '',
          aborted: true,
        });
      });
    };

    if (isRealChild) {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        markExited();
      } else {
        activeEntry = { terminate };
        activeGhSubprocesses.add(activeEntry);
        child.once('exit', markExited);
        child.once('error', markExited);
        // Node's execFile timeout sends SIGTERM but never escalates to SIGKILL
        // when the child ignores SIGTERM, nor closes pipes held by a grandchild.
        if (Number.isFinite(options.timeout) && options.timeout > 0) {
          const escalationDelayMs = Math.min(
            MAX_NODE_TIMEOUT_MS,
            options.timeout + Math.max(0, killGraceMs),
          );
          timeoutEscalationTimer = setTimeout(() => {
            timeoutEscalationTimer = undefined;
            if (
              !exited &&
              child.exitCode === null &&
              child.signalCode === null
            ) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Already exited.
              }
            }
            void exitPromise.then(() => {
              if (!settled) destroyStdio();
            });
          }, escalationDelayMs);
          timeoutEscalationTimer.unref?.();
        }
      }
    } else if (settled) {
      markExited();
    }

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else if (!settled) {
        abortHandler = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

/**
 * Bounded best-effort drain (up to 3 passes and a wall-clock cap so D-state
 * children cannot wedge shutdown) that terminates (`SIGTERM` → `SIGKILL`) and
 * waits for libuv to reap active `gh`/`git` subprocesses spawned via
 * `github-prs.ts` / `github-pr-issues.ts`. Run before `process.execve()`
 * replaces the daemon image, because any child still alive or unreaped across
 * `execve()` loses its libuv handle and stays a permanent `<defunct>` zombie
 * under the preserved daemon PID. Logs a diagnostic to stderr if any tracked
 * subprocess remains unreaped when the drain budget expires.
 */
export async function terminateAndReapActiveGhSubprocesses(opts?: {
  graceMs?: number;
}): Promise<void> {
  if (activeGhSubprocesses.size === 0) return;
  const rawGraceMs = opts?.graceMs ?? GH_KILL_GRACE_MS;
  const graceMs = Number.isFinite(rawGraceMs)
    ? Math.min(MAX_NODE_TIMEOUT_MS, Math.max(0, rawGraceMs))
    : GH_KILL_GRACE_MS;
  const maxWaitMs = Math.min(
    MAX_NODE_TIMEOUT_MS,
    Math.max(5_000, graceMs + 2_000),
  );
  const deadline = Date.now() + maxWaitMs;
  for (let pass = 0; pass < 3 && activeGhSubprocesses.size > 0; pass++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const snapshot = [...activeGhSubprocesses];
    let capTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(snapshot.map((entry) => entry.terminate(graceMs))),
        new Promise<void>((resolve) => {
          capTimer = setTimeout(resolve, remainingMs);
          capTimer.unref?.();
        }),
      ]);
    } finally {
      if (capTimer !== undefined) clearTimeout(capTimer);
    }
  }
  if (activeGhSubprocesses.size > 0) {
    process.stderr.write(
      `[serve] terminateAndReapActiveGhSubprocesses exited with ${activeGhSubprocesses.size} active subprocess(es) still unreaped\n`,
    );
  }
}

// gh shells out to git for remote operations (the push inside
// `gh pr create`, remote resolution elsewhere), so it needs the
// remote-transport keys gitRemoteEnv restores — a plain gitEnv scrub would
// strip the operator's SSH/askpass configuration from those children.
export function ghEnv(
  base?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const source = base ?? process.env;
  const env = gitRemoteEnv(source);
  if (env['GH_CONFIG_DIR'] === undefined && source['XDG_CONFIG_HOME']) {
    env['GH_CONFIG_DIR'] = path.join(source['XDG_CONFIG_HOME'], 'gh');
  }
  for (const key of ['GIT_SSL_CAINFO', 'GIT_SSL_CAPATH']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

/**
 * Where gh lives when the process PATH does not carry the user's
 * package-manager bin directory. A daemon started by launchd (macOS) or a
 * desktop launcher inherits `/usr/bin:/bin:…`, so a bare `execFile('gh')`
 * fails with ENOENT even though the user's own shell runs gh fine — and the
 * failure is silent to every caller (PR binding declines, panels show no
 * PRs). The home-relative entry follows the child environment's HOME,
 * because that is the HOME the child runs under.
 */
const GH_FALLBACK_BINARIES = [
  '/opt/homebrew/bin/gh',
  '/usr/local/bin/gh',
  '/home/linuxbrew/.linuxbrew/bin/gh',
];

/**
 * The gh binary to execute. Returns `'gh'` whenever PATH resolves it, so a
 * machine without gh keeps the pre-existing ENOENT path and its callers'
 * `cli_unavailable` handling; only "PATH is missing the package-manager bin
 * directory" falls back to a known absolute install. The per-user install
 * leads the fallback order: it is the most specific choice for this user.
 *
 * `cwd` is the directory the child runs in (execFile's `cwd`): a relative or
 * empty PATH entry is resolved against the CHILD's directory, not this
 * process's — `PATH=bin` names `<cwd>/bin`, and an empty entry names `<cwd>`
 * itself. Probing them anywhere else reports "PATH cannot resolve gh" for a
 * wrapper gh the spawn would have run.
 */
export function resolveGhBinary(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): string {
  const source = env;
  const pathValue = source['PATH'];
  if (
    pathValue &&
    pathValue
      .split(path.delimiter)
      .some((dir) =>
        existsSync(path.join(path.resolve(cwd, dir === '' ? '.' : dir), 'gh')),
      )
  ) {
    return 'gh';
  }
  // A relative HOME would make the per-user candidate a relative path that
  // this probe reads from the spawn directory; skip it rather than turn an
  // odd env shape into a relative `.local/bin/gh`.
  const home = source['HOME'];
  const candidates = [
    ...(home && path.isAbsolute(home)
      ? [path.join(home, '.local', 'bin', 'gh')]
      : []),
    ...GH_FALLBACK_BINARIES,
  ];
  const fallback = candidates.find((candidate) => existsSync(candidate));
  if (fallback !== undefined) {
    // Which gh ran is otherwise unobservable: version skew or a wrapper that
    // pins GH_TOKEN changes behaviour without failing, and the operator's
    // `gh --version` would describe a different binary.
    debugLogger.debug('gh not on PATH; using fallback binary', {
      binary: fallback,
    });
    return fallback;
  }
  return 'gh';
}

/**
 * The resolved gh binary to redact from a client-visible failure: an absolute
 * install path names the host's HOME, so it must never leave the process. The
 * bare name carries no layout and needs no field.
 */
function fallbackBinaryField(
  env: Readonly<Record<string, string | undefined>>,
  gitRoot: string,
): { binary?: string } {
  const binary = resolveGhBinary(env, gitRoot);
  return binary === 'gh' ? {} : { binary };
}

/** Display cap applied by the route after path sanitization. */
export const GITHUB_PR_ERROR_MESSAGE_MAX = 512;

export const GITHUB_PR_LIST_LIMIT = 30;

const GH_PR_LIST_FIELDS =
  'number,title,url,author,headRefName,isDraft,reviewDecision,statusCheckRollup,updatedAt,state';

const GH_PR_LIST_FIELDS_SLIM = 'number,url,headRefName,state';

export type GitHubPullRequestState = 'open' | 'draft' | 'merged' | 'closed';

export type GitHubPullRequestReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

export type GitHubPullRequestChecks =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'none';

export interface GitHubPullRequest {
  number: number;
  title: string;
  url: string;
  /** Author login, or empty when the account was deleted. */
  author: string;
  headRefName: string;
  state: GitHubPullRequestState;
  reviewDecision: GitHubPullRequestReviewDecision | null;
  /** Aggregated CI rollup — the raw per-check array stays on the daemon. */
  checks: GitHubPullRequestChecks;
  /** Epoch seconds. */
  updatedAt: number;
}

export type FetchGitHubPullRequestsResult =
  | { kind: 'ok'; pullRequests: GitHubPullRequest[] }
  | { kind: 'not_a_repo' }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      message: string;
      gitRoot: string;
      /**
       * The gh binary this failure ran. Present only when resolution fell back
       * to an absolute install: that exact value is the one a client body must
       * never carry (it names the host's HOME), so route layers redact it
       * before display while the raw message stays available for the log.
       */
      binary?: string;
    };

// Timed-out, action-required and startup-failed runs count as failing.
// Cancelled and stale runs are non-decisive: concurrency-group cancellations
// and superseded attempts are not CI failures of the head (`gh pr checks`
// reports cancelled runs outside the failing bucket).
const FAILING_CHECK_RUN_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);
// Conclusions that count as neither failing nor passing/pending (so a head
// whose only check was cancelled or marked stale reports `none`). Kept
// separate from NON_DECISIVE_CHECK_RUN_CONCLUSIONS because `SKIPPED` alone
// still counts as passing (e.g. docs-only PRs where all CI jobs are skipped).
const IGNORED_CHECK_RUN_CONCLUSIONS = new Set(['CANCELLED', 'STALE']);
// Non-decisive attempts never supersede an executed or active run of the same
// check during deduplication, so a later review-triggered `SKIPPED` or a
// cancelled rerun cannot mask an earlier failure or success.
const NON_DECISIVE_CHECK_RUN_CONCLUSIONS = new Set([
  'SKIPPED',
  'CANCELLED',
  'STALE',
]);
const FAILING_STATUS_CONTEXT_STATES = new Set(['ERROR', 'FAILURE']);
// Best-effort ordering hint for same-repo GitHub Actions job URLs; other apps
// and URL shapes do not match and fall back cleanly to timestamps.
const ACTIONS_JOB_URL_PATTERN =
  /^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/i;

interface GhCheckRun {
  __typename?: string;
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  detailsUrl?: string | null;
}

interface GhStatusContext {
  __typename?: string;
  context?: string;
  state?: string;
  startedAt?: string | null;
  createdAt?: string | null;
}

/** One `statusCheckRollup` entry as `gh … --json` prints it. */
export type GitHubCheckRollupEntry = GhCheckRun | GhStatusContext;

function checkRunConclusion(entry: GitHubCheckRollupEntry): string | undefined {
  if (entry.__typename === 'StatusContext') return undefined;
  const raw = (entry as GhCheckRun).conclusion;
  return typeof raw === 'string' && raw !== '' ? raw.toUpperCase() : undefined;
}

function statusContextState(entry: GitHubCheckRollupEntry): string | undefined {
  if (entry.__typename !== 'StatusContext') return undefined;
  const raw = (entry as GhStatusContext).state;
  return typeof raw === 'string' && raw !== '' ? raw.toUpperCase() : undefined;
}

function isFailingRollupEntry(entry: GitHubCheckRollupEntry): boolean {
  if (entry.__typename === 'StatusContext') {
    const state = statusContextState(entry);
    return state !== undefined && FAILING_STATUS_CONTEXT_STATES.has(state);
  }
  const conclusion = checkRunConclusion(entry);
  return (
    conclusion !== undefined && FAILING_CHECK_RUN_CONCLUSIONS.has(conclusion)
  );
}

function isNonDecisiveRollupEntry(entry: GitHubCheckRollupEntry): boolean {
  const conclusion = checkRunConclusion(entry);
  return (
    conclusion !== undefined &&
    NON_DECISIVE_CHECK_RUN_CONCLUSIONS.has(conclusion)
  );
}

function isPendingRollupEntry(entry: GitHubCheckRollupEntry): boolean {
  if (entry.__typename === 'StatusContext') {
    const state = statusContextState(entry);
    return (
      state !== 'SUCCESS' &&
      (state === undefined || !FAILING_STATUS_CONTEXT_STATES.has(state))
    );
  }
  if (entry.__typename !== 'CheckRun' && entry.__typename !== undefined) {
    return false;
  }
  return checkRunConclusion(entry) === undefined;
}

function extractUrlHost(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.host.toLowerCase();
  } catch {
    return undefined;
  }
}

function rollupEntryIdentity(
  entry: GitHubCheckRollupEntry,
  index: number,
): string {
  if (entry.__typename === 'StatusContext') {
    const context = (entry as GhStatusContext).context;
    return typeof context === 'string' && context !== ''
      ? `status:${context}`
      : `anon:${index}`;
  }
  const { name, workflowName, detailsUrl } = entry as GhCheckRun;
  if (typeof name !== 'string' || name === '') return `anon:${index}`;
  const workflow = typeof workflowName === 'string' ? workflowName : '';
  if (workflow !== '') return `check:${workflow}\0${name}`;
  // Non-Actions apps omit `workflowName`; use the `detailsUrl` host when
  // present so distinct honest apps sharing a check name stay separate while
  // retries from the same app still collapse. Because `detailsUrl` is
  // app-controlled (the rollup carries no server-derived app id), a second
  // repo-installed app can target the same host+name key; branch protection
  // still gates merges.
  const host = extractUrlHost(detailsUrl);
  return host !== undefined ? `check-app:${host}\0${name}` : `check:\0${name}`;
}

function extractActionsJobRef(
  entry: GitHubCheckRollupEntry,
): { repoPrefix: string; jobId: bigint } | undefined {
  if (entry.__typename === 'StatusContext') return undefined;
  const { workflowName, detailsUrl } = entry as GhCheckRun;
  // `workflowName` is server-derived for GitHub Actions runs; requiring it
  // prevents third-party check apps from forging Actions job URLs to win the
  // job-ID tie-breaker.
  if (typeof workflowName !== 'string' || workflowName === '') return undefined;
  if (typeof detailsUrl !== 'string') return undefined;
  const match = ACTIONS_JOB_URL_PATTERN.exec(detailsUrl);
  if (!match) return undefined;
  return { repoPrefix: match[1]!.toLowerCase(), jobId: BigInt(match[2]!) };
}

function parseRollupTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const ms = Date.parse(value);
  // Go zero-time (`0001-01-01T00:00:00Z`) represents an unset timestamp in gh output.
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function rollupStartTimestamp(
  entry: GitHubCheckRollupEntry,
): number | undefined {
  // `gh` selects `createdAt` for StatusContext in GraphQL and serializes it as
  // `startedAt` in `--json` output; parse `startedAt` first so empty or Go zero
  // values still fall back to `createdAt`.
  const started = parseRollupTimestamp(entry.startedAt);
  if (started !== undefined || entry.__typename !== 'StatusContext') {
    return started;
  }
  return parseRollupTimestamp((entry as GhStatusContext).createdAt);
}

interface IndexedRollupEntry {
  entry: GitHubCheckRollupEntry;
  index: number;
  done: number | undefined;
  effectiveTime: number | undefined;
  pending: boolean;
  jobRef: { repoPrefix: string; jobId: bigint } | undefined;
}

function sharedActionsRepoPrefix(
  items: readonly IndexedRollupEntry[],
): string | undefined {
  let prefix: string | undefined;
  for (const item of items) {
    if (item.jobRef === undefined) return undefined;
    if (prefix === undefined) {
      prefix = item.jobRef.repoPrefix;
    } else if (prefix !== item.jobRef.repoPrefix) {
      return undefined;
    }
  }
  return prefix;
}

// The final tie-break shared by every selection path: a same-repo Actions job
// ID when the pool shares one repo prefix, otherwise the later rollup position.
// `sharedRepoPrefix` is only defined when every entry carries a job reference,
// so the non-null assertions below are guarded by that contract.
function compareByJobIdThenIndex(
  a: IndexedRollupEntry,
  b: IndexedRollupEntry,
  sharedRepoPrefix: string | undefined,
): number {
  if (sharedRepoPrefix !== undefined && a.jobRef!.jobId !== b.jobRef!.jobId) {
    return a.jobRef!.jobId > b.jobRef!.jobId ? 1 : -1;
  }
  return a.index - b.index;
}

function compareDatedRollupEntries(
  a: IndexedRollupEntry,
  b: IndexedRollupEntry,
  sharedRepoPrefix: string | undefined,
): number {
  // Lexicographic comparison over pure per-entry keys forms a strict total
  // order, making selection order-independent for all entries that differ on
  // any timestamp or Actions job-ID key (missing `completedAt` maps to
  // `-Infinity` so real completion timestamps deterministically sort above it,
  // and rollup `index` serves only as the final tie-break for full ties).
  if (a.effectiveTime! !== b.effectiveTime!) {
    return a.effectiveTime! > b.effectiveTime! ? 1 : -1;
  }
  if (a.pending !== b.pending) return a.pending ? 1 : -1;
  const aDone = a.done ?? -Infinity;
  const bDone = b.done ?? -Infinity;
  if (aDone !== bDone) return aDone > bDone ? 1 : -1;
  return compareByJobIdThenIndex(a, b, sharedRepoPrefix);
}

function selectLatestRollupEntry(
  group: readonly IndexedRollupEntry[],
): GitHubCheckRollupEntry {
  if (group.length === 1) return group[0]!.entry;

  // Non-decisive runs (`SKIPPED`, `CANCELLED`, `STALE`) never hide an executed
  // or active attempt of the same check, regardless of rollup order.
  const decisive = group.filter(
    (item) => !isNonDecisiveRollupEntry(item.entry),
  );
  const pool = decisive.length > 0 ? decisive : group;
  if (pool.length === 1) return pool[0]!.entry;

  const dated: IndexedRollupEntry[] = [];
  const undated: IndexedRollupEntry[] = [];
  for (const item of pool) {
    if (item.effectiveTime !== undefined) {
      dated.push(item);
    } else {
      undated.push(item);
    }
  }

  if (dated.length === 0) {
    const repoPrefix = sharedActionsRepoPrefix(undated);
    let best = undated[0]!;
    for (let i = 1; i < undated.length; i += 1) {
      const cand = undated[i]!;
      if (compareByJobIdThenIndex(cand, best, repoPrefix) > 0) best = cand;
    }
    return best.entry;
  }

  // Real execution timestamps (`startedAt ?? completedAt`) win over job
  // creation IDs so an earlier-created job that queued longer and failed is
  // not masked by a newer-created job that ran and succeeded earlier.
  const datedRepoPrefix = sharedActionsRepoPrefix(dated);
  let bestDated = dated[0]!;
  for (let i = 1; i < dated.length; i += 1) {
    if (compareDatedRollupEntries(dated[i]!, bestDated, datedRepoPrefix) > 0) {
      bestDated = dated[i]!;
    }
  }

  if (undated.length === 0) return bestDated.entry;

  if (datedRepoPrefix !== undefined) {
    let maxDatedJobId = dated[0]!.jobRef!.jobId;
    for (let i = 1; i < dated.length; i += 1) {
      const id = dated[i]!.jobRef!.jobId;
      if (id > maxDatedJobId) maxDatedJobId = id;
    }

    // An undated *pending* same-repo Actions entry (most commonly a Go
    // zero-time `QUEUED` rerun) supersedes `bestDated` only when its job ID
    // exceeds the maximum job ID of *all* dated attempts of this identity,
    // keeping 3+ attempt reductions independent of rollup order. An undated
    // entry that already concluded never supersedes a dated verdict here: it
    // carries no execution time to rank against the dated attempts, so it is
    // left to the same-repo skip below. Without Actions job-ID evidence,
    // undated pending entries (including genuine queued non-Actions retries
    // until they emit a real `startedAt`) never override a dated verdict.
    let bestNewerJob: IndexedRollupEntry | undefined;
    for (const item of undated) {
      if (
        item.pending &&
        item.jobRef !== undefined &&
        item.jobRef.repoPrefix === datedRepoPrefix &&
        item.jobRef.jobId > maxDatedJobId &&
        (bestNewerJob === undefined ||
          compareByJobIdThenIndex(item, bestNewerJob, datedRepoPrefix) > 0)
      ) {
        bestNewerJob = item;
      }
    }
    if (bestNewerJob !== undefined) return bestNewerJob.entry;
  }

  // Undated concluded entries (e.g. an undated StatusContext or a fixture
  // omitting timestamps) only supersede `bestDated` when they appear after it in
  // rollup order, never masking a later dated attempt. A concluded entry whose
  // Actions job URL shares the repo prefix of *all* dated attempts is skipped
  // outright: real completed runs always report timestamps, so that shape is
  // synthetic and must not out-rank a dated failure by job ID or by position.
  // When the dated attempts share no single repo prefix there is no "same-repo"
  // classification to apply, so such an entry falls back to the rollup-index
  // rule above — the boundary decision 5 documents.
  let bestUndatedConcluded: IndexedRollupEntry | undefined;
  for (const item of undated) {
    if (item.pending) continue;
    if (
      datedRepoPrefix !== undefined &&
      item.jobRef !== undefined &&
      item.jobRef.repoPrefix === datedRepoPrefix
    ) {
      continue;
    }
    if (
      item.index > bestDated.index &&
      (bestUndatedConcluded === undefined ||
        item.index > bestUndatedConcluded.index)
    ) {
      bestUndatedConcluded = item;
    }
  }
  return bestUndatedConcluded !== undefined
    ? bestUndatedConcluded.entry
    : bestDated.entry;
}

function latestRollupEntries(
  rollup: readonly GitHubCheckRollupEntry[],
): GitHubCheckRollupEntry[] {
  const groups = new Map<string, IndexedRollupEntry[]>();
  for (let i = 0; i < rollup.length; i += 1) {
    const entry = rollup[i];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const key = rollupEntryIdentity(entry, i);
    const start = rollupStartTimestamp(entry);
    const done =
      entry.__typename === 'StatusContext'
        ? undefined
        : parseRollupTimestamp((entry as GhCheckRun).completedAt);
    const indexed: IndexedRollupEntry = {
      entry,
      index: i,
      done,
      effectiveTime: start ?? done,
      pending: isPendingRollupEntry(entry),
      jobRef: extractActionsJobRef(entry),
    };
    const list = groups.get(key);
    if (list) {
      list.push(indexed);
    } else {
      groups.set(key, [indexed]);
    }
  }
  const result: GitHubCheckRollupEntry[] = [];
  for (const group of groups.values()) {
    result.push(selectLatestRollupEntry(group));
  }
  return result;
}

function aggregateLatestChecks(
  entries: readonly GitHubCheckRollupEntry[],
): GitHubPullRequestChecks {
  if (entries.length === 0) return 'none';
  let sawPassing = false;
  let sawPending = false;
  for (const entry of entries) {
    if (isFailingRollupEntry(entry)) return 'failing';
    if (entry.__typename === 'StatusContext') {
      if (statusContextState(entry) === 'SUCCESS') {
        sawPassing = true;
      } else {
        sawPending = true;
      }
      continue;
    }
    const conclusion = checkRunConclusion(entry);
    if (conclusion === undefined) {
      sawPending = true;
    } else if (!IGNORED_CHECK_RUN_CONCLUSIONS.has(conclusion)) {
      sawPassing = true;
    }
  }
  if (sawPending) return 'pending';
  return sawPassing ? 'passing' : 'none';
}

/**
 * Reduce a `statusCheckRollup` to one state using the latest decisive or active
 * run per check: any failing entry (a check run concluded as `FAILURE`,
 * `TIMED_OUT`, `ACTION_REQUIRED`, or `STARTUP_FAILURE`; a status context in
 * `ERROR` or `FAILURE`) → `failing`; else any entry still pending → `pending`;
 * else `passing`, or `none` when no decisive or passing check exists. One
 * definition for the PR panel and the daemon's PR-state watch.
 *
 * Multiple runs of the same check (`workflowName` + `name` for Actions check
 * runs, `detailsUrl` host + `name` or `name` alone for non-Actions check runs,
 * `context` for status contexts) collapse via a per-check reduction that is
 * order-independent for entries differing on any timestamp or Actions job-ID
 * key (falling back to rollup index only on full ties or unkeyed undated
 * entries): decisive/active attempts always beat non-decisive (`SKIPPED`,
 * `CANCELLED`, `STALE`) ones; dated attempts are ordered totally by
 * `startedAt ?? completedAt` (with pending-over-completed, `completedAt`,
 * same-repo Actions job ID, and rollup index breaking ties); and an undated
 * *pending* entry supersedes a dated verdict only when its same-repo Actions job
 * ID exceeds the maximum job ID of all dated attempts of that check (so genuine
 * queued non-Actions retries stay invisible until they emit a real `startedAt`).
 * An undated entry that already concluded never out-ranks a dated attempt by job
 * ID: with a same-repo Actions job URL it is skipped outright, and otherwise it
 * can only win by appearing later in the rollup (the index-fallback boundary
 * covers unkeyed undated entries and a dated pool sharing no single repo). When
 * no attempt of a check carries a usable timestamp, the group resolves by the
 * highest same-repo Actions job ID if every attempt left after the non-decisive
 * partition shares one repo prefix, and by the latest rollup index otherwise;
 * pending does not break that tie.
 */
export function aggregateChecks(
  rollup: readonly GitHubCheckRollupEntry[] | undefined,
): GitHubPullRequestChecks {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none';
  return aggregateLatestChecks(latestRollupEntries(rollup));
}

function mapReviewDecision(
  value: unknown,
): GitHubPullRequestReviewDecision | null {
  switch (value) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'REVIEW_REQUIRED':
      return 'review_required';
    default:
      return null;
  }
}

interface GhPrListEntry {
  number?: number;
  title?: string;
  url?: string;
  author?: { login?: string } | null;
  headRefName?: string;
  isDraft?: boolean;
  state?: string;
  reviewDecision?: string | null;
  statusCheckRollup?: Array<GhCheckRun | GhStatusContext>;
  updatedAt?: string;
}

function mapEntry(entry: GhPrListEntry): GitHubPullRequest | null {
  if (typeof entry.number !== 'number') return null;
  const parsed = Date.parse(entry.updatedAt ?? '');
  // `state` is only requested by slim consumers; the panel derives open/draft
  // from isDraft because its field set predates it.
  let state: GitHubPullRequestState;
  switch (entry.state?.toUpperCase()) {
    case 'MERGED':
      state = 'merged';
      break;
    case 'CLOSED':
      state = 'closed';
      break;
    default:
      state = entry.isDraft ? 'draft' : 'open';
      break;
  }
  return {
    number: entry.number,
    title: entry.title ?? '',
    url: entry.url ?? '',
    author: entry.author?.login ?? '',
    headRefName: entry.headRefName ?? '',
    state,
    reviewDecision: mapReviewDecision(entry.reviewDecision),
    checks: aggregateChecks(entry.statusCheckRollup),
    updatedAt: Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000),
  };
}

/** Exported for tests — the exec wrapper stays thin on purpose. */
export function parseGhPrList(stdout: string): GitHubPullRequest[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error('unexpected gh output: expected a JSON array');
  }
  return parsed
    .map((entry) => mapEntry(entry as GhPrListEntry))
    .filter((entry): entry is GitHubPullRequest => entry !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export interface FetchGitHubPullRequestsOptions {
  /** Bound on the returned list; defaults to {@link GITHUB_PR_LIST_LIMIT}. */
  limit?: number;
  /** `open` (default, glanceable panel) or `all` (merged/closed heads too). */
  state?: 'open' | 'all';
  /**
   * Request only number/url/headRefName/state. The panel's CI rollup field
   * makes large `--state all` queries hit GitHub GraphQL server timeouts
   * (504); branch-mapping consumers like PR backfill don't need it.
   */
  slim?: boolean;
  /**
   * `[HOST/]OWNER/REPO` to list instead of the repository `cwd` resolves.
   * A workspace that is not a checkout (an ops or docs directory) resolves
   * no repository at all, so its caller names the one the bindings belong
   * to. With this set the child runs in `cwd` even when no git root exists.
   */
  repo?: string;
  /** Cancels the in-flight `gh` subprocess and waits for it to be reaped. */
  signal?: AbortSignal;
}

/**
 * `repo` reaches `gh --repo` argv in its documented [HOST/]OWNER/REPO form.
 * A bound PR on an Enterprise host must keep that host: a bare owner/repo
 * would resolve on github.com (or GH_HOST) and could answer with a foreign
 * same-numbered PR. Accept a plain owner/repo or a bare dotted hostname
 * (optionally :port) prefix — never a URL, whitespace, or a leading '-'
 * (mirroring isSafeLogRange) so a crafted value can never introduce flags.
 * The host must be dotted or carry a port so `owner/repo/extra` can never
 * pass as host-qualified. Shared by every wrapper that takes a caller-sent
 * repository so the argv gate cannot drift between them.
 */
export function isSafeGhRepoArg(repo: string): boolean {
  return (
    !repo.startsWith('-') &&
    (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
      /^(?:(?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+(?::\d+)?|[A-Za-z0-9-]+:\d+)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(
        repo,
      ))
  );
}

/**
 * The host a validated `[HOST/]OWNER/REPO` slug names, or `undefined` when the
 * slug is hostless (gh resolves it against github.com or GH_HOST) or malformed.
 * A route applies the host trust gate only to a slug that actually names an
 * endpoint, so a malformed slug still gets the argv gate's own error rather
 * than a host refusal.
 *
 * Returned in the exact endpoint spelling (`canonicalGhRepoHost`) that both the
 * trust gate and `canonicalGhRepoArg` use — lowercased, default `:443` elided,
 * non-default port kept, and `www.` folded ONLY for `www.github.com` — so gate
 * and spawn cannot diverge. A shape the argv gate accepts but `new URL` rejects
 * (invalid punycode, port above 65535) still returns the lowercased raw token
 * so the trust gate compares and refuses it rather than treating it as hostless.
 */
export function ghRepoArgHost(repo: string): string | undefined {
  if (!isSafeGhRepoArg(repo)) return undefined;
  const parts = repo.split('/');
  if (parts.length !== 3) return undefined;
  return canonicalGhRepoHost(parts[0]!);
}

/**
 * The slug with its host in canonical endpoint spelling (`canonicalGhRepoHost`),
 * or `undefined` for a hostless or malformed slug (which the caller passes
 * through unchanged). gh builds its API base from the selector's host verbatim,
 * so an explicit default port reaches `https://github.com:443/api/graphql` and
 * GitHub answers 422; the canonical spelling names the same endpoint and works.
 * A non-default port and an enterprise `www.` prefix survive, since each names
 * a distinct endpoint.
 */
export function canonicalGhRepoArg(repo: string): string | undefined {
  const host = ghRepoArgHost(repo);
  if (host === undefined) return undefined;
  const parts = repo.split('/');
  return `${host}/${parts[1]}/${parts[2]}`;
}

/**
 * The host as an ENDPOINT, not as a comparison identity: lowercased, default
 * port elided, and `www.` folded only for `github.com`. Both the host trust
 * gate (`isAllowedPrSelectorHost`) and every `gh` selector builder use this
 * spelling so an apex trust entry (`ghe.corp.example`) can never authorise a
 * `www.` enterprise endpoint (`www.ghe.corp.example`) — where `gh api
 * --hostname` would dial the `www.` host verbatim and present
 * `GH_ENTERPRISE_TOKEN` to an endpoint no trust source named. `www.github.com`
 * is the same site as the apex, so it still folds.
 */
export function canonicalGhRepoHost(hostToken: string): string {
  let host: string;
  try {
    const parsed = new URL(`https://${hostToken}`);
    // Reject anything beyond a bare host[:port] token (e.g. userinfo smuggling
    // like `evil@github.com` whose `parsed.host` would silently be `github.com`).
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return hostToken.toLowerCase();
    }
    host = parsed.host.toLowerCase();
  } catch {
    // Shapes `new URL` rejects still name a host; the trust gate refuses them
    // separately. Keep the token rather than inventing an endpoint.
    host = hostToken.toLowerCase();
  }
  return host === 'www.github.com' ? 'github.com' : host;
}

const GITHUB_RATE_LIMIT_MESSAGE_RE =
  /api rate limit(?:\s+already)?\s+exceeded|secondary rate limit|\bhttp 429\b|\b429 too many requests\b|abuse detection/i;

/**
 * Returns true when a GitHub CLI or GraphQL error message indicates a primary
 * or secondary rate limit. Shared between batched core helpers and the daemon
 * PR watch circuit breaker so both sides classify the same errors identically.
 */
export function isGitHubRateLimitMessage(message: string): boolean {
  return GITHUB_RATE_LIMIT_MESSAGE_RE.test(message);
}

/**
 * Run gh in `cwd` with the wrappers' shared conventions (the resolved binary,
 * the scrubbed env, the buffer cap) and return the raw tracked outcome without
 * discarding stdout on non-zero exits (needed for batched `gh api graphql`
 * partial-error responses, where `gh` exits 1 while still printing JSON data).
 */
async function runGhRaw(
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  timeoutMs = GH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<TrackedGhExecResult> {
  const childEnv = ghEnv(env);
  return execTrackedGhSubprocess(resolveGhBinary(childEnv, cwd), args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: GH_MAX_BUFFER,
    env: childEnv,
    signal,
  });
}

/**
 * Run gh in `cwd` with the wrappers' shared conventions (the resolved
 * binary, the scrubbed env, the buffer cap) and resolve its stdout. A
 * failure rejects with execFile's error carrying gh's stderr: the callback
 * error has no stderr of its own (only the promisified form attaches it),
 * and ghErrorMessage reports gh's diagnostic from it instead of Node's
 * "Command failed: <argv>" message.
 */
async function runGh(
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  timeoutMs = GH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string> {
  const { error, stdout, stderr } = await runGhRaw(
    args,
    cwd,
    env,
    timeoutMs,
    signal,
  );
  if (error) throw Object.assign(error, { stderr });
  return stdout;
}

function runGhPrList(
  gitRoot: string,
  env?: Readonly<Record<string, string | undefined>>,
  options: FetchGitHubPullRequestsOptions = {},
): Promise<string> {
  const limit = Math.min(
    Math.max(options.limit ?? GITHUB_PR_LIST_LIMIT, 1),
    1000,
  );
  const args = [
    'pr',
    'list',
    '--state',
    options.state ?? 'open',
    '--limit',
    String(limit),
    '--json',
    options.slim ? GH_PR_LIST_FIELDS_SLIM : GH_PR_LIST_FIELDS,
  ];
  if (options.repo !== undefined) args.push('--repo', options.repo);
  return runGh(args, gitRoot, env, GH_TIMEOUT_MS, options.signal);
}

/** Shared by the sibling `gh` wrappers (PR issues); stays thin on purpose. */
export function ghErrorMessage(
  error: unknown,
  commandLabel = 'gh pr list',
  timeoutMs = GH_TIMEOUT_MS,
): string {
  const failure = error as {
    killed?: unknown;
    code?: unknown;
    signal?: unknown;
    stderr?: unknown;
  } | null;
  // A timeout kill carries an empty stderr and a "Command failed: gh pr
  // list …" message; name the timeout instead of dumping the argv.
  if (failure?.killed === true) {
    return `${commandLabel} timed out after ${timeoutMs / 1000}s`;
  }
  // A string code is Node's own failure (a spawn error, an invalid
  // argument, an overflowing buffer), whose message says what went wrong;
  // anything gh wrote is incidental. Otherwise gh's stderr is the diagnostic, and without one
  // execFile's message is just "Command failed: <argv>" — for a create, the
  // PR title and body — so name the exit instead.
  let raw: string;
  if (typeof failure?.code === 'string') {
    raw = error instanceof Error ? error.message : String(error);
  } else if (typeof failure?.stderr === 'string' && failure.stderr.trim()) {
    raw = failure.stderr;
  } else if (typeof failure?.code === 'number') {
    raw = `${commandLabel} exited with code ${failure.code}`;
  } else if (typeof failure?.signal === 'string' && failure.signal !== '') {
    raw = `${commandLabel} was killed by ${failure.signal}`;
  } else {
    raw = error instanceof Error ? error.message : String(error);
  }
  return raw.replace(/\s+/g, ' ').trim().slice(0, GH_ERROR_RAW_MAX);
}

/**
 * List open pull requests for the GitHub repo containing `cwd`, newest
 * `updatedAt` first. Shells out to the `gh` CLI so the user's existing
 * `gh auth` login applies; returns a discriminated union instead of throwing
 * so route layers can map each failure mode to a distinct wire code. The
 * optional `env` supplies workspace credentials (e.g. GH_TOKEN / GH_CONFIG_DIR)
 * while the denylist still strips repository selectors. `options.repo` names
 * the repository explicitly for callers whose workspace resolves none.
 */
export async function fetchGitHubPullRequests(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: FetchGitHubPullRequestsOptions,
): Promise<FetchGitHubPullRequestsResult> {
  const repo = options?.repo;
  if (repo !== undefined && !isSafeGhRepoArg(repo)) {
    return {
      kind: 'failed',
      message: 'invalid pull request repository',
      gitRoot: findGitRoot(cwd) ?? cwd,
    };
  }
  // An explicit repository needs no checkout: gh resolves `--repo` itself, so
  // a workspace outside any git repository still lists it. Without one the
  // pre-existing not_a_repo answer stands.
  const gitRoot =
    findGitRoot(cwd) ?? (repo !== undefined && existsSync(cwd) ? cwd : null);
  if (!gitRoot) return { kind: 'not_a_repo' };

  let stdout: string;
  try {
    stdout = await runGhPrList(gitRoot, env, options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error),
      gitRoot,
      ...fallbackBinaryField(ghEnv(env), gitRoot),
    };
  }

  try {
    return { kind: 'ok', pullRequests: parseGhPrList(stdout) };
  } catch (error) {
    return { kind: 'failed', message: ghErrorMessage(error), gitRoot };
  }
}

// ── View one PR ────────────────────────────────────────────

const GH_PR_VIEW_FIELDS =
  'url,title,headRefOid,mergeable,mergeStateStatus,isDraft,reviewDecision,state,statusCheckRollup';

/** Upper bound on the failing check names a view reports. */
export const GITHUB_PR_VIEW_FAILING_CHECKS_MAX = 20;
/** Upper bound on the pending check names a view reports. */
export const GITHUB_PR_VIEW_PENDING_CHECKS_MAX = 20;

export type GitHubPullRequestMergeable = 'mergeable' | 'conflicting';
export type GitHubPullRequestMergeStateStatus = SessionPrMergeStateStatus;

/** One PR as `gh pr view <url>` reports it, for the daemon's PR-state watch. */
export interface GitHubPullRequestView {
  /** The canonical URL `gh` returned (it follows renames and transfers). */
  url: string;
  /** Untrusted: the PR author controls it. */
  title: string;
  /** `headRefOid`: the PR head commit. */
  headSha: string;
  /** Draft PRs are `open` for watch lifecycle transitions; `isDraft` carries draft status for UI. */
  state: SessionPrState;
  /** Present when GitHub reports `isDraft`; absent on legacy fixtures. */
  isDraft?: boolean;
  /** Absent for `UNKNOWN` (GitHub still computing) or any unrecognised value. */
  mergeable?: GitHubPullRequestMergeable;
  /** GitHub merge-gate status (`CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, `DRAFT`, `HAS_HOOKS`, `UNKNOWN`, `UNSTABLE`). */
  mergeStateStatus?: GitHubPullRequestMergeStateStatus;
  /** Absent when GitHub reports no decision or an unrecognised value. */
  reviewDecision?: GitHubPullRequestReviewDecision;
  checks: GitHubPullRequestChecks;
  /**
   * Names of the failing rollup entries — `<workflow> / <job>` for a check
   * run of a workflow, as GitHub labels it without its `(event)` suffix,
   * else the check-run `name` or the status `context` — in rollup order,
   * without duplicates, at most {@link GITHUB_PR_VIEW_FAILING_CHECKS_MAX}.
   * An entry without a name is not listed, so this can be empty while
   * `checks` is `failing`. The names come from the PR's workflow files or
   * from whatever posts a check or status to its head, so callers treat them
   * as untrusted text.
   */
  failingChecks: string[];
  /** Total distinct failing rollup entries when greater than `failingChecks.length`. */
  failingChecksTotal?: number;
  /** Pending rollup names, using the same labelling and deduplication as failing checks. */
  pendingChecks?: string[];
  /** Total distinct pending rollup entries when greater than `pendingChecks.length`. */
  pendingChecksTotal?: number;
}

/**
 * Why a view failed: refused before any process started (`not_a_pr_url`;
 * `cwd_missing` for a working directory that does not exist or is not a
 * directory, `cwd_unusable` for one that cannot be inspected or entered),
 * `gh` failed or was killed at the timeout (`gh_failed`, `timed_out`), or
 * its output did not parse (`unparsable`).
 */
export type GitHubPullRequestViewFailure =
  | 'not_a_pr_url'
  | 'cwd_missing'
  | 'cwd_unusable'
  | 'gh_failed'
  | 'timed_out'
  | 'unparsable';

export type FetchGitHubPullRequestViewResult =
  | { kind: 'ok'; view: GitHubPullRequestView }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      reason: GitHubPullRequestViewFailure;
      message: string;
      /**
       * As for {@link FetchGitHubPullRequestsResult}: present only for a
       * fallback binary.
       */
      binary?: string;
    };

interface GhPrViewEntry {
  url?: unknown;
  title?: unknown;
  headRefOid?: unknown;
  isDraft?: unknown;
  mergeable?: unknown;
  mergeStateStatus?: unknown;
  reviewDecision?: unknown;
  state?: unknown;
  statusCheckRollup?: unknown;
}

function mapMergeStateStatus(
  value: unknown,
): GitHubPullRequestMergeStateStatus | null {
  if (typeof value !== 'string') return null;
  switch (value.toUpperCase()) {
    case 'BEHIND':
      return 'behind';
    case 'BLOCKED':
      return 'blocked';
    case 'CLEAN':
      return 'clean';
    case 'DIRTY':
      return 'dirty';
    case 'DRAFT':
      return 'draft';
    case 'HAS_HOOKS':
      return 'has_hooks';
    case 'UNKNOWN':
      return 'unknown';
    case 'UNSTABLE':
      return 'unstable';
    default:
      return null;
  }
}

/**
 * How GitHub labels a rollup entry: `<workflow> / <job>`, a check name or a
 * status context.
 */
function rollupEntryLabel(
  entry: GhCheckRun | GhStatusContext,
): string | undefined {
  if (entry.__typename === 'StatusContext') {
    const context = (entry as GhStatusContext).context;
    return typeof context === 'string' && context !== '' ? context : undefined;
  }
  const { name, workflowName } = entry as GhCheckRun;
  if (typeof name !== 'string' || name === '') return undefined;
  return typeof workflowName === 'string' && workflowName !== ''
    ? `${workflowName} / ${name}`
    : name;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function parseGhPrViewEntry(entry: GhPrViewEntry): GitHubPullRequestView {
  if (typeof entry.url !== 'string' || entry.url === '') {
    throw new Error('unexpected gh output: missing url');
  }
  if (typeof entry.headRefOid !== 'string' || entry.headRefOid === '') {
    throw new Error('unexpected gh output: missing headRefOid');
  }
  let state: SessionPrState;
  switch (typeof entry.state === 'string' ? entry.state.toUpperCase() : '') {
    case 'OPEN':
      state = 'open';
      break;
    case 'MERGED':
      state = 'merged';
      break;
    case 'CLOSED':
      state = 'closed';
      break;
    default:
      throw new Error('unexpected gh output: unknown state');
  }
  // Entries gh would never print — not an object, or a state or conclusion
  // that is neither a string, null nor absent — are dropped rather than
  // failing the whole view.
  const rollup = Array.isArray(entry.statusCheckRollup)
    ? (entry.statusCheckRollup as Array<GhCheckRun | GhStatusContext>).filter(
        (item) =>
          item !== null &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          (item.__typename === undefined ||
            item.__typename === 'CheckRun' ||
            item.__typename === 'StatusContext') &&
          isOptionalString((item as GhStatusContext).state) &&
          isOptionalString((item as GhCheckRun).conclusion),
      )
    : undefined;
  const latestRollup = rollup ? latestRollupEntries(rollup) : [];
  const failingChecks: string[] = [];
  const seenFailing = new Set<string>();
  let failingChecksTotal = 0;
  const pendingChecks: string[] = [];
  const seenPending = new Set<string>();
  let pendingChecksTotal = 0;
  for (const item of latestRollup) {
    const pending = isPendingRollupEntry(item);
    if (!isFailingRollupEntry(item) && !pending) continue;
    const name = rollupEntryLabel(item);
    if (pending) {
      if (name !== undefined) {
        if (!seenPending.has(name)) {
          seenPending.add(name);
          pendingChecksTotal += 1;
          if (pendingChecks.length < GITHUB_PR_VIEW_PENDING_CHECKS_MAX) {
            pendingChecks.push(name);
          }
        }
      } else {
        pendingChecksTotal += 1;
      }
      continue;
    }
    if (name !== undefined) {
      if (seenFailing.has(name)) continue;
      seenFailing.add(name);
      failingChecksTotal += 1;
      if (failingChecks.length < GITHUB_PR_VIEW_FAILING_CHECKS_MAX) {
        failingChecks.push(name);
      }
    } else {
      failingChecksTotal += 1;
    }
  }
  const view: GitHubPullRequestView = {
    url: entry.url,
    title: typeof entry.title === 'string' ? entry.title : '',
    headSha: entry.headRefOid,
    state,
    checks: aggregateLatestChecks(latestRollup),
    failingChecks,
    ...(failingChecksTotal > failingChecks.length
      ? { failingChecksTotal }
      : {}),
    pendingChecks,
    ...(pendingChecksTotal > pendingChecks.length
      ? { pendingChecksTotal }
      : {}),
  };
  // UNKNOWN (still computing) and anything unrecognised map to absent, so a
  // caller never overwrites a known value with a guess.
  const mergeable =
    typeof entry.mergeable === 'string' ? entry.mergeable.toUpperCase() : '';
  if (mergeable === 'MERGEABLE') view.mergeable = 'mergeable';
  else if (mergeable === 'CONFLICTING') view.mergeable = 'conflicting';
  if (typeof entry.isDraft === 'boolean') view.isDraft = entry.isDraft;
  const mergeStateStatus = mapMergeStateStatus(entry.mergeStateStatus);
  if (mergeStateStatus !== null) view.mergeStateStatus = mergeStateStatus;
  const reviewDecision = mapReviewDecision(entry.reviewDecision);
  if (reviewDecision !== null) view.reviewDecision = reviewDecision;
  return view;
}

/** Exported for tests — the exec wrapper stays thin on purpose. */
export function parseGhPrView(stdout: string): GitHubPullRequestView {
  const parsed: unknown = JSON.parse(stdout);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('unexpected gh output: expected a JSON object');
  }
  return parseGhPrViewEntry(parsed as GhPrViewEntry);
}

/**
 * `/owner/repo/pull/<number>` with GitHub's name characters, optionally
 * followed by a tab path (`/files`) or a `.diff` / `.patch` suffix — the
 * spellings the refresh's `pullRequestKey` tolerates, narrowed to the
 * characters GitHub allows in owner and repository names.
 */
const PULL_REQUEST_URL_PATH =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/|\.diff$|\.patch$|$)/;

/**
 * The URL to hand `gh pr view`: `<scheme>//<host>/<owner>/<repo>/pull/<n>`
 * rebuilt from the parsed input, or undefined when the input is not an
 * http(s) pull request URL. Rebuilding drops credentials, a query, a
 * fragment, any tab path or `.diff` / `.patch` suffix and leading zeros of
 * the number, and anything
 * outside the accepted spellings — an issue URL, `/PULL/7` or `/pull/0`
 * (which `gh` would take as a branch name), a percent-encoded name — never
 * reaches it.
 */
export function pullRequestViewUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  const match = PULL_REQUEST_URL_PATH.exec(parsed.pathname);
  const number = match ? Number(match[3]) : Number.NaN;
  if (!match || !Number.isSafeInteger(number) || number < 1) return undefined;
  const [, owner, repo] = match;
  return `${parsed.protocol}//${parsed.host}/${owner}/${repo}/pull/${number}`;
}

/** Why `cwd` cannot host a `gh pr view`, or undefined when it can. */
function viewWorkingDirectoryProblem(
  cwd: string,
): { reason: 'cwd_missing' | 'cwd_unusable'; message: string } | undefined {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? {
          reason: 'cwd_missing',
          message: 'gh pr view working directory does not exist',
        }
      : {
          reason: 'cwd_unusable',
          message: `gh pr view working directory cannot be inspected (${code ?? 'unknown error'})`,
        };
  }
  if (!isDirectory) {
    return {
      reason: 'cwd_missing',
      message: 'gh pr view working directory is not a directory',
    };
  }
  try {
    accessSync(cwd, fsConstants.X_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      reason: 'cwd_unusable',
      message: `gh pr view working directory cannot be entered (${code ?? 'unknown error'})`,
    };
  }
  return undefined;
}

function runGhPrView(
  url: string,
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<string> {
  return runGh(
    ['pr', 'view', url, '--json', GH_PR_VIEW_FIELDS],
    cwd,
    env,
    GH_TIMEOUT_MS,
    signal,
  );
}

/**
 * View one PR by its web URL with the `gh` CLI. Going by URL, never by
 * number, makes `gh` resolve the PR's own repository instead of the one the
 * working directory belongs to, so `cwd` only sets where the child runs; it
 * must be an existing directory the process can enter (otherwise the view
 * fails as `cwd_missing` or `cwd_unusable` before any process starts), and
 * the caller passes a private one,
 * because `gh` resolution (`resolveGhBinary`) treats relative or empty
 * `PATH` entries as relative to it. The optional `env` supplies credentials
 * (`GH_TOKEN`, `GH_CONFIG_DIR`) as for {@link fetchGitHubPullRequests}. An
 * input that is not a pull request URL is refused before any process starts
 * ({@link pullRequestViewUrl}). There is no host check: `gh` sends the
 * credential it holds for whatever host the URL names (for an Enterprise
 * Server host, `GH_ENTERPRISE_TOKEN`), so callers restrict `url` to the
 * GitHub hosts they allow before calling.
 */
export async function fetchGitHubPullRequestView(
  url: string,
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { signal?: AbortSignal },
): Promise<FetchGitHubPullRequestViewResult> {
  const viewUrl = pullRequestViewUrl(url);
  if (viewUrl === undefined) {
    return {
      kind: 'failed',
      reason: 'not_a_pr_url',
      message: 'not a pull request URL',
    };
  }
  // A missing working directory fails the spawn with ENOENT, which would
  // otherwise read as "gh is not installed", and one that cannot be entered
  // fails it with EACCES, which would read as a problem with gh.
  const cwdProblem = viewWorkingDirectoryProblem(cwd);
  if (cwdProblem !== undefined) {
    return { kind: 'failed', ...cwdProblem };
  }
  let stdout: string;
  try {
    stdout = await runGhPrView(viewUrl, cwd, env, options?.signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      reason:
        (error as { killed?: unknown } | null)?.killed === true
          ? 'timed_out'
          : 'gh_failed',
      message: ghErrorMessage(error, 'gh pr view'),
      ...fallbackBinaryField(ghEnv(env), cwd),
    };
  }
  try {
    return { kind: 'ok', view: parseGhPrView(stdout) };
  } catch (error) {
    return {
      kind: 'failed',
      reason: 'unparsable',
      message: ghErrorMessage(error, 'gh pr view'),
    };
  }
}

// ── Batched GraphQL PR observation ─────────────────────────

/**
 * Maximum number of PRs combined into one `gh api graphql` view query.
 * Bounded at 20 (`20 * 100 = 2,000` context nodes << GitHub's 500k node cap)
 * to prevent 502/504 timeouts on busy repositories.
 */
export const GITHUB_PR_VIEW_BATCH_SIZE = 20;

/**
 * Maximum number of open PRs combined into one `gh api graphql` comment
 * activity query (`15 * ~441 = ~6,615` nodes << GitHub's 500k node cap).
 */
export const GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE = 15;

const GITHUB_PR_VIEW_MAX_CONTEXT_PAGES = 10;
const GH_BATCH_TIMEOUT_MS = 20_000;

const TERMINAL_PR_GRAPHQL_ERROR_RE =
  /could not resolve to a (?:pullrequest|repository)\b|\bno pull requests found\b/i;

const GH_PR_VIEW_BATCH_ROLLUP_FIELDS = `nodes {
  __typename
  ... on StatusContext {
    context
    state
    createdAt
  }
  ... on CheckRun {
    name
    checkSuite {
      workflowRun {
        workflow {
          name
        }
      }
    }
    status
    conclusion
    startedAt
    completedAt
    detailsUrl
  }
}
pageInfo {
  hasNextPage
  endCursor
}`;

const GH_PR_VIEW_BATCH_FRAGMENT = `fragment PrViewFields on PullRequest {
  url
  title
  headRefOid
  mergeable
  mergeStateStatus
  isDraft
  reviewDecision
  state
  commits(last: 1) {
    nodes {
      commit {
        oid
        statusCheckRollup {
          contexts(first: 100) {
            ${GH_PR_VIEW_BATCH_ROLLUP_FIELDS}
          }
        }
      }
    }
  }
}`;

const GH_PR_VIEW_PAGE_FRAGMENT = `fragment PrRollupContextPage on StatusCheckRollupContextConnection {
  ${GH_PR_VIEW_BATCH_ROLLUP_FIELDS}
}`;

interface ParsedBatchPrItem {
  canonicalUrl: string;
  endpointHost: string;
  owner: string;
  repo: string;
  number: number;
  protocol: 'https:' | 'http:';
  rawUrls: string[];
}

interface BatchPrRepoGroup {
  endpointHost: string;
  owner: string;
  repo: string;
  items: ParsedBatchPrItem[];
}

interface BatchRunState<TResult> {
  cliUnavailableResult?: TResult;
  rateLimitedByHost: Map<string, TResult>;
}

interface GraphqlErrorItem {
  type?: string;
  path?: ReadonlyArray<string | number>;
  message: string;
}

function setBatchItemResult<T>(
  results: Map<string, T>,
  item: ParsedBatchPrItem,
  value: T,
): void {
  for (const rawUrl of item.rawUrls) {
    results.set(rawUrl, value);
  }
}

function groupBatchPrUrls(urls: readonly string[]): {
  invalidUrls: string[];
  httpOnlyItems: ParsedBatchPrItem[];
  groups: BatchPrRepoGroup[];
} {
  const invalidUrls: string[] = [];
  const httpOnlyItems: ParsedBatchPrItem[] = [];
  const groupMap = new Map<string, BatchPrRepoGroup>();
  const byItemKey = new Map<string, ParsedBatchPrItem>();

  for (const rawUrl of urls) {
    const canonicalUrl = pullRequestViewUrl(rawUrl);
    if (canonicalUrl === undefined) {
      invalidUrls.push(rawUrl);
      continue;
    }
    const parsed = new URL(canonicalUrl);
    const match = PULL_REQUEST_URL_PATH.exec(parsed.pathname)!;
    const protocol = parsed.protocol as 'https:' | 'http:';
    const endpointHost = canonicalGhRepoHost(parsed.host);
    const owner = match[1]!;
    const repo = match[2]!;
    const number = Number(match[3]!);
    const itemKey = `${protocol}\0${endpointHost}\0${owner.toLowerCase()}\0${repo.toLowerCase()}\0${number}`;
    const existing = byItemKey.get(itemKey);
    if (existing) {
      if (!existing.rawUrls.includes(rawUrl)) {
        existing.rawUrls.push(rawUrl);
      }
      continue;
    }
    const item: ParsedBatchPrItem = {
      canonicalUrl,
      endpointHost,
      owner,
      repo,
      number,
      protocol,
      rawUrls: [rawUrl],
    };
    byItemKey.set(itemKey, item);
    if (protocol === 'http:') {
      httpOnlyItems.push(item);
      continue;
    }
    const groupKey = `${endpointHost}\0${owner.toLowerCase()}\0${repo.toLowerCase()}`;
    let group = groupMap.get(groupKey);
    if (!group) {
      group = { endpointHost, owner, repo, items: [] };
      groupMap.set(groupKey, group);
    }
    group.items.push(item);
  }
  return { invalidUrls, httpOnlyItems, groups: [...groupMap.values()] };
}

function ghApiGraphqlTarget(
  endpointHost: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): {
  hostArgs: string[];
  childEnv: Readonly<Record<string, string | undefined>> | undefined;
} {
  // `gh api --hostname` rejects `host:port`, whereas `GH_HOST` accepts it and
  // survives `ghEnv()`.
  if (endpointHost.includes(':')) {
    return {
      hostArgs: [],
      childEnv: { ...(env ?? process.env), GH_HOST: endpointHost },
    };
  }
  return {
    hostArgs: ['--hostname', endpointHost],
    childEnv: env,
  };
}

function parseGraphqlErrors(raw: unknown): GraphqlErrorItem[] {
  if (!Array.isArray(raw)) return [];
  const out: GraphqlErrorItem[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const message =
      typeof record['message'] === 'string' && record['message'].trim() !== ''
        ? record['message']
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, GH_ERROR_RAW_MAX)
        : 'GraphQL error';
    const type =
      typeof record['type'] === 'string' && record['type'] !== ''
        ? record['type'].toUpperCase()
        : undefined;
    const errorPath = Array.isArray(record['path'])
      ? (record['path'].filter(
          (seg): seg is string | number =>
            typeof seg === 'string' || typeof seg === 'number',
        ) as Array<string | number>)
      : undefined;
    out.push({
      ...(type ? { type } : {}),
      ...(errorPath ? { path: errorPath } : {}),
      message,
    });
  }
  return out;
}

function isGraphqlRateLimitError(err: GraphqlErrorItem): boolean {
  return err.type === 'RATE_LIMITED' || isGitHubRateLimitMessage(err.message);
}

function formatRateLimitMessage(message: string): string {
  const cleaned = message
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, GH_ERROR_RAW_MAX);
  return isGitHubRateLimitMessage(cleaned)
    ? cleaned
    : `API rate limit exceeded: ${cleaned}`;
}

function isRepositoryLevelError(err: GraphqlErrorItem): boolean {
  return (
    err.path !== undefined &&
    err.path.length === 1 &&
    err.path[0] === 'repository'
  );
}

function isDirectAliasError(err: GraphqlErrorItem, alias: string): boolean {
  return (
    err.path !== undefined &&
    err.path.length === 2 &&
    err.path[0] === 'repository' &&
    err.path[1] === alias
  );
}

function isAliasSubfieldError(err: GraphqlErrorItem, alias: string): boolean {
  return (
    err.path !== undefined &&
    err.path.length > 2 &&
    err.path[0] === 'repository' &&
    err.path[1] === alias
  );
}

function isTerminalOrForbiddenGraphqlError(err: GraphqlErrorItem): boolean {
  return (
    err.type === 'NOT_FOUND' ||
    err.type === 'FORBIDDEN' ||
    TERMINAL_PR_GRAPHQL_ERROR_RE.test(err.message)
  );
}

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  if (!stdout || stdout.trim() === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractRepositoryObject(
  envelope: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const data = envelope['data'];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }
  const repository = (data as Record<string, unknown>)['repository'];
  return repository !== null &&
    typeof repository === 'object' &&
    !Array.isArray(repository)
    ? (repository as Record<string, unknown>)
    : undefined;
}

function projectGraphqlRollupContext(
  node: unknown,
): GhCheckRun | GhStatusContext | undefined {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return undefined;
  }
  const record = node as Record<string, unknown>;
  if (record['__typename'] === 'StatusContext') {
    if (!isOptionalString(record['state'])) return undefined;
    return {
      __typename: 'StatusContext',
      context:
        typeof record['context'] === 'string' ? record['context'] : undefined,
      state: typeof record['state'] === 'string' ? record['state'] : undefined,
      createdAt:
        typeof record['createdAt'] === 'string'
          ? record['createdAt']
          : undefined,
    };
  }
  if (record['__typename'] === 'CheckRun') {
    if (!isOptionalString(record['conclusion'])) return undefined;
    const checkSuite = record['checkSuite'];
    const workflowRun =
      checkSuite !== null && typeof checkSuite === 'object'
        ? (checkSuite as Record<string, unknown>)['workflowRun']
        : undefined;
    const workflow =
      workflowRun !== null && typeof workflowRun === 'object'
        ? (workflowRun as Record<string, unknown>)['workflow']
        : undefined;
    const workflowName =
      workflow !== null && typeof workflow === 'object'
        ? (workflow as Record<string, unknown>)['name']
        : undefined;
    return {
      __typename: 'CheckRun',
      name: typeof record['name'] === 'string' ? record['name'] : undefined,
      ...(typeof workflowName === 'string' && workflowName !== ''
        ? { workflowName }
        : {}),
      status:
        typeof record['status'] === 'string' ? record['status'] : undefined,
      conclusion:
        typeof record['conclusion'] === 'string' ||
        record['conclusion'] === null
          ? (record['conclusion'] as string | null)
          : undefined,
      startedAt:
        typeof record['startedAt'] === 'string' || record['startedAt'] === null
          ? (record['startedAt'] as string | null)
          : undefined,
      completedAt:
        typeof record['completedAt'] === 'string' ||
        record['completedAt'] === null
          ? (record['completedAt'] as string | null)
          : undefined,
      detailsUrl:
        typeof record['detailsUrl'] === 'string' ||
        record['detailsUrl'] === null
          ? (record['detailsUrl'] as string | null)
          : undefined,
    };
  }
  return undefined;
}

interface GraphqlRollupPage {
  commitOid?: string;
  nodes: Array<GhCheckRun | GhStatusContext>;
  hasNextPage: boolean;
  endCursor?: string;
  malformed: boolean;
}

function extractGraphqlRollupPage(
  prRecord: Record<string, unknown>,
): GraphqlRollupPage {
  const commits = prRecord['commits'];
  if (commits === null || commits === undefined) {
    return { nodes: [], hasNextPage: false, malformed: false };
  }
  if (typeof commits !== 'object' || Array.isArray(commits)) {
    return { nodes: [], hasNextPage: false, malformed: true };
  }
  const commitNodes = (commits as Record<string, unknown>)['nodes'];
  if (!Array.isArray(commitNodes)) {
    return { nodes: [], hasNextPage: false, malformed: true };
  }
  if (commitNodes.length === 0) {
    return { nodes: [], hasNextPage: false, malformed: false };
  }
  const firstWrapper = commitNodes[0];
  if (
    firstWrapper === null ||
    typeof firstWrapper !== 'object' ||
    Array.isArray(firstWrapper)
  ) {
    return { nodes: [], hasNextPage: false, malformed: true };
  }
  const commit = (firstWrapper as Record<string, unknown>)['commit'];
  if (commit === null || typeof commit !== 'object' || Array.isArray(commit)) {
    return { nodes: [], hasNextPage: false, malformed: true };
  }
  const commitRecord = commit as Record<string, unknown>;
  const commitOid =
    typeof commitRecord['oid'] === 'string' && commitRecord['oid'] !== ''
      ? commitRecord['oid']
      : undefined;
  const statusCheckRollup = commitRecord['statusCheckRollup'];
  if (statusCheckRollup === null || statusCheckRollup === undefined) {
    return { commitOid, nodes: [], hasNextPage: false, malformed: false };
  }
  if (
    typeof statusCheckRollup !== 'object' ||
    Array.isArray(statusCheckRollup)
  ) {
    return { commitOid, nodes: [], hasNextPage: false, malformed: true };
  }
  const contexts = (statusCheckRollup as Record<string, unknown>)['contexts'];
  if (contexts === null || contexts === undefined) {
    return { commitOid, nodes: [], hasNextPage: false, malformed: false };
  }
  if (typeof contexts !== 'object' || Array.isArray(contexts)) {
    return { commitOid, nodes: [], hasNextPage: false, malformed: true };
  }
  const contextsRecord = contexts as Record<string, unknown>;
  const rawNodes = contextsRecord['nodes'];
  if (!Array.isArray(rawNodes)) {
    return { commitOid, nodes: [], hasNextPage: false, malformed: true };
  }
  const nodes: Array<GhCheckRun | GhStatusContext> = [];
  for (const node of rawNodes) {
    const projected = projectGraphqlRollupContext(node);
    if (projected !== undefined) nodes.push(projected);
  }
  const pageInfo = contextsRecord['pageInfo'];
  const hasNextPage =
    pageInfo !== null &&
    typeof pageInfo === 'object' &&
    !Array.isArray(pageInfo) &&
    (pageInfo as Record<string, unknown>)['hasNextPage'] === true;
  const rawCursor =
    pageInfo !== null &&
    typeof pageInfo === 'object' &&
    !Array.isArray(pageInfo)
      ? (pageInfo as Record<string, unknown>)['endCursor']
      : undefined;
  const endCursor =
    typeof rawCursor === 'string' && rawCursor !== '' ? rawCursor : undefined;
  return { commitOid, nodes, hasNextPage, endCursor, malformed: false };
}

function buildPrViewBatchQuery(items: readonly ParsedBatchPrItem[]): string {
  const aliases = items
    .map(
      (item, index) =>
        `    pr${index}: pullRequest(number: ${item.number}) { ...PrViewFields }`,
    )
    .join('\n');
  return `query($owner: String!, $repo: String!) {\n  repository(owner: $owner, name: $repo) {\n${aliases}\n  }\n}\n${GH_PR_VIEW_BATCH_FRAGMENT}`;
}

function buildPrRollupPageQuery(
  entries: ReadonlyArray<{ item: ParsedBatchPrItem; cursor: string }>,
): { query: string; cursorArgs: string[] } {
  const varDecls = [
    '$owner: String!',
    '$repo: String!',
    ...entries.map((_, index) => `$c${index}: String!`),
  ].join(', ');
  const aliases = entries
    .map(
      ({ item }, index) =>
        `    pr${index}: pullRequest(number: ${item.number}) { commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $c${index}) { ...PrRollupContextPage } } } } } }`,
    )
    .join('\n');
  const cursorArgs: string[] = [];
  entries.forEach(({ cursor }, index) => {
    cursorArgs.push('-f', `c${index}=${cursor}`);
  });
  return {
    query: `query(${varDecls}) {\n  repository(owner: $owner, name: $repo) {\n${aliases}\n  }\n}\n${GH_PR_VIEW_PAGE_FRAGMENT}`,
    cursorArgs,
  };
}

function parseBatchPrViewRecord(
  prRecord: Record<string, unknown>,
  rollupNodes: ReadonlyArray<GhCheckRun | GhStatusContext>,
): GitHubPullRequestView {
  return parseGhPrViewEntry({
    url: prRecord['url'],
    title: prRecord['title'],
    headRefOid: prRecord['headRefOid'],
    isDraft: prRecord['isDraft'],
    mergeable: prRecord['mergeable'],
    mergeStateStatus: prRecord['mergeStateStatus'],
    reviewDecision: prRecord['reviewDecision'],
    state: prRecord['state'],
    statusCheckRollup: rollupNodes,
  });
}

interface BatchAdapter<TResult> {
  batchSize: number;
  invalidUrlResult: () => TResult;
  cwdFailedResult: (problem: {
    reason: 'cwd_missing' | 'cwd_unusable';
    message: string;
  }) => TResult;
  cliUnavailableResult: (binaryField: { binary?: string }) => TResult;
  ghFailedResult: (
    message: string,
    binaryField: { binary?: string },
  ) => TResult;
  fetchSingle: (
    url: string,
    cwd: string,
    env: Readonly<Record<string, string | undefined>> | undefined,
    options: { signal?: AbortSignal } | undefined,
  ) => Promise<TResult>;
  isCliUnavailable: (result: TResult) => boolean;
  isRateLimited: (result: TResult) => boolean;
  isTimedOut: (result: TResult) => boolean;
}

type GraphqlBatchCallOutcome<TResult> =
  | { outcome: 'aborted' }
  | { outcome: 'terminal_all'; result: TResult }
  | { outcome: 'fallback_all'; batchTimedOut: boolean }
  | {
      outcome: 'repository';
      repository: Record<string, unknown>;
      errors: GraphqlErrorItem[];
      rateLimitedResult?: TResult;
      binaryField: { binary?: string };
    };

type AliasClassification<TResult> =
  | { kind: 'resolved'; result: TResult }
  | { kind: 'fallback' }
  | { kind: 'node'; record: Record<string, unknown> };

async function runSingleItemFallback<TResult>(
  items: readonly ParsedBatchPrItem[],
  results: Map<string, TResult>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options: { signal?: AbortSignal } | undefined,
  batchTimedOut: boolean,
  state: BatchRunState<TResult>,
  adapter: BatchAdapter<TResult>,
): Promise<void> {
  for (let i = 0; i < items.length; i += 1) {
    if (options?.signal?.aborted) return;
    const item = items[i]!;
    if (state.cliUnavailableResult !== undefined) {
      setBatchItemResult(results, item, state.cliUnavailableResult);
      continue;
    }
    const existingRateLimit = state.rateLimitedByHost.get(item.endpointHost);
    if (existingRateLimit !== undefined) {
      setBatchItemResult(results, item, existingRateLimit);
      continue;
    }
    const single = await adapter.fetchSingle(
      item.canonicalUrl,
      cwd,
      env,
      options,
    );
    if (options?.signal?.aborted) return;
    setBatchItemResult(results, item, single);
    if (adapter.isCliUnavailable(single)) {
      state.cliUnavailableResult = single;
      for (let j = i + 1; j < items.length; j += 1) {
        setBatchItemResult(results, items[j]!, single);
      }
      return;
    }
    if (adapter.isRateLimited(single)) {
      state.rateLimitedByHost.set(item.endpointHost, single);
      for (let j = i + 1; j < items.length; j += 1) {
        if (items[j]!.endpointHost === item.endpointHost) {
          setBatchItemResult(results, items[j]!, single);
        }
      }
      continue;
    }
    // Avoid amplifying a total outage across the whole chunk when the batch
    // timed out and the very first single-PR fallback times out as well.
    if (batchTimedOut && i === 0 && adapter.isTimedOut(single)) {
      for (let j = i + 1; j < items.length; j += 1) {
        setBatchItemResult(results, items[j]!, single);
      }
      return;
    }
  }
}

async function executeGraphqlBatchCall<TResult>(
  group: BatchPrRepoGroup,
  query: string,
  extraArgs: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options: { signal?: AbortSignal } | undefined,
  state: BatchRunState<TResult>,
  adapter: BatchAdapter<TResult>,
): Promise<GraphqlBatchCallOutcome<TResult>> {
  const { hostArgs, childEnv } = ghApiGraphqlTarget(group.endpointHost, env);
  const raw = await runGhRaw(
    [
      'api',
      'graphql',
      ...hostArgs,
      '-f',
      `query=${query}`,
      '-f',
      `owner=${group.owner}`,
      '-f',
      `repo=${group.repo}`,
      ...extraArgs,
    ],
    cwd,
    childEnv,
    GH_BATCH_TIMEOUT_MS,
    options?.signal,
  );
  if (raw.aborted || options?.signal?.aborted) {
    return { outcome: 'aborted' };
  }

  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  if ((raw.error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
    const unavailable = adapter.cliUnavailableResult(binaryField);
    state.cliUnavailableResult = unavailable;
    return { outcome: 'terminal_all', result: unavailable };
  }

  if (raw.stderr && isGitHubRateLimitMessage(raw.stderr)) {
    const rateLimited = adapter.ghFailedResult(
      formatRateLimitMessage(raw.stderr),
      binaryField,
    );
    state.rateLimitedByHost.set(group.endpointHost, rateLimited);
    return { outcome: 'terminal_all', result: rateLimited };
  }

  const envelope = parseJsonObject(raw.stdout);
  if (!envelope) {
    return {
      outcome: 'fallback_all',
      batchTimedOut:
        (raw.error as { killed?: unknown } | null)?.killed === true,
    };
  }

  const errors = parseGraphqlErrors(envelope['errors']);
  const rateLimitErr = errors.find(isGraphqlRateLimitError);
  let rateLimitedResult: TResult | undefined;
  if (rateLimitErr) {
    rateLimitedResult = adapter.ghFailedResult(
      formatRateLimitMessage(rateLimitErr.message),
      binaryField,
    );
    state.rateLimitedByHost.set(group.endpointHost, rateLimitedResult);
  }

  const repository = extractRepositoryObject(envelope);
  if (!repository) {
    if (rateLimitedResult !== undefined) {
      return { outcome: 'terminal_all', result: rateLimitedResult };
    }
    const repoTerminalErr = errors.find(
      (err) =>
        isRepositoryLevelError(err) && isTerminalOrForbiddenGraphqlError(err),
    );
    if (repoTerminalErr) {
      return {
        outcome: 'terminal_all',
        result: adapter.ghFailedResult(repoTerminalErr.message, binaryField),
      };
    }
    return { outcome: 'fallback_all', batchTimedOut: false };
  }

  return {
    outcome: 'repository',
    repository,
    errors,
    ...(rateLimitedResult !== undefined ? { rateLimitedResult } : {}),
    binaryField,
  };
}

function classifyAliasEntry<TResult>(
  alias: string,
  repository: Record<string, unknown>,
  errors: readonly GraphqlErrorItem[],
  endpointHost: string,
  rateLimitedResult: TResult | undefined,
  binaryField: { binary?: string },
  state: BatchRunState<TResult>,
  adapter: BatchAdapter<TResult>,
): AliasClassification<TResult> {
  const directErrors = errors.filter((err) => isDirectAliasError(err, alias));
  const directRateLimit = directErrors.find(isGraphqlRateLimitError);
  const directTerminal = directErrors.find(isTerminalOrForbiddenGraphqlError);
  const subfieldErr = errors.find((err) => isAliasSubfieldError(err, alias));
  const rawNode = repository[alias];

  if (directRateLimit) {
    const rl = adapter.ghFailedResult(
      formatRateLimitMessage(directRateLimit.message),
      binaryField,
    );
    state.rateLimitedByHost.set(endpointHost, rl);
    return { kind: 'resolved', result: rl };
  }
  if (subfieldErr) {
    return rateLimitedResult !== undefined
      ? { kind: 'resolved', result: rateLimitedResult }
      : { kind: 'fallback' };
  }
  if (rawNode === null || rawNode === undefined) {
    if (directTerminal) {
      return {
        kind: 'resolved',
        result: adapter.ghFailedResult(directTerminal.message, binaryField),
      };
    }
    return rateLimitedResult !== undefined
      ? { kind: 'resolved', result: rateLimitedResult }
      : { kind: 'fallback' };
  }
  if (typeof rawNode !== 'object' || Array.isArray(rawNode)) {
    return rateLimitedResult !== undefined
      ? { kind: 'resolved', result: rateLimitedResult }
      : { kind: 'fallback' };
  }
  return { kind: 'node', record: rawNode as Record<string, unknown> };
}

async function runGroupedBatch<TResult>(
  urls: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options: { signal?: AbortSignal } | undefined,
  adapter: BatchAdapter<TResult>,
  runChunk: (
    group: BatchPrRepoGroup,
    chunk: readonly ParsedBatchPrItem[],
    results: Map<string, TResult>,
    state: BatchRunState<TResult>,
  ) => Promise<void>,
): Promise<Map<string, TResult>> {
  const results = new Map<string, TResult>();
  if (urls.length === 0) return results;

  const { invalidUrls, httpOnlyItems, groups } = groupBatchPrUrls(urls);
  for (const badUrl of invalidUrls) {
    results.set(badUrl, adapter.invalidUrlResult());
  }
  if (httpOnlyItems.length === 0 && groups.length === 0) return results;

  const cwdProblem = viewWorkingDirectoryProblem(cwd);
  if (cwdProblem !== undefined) {
    const failed = adapter.cwdFailedResult(cwdProblem);
    for (const item of httpOnlyItems) setBatchItemResult(results, item, failed);
    for (const group of groups) {
      for (const item of group.items) setBatchItemResult(results, item, failed);
    }
    return results;
  }

  const state: BatchRunState<TResult> = { rateLimitedByHost: new Map() };
  if (httpOnlyItems.length > 0 && !options?.signal?.aborted) {
    await runSingleItemFallback(
      httpOnlyItems,
      results,
      cwd,
      env,
      options,
      false,
      state,
      adapter,
    );
  }

  for (const group of groups) {
    if (options?.signal?.aborted) break;
    for (
      let offset = 0;
      offset < group.items.length;
      offset += adapter.batchSize
    ) {
      if (options?.signal?.aborted) break;
      const chunk = group.items.slice(offset, offset + adapter.batchSize);
      if (state.cliUnavailableResult !== undefined) {
        for (const item of chunk) {
          setBatchItemResult(results, item, state.cliUnavailableResult);
        }
        continue;
      }
      const hostRateLimit = state.rateLimitedByHost.get(group.endpointHost);
      if (hostRateLimit !== undefined) {
        for (const item of chunk) {
          setBatchItemResult(results, item, hostRateLimit);
        }
        continue;
      }
      if (chunk.length === 1) {
        await runSingleItemFallback(
          chunk,
          results,
          cwd,
          env,
          options,
          false,
          state,
          adapter,
        );
        continue;
      }
      await runChunk(group, chunk, results, state);
    }
  }

  return results;
}

const PR_VIEW_BATCH_ADAPTER: BatchAdapter<FetchGitHubPullRequestViewResult> = {
  batchSize: GITHUB_PR_VIEW_BATCH_SIZE,
  invalidUrlResult: () => ({
    kind: 'failed',
    reason: 'not_a_pr_url',
    message: 'not a pull request URL',
  }),
  cwdFailedResult: (problem) => ({ kind: 'failed', ...problem }),
  cliUnavailableResult: () => ({ kind: 'cli_unavailable' }),
  ghFailedResult: (message, binaryField) => ({
    kind: 'failed',
    reason: 'gh_failed',
    message,
    ...binaryField,
  }),
  fetchSingle: fetchGitHubPullRequestView,
  isCliUnavailable: (r) => r.kind === 'cli_unavailable',
  isRateLimited: (r) =>
    r.kind === 'failed' &&
    r.reason === 'gh_failed' &&
    isGitHubRateLimitMessage(r.message),
  isTimedOut: (r) => r.kind === 'failed' && r.reason === 'timed_out',
};

interface PendingRollupPagination {
  item: ParsedBatchPrItem;
  prRecord: Record<string, unknown>;
  commitOid: string;
  nodes: Array<GhCheckRun | GhStatusContext>;
  cursor: string;
  seenCursors: Set<string>;
}

async function fetchPrViewBatchChunk(
  group: BatchPrRepoGroup,
  chunk: readonly ParsedBatchPrItem[],
  results: Map<string, FetchGitHubPullRequestViewResult>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options: { signal?: AbortSignal } | undefined,
  state: BatchRunState<FetchGitHubPullRequestViewResult>,
): Promise<void> {
  const call = await executeGraphqlBatchCall(
    group,
    buildPrViewBatchQuery(chunk),
    [],
    cwd,
    env,
    options,
    state,
    PR_VIEW_BATCH_ADAPTER,
  );
  if (call.outcome === 'aborted') return;
  if (call.outcome === 'terminal_all') {
    for (const item of chunk) setBatchItemResult(results, item, call.result);
    return;
  }
  if (call.outcome === 'fallback_all') {
    await runSingleItemFallback(
      chunk,
      results,
      cwd,
      env,
      options,
      call.batchTimedOut,
      state,
      PR_VIEW_BATCH_ADAPTER,
    );
    return;
  }

  const fallbackItems: ParsedBatchPrItem[] = [];
  let pendingPagination: PendingRollupPagination[] = [];

  for (let index = 0; index < chunk.length; index += 1) {
    const item = chunk[index]!;
    const classified = classifyAliasEntry(
      `pr${index}`,
      call.repository,
      call.errors,
      group.endpointHost,
      call.rateLimitedResult,
      call.binaryField,
      state,
      PR_VIEW_BATCH_ADAPTER,
    );
    if (classified.kind === 'resolved') {
      setBatchItemResult(results, item, classified.result);
      continue;
    }
    if (classified.kind === 'fallback') {
      fallbackItems.push(item);
      continue;
    }

    const prRecord = classified.record;
    const page = extractGraphqlRollupPage(prRecord);
    if (page.malformed) {
      if (call.rateLimitedResult) {
        setBatchItemResult(results, item, call.rateLimitedResult);
      } else {
        fallbackItems.push(item);
      }
      continue;
    }
    if (page.hasNextPage) {
      if (call.rateLimitedResult) {
        setBatchItemResult(results, item, call.rateLimitedResult);
      } else if (!page.endCursor || !page.commitOid) {
        fallbackItems.push(item);
      } else {
        pendingPagination.push({
          item,
          prRecord,
          commitOid: page.commitOid,
          nodes: page.nodes,
          cursor: page.endCursor,
          seenCursors: new Set([page.endCursor]),
        });
      }
      continue;
    }
    try {
      setBatchItemResult(results, item, {
        kind: 'ok',
        view: parseBatchPrViewRecord(prRecord, page.nodes),
      });
    } catch {
      if (call.rateLimitedResult) {
        setBatchItemResult(results, item, call.rateLimitedResult);
      } else {
        fallbackItems.push(item);
      }
    }
  }

  for (
    let pageNum = 2;
    pageNum <= GITHUB_PR_VIEW_MAX_CONTEXT_PAGES &&
    pendingPagination.length > 0 &&
    !options?.signal?.aborted &&
    state.cliUnavailableResult === undefined &&
    !state.rateLimitedByHost.has(group.endpointHost);
    pageNum += 1
  ) {
    const { query: pageQuery, cursorArgs } =
      buildPrRollupPageQuery(pendingPagination);
    const pageCall = await executeGraphqlBatchCall(
      group,
      pageQuery,
      cursorArgs,
      cwd,
      env,
      options,
      state,
      PR_VIEW_BATCH_ADAPTER,
    );
    if (pageCall.outcome === 'aborted') return;
    if (pageCall.outcome === 'terminal_all') {
      for (const entry of pendingPagination) {
        setBatchItemResult(results, entry.item, pageCall.result);
      }
      pendingPagination = [];
      break;
    }
    if (pageCall.outcome === 'fallback_all') {
      for (const entry of pendingPagination) fallbackItems.push(entry.item);
      pendingPagination = [];
      break;
    }

    const nextPending: PendingRollupPagination[] = [];
    for (let index = 0; index < pendingPagination.length; index += 1) {
      const entry = pendingPagination[index]!;
      const classified = classifyAliasEntry(
        `pr${index}`,
        pageCall.repository,
        pageCall.errors,
        group.endpointHost,
        pageCall.rateLimitedResult,
        pageCall.binaryField,
        state,
        PR_VIEW_BATCH_ADAPTER,
      );
      if (classified.kind === 'resolved') {
        setBatchItemResult(results, entry.item, classified.result);
        continue;
      }
      if (classified.kind === 'fallback') {
        fallbackItems.push(entry.item);
        continue;
      }

      const nextPage = extractGraphqlRollupPage(classified.record);
      // Force-push mid-pagination or malformed page: discard stitched pages and
      // fall back to a single atomic PR view.
      if (nextPage.malformed || nextPage.commitOid !== entry.commitOid) {
        if (pageCall.rateLimitedResult) {
          setBatchItemResult(results, entry.item, pageCall.rateLimitedResult);
        } else {
          fallbackItems.push(entry.item);
        }
        continue;
      }
      entry.nodes.push(...nextPage.nodes);

      if (nextPage.hasNextPage) {
        if (pageCall.rateLimitedResult) {
          setBatchItemResult(results, entry.item, pageCall.rateLimitedResult);
        } else if (
          !nextPage.endCursor ||
          entry.seenCursors.has(nextPage.endCursor)
        ) {
          fallbackItems.push(entry.item);
        } else {
          entry.seenCursors.add(nextPage.endCursor);
          entry.cursor = nextPage.endCursor;
          nextPending.push(entry);
        }
        continue;
      }
      try {
        setBatchItemResult(results, entry.item, {
          kind: 'ok',
          view: parseBatchPrViewRecord(entry.prRecord, entry.nodes),
        });
      } catch {
        if (pageCall.rateLimitedResult) {
          setBatchItemResult(results, entry.item, pageCall.rateLimitedResult);
        } else {
          fallbackItems.push(entry.item);
        }
      }
    }
    pendingPagination = nextPending;
  }

  // Any PR still reporting `hasNextPage` past the pagination cap falls back to
  // single-PR `gh pr view` rather than returning a truncated rollup.
  for (const entry of pendingPagination) {
    const rl = state.rateLimitedByHost.get(group.endpointHost);
    if (rl) {
      setBatchItemResult(results, entry.item, rl);
    } else if (state.cliUnavailableResult !== undefined) {
      setBatchItemResult(results, entry.item, state.cliUnavailableResult);
    } else {
      fallbackItems.push(entry.item);
    }
  }

  if (fallbackItems.length > 0 && !options?.signal?.aborted) {
    await runSingleItemFallback(
      fallbackItems,
      results,
      cwd,
      env,
      options,
      false,
      state,
      PR_VIEW_BATCH_ADAPTER,
    );
  }
}

/**
 * View multiple PRs in batches via aliased `gh api graphql` queries grouped by
 * `(host, owner, repo)` and chunked to {@link GITHUB_PR_VIEW_BATCH_SIZE}.
 */
export function fetchGitHubPullRequestViewsBatch(
  urls: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { signal?: AbortSignal },
): Promise<Map<string, FetchGitHubPullRequestViewResult>> {
  return runGroupedBatch(
    urls,
    cwd,
    env,
    options,
    PR_VIEW_BATCH_ADAPTER,
    (group, chunk, results, state) =>
      fetchPrViewBatchChunk(group, chunk, results, cwd, env, options, state),
  );
}

// ── PR changed files ───────────────────────────────────────

const GH_PR_FILES_FIELDS = 'files,additions,deletions,headRefOid,changedFiles';

/** Upper bound on the per-file rows a PR files result reports. */
export const GITHUB_PR_FILES_MAX = 300;

export interface GitHubPullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface GitHubPullRequestFiles {
  files: GitHubPullRequestFile[];
  /**
   * Changed files absent from `files`. `gh` itself truncates the `files` array
   * (100 rows on current CLI) below this helper's {@link GITHUB_PR_FILES_MAX}
   * cap, so the count is derived from `changedFiles` (the PR-wide total) rather
   * than from the code cap alone.
   */
  hiddenCount: number;
  /** PR-wide totals (cover hidden rows too), for the scale header. */
  additions: number;
  deletions: number;
  /** `headRefOid`: the PR head commit, used to scope commit fallback. */
  headSha: string;
}

export type FetchGitHubPullRequestFilesResult =
  | { kind: 'ok'; files: GitHubPullRequestFiles }
  | { kind: 'not_a_repo' }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      message: string;
      gitRoot: string;
      /** See {@link FetchGitHubPullRequestsResult} — the fallback gh binary. */
      binary?: string;
      /**
       * Machine-readable caller-error classification, so the route maps a bad
       * slug to 400 without matching the human-readable prose (which a reword
       * would silently break). Mirrors the view helper's `reason`.
       */
      reason?: 'invalid_repo';
    };

interface GhPrFileEntry {
  path?: unknown;
  additions?: unknown;
  deletions?: unknown;
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/** Exported for tests — the exec wrapper stays thin on purpose. */
export function parseGhPrFiles(stdout: string): GitHubPullRequestFiles {
  const parsed: unknown = JSON.parse(stdout);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('unexpected gh output: expected a JSON object');
  }
  const entry = parsed as {
    files?: unknown;
    additions?: unknown;
    deletions?: unknown;
    headRefOid?: unknown;
    changedFiles?: unknown;
  };
  if (!Array.isArray(entry.files)) {
    throw new Error('unexpected gh output: expected a files array');
  }
  const all: GitHubPullRequestFile[] = [];
  for (const item of entry.files as GhPrFileEntry[]) {
    if (item === null || typeof item !== 'object') continue;
    if (typeof item.path !== 'string' || item.path === '') continue;
    all.push({
      path: item.path,
      additions: nonNegativeNumber(item.additions),
      deletions: nonNegativeNumber(item.deletions),
    });
  }
  const files = all.slice(0, GITHUB_PR_FILES_MAX);
  // Prefer gh's PR-wide totals so the scale header stays accurate even when
  // the per-file list is capped; fall back to summing the parsed rows.
  const additions =
    typeof entry.additions === 'number'
      ? nonNegativeNumber(entry.additions)
      : all.reduce((sum, file) => sum + file.additions, 0);
  const deletions =
    typeof entry.deletions === 'number'
      ? nonNegativeNumber(entry.deletions)
      : all.reduce((sum, file) => sum + file.deletions, 0);
  // `gh` truncates `files` well below the code cap, so the hidden count must
  // come from the PR-wide `changedFiles` total, not from the parsed row count.
  const totalCount =
    typeof entry.changedFiles === 'number'
      ? nonNegativeNumber(entry.changedFiles)
      : all.length;
  return {
    files,
    hiddenCount: Math.max(0, totalCount - files.length),
    additions,
    deletions,
    headSha: typeof entry.headRefOid === 'string' ? entry.headRefOid : '',
  };
}

/**
 * Fetch a pull request's changed-file list and scale via
 * `gh pr view <number> --json files,…,changedFiles`. By default the number is
 * resolved in the repository containing `cwd` (the session's git cwd). A bound
 * PR may belong to a different repository than the session's checkout, so
 * callers pass its `owner/repo` as `repo` to resolve the number there instead
 * of silently reading a same-numbered local PR. An explicit `repo` needs no
 * checkout either, exactly as in the sibling list and issues wrappers, so a
 * workspace that is not a git repository can still read a named repository's
 * files. Returns a discriminated union mirroring the sibling PR helpers so
 * route layers can map each failure mode to a distinct wire code.
 */
export async function fetchGitHubPullRequestFiles(
  cwd: string,
  number: number,
  env?: Readonly<Record<string, string | undefined>>,
  repo?: string,
): Promise<FetchGitHubPullRequestFilesResult> {
  if (repo !== undefined && !isSafeGhRepoArg(repo)) {
    return {
      kind: 'failed',
      message: 'invalid pull request repository',
      reason: 'invalid_repo',
      gitRoot: findGitRoot(cwd) ?? cwd,
    };
  }
  const gitRoot =
    findGitRoot(cwd) ?? (repo !== undefined && existsSync(cwd) ? cwd : null);
  if (!gitRoot) return { kind: 'not_a_repo' };
  if (!Number.isInteger(number) || number <= 0) {
    return {
      kind: 'failed',
      message: 'invalid pull request number',
      gitRoot,
    };
  }

  const args = ['pr', 'view', String(number), '--json', GH_PR_FILES_FIELDS];
  if (repo !== undefined) args.push('--repo', repo);

  let stdout: string;
  try {
    stdout = await runGh(args, gitRoot, env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh pr view'),
      gitRoot,
      ...fallbackBinaryField(ghEnv(env), gitRoot),
    };
  }

  try {
    return { kind: 'ok', files: parseGhPrFiles(stdout) };
  } catch (error) {
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh pr view'),
      gitRoot,
    };
  }
}

// ── Latest PR comment activity ─────────────────────────────

// Bounded window: `comments(last: 1)` is the latest conversation comment,
// `reviews(last: 20)` with `comments(last: 10)` covers recent submitted reviews
// and inline comments, `reviewThreads(last: 100)` with each thread's first
// comment review state counts unresolved submitted inline threads, and
// `latestOpinionatedReviews(last: 20)` reads active approver logins (~441 max
// GraphQL nodes instead of 10,100). `body` is checked for emptiness in memory
// only and is never returned or persisted.
const GH_PR_COMMENT_ACTIVITY_FIELDS = `      comments(last: 1) {
        nodes { id createdAt author { login } }
      }
      reviews(last: 20) {
        nodes {
          id body state createdAt submittedAt author { login }
          comments(last: 10) {
            nodes { id createdAt author { login } }
          }
        }
      }
      latestOpinionatedReviews(last: 20) {
        nodes {
          state
          submittedAt
          author { login }
        }
      }
      reviewThreads(last: 100) {
        pageInfo { hasPreviousPage }
        nodes {
          isResolved
          comments(first: 1) {
            nodes { pullRequestReview { state } }
          }
        }
      }`;

const GH_PR_COMMENT_ACTIVITY_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
${GH_PR_COMMENT_ACTIVITY_FIELDS}
    }
  }
}`;

const GH_PR_COMMENT_ACTIVITY_BATCH_FRAGMENT = `fragment PrCommentActivityFields on PullRequest {
${GH_PR_COMMENT_ACTIVITY_FIELDS}
}`;

export interface GitHubPullRequestCommentActivity {
  latestComment?: SessionPrCommentActivity;
  /** Unresolved submitted inline review threads in the last-100 window (0 when all resolved). */
  unresolvedReviewThreads?: number;
  /** True when unresolvedReviewThreads > 0 and earlier review threads exist outside the window. */
  unresolvedReviewThreadsTruncated?: true;
  /** Active approving reviewer logins from `latestOpinionatedReviews(last: 20)`, newest first; empty when none. */
  approvedBy?: string[];
}

export type FetchGitHubPullRequestCommentActivityResult =
  | ({ kind: 'ok' } & GitHubPullRequestCommentActivity)
  | { kind: 'cli_unavailable'; binary?: string }
  | { kind: 'failed'; message: string; binary?: string };

function hasControlChar(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

/**
 * Render-safe bounded text for persisted PR activity: strips the characters
 * that could reorder or hide what a UI renders, trims, and cuts at
 * `maxLength` UTF-16 units (what the sidecar validators measure) without
 * splitting a code point.
 */
export function sanitizeBoundedText(raw: string, maxLength: number): string {
  const joined = Array.from(raw)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      // C0/C1 control characters, plus the bidi overrides, isolates and
      // zero-width marks that could reorder or hide a rendered tooltip.
      if (code <= 31 || (code >= 127 && code <= 159)) return false;
      if (code >= 0x200b && code <= 0x200f) return false;
      if (code >= 0x202a && code <= 0x202e) return false;
      if (code >= 0x2066 && code <= 0x2069) return false;
      return code !== 0xfeff;
    })
    .join('')
    .trim();
  // Cutting at a unit offset can split an astral character and persist a
  // lone surrogate. Stop at the last whole code point that still fits.
  let units = 0;
  let end = 0;
  for (const ch of joined) {
    if (units + ch.length > maxLength) {
      break;
    }
    units += ch.length;
    end += ch.length;
  }
  return joined.slice(0, end);
}

function commentCandidate(
  value: unknown,
  createdAtField: 'createdAt' | 'submittedAt' = 'createdAt',
): SessionPrCommentActivity | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const node = value as Record<string, unknown>;
  const id = node['id'];
  const createdAt = node[createdAtField] ?? node['createdAt'];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 256 ||
    hasControlChar(id) ||
    typeof createdAt !== 'string' ||
    createdAt.length > 64 ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    return undefined;
  }
  const authorNode = node['author'];
  const author =
    authorNode !== null && typeof authorNode === 'object'
      ? (authorNode as Record<string, unknown>)['login']
      : undefined;
  const safeAuthor =
    typeof author === 'string' && author.length > 0 && !hasControlChar(author)
      ? author.slice(0, 100)
      : undefined;
  return {
    id,
    createdAt,
    ...(safeAuthor ? { author: safeAuthor } : {}),
  };
}

function commentNodes(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [];
  const nodes = (value as Record<string, unknown>)['nodes'];
  return Array.isArray(nodes) ? nodes : [];
}

/** Parse one GraphQL pullRequest node into bounded comment/thread/approver metadata. */
function parseGhPrCommentActivityRecord(
  record: Record<string, unknown>,
): GitHubPullRequestCommentActivity {
  const candidates: SessionPrCommentActivity[] = [];
  for (const node of commentNodes(record['comments'])) {
    const candidate = commentCandidate(node);
    if (candidate) candidates.push(candidate);
  }
  for (const review of commentNodes(record['reviews'])) {
    if (review === null || typeof review !== 'object') continue;
    const reviewRecord = review as Record<string, unknown>;
    if (reviewRecord['state'] === 'PENDING') continue;
    if (
      typeof reviewRecord['body'] === 'string' &&
      reviewRecord['body'].trim().length > 0
    ) {
      const candidate = commentCandidate(review, 'submittedAt');
      if (candidate) candidates.push(candidate);
    }
    for (const node of commentNodes(reviewRecord['comments'])) {
      const candidate = commentCandidate(node);
      if (candidate) candidates.push(candidate);
    }
  }
  candidates.sort(
    (left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
      left.id.localeCompare(right.id),
  );
  const latestComment = candidates.at(-1);

  const threadsContainer = record['reviewThreads'];
  let unresolvedReviewThreads: number | undefined;
  let unresolvedReviewThreadsTruncated: true | undefined;
  if (
    threadsContainer !== null &&
    typeof threadsContainer === 'object' &&
    !Array.isArray(threadsContainer)
  ) {
    const rawThreads = (threadsContainer as Record<string, unknown>)['nodes'];
    if (Array.isArray(rawThreads)) {
      let count = 0;
      for (const thread of rawThreads) {
        if (thread === null || typeof thread !== 'object') continue;
        const threadRecord = thread as Record<string, unknown>;
        if (threadRecord['isResolved'] !== false) continue;
        const firstComment = commentNodes(threadRecord['comments'])[0];
        if (firstComment !== null && typeof firstComment === 'object') {
          const reviewNode = (firstComment as Record<string, unknown>)[
            'pullRequestReview'
          ];
          if (
            reviewNode !== null &&
            typeof reviewNode === 'object' &&
            (reviewNode as Record<string, unknown>)['state'] === 'PENDING'
          ) {
            continue;
          }
        }
        count += 1;
      }
      unresolvedReviewThreads = count;
      const pageInfo = (threadsContainer as Record<string, unknown>)[
        'pageInfo'
      ];
      if (
        count > 0 &&
        pageInfo !== null &&
        typeof pageInfo === 'object' &&
        (pageInfo as Record<string, unknown>)['hasPreviousPage'] === true
      ) {
        unresolvedReviewThreadsTruncated = true;
      }
    }
  }

  const latestOpinionatedContainer = record['latestOpinionatedReviews'];
  let approvedBy: string[] | undefined;
  if (
    latestOpinionatedContainer !== null &&
    typeof latestOpinionatedContainer === 'object' &&
    !Array.isArray(latestOpinionatedContainer)
  ) {
    const rawOpinionated = (
      latestOpinionatedContainer as Record<string, unknown>
    )['nodes'];
    if (Array.isArray(rawOpinionated)) {
      const byLoginKey = new Map<
        string,
        { login: string; submittedAtMs: number }
      >();
      for (const review of rawOpinionated) {
        if (review === null || typeof review !== 'object') continue;
        const reviewRecord = review as Record<string, unknown>;
        if (reviewRecord['state'] !== 'APPROVED') continue;
        const authorNode = reviewRecord['author'];
        const rawLogin =
          authorNode !== null && typeof authorNode === 'object'
            ? (authorNode as Record<string, unknown>)['login']
            : undefined;
        if (typeof rawLogin !== 'string' || hasControlChar(rawLogin)) {
          continue;
        }
        const login = sanitizeBoundedText(rawLogin, 100);
        if (login.length === 0) {
          continue;
        }
        const loginKey = login.toLowerCase();
        const rawSubmittedAt = reviewRecord['submittedAt'];
        const parsedMs =
          typeof rawSubmittedAt === 'string' && rawSubmittedAt.length <= 64
            ? Date.parse(rawSubmittedAt)
            : Number.NaN;
        const submittedAtMs = Number.isFinite(parsedMs)
          ? parsedMs
          : Number.NEGATIVE_INFINITY;
        const existing = byLoginKey.get(loginKey);
        if (!existing || submittedAtMs >= existing.submittedAtMs) {
          byLoginKey.set(loginKey, { login, submittedAtMs });
        }
      }
      approvedBy = [...byLoginKey.entries()]
        .sort(([leftKey, left], [rightKey, right]) => {
          if (left.submittedAtMs !== right.submittedAtMs) {
            return right.submittedAtMs > left.submittedAtMs ? 1 : -1;
          }
          return leftKey.localeCompare(rightKey);
        })
        .map(([, entry]) => entry.login);
    }
  }

  return {
    ...(latestComment ? { latestComment } : {}),
    ...(unresolvedReviewThreads !== undefined
      ? { unresolvedReviewThreads }
      : {}),
    ...(unresolvedReviewThreadsTruncated
      ? { unresolvedReviewThreadsTruncated: true }
      : {}),
    ...(approvedBy !== undefined ? { approvedBy } : {}),
  };
}

/** Parse the bounded GraphQL comment envelope into one latest visible item. */
export function parseGhPrCommentActivity(
  raw: string,
): GitHubPullRequestCommentActivity {
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('gh api graphql returned no pull request data');
  }
  const envelope = parsed as Record<string, unknown>;
  if (Array.isArray(envelope['errors']) && envelope['errors'].length > 0) {
    throw new Error('gh api graphql returned errors');
  }
  const data = envelope['data'];
  const repository =
    data !== null && typeof data === 'object'
      ? (data as Record<string, unknown>)['repository']
      : undefined;
  const pr =
    repository !== null && typeof repository === 'object'
      ? (repository as Record<string, unknown>)['pullRequest']
      : undefined;
  if (pr === null || typeof pr !== 'object') {
    throw new Error('gh api graphql returned no pull request data');
  }
  return parseGhPrCommentActivityRecord(pr as Record<string, unknown>);
}

/**
 * Reads the latest visible PR comment metadata (conversation comment, non-empty
 * submitted review, or inline review comment). Review `body` is checked for
 * emptiness in memory only and never returned or persisted.
 */
export async function fetchGitHubPullRequestCommentActivity(
  url: string,
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { signal?: AbortSignal },
): Promise<FetchGitHubPullRequestCommentActivityResult> {
  const canonical = pullRequestViewUrl(url);
  if (!canonical) {
    return { kind: 'failed', message: 'Invalid GitHub pull request URL' };
  }
  // Like fetchGitHubPullRequestView, this runs from the daemon's private
  // watch directory (not a git checkout), so only verify cwd is enterable.
  const cwdProblem = viewWorkingDirectoryProblem(cwd);
  if (cwdProblem !== undefined) {
    return { kind: 'failed', message: cwdProblem.message };
  }
  const parsed = new URL(canonical);
  const match = PULL_REQUEST_URL_PATH.exec(parsed.pathname)!;
  // `gh api --hostname` rejects `host:port`, whereas `GH_HOST` accepts it and
  // survives `ghEnv()`. Use `GH_HOST` for port-bearing URLs and `--hostname`
  // for bare hostnames.
  const hasPort = parsed.port.length > 0;
  const hostArgs = hasPort ? [] : ['--hostname', parsed.hostname];
  const childEnv = hasPort
    ? { ...(env ?? process.env), GH_HOST: parsed.host }
    : env;
  try {
    const stdout = await runGh(
      [
        'api',
        'graphql',
        ...hostArgs,
        '-f',
        `query=${GH_PR_COMMENT_ACTIVITY_QUERY}`,
        '-f',
        `owner=${match[1]}`,
        '-f',
        `repo=${match[2]}`,
        '-F',
        `number=${Number(match[3])}`,
      ],
      cwd,
      childEnv,
      GH_TIMEOUT_MS,
      options?.signal,
    );
    return { kind: 'ok', ...parseGhPrCommentActivity(stdout) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        kind: 'cli_unavailable',
        ...fallbackBinaryField(ghEnv(childEnv), cwd),
      };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh api graphql'),
      ...fallbackBinaryField(ghEnv(childEnv), cwd),
    };
  }
}

const PR_COMMENT_BATCH_ADAPTER: BatchAdapter<FetchGitHubPullRequestCommentActivityResult> =
  {
    batchSize: GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE,
    invalidUrlResult: () => ({
      kind: 'failed',
      message: 'Invalid GitHub pull request URL',
    }),
    cwdFailedResult: (problem) => ({
      kind: 'failed',
      message: problem.message,
    }),
    cliUnavailableResult: (binaryField) => ({
      kind: 'cli_unavailable',
      ...binaryField,
    }),
    ghFailedResult: (message, binaryField) => ({
      kind: 'failed',
      message,
      ...binaryField,
    }),
    fetchSingle: fetchGitHubPullRequestCommentActivity,
    isCliUnavailable: (r) => r.kind === 'cli_unavailable',
    isRateLimited: (r) =>
      r.kind === 'failed' && isGitHubRateLimitMessage(r.message),
    isTimedOut: (r) => r.kind === 'failed' && /\btimed out\b/i.test(r.message),
  };

function buildPrCommentActivityBatchQuery(
  items: readonly ParsedBatchPrItem[],
): string {
  const aliases = items
    .map(
      (item, index) =>
        `    pr${index}: pullRequest(number: ${item.number}) { ...PrCommentActivityFields }`,
    )
    .join('\n');
  return `query($owner: String!, $repo: String!) {\n  repository(owner: $owner, name: $repo) {\n${aliases}\n  }\n}\n${GH_PR_COMMENT_ACTIVITY_BATCH_FRAGMENT}`;
}

async function fetchPrCommentActivityBatchChunk(
  group: BatchPrRepoGroup,
  chunk: readonly ParsedBatchPrItem[],
  results: Map<string, FetchGitHubPullRequestCommentActivityResult>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options: { signal?: AbortSignal } | undefined,
  state: BatchRunState<FetchGitHubPullRequestCommentActivityResult>,
): Promise<void> {
  const call = await executeGraphqlBatchCall(
    group,
    buildPrCommentActivityBatchQuery(chunk),
    [],
    cwd,
    env,
    options,
    state,
    PR_COMMENT_BATCH_ADAPTER,
  );
  if (call.outcome === 'aborted') return;
  if (call.outcome === 'terminal_all') {
    for (const item of chunk) setBatchItemResult(results, item, call.result);
    return;
  }
  if (call.outcome === 'fallback_all') {
    await runSingleItemFallback(
      chunk,
      results,
      cwd,
      env,
      options,
      call.batchTimedOut,
      state,
      PR_COMMENT_BATCH_ADAPTER,
    );
    return;
  }

  const fallbackItems: ParsedBatchPrItem[] = [];
  for (let index = 0; index < chunk.length; index += 1) {
    const item = chunk[index]!;
    const classified = classifyAliasEntry(
      `pr${index}`,
      call.repository,
      call.errors,
      group.endpointHost,
      call.rateLimitedResult,
      call.binaryField,
      state,
      PR_COMMENT_BATCH_ADAPTER,
    );
    if (classified.kind === 'resolved') {
      setBatchItemResult(results, item, classified.result);
    } else if (classified.kind === 'fallback') {
      fallbackItems.push(item);
    } else {
      setBatchItemResult(results, item, {
        kind: 'ok',
        ...parseGhPrCommentActivityRecord(classified.record),
      });
    }
  }

  if (fallbackItems.length > 0 && !options?.signal?.aborted) {
    await runSingleItemFallback(
      fallbackItems,
      results,
      cwd,
      env,
      options,
      false,
      state,
      PR_COMMENT_BATCH_ADAPTER,
    );
  }
}

/**
 * Batch-reads latest visible comment, unresolved review thread count, and
 * active approver logins for multiple open PRs via aliased `gh api graphql`
 * queries grouped by `(host, owner, repo)` and chunked to
 * {@link GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE}.
 */
export function fetchGitHubPullRequestCommentActivitiesBatch(
  urls: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { signal?: AbortSignal },
): Promise<Map<string, FetchGitHubPullRequestCommentActivityResult>> {
  return runGroupedBatch(
    urls,
    cwd,
    env,
    options,
    PR_COMMENT_BATCH_ADAPTER,
    (group, chunk, results, state) =>
      fetchPrCommentActivityBatchChunk(
        group,
        chunk,
        results,
        cwd,
        env,
        options,
        state,
      ),
  );
}

// ── Create PR ──────────────────────────────────────────────

export interface CreateGitHubPullRequestOptions {
  title: string;
  body?: string;
  base?: string;
  head?: string;
}

export type CreateGitHubPullRequestResult =
  | { kind: 'ok'; url: string; number: number | null }
  | { kind: 'not_a_repo' }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      message: string;
      gitRoot: string;
      /** See {@link FetchGitHubPullRequestsResult} — the fallback gh binary. */
      binary?: string;
    };

const GH_CREATE_TIMEOUT_MS = 30_000;

function runGhPrCreate(
  gitRoot: string,
  opts: CreateGitHubPullRequestOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const args = ['pr', 'create', '--title', opts.title];
  // Always pass --body so gh never prompts interactively for one.
  args.push('--body', opts.body ?? '');
  if (opts.base) args.push('--base', opts.base);
  if (opts.head) args.push('--head', opts.head);
  return runGh(args, gitRoot, env, GH_CREATE_TIMEOUT_MS);
}

/**
 * Create a pull request via `gh pr create`. Returns the PR URL on success.
 */
export async function createGitHubPullRequest(
  cwd: string,
  opts: CreateGitHubPullRequestOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<CreateGitHubPullRequestResult> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return { kind: 'not_a_repo' };

  let stdout: string;
  try {
    stdout = await runGhPrCreate(gitRoot, opts, env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh pr create', GH_CREATE_TIMEOUT_MS),
      gitRoot,
      ...fallbackBinaryField(ghEnv(env), gitRoot),
    };
  }

  // `gh pr create` outputs the PR URL on stdout.
  const url = stdout.trim();
  const numberMatch = /\/pull\/(\d+)/.exec(url);
  const number = numberMatch ? parseInt(numberMatch[1], 10) : null;
  return { kind: 'ok', url, number };
}

/**
 * Get the default branch as a fully-qualified remote ref (e.g.
 * "origin/main").
 */
export async function getDefaultBranch(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;
  const { error, stdout } = await execTrackedGhSubprocess(
    'git',
    ['symbolic-ref', 'refs/remotes/origin/HEAD', '--short'],
    {
      cwd: gitRoot,
      timeout: 5_000,
      env: gitEnv(env),
    },
  );
  if (error) return null;
  const raw = stdout.trim();
  if (!raw) return null;
  // Keep the fully-qualified remote ref (e.g. "origin/main"). Callers that
  // build a log range (`<base>..HEAD`) need the remote-tracking ref so a
  // stale local default branch doesn't pull other people's commits into the
  // range; the PR-create path strips the prefix itself for `gh --base`.
  return raw;
}

// ── Git remote → repository identity ─────────────────────────────

const GIT_REMOTE_TIMEOUT_MS = 5_000;

/**
 * Converts a git remote URL (https / ssh:// / scp-style `[user@]host:path`)
 * to the repository's web URL without any port — used to build
 * `<repo>/pull/<N>` links and to compare a binding's URL against the
 * workspace repository.
 */
export function normalizeRemoteToWebUrl(remote: string): string | undefined {
  const trimmed = remote.trim();
  if (!trimmed) return undefined;
  let input = trimmed;
  // An ssh:// remote's explicit port is the SSH port, almost never the web
  // port — ssh-derived URLs drop it (scp-style remotes cannot carry one).
  // An http(s) remote's port IS the web port and must survive: a
  // self-hosted `https://ghe.corp:8443/team/repo.git` links on 8443.
  let sshDerived = false;
  if (input.startsWith('ssh://')) {
    input = `https://${input.slice('ssh://'.length)}`;
    sshDerived = true;
  } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input)) {
    // scp-style [user@]host:path — any user, not only `git`.
    const scp = /^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/.exec(input);
    if (!scp) return undefined;
    // A Windows drive-letter local path (`C:\\src\\origin.git`) matches
    // the scp shape with the drive as "host"; real hostnames are never a
    // single character, drive letters always are.
    if (/^[A-Za-z]$/.test(scp[1])) return undefined;
    input = `https://${scp[1]}/${scp[2]}`;
    sshDerived = true;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const pathname = url.pathname.replace(/\.git\/?$/, '');
  if (!pathname || pathname === '/') return undefined;
  const host = sshDerived ? url.hostname : url.host;
  return `${url.protocol}//${host}${pathname}`.replace(/\/$/, '');
}

/**
 * Repository identity key (`host/owner/repo`, lowercased) for a GitHub web
 * or PR URL. Used to verify a bound PR URL belongs to the workspace's own
 * repository before persisting or refreshing it.
 */
export function repoKeyFromWebUrl(webUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(webUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return undefined;
  // Enterprise remotes can carry a `www.` prefix while gh's own URLs never
  // do; the key must canonicalize it or the two never match.
  const hostname = url.hostname.replace(/^www\./, '');
  return `${hostname}/${segments[0]}/${segments[1]}`.toLowerCase();
}

/**
 * Resolves the web URL of the `origin` remote of the repo containing `cwd`
 * (best-effort: undefined when not a repo, no origin, or git stalls past
 * the timeout). Async on purpose — callers run inside daemon request
 * handlers/timers that must not block the event loop.
 */
export async function fetchRemoteWebUrl(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return undefined;
  const { error, stdout } = await execTrackedGhSubprocess(
    'git',
    ['remote', 'get-url', 'origin'],
    {
      cwd: gitRoot,
      timeout: GIT_REMOTE_TIMEOUT_MS,
      env: gitEnv(env),
    },
  );
  return error ? undefined : normalizeRemoteToWebUrl(stdout);
}

/**
 * The branch's current PR as seen by gh, for `gh pr create` attribution.
 * `none` is a PROVED absence (gh answered for this branch); `error` means
 * gh could not answer (timeout, rate limit, unavailable, unparseable). A
 * caller gating on the pre-run state must decline attribution on `error`
 * rather than read it as "no prior PR", or a branch whose fetch flaked
 * would bind its existing PR as this session's creation.
 */
export type BranchPullRequestSnapshot =
  | { status: 'none' }
  | { status: 'error' }
  | {
      status: 'pr';
      number: number;
      url: string;
      state: SessionPrState;
      /** The PR's head branch; lets the caller pin branch identity. */
      headRefName?: string;
    };

/**
 * Resolves the PR gh associates with the current branch of the repo
 * containing `cwd` (`gh pr view` with no argument names one). Used to
 * attribute a `gh pr create` run to the PR it created — command/output
 * text alone cannot prove which printed URL gh itself produced. The state
 * lets the caller decline an already-merged/closed PR a retry merely
 * resolved.
 */
export async function fetchCurrentBranchPullRequest(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<BranchPullRequestSnapshot> {
  const gitRoot = findGitRoot(cwd);
  // No repo proves nothing about a branch's PR — the command may CREATE
  // the repo (clone into the working dir) — so this is an unproven
  // pre-state, not a proved absence; callers decline on `error`.
  if (!gitRoot) return { status: 'error' };
  const childEnv = ghEnv(env);
  const { error, stdout, stderr } = await execTrackedGhSubprocess(
    resolveGhBinary(childEnv, gitRoot),
    ['pr', 'view', '--json', 'number,url,state,headRefName'],
    {
      cwd: gitRoot,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      env: childEnv,
    },
  );
  if (error) {
    // gh exits non-zero both when the branch has no PR and on real
    // failures (timeout, rate limit, auth); only the no-PR message
    // is a proved absence — anything else fails closed as `error`.
    return /no pull requests found/i.test(stderr)
      ? { status: 'none' }
      : { status: 'error' };
  }
  try {
    const parsed = JSON.parse(stdout) as {
      number?: number;
      url?: string;
      state?: string;
      headRefName?: string;
    };
    // gh reports OPEN/MERGED/CLOSED; anything else fails closed.
    const state = parsed.state?.toLowerCase();
    return typeof parsed.number === 'number' &&
      typeof parsed.url === 'string' &&
      (state === 'open' || state === 'merged' || state === 'closed')
      ? {
          status: 'pr',
          number: parsed.number,
          url: parsed.url,
          state,
          ...(typeof parsed.headRefName === 'string'
            ? { headRefName: parsed.headRefName }
            : {}),
        }
      : { status: 'error' };
  } catch {
    return { status: 'error' };
  }
}

/**
 * The outcome of resolving an explicitly named PR for manual binding:
 * either the gh-resolved snapshot, or a failure with a coarse reason.
 * `unavailable` (gh binary missing) and `timeout` are environmental — the
 * caller should name the cause instead of advising a PR-specific remedy;
 * `failed` covers every other gh failure (auth, rate limit, unknown PR,
 * unparseable output, a missing session working directory), which gh's
 * stderr does not reliably distinguish.
 */
export type PullRequestReferenceResolution =
  | { status: 'pr'; number: number; url: string; state: SessionPrState }
  | { status: 'error'; reason: 'unavailable' | 'timeout' | 'failed' };

/**
 * Resolves an explicitly named PR (a number or a full PR URL) through gh,
 * for manual session binding. Unlike {@link fetchCurrentBranchPullRequest}
 * this is not an attribution gate: the caller already holds user intent
 * naming the PR, and gh only supplies the canonical url/state. On failure
 * a caller holding a full URL may still bind that URL without a state and
 * let the refresh sweep resolve it later.
 */
export async function fetchPullRequestByReference(
  cwd: string,
  reference: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<PullRequestReferenceResolution> {
  const childEnv = ghEnv(env);
  // A missing cwd spawns the same ENOENT as a missing gh binary; classify
  // it as 'failed' so 'unavailable' keeps meaning "gh is not installed".
  // Check the caller-named cwd BEFORE resolving the git root: findGitRoot
  // only inspects ancestors' .git, so a deleted cwd under a surviving repo
  // would resolve up to that repo and run gh in a checkout the session never
  // referenced (a bare number then binds the ancestor repo's PR).
  if (viewWorkingDirectoryProblem(cwd)) {
    return { status: 'error', reason: 'failed' };
  }
  // A URL names its own repo, but a bare number needs the checkout's repo
  // context; outside a repo gh still runs (and fails) in the given cwd.
  const runDir = findGitRoot(cwd) ?? cwd;
  const { error, stdout } = await execTrackedGhSubprocess(
    resolveGhBinary(childEnv, runDir),
    ['pr', 'view', reference, '--json', 'number,url,state'],
    {
      cwd: runDir,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      env: childEnv,
    },
  );
  if (error) {
    const reason =
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'unavailable'
        : (error as { killed?: unknown }).killed === true
          ? 'timeout'
          : 'failed';
    return { status: 'error', reason };
  }
  try {
    const parsed = JSON.parse(stdout) as {
      number?: number;
      url?: string;
      state?: string;
    };
    // gh reports OPEN/MERGED/CLOSED; anything else fails closed.
    const state = parsed.state?.toLowerCase();
    return typeof parsed.number === 'number' &&
      typeof parsed.url === 'string' &&
      (state === 'open' || state === 'merged' || state === 'closed')
      ? { status: 'pr', number: parsed.number, url: parsed.url, state }
      : { status: 'error', reason: 'failed' };
  } catch {
    return { status: 'error', reason: 'failed' };
  }
}

/**
 * The checked-out branch name of the repo containing `cwd` (undefined
 * outside a repo, on a detached HEAD, or when git fails). Pins branch
 * identity across the `gh pr create` attribution window: the post-run gh
 * resolution must name this same branch, or a command that switched
 * branches mid-run would bind the new branch's existing PR as this run's
 * creation.
 */
export async function fetchCurrentBranchName(
  cwd: string,
): Promise<string | undefined> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return undefined;
  const { error, stdout } = await execTrackedGhSubprocess(
    'git',
    ['branch', '--show-current'],
    {
      cwd: gitRoot,
      timeout: GIT_REMOTE_TIMEOUT_MS,
      env: gitEnv(),
    },
  );
  const name = stdout.trim();
  return error || name === '' ? undefined : name;
}

export interface AttributionRepoKeys {
  /** Repo key gh resolves for this checkout; undefined when unresolvable. */
  resolved?: string;
  /** The resolved repo's fork-parent key, when it is a fork. */
  parent?: string;
}

/**
 * The repo identities gh attributes PR operations to from `cwd`: the repo
 * gh resolves for this checkout plus, when it is a fork, its parent — from
 * a fork checkout `gh pr view`/`gh pr create` resolve the PARENT repo
 * (forks host no PRs), so a create legitimately made in that layout carries
 * the parent's key. Both keys are empty when gh cannot answer (no repo, gh
 * unavailable, unparseable); callers pinning repo identity across the
 * attribution window must decline on that state, or an origin retarget
 * inside the window (`git remote set-url`, `gh repo set-default`) would
 * bind a stranger's pre-existing PR.
 */
export async function fetchAttributionRepoKeys(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { signal?: AbortSignal },
): Promise<AttributionRepoKeys> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return {};
  const childEnv = ghEnv(env);
  const { error, stdout } = await execTrackedGhSubprocess(
    resolveGhBinary(childEnv, gitRoot),
    ['repo', 'view', '--json', 'url,parent'],
    {
      cwd: gitRoot,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      env: childEnv,
      signal: options?.signal,
    },
  );
  if (error) return {};
  try {
    const parsed = JSON.parse(stdout) as {
      url?: unknown;
      parent?: { url?: unknown } | null;
    };
    const resolved =
      typeof parsed.url === 'string'
        ? repoKeyFromWebUrl(parsed.url)
        : undefined;
    const parentUrl = parsed.parent?.url;
    const parent =
      typeof parentUrl === 'string' ? repoKeyFromWebUrl(parentUrl) : undefined;
    return {
      ...(resolved ? { resolved } : {}),
      ...(parent ? { parent } : {}),
    };
  } catch {
    return {};
  }
}
