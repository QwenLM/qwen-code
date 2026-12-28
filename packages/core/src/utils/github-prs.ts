/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import {
  extractCommentExcerpt,
  parseSandboxedVerificationFromComments,
  sanitizeBoundedText,
  type PrCommentInsightInput,
} from './pr-comment-insights.js';
import type {
  SessionPrCommentActivity,
  SessionPrMergeStateStatus,
  SessionPrState,
  SessionPrUnresolvedReviewThreadAuthor,
  SessionPrVerification,
} from '../services/session-pr-service.js';
import {
  buildHeadPrListArgs,
  headBranchName,
  matchesPrHeadSpec,
  parseHeadPullRequests,
  parsePrHeadSpec,
  pickBranchPullRequestMatch,
  type HeadPullRequestsSnapshot,
  type PullRequestHeadMatch,
} from './github-prs-head.js';
import {
  extractOpinionatedReviewLogins,
  summarizeUnresolvedReviewThreads,
} from './github-prs-review-attribution.js';

export {
  matchesPrHeadSpec,
  parsePrHeadSpec,
  type HeadPullRequestsSnapshot,
  type PullRequestHeadMatch,
};

export { sanitizeBoundedText };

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
export function fallbackBinaryField(
  env: Readonly<Record<string, string | undefined>>,
  gitRoot: string,
): { binary?: string } {
  const binary = resolveGhBinary(env, gitRoot);
  return binary === 'gh' ? {} : { binary };
}

/** Display cap applied by the route after path sanitization. */
export const GITHUB_PR_ERROR_MESSAGE_MAX = 512;

export const GITHUB_PR_LIST_LIMIT = 30;
export const MAX_PR_LIST_LIMIT = 100;
export const MAX_PR_LIST_SEARCH_LENGTH = 256;

export type GitHubPullRequestListState = 'open' | 'closed' | 'merged' | 'all';

const GH_PR_LIST_FIELDS =
  'number,title,url,author,headRefName,baseRefName,headRefOid,mergeable,isDraft,reviewDecision,statusCheckRollup,updatedAt,state';

const GH_PR_LIST_FIELDS_SLIM = 'number,url,headRefName,baseRefName,state';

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
  /**
   * The branch the PR targets — the upstream a stacked PR builds on. Absent
   * when gh reports none (a deleted base, or a field set that predates it).
   */
  baseRefName?: string;
  headSha?: string;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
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
      reason?: 'invalid_query';
      /**
       * The gh binary this failure ran. Present only when resolution fell back
       * to an absolute install: that exact value is the one a client body must
       * never carry (it names the host's HOME), so route layers redact it
       * before display while the raw message stays available for the log.
       */
      binary?: string;
    };

// Timed-out and startup-failed runs count as failing.
// Action-required runs wait on maintainer approval rather than failing code;
// cancelled and stale runs are non-decisive: concurrency-group cancellations
// and superseded attempts are not CI failures of the head (`gh pr checks`
// reports cancelled runs outside the failing bucket).
const FAILING_CHECK_RUN_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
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
  isRequired?: boolean | null;
}

interface GhStatusContext {
  __typename?: string;
  context?: string;
  state?: string;
  startedAt?: string | null;
  createdAt?: string | null;
  targetUrl?: string | null;
  isRequired?: boolean | null;
}

/** One `statusCheckRollup` entry as `gh … --json` prints it. */
export type GitHubCheckRollupEntry = GhCheckRun | GhStatusContext;

export type GitHubPullRequestCheckStatus =
  | 'success'
  | 'failure'
  | 'pending'
  | 'action-required'
  | 'cancelled'
  | 'skipped'
  | 'neutral';

export interface GitHubPullRequestCheckEntry {
  name: string;
  status: GitHubPullRequestCheckStatus;
  required?: boolean;
  url?: string;
  placeholder?: boolean;
}

export interface GitHubPullRequestMergeQueueRemoval {
  id: string;
  removedAt: string;
  reason?: string | null;
}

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

function isApprovalRequiredRollupEntry(entry: GitHubCheckRollupEntry): boolean {
  if (entry.__typename === 'StatusContext') return false;
  return checkRunConclusion(entry) === 'ACTION_REQUIRED';
}

function rollupEntryCheckStatus(
  entry: GitHubCheckRollupEntry,
): GitHubPullRequestCheckStatus {
  if (entry.__typename === 'StatusContext') {
    switch (statusContextState(entry)) {
      case 'SUCCESS':
        return 'success';
      case 'FAILURE':
      case 'ERROR':
        return 'failure';
      default:
        return 'pending';
    }
  }
  const status = (entry as GhCheckRun).status?.trim().toUpperCase();
  if (status !== undefined && status !== 'COMPLETED' && status !== '') {
    return 'pending';
  }
  switch (checkRunConclusion(entry)) {
    case 'SUCCESS':
      return 'success';
    case 'ACTION_REQUIRED':
      return 'action-required';
    case 'FAILURE':
    case 'TIMED_OUT':
    case 'STARTUP_FAILURE':
      return 'failure';
    case 'CANCELLED':
    case 'STALE':
      return 'cancelled';
    case 'SKIPPED':
      return 'skipped';
    case 'NEUTRAL':
      return 'neutral';
    default:
      return 'pending';
  }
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
    if (isApprovalRequiredRollupEntry(entry)) {
      sawPending = true;
      continue;
    }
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
 * `TIMED_OUT`, or `STARTUP_FAILURE`; a status context in `ERROR` or `FAILURE`)
 * → `failing`; else any entry still pending or awaiting maintainer approval
 * (`ACTION_REQUIRED`) → `pending`; else `passing`, or `none` when no decisive
 * or passing check exists. One definition for the PR panel and the daemon's
 * PR-state watch.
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
  baseRefName?: string;
  headRefOid?: string;
  mergeable?: unknown;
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
  const headSha =
    typeof entry.headRefOid === 'string' && entry.headRefOid.trim() !== ''
      ? entry.headRefOid.trim()
      : undefined;
  const rawMergeable =
    typeof entry.mergeable === 'string' ? entry.mergeable.toUpperCase() : '';
  const mergeable: GitHubPullRequest['mergeable'] =
    rawMergeable === 'MERGEABLE'
      ? 'mergeable'
      : rawMergeable === 'CONFLICTING'
        ? 'conflicting'
        : rawMergeable === 'UNKNOWN'
          ? 'unknown'
          : undefined;
  return {
    number: entry.number,
    title: entry.title ?? '',
    url: entry.url ?? '',
    author: entry.author?.login ?? '',
    headRefName: entry.headRefName ?? '',
    ...(entry.baseRefName ? { baseRefName: entry.baseRefName } : {}),
    ...(headSha ? { headSha } : {}),
    ...(mergeable ? { mergeable } : {}),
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
  /** `open` (default, glanceable panel), `closed`, `merged`, or `all`. */
  state?: GitHubPullRequestListState;
  /** Author filter: `@me` or a valid GitHub login. */
  author?: string;
  /** GitHub PR search query passed via `--search=<value>`. */
  search?: string;
  /**
   * Request only number/url/headRefName/baseRefName/state. The panel's CI
   * rollup field makes large `--state all` queries hit GitHub GraphQL server
   * timeouts (504); branch-mapping consumers like PR backfill don't need it.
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

const GITHUB_PR_LIST_STATES = new Set(['open', 'closed', 'merged', 'all']);
const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function isValidGitHubPrListState(
  value: string,
): value is GitHubPullRequestListState {
  return GITHUB_PR_LIST_STATES.has(value);
}

export function isValidGitHubPrAuthor(value: string): boolean {
  return value === '@me' || GITHUB_LOGIN_PATTERN.test(value);
}

export function isValidGitHubPrSearch(value: string): boolean {
  if (value.length > MAX_PR_LIST_SEARCH_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.startsWith('-');
}

export function validateGitHubPrListOptions(
  options?: FetchGitHubPullRequestsOptions,
): string | null {
  if (!options) return null;
  if (options.state !== undefined && !isValidGitHubPrListState(options.state)) {
    return 'invalid pull request state filter';
  }
  if (options.author !== undefined && !isValidGitHubPrAuthor(options.author)) {
    return 'invalid pull request author filter';
  }
  if (options.search !== undefined && !isValidGitHubPrSearch(options.search)) {
    return 'invalid pull request search filter';
  }
  if (options.limit !== undefined) {
    const maxLimit = options.slim ? 1000 : MAX_PR_LIST_LIMIT;
    if (
      !Number.isInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > maxLimit
    ) {
      return `invalid pull request limit (expected integer 1..${maxLimit})`;
    }
  }
  return null;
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
export async function runGhRaw(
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
export async function runGh(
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
  const maxLimit = options.slim ? 1000 : MAX_PR_LIST_LIMIT;
  const limit = Math.min(
    Math.max(options.limit ?? GITHUB_PR_LIST_LIMIT, 1),
    maxLimit,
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
  if (options.author !== undefined) args.push('--author', options.author);
  if (options.search !== undefined) {
    args.push(`--search=${options.search.trim()}`);
  }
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
  const invalidQuery = validateGitHubPrListOptions(options);
  if (invalidQuery !== null) {
    return {
      kind: 'failed',
      reason: 'invalid_query',
      message: invalidQuery,
      gitRoot: findGitRoot(cwd) ?? cwd,
    };
  }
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
  'url,title,headRefOid,headRefName,baseRefName,mergeable,mergeStateStatus,isDraft,reviewDecision,state,statusCheckRollup';

/** Upper bound on the failing check names a view reports. */
export const GITHUB_PR_VIEW_FAILING_CHECKS_MAX = 20;
/** Upper bound on the pending check names a view reports. */
export const GITHUB_PR_VIEW_PENDING_CHECKS_MAX = 20;

export type GitHubPullRequestMergeable = 'mergeable' | 'conflicting';
export type GitHubPullRequestMergeStateStatus = SessionPrMergeStateStatus;

/**
 * Unambiguous, same-repo GitHub Actions check-run failure extracted from
 * `gh pr view --json statusCheckRollup`. `runAttempt` is intentionally absent
 * here because the rollup does not carry it; callers resolve and verify it via
 * {@link fetchGitHubActionsJobFailure}.
 */
export interface GitHubPullRequestActionsFailure {
  headSha: string;
  /** Canonical endpoint `host[:port]` shared by the PR URL and `detailsUrl`. */
  host: string;
  /** `owner/repo` shared by the PR URL and `detailsUrl`. */
  repo: string;
  runId: number;
  jobId: number;
  workflowName: string;
  checkName: string;
  /** Uppercase failing conclusion from the rollup (e.g. `FAILURE`, `TIMED_OUT`). */
  conclusion: string;
}

/**
 * Verified single GitHub Actions failure identity after checking the Actions
 * job REST payload for repo/host/head/run/job/workflow/check and real
 * `runAttempt`. Matches `PrCiFailure`.
 */
export interface VerifiedGitHubActionsFailure {
  headSha: string;
  runId: number;
  runAttempt: number;
  workflowName: string;
  checkName: string;
}

export type FetchGitHubActionsJobFailureResult =
  | { kind: 'ok'; failure: VerifiedGitHubActionsFailure }
  | { kind: 'ambiguous'; reason: string }
  | { kind: 'cli_unavailable'; binary?: string }
  | { kind: 'failed'; message: string; binary?: string };

/** One PR as `gh pr view <url>` reports it, for the daemon's PR-state watch. */
export interface GitHubPullRequestView {
  /** The canonical URL `gh` returned (it follows renames and transfers). */
  url: string;
  /** Untrusted: the PR author controls it. */
  title: string;
  /** `headRefOid`: the PR head commit. */
  headSha: string;
  /**
   * The PR's head and base branches. Absent when gh reports none, or on a
   * payload that predates the fields. The base is the upstream a stacked PR
   * builds on.
   */
  headRefName?: string;
  baseRefName?: string;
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
  /** Rollup names concluded as `ACTION_REQUIRED` (waiting on maintainer approval, not failing). */
  awaitingApprovalChecks?: string[];
  /** Total distinct `ACTION_REQUIRED` rollup entries when greater than `awaitingApprovalChecks.length`. */
  awaitingApprovalChecksTotal?: number;
  /** Normalized per-check entries (populated by GraphQL batch reads and rich parsers). */
  checkEntries?: GitHubPullRequestCheckEntry[];
  /** True when the PR head branch comes from a fork repository. */
  isCrossRepository?: boolean;
  /** Login of the head repository owner when reported by GitHub. */
  headRepositoryOwner?: string;
  /** Latest merge-queue removal event (`null` when queried and none exists). */
  mergeQueueRemoval?: GitHubPullRequestMergeQueueRemoval | null;
  /**
   * Present only when `statusCheckRollup` has exactly one failing latest entry,
   * no malformed entries were dropped, and that entry is a completed same-repo
   * GitHub Actions check run with safe positive run and job IDs.
   */
  singleActionsFailure?: GitHubPullRequestActionsFailure;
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
  headRefName?: unknown;
  baseRefName?: unknown;
  isDraft?: unknown;
  isCrossRepository?: unknown;
  headRepositoryOwner?: { login?: unknown } | null;
  mergeQueueRemoval?: GitHubPullRequestMergeQueueRemoval | null;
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

const HEAD_SHA_PATTERN = /^[a-f0-9]{40}$/i;
const SAFE_OWNER_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ACTIONS_JOB_PATH_PATTERN =
  /^\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/;
const ACTIONS_API_RESOURCE_PATH_PATTERN =
  /^(?:\/api\/v3)?\/repos\/([\w.-]+)\/([\w.-]+)\/actions\/(jobs|runs)\/([1-9]\d*)$/;
const MAX_ACTIONS_IDENTITY_TEXT_LENGTH = 1024;

function isSafeOwnerRepo(repo: string): boolean {
  if (!SAFE_OWNER_REPO_PATTERN.test(repo) || repo.startsWith('-')) return false;
  const [owner, name] = repo.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

function parsePositiveSafeId(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && String(value) === raw
    ? value
    : undefined;
}

function parseActionsJobWebUrl(raw: unknown):
  | {
      protocol: 'http:' | 'https:';
      host: string;
      repo: string;
      runId: number;
      jobId: number;
    }
  | undefined {
  if (typeof raw !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    return undefined;
  }
  const match = ACTIONS_JOB_PATH_PATTERN.exec(parsed.pathname);
  if (!match) return undefined;
  const repo = `${match[1]}/${match[2]}`;
  if (!isSafeOwnerRepo(repo)) return undefined;
  const runId = parsePositiveSafeId(match[3]!);
  const jobId = parsePositiveSafeId(match[4]!);
  if (runId === undefined || jobId === undefined) return undefined;
  return {
    protocol: parsed.protocol,
    host: canonicalGhRepoHost(parsed.host),
    repo,
    runId,
    jobId,
  };
}

function extractSingleActionsFailure(
  viewUrl: string,
  headSha: string,
  latestRollup: readonly GitHubCheckRollupEntry[],
  droppedAny: boolean,
): GitHubPullRequestActionsFailure | undefined {
  if (droppedAny || !HEAD_SHA_PATTERN.test(headSha)) return undefined;
  const failing = latestRollup.filter(isFailingRollupEntry);
  if (failing.length !== 1) return undefined;
  const item = failing[0]!;
  if (item.__typename !== 'CheckRun') return undefined;
  const check = item as GhCheckRun;
  const status =
    typeof check.status === 'string' ? check.status.toUpperCase() : '';
  const conclusion = checkRunConclusion(check);
  if (
    status !== 'COMPLETED' ||
    conclusion === undefined ||
    !FAILING_CHECK_RUN_CONCLUSIONS.has(conclusion)
  ) {
    return undefined;
  }
  if (
    typeof check.workflowName !== 'string' ||
    check.workflowName.trim().length === 0 ||
    check.workflowName.length > MAX_ACTIONS_IDENTITY_TEXT_LENGTH ||
    typeof check.name !== 'string' ||
    check.name.trim().length === 0 ||
    check.name.length > MAX_ACTIONS_IDENTITY_TEXT_LENGTH
  ) {
    return undefined;
  }
  const canonicalPrUrl = pullRequestViewUrl(viewUrl);
  if (!canonicalPrUrl) return undefined;
  const prParsed = new URL(canonicalPrUrl);
  const prMatch = PULL_REQUEST_URL_PATH.exec(prParsed.pathname);
  if (!prMatch) return undefined;
  const prHost = canonicalGhRepoHost(prParsed.host);
  const prRepo = `${prMatch[1]}/${prMatch[2]}`;
  if (!isSafeOwnerRepo(prRepo)) return undefined;
  const details = parseActionsJobWebUrl(check.detailsUrl);
  if (
    !details ||
    details.protocol !== prParsed.protocol ||
    details.host !== prHost ||
    details.repo.toLowerCase() !== prRepo.toLowerCase()
  ) {
    return undefined;
  }
  return {
    headSha,
    host: prHost,
    repo: prRepo,
    runId: details.runId,
    jobId: details.jobId,
    workflowName: check.workflowName,
    checkName: check.name,
    conclusion,
  };
}

/**
 * A branch ref as gh reports it. An empty or non-string value is not a ref:
 * GitHub reports one for a deleted branch, and treating it as a name would
 * make every such PR match every other one. The persisted bound and
 * control-character gate live in the sidecar validator, which declines the
 * write instead of storing a hostile name.
 */
function ghRefName(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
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
  const rawRollup = Array.isArray(entry.statusCheckRollup)
    ? entry.statusCheckRollup
    : undefined;
  const rollup = rawRollup
    ? (rawRollup as Array<GhCheckRun | GhStatusContext>).filter(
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
  const droppedAny =
    rawRollup !== undefined &&
    rollup !== undefined &&
    rollup.length !== rawRollup.length;
  const latestRollup = rollup ? latestRollupEntries(rollup) : [];
  const failingChecks: string[] = [];
  const seenFailing = new Set<string>();
  let failingChecksTotal = 0;
  const pendingChecks: string[] = [];
  const seenPending = new Set<string>();
  let pendingChecksTotal = 0;
  const awaitingApprovalChecks: string[] = [];
  const seenAwaitingApproval = new Set<string>();
  let awaitingApprovalChecksTotal = 0;
  const checkEntries: GitHubPullRequestCheckEntry[] = [];
  for (const item of latestRollup) {
    const name = rollupEntryLabel(item);
    const status = rollupEntryCheckStatus(item);
    if (name !== undefined) {
      const urlRaw =
        item.__typename === 'StatusContext'
          ? (item as GhStatusContext).targetUrl
          : (item as GhCheckRun).detailsUrl;
      const requiredRaw =
        item.__typename === 'StatusContext'
          ? (item as GhStatusContext).isRequired
          : (item as GhCheckRun).isRequired;
      checkEntries.push({
        name,
        status,
        ...(typeof requiredRaw === 'boolean' ? { required: requiredRaw } : {}),
        ...(typeof urlRaw === 'string' && urlRaw.length > 0
          ? { url: urlRaw }
          : {}),
      });
    }
    if (isApprovalRequiredRollupEntry(item)) {
      if (name !== undefined) {
        if (!seenAwaitingApproval.has(name)) {
          seenAwaitingApproval.add(name);
          awaitingApprovalChecksTotal += 1;
          if (
            awaitingApprovalChecks.length < GITHUB_PR_VIEW_PENDING_CHECKS_MAX
          ) {
            awaitingApprovalChecks.push(name);
          }
        }
      } else {
        awaitingApprovalChecksTotal += 1;
      }
      continue;
    }
    const pending = isPendingRollupEntry(item);
    if (!isFailingRollupEntry(item) && !pending) continue;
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
  const singleActionsFailure = extractSingleActionsFailure(
    entry.url,
    entry.headRefOid,
    latestRollup,
    droppedAny,
  );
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
    ...(awaitingApprovalChecks.length > 0 ? { awaitingApprovalChecks } : {}),
    ...(awaitingApprovalChecksTotal > awaitingApprovalChecks.length
      ? { awaitingApprovalChecksTotal }
      : {}),
    ...(checkEntries.length > 0 ? { checkEntries } : {}),
    ...(singleActionsFailure ? { singleActionsFailure } : {}),
  };
  // UNKNOWN (still computing) and anything unrecognised map to absent, so a
  // caller never overwrites a known value with a guess.
  const mergeable =
    typeof entry.mergeable === 'string' ? entry.mergeable.toUpperCase() : '';
  if (mergeable === 'MERGEABLE') view.mergeable = 'mergeable';
  else if (mergeable === 'CONFLICTING') view.mergeable = 'conflicting';
  if (typeof entry.isDraft === 'boolean') view.isDraft = entry.isDraft;
  if (typeof entry.isCrossRepository === 'boolean') {
    view.isCrossRepository = entry.isCrossRepository;
  }
  const headRepoOwner = ghRefName(entry.headRepositoryOwner?.login);
  if (headRepoOwner !== undefined) view.headRepositoryOwner = headRepoOwner;
  if (entry.mergeQueueRemoval !== undefined) {
    view.mergeQueueRemoval = entry.mergeQueueRemoval;
  }
  const headRefName = ghRefName(entry.headRefName);
  if (headRefName !== undefined) view.headRefName = headRefName;
  const baseRefName = ghRefName(entry.baseRefName);
  if (baseRefName !== undefined) view.baseRefName = baseRefName;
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

export interface ParsedPullRequestViewUrl {
  host: string;
  hostname: string;
  hasPort: boolean;
  owner: string;
  repo: string;
  number: number;
  canonicalUrl: string;
}

/**
 * Parse an http(s) pull request URL into validated components and its rebuilt
 * `<scheme>//<host>/<owner>/<repo>/pull/<n>` form, or undefined when the input
 * is not a valid pull request URL.
 */
export function parsePullRequestViewUrlParts(
  url: string,
): ParsedPullRequestViewUrl | undefined {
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
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return undefined;
  }
  return {
    host: parsed.host,
    hostname: parsed.hostname,
    hasPort: parsed.port.length > 0,
    owner: owner!,
    repo: repo!,
    number,
    canonicalUrl: `${parsed.protocol}//${parsed.host}/${owner}/${repo}/pull/${number}`,
  };
}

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
  return parsePullRequestViewUrlParts(url)?.canonicalUrl;
}

/** Why `cwd` cannot host a `gh pr view`, or undefined when it can. */
export function viewWorkingDirectoryProblem(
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

function prViewUrlArgs(pr: ParsedPullRequestViewUrl): string[] | undefined {
  if (!pr.hasPort) return [pr.canonicalUrl];
  // gh pr view drops the port from URL arguments. Its --repo form preserves it.
  const repo = `${pr.host}/${pr.owner}/${pr.repo}`;
  // URL has already parsed and normalized bracketed IPv6 literals, which
  // the bare repository slug validator does not accept.
  if (!isSafeGhRepoArg(repo) && !pr.hostname.startsWith('[')) return undefined;
  return [String(pr.number), '--repo', repo];
}

/**
 * View one PR by its web URL with the `gh` CLI. The URL determines the
 * repository, so `cwd` only sets where the child runs. It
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
  const parsed = parsePullRequestViewUrlParts(url);
  const selector = parsed && prViewUrlArgs(parsed);
  if (!selector) {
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
    stdout = await runGh(
      ['pr', 'view', ...selector, '--json', GH_PR_VIEW_FIELDS],
      cwd,
      env,
      GH_TIMEOUT_MS,
      options?.signal,
    );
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

// ── Verify one GitHub Actions job failure ──────────────────

function parseBareEndpointHost(host: string): URL | undefined {
  if (!host || host.startsWith('-') || canonicalGhRepoHost(host) !== host) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    return undefined;
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  return parsed;
}

function isValidActionsJobCandidate(
  candidate: GitHubPullRequestActionsFailure,
): boolean {
  return (
    HEAD_SHA_PATTERN.test(candidate.headSha) &&
    parseBareEndpointHost(candidate.host) !== undefined &&
    isSafeOwnerRepo(candidate.repo) &&
    Number.isSafeInteger(candidate.runId) &&
    candidate.runId > 0 &&
    Number.isSafeInteger(candidate.jobId) &&
    candidate.jobId > 0 &&
    typeof candidate.workflowName === 'string' &&
    candidate.workflowName.trim().length > 0 &&
    candidate.workflowName.length <= MAX_ACTIONS_IDENTITY_TEXT_LENGTH &&
    typeof candidate.checkName === 'string' &&
    candidate.checkName.trim().length > 0 &&
    candidate.checkName.length <= MAX_ACTIONS_IDENTITY_TEXT_LENGTH &&
    FAILING_CHECK_RUN_CONCLUSIONS.has(candidate.conclusion)
  );
}

function matchesActionsApiRepoResource(
  raw: unknown,
  expectedHost: string,
  expectedRepo: string,
  kind: 'jobs' | 'runs',
  expectedId: number,
): boolean {
  if (typeof raw !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    return false;
  }
  const parsedHost = canonicalGhRepoHost(parsed.host);
  const hostOk =
    parsedHost === expectedHost ||
    (expectedHost === 'github.com' && parsedHost === 'api.github.com') ||
    (/^[^./:]+\.ghe\.com$/i.test(expectedHost) &&
      parsedHost === `api.${expectedHost}`);
  if (!hostOk) return false;
  const match = ACTIONS_API_RESOURCE_PATH_PATTERN.exec(parsed.pathname);
  if (!match) return false;
  const repo = `${match[1]}/${match[2]}`;
  const id = parsePositiveSafeId(match[4]!);
  return (
    repo.toLowerCase() === expectedRepo.toLowerCase() &&
    match[3] === kind &&
    id === expectedId
  );
}

/**
 * Parse and cross-verify a `GET repos/<owner>/<repo>/actions/jobs/<jobId>`
 * payload against the rollup candidate. Never guesses `runAttempt` or ignores
 * mismatches: any missing or conflicting field returns `ambiguous` so callers
 * omit `ciFailure` and preserve both deliveries.
 */
export function parseGhActionsJobFailure(
  stdout: string,
  candidate: GitHubPullRequestActionsFailure,
):
  | { kind: 'ok'; failure: VerifiedGitHubActionsFailure }
  | { kind: 'ambiguous'; reason: string } {
  if (!isValidActionsJobCandidate(candidate)) {
    return { kind: 'ambiguous', reason: 'invalid Actions failure candidate' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: 'ambiguous', reason: 'unparsable Actions job JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      kind: 'ambiguous',
      reason: 'Actions job payload is not an object',
    };
  }
  const job = parsed as Record<string, unknown>;
  if (typeof job['id'] !== 'number' || job['id'] !== candidate.jobId) {
    return { kind: 'ambiguous', reason: 'Actions job id mismatch' };
  }
  if (typeof job['run_id'] !== 'number' || job['run_id'] !== candidate.runId) {
    return { kind: 'ambiguous', reason: 'Actions job run_id mismatch' };
  }
  const runAttempt = job['run_attempt'];
  if (
    typeof runAttempt !== 'number' ||
    !Number.isSafeInteger(runAttempt) ||
    runAttempt <= 0
  ) {
    return {
      kind: 'ambiguous',
      reason: 'missing or invalid Actions run_attempt',
    };
  }
  const headSha = job['head_sha'];
  if (
    typeof headSha !== 'string' ||
    !HEAD_SHA_PATTERN.test(headSha) ||
    headSha.toLowerCase() !== candidate.headSha.toLowerCase()
  ) {
    return { kind: 'ambiguous', reason: 'Actions job head_sha mismatch' };
  }
  const status =
    typeof job['status'] === 'string' ? job['status'].toUpperCase() : '';
  const conclusion =
    typeof job['conclusion'] === 'string'
      ? job['conclusion'].toUpperCase()
      : '';
  if (
    status !== 'COMPLETED' ||
    !FAILING_CHECK_RUN_CONCLUSIONS.has(conclusion) ||
    conclusion !== candidate.conclusion
  ) {
    return {
      kind: 'ambiguous',
      reason: 'Actions job status or conclusion mismatch',
    };
  }
  if (typeof job['name'] !== 'string' || job['name'] !== candidate.checkName) {
    return { kind: 'ambiguous', reason: 'Actions job name mismatch' };
  }
  if (
    typeof job['workflow_name'] !== 'string' ||
    job['workflow_name'] !== candidate.workflowName
  ) {
    return { kind: 'ambiguous', reason: 'Actions job workflow_name mismatch' };
  }
  const htmlJob = parseActionsJobWebUrl(job['html_url']);
  if (
    !htmlJob ||
    htmlJob.host !== candidate.host ||
    htmlJob.repo.toLowerCase() !== candidate.repo.toLowerCase() ||
    htmlJob.runId !== candidate.runId ||
    htmlJob.jobId !== candidate.jobId
  ) {
    return { kind: 'ambiguous', reason: 'Actions job html_url mismatch' };
  }
  if (
    job['url'] !== undefined &&
    job['url'] !== null &&
    !matchesActionsApiRepoResource(
      job['url'],
      candidate.host,
      candidate.repo,
      'jobs',
      candidate.jobId,
    )
  ) {
    return { kind: 'ambiguous', reason: 'Actions job url mismatch' };
  }
  if (
    job['run_url'] !== undefined &&
    job['run_url'] !== null &&
    !matchesActionsApiRepoResource(
      job['run_url'],
      candidate.host,
      candidate.repo,
      'runs',
      candidate.runId,
    )
  ) {
    return { kind: 'ambiguous', reason: 'Actions job run_url mismatch' };
  }
  return {
    kind: 'ok',
    failure: {
      headSha: candidate.headSha,
      runId: candidate.runId,
      runAttempt,
      workflowName: candidate.workflowName,
      checkName: candidate.checkName,
    },
  };
}

/**
 * Bounded `gh api repos/<owner>/<repo>/actions/jobs/<jobId>` lookup for a
 * single new GitHub Actions failure candidate, verifying repo/host/head/run/
 * job/workflow/check and obtaining the exact `runAttempt`.
 */
export async function fetchGitHubActionsJobFailure(
  candidate: GitHubPullRequestActionsFailure,
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { signal?: AbortSignal },
): Promise<FetchGitHubActionsJobFailureResult> {
  if (!isValidActionsJobCandidate(candidate)) {
    return { kind: 'ambiguous', reason: 'invalid Actions failure candidate' };
  }
  const parsedHost = parseBareEndpointHost(candidate.host);
  if (!parsedHost) {
    return { kind: 'ambiguous', reason: 'invalid Actions failure host' };
  }
  const cwdProblem = viewWorkingDirectoryProblem(cwd);
  if (cwdProblem !== undefined) {
    return { kind: 'failed', message: cwdProblem.message };
  }
  const hasPort = parsedHost.port.length > 0;
  const hostArgs = hasPort ? [] : ['--hostname', parsedHost.hostname];
  const childEnv = hasPort
    ? { ...(env ?? process.env), GH_HOST: parsedHost.host }
    : env;
  const endpoint = `repos/${candidate.repo}/actions/jobs/${candidate.jobId}`;
  let stdout: string;
  try {
    stdout = await runGh(
      ['api', ...hostArgs, endpoint],
      cwd,
      childEnv,
      GH_TIMEOUT_MS,
      options?.signal,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        kind: 'cli_unavailable',
        ...fallbackBinaryField(ghEnv(childEnv), cwd),
      };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh api'),
      ...fallbackBinaryField(ghEnv(childEnv), cwd),
    };
  }
  return parseGhActionsJobFailure(stdout, candidate);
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

/**
 * Maximum number of PRs combined into one lightweight `gh api graphql` watch
 * fingerprint query (matches T3 Code's 25-alias batching; pulls counts and
 * edit timestamps only, no rollup node arrays).
 */
export const GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE = 25;

const GITHUB_PR_VIEW_MAX_CONTEXT_PAGES = 10;
const GH_BATCH_TIMEOUT_MS = 20_000;

function isGithubComHost(host: string): boolean {
  return canonicalGhRepoHost(host).toLowerCase() === 'github.com';
}

function rollupFields(pullRequestNumber?: number): string {
  const requiredField =
    pullRequestNumber !== undefined
      ? `\n    isRequired(pullRequestNumber: ${pullRequestNumber})`
      : '';
  const targetUrlField =
    pullRequestNumber !== undefined ? '\n    targetUrl' : '';
  return `nodes {
  __typename
  ... on StatusContext {
    context
    state
    createdAt${targetUrlField}${requiredField}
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
    detailsUrl${requiredField}
  }
}
pageInfo {
  hasNextPage
  endCursor
}`;
}

const GH_PR_VIEW_BATCH_ROLLUP_FIELDS = rollupFields();

const GH_PR_VIEW_BATCH_SCALAR_FIELDS = `  url
  title
  headRefOid
  headRefName
  baseRefName
  mergeable
  mergeStateStatus
  isDraft
  reviewDecision
  state`;

const GH_PR_VIEW_BATCH_FRAGMENT = `fragment PrViewFields on PullRequest {
${GH_PR_VIEW_BATCH_SCALAR_FIELDS}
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

const GH_PR_VIEW_BATCH_GITHUB_COM_FRAGMENT = `fragment PrViewFields on PullRequest {
${GH_PR_VIEW_BATCH_SCALAR_FIELDS}
  isCrossRepository
  headRepositoryOwner {
    login
  }
  mergeQueueRemovals: timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
    nodes {
      ... on RemovedFromMergeQueueEvent {
        id
        createdAt
        reason
      }
    }
  }
}`;

const GH_PR_VIEW_PAGE_FRAGMENT = `fragment PrRollupContextPage on StatusCheckRollupContextConnection {
  ${GH_PR_VIEW_BATCH_ROLLUP_FIELDS}
}`;

interface BatchOptions {
  signal?: AbortSignal;
  canStart?: () => boolean;
  onUntrustedPublisher?: (login: string) => void;
}

type BatchEnv = Readonly<Record<string, string | undefined>>;
type ViewResult = FetchGitHubPullRequestViewResult;
type CommentResult = FetchGitHubPullRequestCommentActivityResult;
type BatchFailure = Exclude<ViewResult, { kind: 'ok' }>;

interface BatchItem {
  url: string;
  urls: string[];
  number: number;
  first?: GhPrViewEntry;
  contexts: unknown[];
  cursors: Set<string>;
  cursor?: string;
}

interface PageNode extends GhPrViewEntry {
  mergeQueueRemovals?: {
    nodes?: Array<{
      id?: unknown;
      createdAt?: unknown;
      reason?: unknown;
    } | null>;
  } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        oid?: string;
        statusCheckRollup?: {
          contexts?: {
            nodes?: unknown[];
            pageInfo?: { hasNextPage?: boolean; endCursor?: string };
          };
        } | null;
      };
    }>;
  };
}

function parseMergeQueueRemoval(
  node: PageNode,
): GitHubPullRequestMergeQueueRemoval | null | undefined {
  if (node.mergeQueueRemovals === undefined) return undefined;
  const nodes = node.mergeQueueRemovals?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const raw = nodes[i];
    if (
      raw &&
      typeof raw.id === 'string' &&
      raw.id.length > 0 &&
      raw.id.length <= 256 &&
      typeof raw.createdAt === 'string' &&
      Number.isFinite(Date.parse(raw.createdAt))
    ) {
      return {
        id: raw.id,
        removedAt: raw.createdAt,
        reason: typeof raw.reason === 'string' ? raw.reason : null,
      };
    }
  }
  return null;
}

function consumeViewPage(
  item: BatchItem,
  node: PageNode,
): ViewResult | undefined {
  if (!item.first) {
    const mergeQueueRemoval = parseMergeQueueRemoval(node);
    item.first = {
      ...node,
      ...(mergeQueueRemoval !== undefined ? { mergeQueueRemoval } : {}),
    };
  }
  const commit = node.commits?.nodes?.[0]?.commit;
  if (!commit?.oid || commit.oid !== item.first.headRefOid)
    throw new Error('inconsistent PR head');
  const rollup = commit.statusCheckRollup;
  if (rollup !== null || item.cursor) {
    const contexts = rollup?.contexts;
    const info = contexts?.pageInfo;
    if (
      !Array.isArray(contexts?.nodes) ||
      typeof info?.hasNextPage !== 'boolean'
    )
      throw new Error('incomplete rollup');
    for (const context of contexts.nodes) {
      const run = context as {
        __typename?: string;
        checkSuite?: { workflowRun?: { workflow?: { name?: string } } };
      } | null;
      item.contexts.push(
        run?.__typename === 'CheckRun'
          ? {
              ...run,
              workflowName: run.checkSuite?.workflowRun?.workflow?.name,
            }
          : run,
      );
    }
    if (info.hasNextPage) {
      const cursor = info.endCursor;
      if (
        typeof cursor !== 'string' ||
        !cursor ||
        item.cursors.has(cursor) ||
        item.cursors.size >= GITHUB_PR_VIEW_MAX_CONTEXT_PAGES - 1
      )
        throw new Error('invalid or excessive pagination');
      item.cursors.add(cursor);
      item.cursor = cursor;
      return undefined;
    }
  }
  return {
    kind: 'ok',
    view: parseGhPrViewEntry({
      ...item.first,
      statusCheckRollup: item.contexts,
    }),
  };
}

function batchQuery(items: BatchItem[], comments: boolean, githubCom: boolean) {
  const variables = ['$owner: String!', '$repo: String!'];
  const args: string[] = [];
  const isContinuation = !comments && Boolean(items[0]?.cursor);
  const richView = !comments && githubCom;
  const aliases = items.map(({ number, cursor }, i) => {
    let fields = comments ? '...PrCommentActivityFields' : '...PrViewFields';
    if (cursor) {
      variables.push(`$c${i}: String!`);
      args.push('-f', `c${i}=${cursor}`);
      fields = richView
        ? `commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $c${i}) { ${rollupFields(number)} } } } } }`
        : `commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $c${i}) { ...PrRollupContextPage } } } } }`;
    } else if (richView) {
      fields = `...PrViewFields commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { ${rollupFields(number)} } } } } }`;
    }
    return `pr${i}: pullRequest(number: ${number}) { ${fields} }`;
  });
  const fragment = comments
    ? GH_PR_COMMENT_ACTIVITY_BATCH_FRAGMENT
    : isContinuation
      ? richView
        ? ''
        : GH_PR_VIEW_PAGE_FRAGMENT
      : richView
        ? GH_PR_VIEW_BATCH_GITHUB_COM_FRAGMENT
        : GH_PR_VIEW_BATCH_FRAGMENT;
  return [
    '-f',
    `query=query(${variables.join(', ')}) { repository(owner: $owner, name: $repo) { ${aliases.join('\n')} } }${fragment ? `\n${fragment}` : ''}`,
    ...args,
  ];
}

interface BatchError {
  type?: string;
  path?: unknown[];
  message?: string;
}

function batchEnvelope(stdout: string) {
  try {
    return JSON.parse(stdout) as {
      data?: {
        repository?: Record<string, PageNode>;
      };
      errors?: BatchError[];
      message?: string;
    };
  } catch {
    return undefined;
  }
}

async function runGroupedBatch<T extends ViewResult | CommentResult>(
  urls: readonly string[],
  cwd: string,
  env: BatchEnv | undefined,
  options: BatchOptions | undefined,
  comments: boolean,
  single: (
    url: string,
    cwd: string,
    env?: BatchEnv,
    options?: BatchOptions,
  ) => Promise<T>,
  consume: (item: BatchItem, node: PageNode) => T | undefined,
  failure: (error: BatchFailure) => T,
): Promise<Map<string, T>> {
  const size = comments
    ? GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE
    : GITHUB_PR_VIEW_BATCH_SIZE;
  const results = new Map<string, T>();
  const groups = new Map<string, Map<number, BatchItem>>();
  const problem = viewWorkingDirectoryProblem(cwd);
  for (const raw of urls) {
    const url = pullRequestViewUrl(raw);
    if (!url || problem) {
      results.set(
        raw,
        failure(
          !url
            ? {
                kind: 'failed',
                reason: 'not_a_pr_url',
                message: 'not a pull request URL',
              }
            : { kind: 'failed', ...problem! },
        ),
      );
      continue;
    }
    const parsed = new URL(url);
    const [, owner, repo, n] = PULL_REQUEST_URL_PATH.exec(parsed.pathname)!;
    const key =
      `${parsed.protocol}//${canonicalGhRepoHost(parsed.host)}/${owner}/${repo}`.toLowerCase();
    let group = groups.get(key);
    if (!group) {
      group = new Map();
      groups.set(key, group);
    }
    const number = Number(n);
    const item: BatchItem = group.get(number) ?? {
      url,
      number,
      urls: [],
      contexts: [],
      cursors: new Set(),
    };
    item.urls.push(raw);
    group.set(number, item);
  }
  const put = (item: BatchItem, value: T) => {
    for (const url of item.urls) results.set(url, value);
  };
  const limited = new Map<string, T>();
  let unavailable: T | undefined;
  const canStart = () =>
    !options?.signal?.aborted && (options?.canStart?.() ?? true);
  for (const group of groups.values()) {
    const items = [...group.values()];
    const parsed = new URL(items[0].url);
    const host = canonicalGhRepoHost(parsed.host);
    const [, owner, repo] = PULL_REQUEST_URL_PATH.exec(parsed.pathname)!;
    const childEnv = parsed.port
      ? { ...(env ?? process.env), GH_HOST: host }
      : env;
    const hostArgs = parsed.port ? [] : ['--hostname', host];
    // Rich github.com views need the GraphQL fragment even for a one-PR
    // chunk; `gh pr view --json` lacks isRequired, cross-repo metadata and
    // merge-queue removals.
    const richGithubView = !comments && isGithubComHost(host);
    for (let offset = 0; offset < items.length; offset += size) {
      let pending = items.slice(offset, offset + size);
      const retry: BatchItem[] = [];
      let timedOut = false;
      if (
        (pending.length === 1 && !richGithubView) ||
        parsed.protocol === 'http:'
      ) {
        retry.push(...pending);
        pending = [];
      }
      while (pending.length && !limited.has(host) && !unavailable) {
        if (!canStart()) return results;
        const raw = await runGhRaw(
          [
            'api',
            'graphql',
            ...hostArgs,
            '-f',
            `owner=${owner}`,
            '-f',
            `repo=${repo}`,
            ...batchQuery(pending, comments, isGithubComHost(host)),
          ],
          cwd,
          childEnv,
          GH_BATCH_TIMEOUT_MS,
          options?.signal,
        );
        if (raw.aborted || options?.signal?.aborted) return results;
        if (raw.error?.code === 'ENOENT') {
          unavailable = failure({
            kind: 'cli_unavailable',
            ...fallbackBinaryField(ghEnv(childEnv), cwd),
          });
          break;
        }
        // gh exits 1 even when stdout contains complete data for sibling aliases.
        const envelope = batchEnvelope(raw.stdout);
        const errors = Array.isArray(envelope?.errors)
          ? envelope.errors.filter((e) => e && typeof e === 'object')
          : [];
        const rate = (e: BatchError) =>
          e.type === 'RATE_LIMITED' ||
          isGitHubRateLimitMessage(String(e.message ?? ''));
        const failed = (message: string) =>
          failure({
            kind: 'failed',
            reason: 'gh_failed',
            message,
            ...fallbackBinaryField(ghEnv(childEnv), cwd),
          });
        const throttled =
          errors.some(rate) ||
          isGitHubRateLimitMessage(raw.stderr) ||
          isGitHubRateLimitMessage(String(envelope?.message ?? ''));
        if (throttled) limited.set(host, failed('API rate limit exceeded'));
        const repository = envelope?.data?.repository;
        const globalError = errors.find(
          (e) =>
            e.path?.[0] !== 'repository' ||
            !pending.some((_, i) => e.path?.[1] === `pr${i}`),
        );
        if (
          !repository ||
          globalError ||
          (throttled && !errors.some(rate)) ||
          (raw.error && !errors.length)
        ) {
          if (
            !throttled &&
            globalError?.path?.length === 1 &&
            globalError.path[0] === 'repository' &&
            ['NOT_FOUND', 'FORBIDDEN'].includes(globalError.type ?? '')
          ) {
            const result = failed(
              globalError.type === 'NOT_FOUND'
                ? typeof globalError.message === 'string' &&
                  /could not resolve to a repository\b/i.test(
                    globalError.message,
                  )
                  ? globalError.message.slice(0, GH_ERROR_RAW_MAX)
                  : 'Could not resolve to a Repository'
                : 'Repository access forbidden',
            );
            for (const item of pending) put(item, result);
            pending = [];
          }
          timedOut = raw.error?.killed === true;
          break;
        }
        const next: BatchItem[] = [];
        for (const [i, item] of pending.entries()) {
          const alias = `pr${i}`;
          const local = errors.filter((e) => e.path?.[1] === alias);
          const direct = local.find(
            (e) =>
              e.path?.length === 2 &&
              (e.type === 'NOT_FOUND' ||
                e.type === 'FORBIDDEN' ||
                /could not resolve to a pullrequest\b/i.test(
                  String(e.message),
                )),
          );
          const node = repository[alias];
          if (local.some(rate)) {
            put(item, limited.get(host)!);
            continue;
          }
          if (direct) {
            const message =
              typeof direct.message === 'string'
                ? direct.message.slice(0, GH_ERROR_RAW_MAX)
                : '';
            put(
              item,
              failed(
                direct.type === 'NOT_FOUND' &&
                  !/could not resolve to a pullrequest\b/i.test(message)
                  ? 'Could not resolve to a PullRequest'
                  : message || 'Access forbidden',
              ),
            );
          } else if (
            local.length ||
            !node ||
            typeof node !== 'object' ||
            Array.isArray(node)
          ) {
            retry.push(item);
          } else {
            try {
              const result = consume(item, node);
              if (result) put(item, result);
              else next.push(item);
            } catch {
              retry.push(item);
            }
          }
        }
        pending = next;
      }
      let timeoutFailure: T | undefined;
      for (const item of [...retry, ...pending]) {
        const blocked = unavailable ?? limited.get(host) ?? timeoutFailure;
        if (blocked) {
          put(item, blocked);
          continue;
        }
        if (!canStart()) return results;
        const result = await single(item.url, cwd, env, options);
        if (options?.signal?.aborted) return results;
        put(item, result);
        if (result.kind === 'cli_unavailable') unavailable = result;
        if (result.kind === 'failed') {
          if (isGitHubRateLimitMessage(result.message))
            limited.set(host, result);
          else if (
            timedOut &&
            ('reason' in result
              ? result.reason === 'timed_out'
              : /timed out/i.test(result.message))
          )
            timeoutFailure = result;
        }
      }
    }
  }
  return results;
}

/** As with single views, callers must allowlist hosts before passing URLs. */
export function fetchGitHubPullRequestViewsBatch(
  urls: readonly string[],
  cwd: string,
  env?: BatchEnv,
  options?: BatchOptions,
) {
  return runGroupedBatch<ViewResult>(
    urls,
    cwd,
    env,
    options,
    false,
    fetchGitHubPullRequestView,
    consumeViewPage,
    (error) => error,
  );
}

// ── Supplemental workflow run lookups (approvals & queued runs) ──

const UNFINISHED_WORKFLOW_RUN_STATUSES = new Set([
  'requested',
  'queued',
  'pending',
  'waiting',
  'in_progress',
]);

const ACTIONS_RUN_PREFIX_PATTERN =
  /^(https?:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/\d+)(?:[/?#]|$)/i;

export interface GitHubWorkflowRunSupplementsInput {
  url: string;
  headSha: string;
  headRefName?: string;
  headRepositoryOwner?: string;
  isCrossRepository?: boolean;
  checkApprovals: boolean;
  checkUnfinished: boolean;
}

export interface GitHubWorkflowRunSupplements {
  approvalChecks: GitHubPullRequestCheckEntry[];
  unfinishedChecks: GitHubPullRequestCheckEntry[];
  approvalLookupFailed: boolean;
  unfinishedLookupFailed: boolean;
}

export type FetchGitHubWorkflowRunSupplementsResult =
  | { kind: 'ok'; supplements: GitHubWorkflowRunSupplements }
  | { kind: 'rate_limited'; message: string }
  | { kind: 'cli_unavailable'; binary?: string };

interface RawWorkflowRunRow {
  id?: unknown;
  name?: unknown;
  html_url?: unknown;
  status?: unknown;
  head_sha?: unknown;
  head_branch?: unknown;
  head_repository?: { owner?: { login?: unknown } | null } | null;
}

function parseWorkflowRunRows(stdout: string): RawWorkflowRunRow[] | undefined {
  try {
    const parsed = JSON.parse(stdout) as { workflow_runs?: unknown };
    return Array.isArray(parsed?.workflow_runs)
      ? (parsed.workflow_runs as RawWorkflowRunRow[])
      : undefined;
  } catch {
    return undefined;
  }
}

function workflowRunIdentityKey(url: string | undefined, name: string): string {
  if (url) {
    const match = ACTIONS_RUN_PREFIX_PATTERN.exec(url);
    if (match) return match[1]!.toLowerCase();
  }
  return `name:${name.toLowerCase()}`;
}

/**
 * Merges REST workflow-run supplements (maintainer-gated approval runs and
 * queued/unfinished runs whose jobs have not yet produced check runs) onto a
 * PR view's normalized `checkEntries`.
 */
export function mergeWorkflowRunSupplements(
  baseEntries: readonly GitHubPullRequestCheckEntry[],
  supplements: GitHubWorkflowRunSupplements,
): GitHubPullRequestCheckEntry[] {
  const out = baseEntries.map((entry) => ({ ...entry }));
  const pendingRunKeys = new Set<string>();
  const pendingNames = new Set<string>();
  for (const entry of out) {
    if (entry.status === 'pending' || entry.status === 'action-required') {
      pendingRunKeys.add(workflowRunIdentityKey(entry.url, entry.name));
      pendingNames.add(entry.name.toLowerCase());
    }
  }

  for (const run of supplements.unfinishedChecks) {
    if (run.placeholder === true) {
      out.push({ ...run });
      continue;
    }
    const key = workflowRunIdentityKey(run.url, run.name);
    if (
      pendingRunKeys.has(key) ||
      (!run.url && pendingNames.has(run.name.toLowerCase()))
    ) {
      continue;
    }
    pendingRunKeys.add(key);
    pendingNames.add(run.name.toLowerCase());
    out.push({ ...run });
  }

  for (const approval of supplements.approvalChecks) {
    if (approval.placeholder === true) {
      out.push({ ...approval });
      continue;
    }
    const key = workflowRunIdentityKey(approval.url, approval.name);
    if (
      pendingRunKeys.has(key) ||
      (!approval.url && pendingNames.has(approval.name.toLowerCase()))
    ) {
      continue;
    }
    pendingRunKeys.add(key);
    pendingNames.add(approval.name.toLowerCase());
    out.push({ ...approval });
  }

  return out;
}

/**
 * Fetches supplemental GitHub Actions workflow runs for an open PR head:
 * - cross-repo `action_required` runs (often omitted from GraphQL rollups),
 *   inserting a `placeholder: true` entry when lookup fails so the watch
 *   evaluator does not prematurely declare `checks-passed` or `no-checks`;
 * - unfinished workflow runs (`queued` / `waiting` / `in_progress`) whose
 *   jobs have not yet registered check runs in `statusCheckRollup`, similarly
 *   failing closed with a `placeholder: true` pending entry on lookup failure.
 */
export async function fetchGitHubWorkflowRunSupplements(
  input: GitHubWorkflowRunSupplementsInput,
  cwd: string,
  env?: BatchEnv,
  options?: { signal?: AbortSignal },
): Promise<FetchGitHubWorkflowRunSupplementsResult> {
  const empty: GitHubWorkflowRunSupplements = {
    approvalChecks: [],
    unfinishedChecks: [],
    approvalLookupFailed: false,
    unfinishedLookupFailed: false,
  };
  if (
    (!input.checkApprovals || input.isCrossRepository !== true) &&
    !input.checkUnfinished
  ) {
    return { kind: 'ok', supplements: empty };
  }
  const parsedUrl = parsePullRequestViewUrlParts(input.url);
  if (!parsedUrl || !HEAD_SHA_PATTERN.test(input.headSha)) {
    return { kind: 'ok', supplements: empty };
  }
  if (viewWorkingDirectoryProblem(cwd) !== undefined) {
    return { kind: 'ok', supplements: empty };
  }
  const host = canonicalGhRepoHost(parsedUrl.host);
  const childEnv = parsedUrl.hasPort
    ? { ...(env ?? process.env), GH_HOST: host }
    : env;
  const hostArgs = parsedUrl.hasPort ? [] : ['--hostname', host];
  const baseEndpoint = `repos/${parsedUrl.owner}/${parsedUrl.repo}/actions/runs`;
  const expectedSha = input.headSha.toLowerCase();

  const approvalChecks: GitHubPullRequestCheckEntry[] = [];
  const unfinishedChecks: GitHubPullRequestCheckEntry[] = [];
  let approvalLookupFailed = false;
  let unfinishedLookupFailed = false;

  if (input.checkApprovals && input.isCrossRepository === true) {
    const endpoint = `${baseEndpoint}?head_sha=${encodeURIComponent(input.headSha)}&event=pull_request&status=action_required&per_page=100`;
    const raw = await runGhRaw(
      ['api', ...hostArgs, endpoint],
      cwd,
      childEnv,
      GH_TIMEOUT_MS,
      options?.signal,
    );
    if (raw.aborted || options?.signal?.aborted) {
      return { kind: 'ok', supplements: empty };
    }
    if (raw.error?.code === 'ENOENT') {
      return {
        kind: 'cli_unavailable',
        ...fallbackBinaryField(ghEnv(childEnv), cwd),
      };
    }
    const errText = raw.stderr || raw.error?.message || '';
    if (isGitHubRateLimitMessage(errText)) {
      return { kind: 'rate_limited', message: 'API rate limit exceeded' };
    }
    const rows = !raw.error ? parseWorkflowRunRows(raw.stdout) : undefined;
    if (rows === undefined) {
      approvalLookupFailed = true;
      approvalChecks.push({
        name: 'Workflow approval status',
        status: 'action-required',
        placeholder: true,
      });
    } else {
      const wantOwner = input.headRepositoryOwner?.toLowerCase();
      for (const row of rows) {
        if (
          typeof row.head_sha === 'string' &&
          row.head_sha.toLowerCase() !== expectedSha
        ) {
          continue;
        }
        if (
          input.headRefName !== undefined &&
          typeof row.head_branch === 'string' &&
          row.head_branch !== input.headRefName
        ) {
          continue;
        }
        const rowOwner =
          typeof row.head_repository?.owner?.login === 'string'
            ? row.head_repository.owner.login.toLowerCase()
            : undefined;
        if (
          wantOwner !== undefined &&
          rowOwner !== undefined &&
          rowOwner !== wantOwner
        ) {
          continue;
        }
        const name =
          typeof row.name === 'string' && row.name.trim().length > 0
            ? row.name.trim()
            : typeof row.id === 'number'
              ? `Workflow run ${row.id}`
              : 'Workflow approval';
        const url =
          typeof row.html_url === 'string' && row.html_url.length > 0
            ? row.html_url
            : undefined;
        approvalChecks.push({
          name,
          status: 'action-required',
          ...(url ? { url } : {}),
        });
      }
    }
  }

  if (input.checkUnfinished) {
    const endpoint = `${baseEndpoint}?head_sha=${encodeURIComponent(input.headSha)}&per_page=100`;
    const raw = await runGhRaw(
      ['api', ...hostArgs, endpoint],
      cwd,
      childEnv,
      GH_TIMEOUT_MS,
      options?.signal,
    );
    if (raw.aborted || options?.signal?.aborted) {
      return {
        kind: 'ok',
        supplements: {
          approvalChecks,
          unfinishedChecks,
          approvalLookupFailed,
          unfinishedLookupFailed,
        },
      };
    }
    if (raw.error?.code === 'ENOENT') {
      return {
        kind: 'cli_unavailable',
        ...fallbackBinaryField(ghEnv(childEnv), cwd),
      };
    }
    const errText = raw.stderr || raw.error?.message || '';
    if (isGitHubRateLimitMessage(errText)) {
      return { kind: 'rate_limited', message: 'API rate limit exceeded' };
    }
    const rows = !raw.error ? parseWorkflowRunRows(raw.stdout) : undefined;
    if (rows === undefined) {
      unfinishedLookupFailed = true;
      unfinishedChecks.push({
        name: 'Workflow run status',
        status: 'pending',
        placeholder: true,
      });
    } else {
      for (const row of rows) {
        if (
          typeof row.head_sha === 'string' &&
          row.head_sha.toLowerCase() !== expectedSha
        ) {
          continue;
        }
        const status =
          typeof row.status === 'string' ? row.status.toLowerCase() : '';
        if (!UNFINISHED_WORKFLOW_RUN_STATUSES.has(status)) continue;
        const name =
          typeof row.name === 'string' && row.name.trim().length > 0
            ? row.name.trim()
            : typeof row.id === 'number'
              ? `Workflow run ${row.id}`
              : 'Workflow run';
        const url =
          typeof row.html_url === 'string' && row.html_url.length > 0
            ? row.html_url
            : undefined;
        unfinishedChecks.push({
          name,
          status: 'pending',
          ...(url ? { url } : {}),
        });
      }
    }
  }

  return {
    kind: 'ok',
    supplements: {
      approvalChecks,
      unfinishedChecks,
      approvalLookupFailed,
      unfinishedLookupFailed,
    },
  };
}

// ── Batched GraphQL PR watch fingerprints ──────────────────

export interface GitHubPullRequestWatchFingerprint {
  status: string;
  remarks: string;
  state: SessionPrState;
  headSha: string;
  inFlight: boolean;
}

export type FetchGitHubPullRequestWatchFingerprintResult =
  | { kind: 'ok'; fingerprint: GitHubPullRequestWatchFingerprint }
  | { kind: 'unsupported'; message: string }
  | { kind: 'cli_unavailable'; binary?: string }
  | {
      kind: 'failed';
      reason: GitHubPullRequestViewFailure;
      message: string;
      binary?: string;
    };

const FINGERPRINT_IN_FLIGHT_STATES = new Set([
  'PENDING',
  'QUEUED',
  'IN_PROGRESS',
  'WAITING',
  'REQUESTED',
  'EXPECTED',
  'ACTION_REQUIRED',
]);

const FINGERPRINT_UNSUPPORTED_PATTERN =
  /Field '(?:checkRunCountsByState|statusContextCountsByState|lastEditedAt|filteredCount|mergeQueueRemovals)' doesn't exist|Argument 'orderBy' on Field 'comments' doesn't exist|Unknown argument "orderBy"|IssueCommentOrder/i;

function canonicalStateCounts(raw: unknown): {
  encoded: string;
  inFlight: boolean;
} {
  if (!Array.isArray(raw)) return { encoded: '', inFlight: false };
  const pairs: Array<[string, number]> = [];
  let inFlight = false;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { state?: unknown; count?: unknown };
    if (typeof row.state !== 'string' || typeof row.count !== 'number')
      continue;
    const state = row.state.toUpperCase();
    pairs.push([state, row.count]);
    if (row.count > 0 && FINGERPRINT_IN_FLIGHT_STATES.has(state)) {
      inFlight = true;
    }
  }
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  return {
    encoded: pairs.map(([state, count]) => `${state}:${count}`).join(','),
    inFlight,
  };
}

function newestEditedTimestamp(connection: unknown): string {
  if (!connection || typeof connection !== 'object') return '';
  const nodes = (connection as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return '';
  let best = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const edited = (node as { lastEditedAt?: unknown }).lastEditedAt;
    if (typeof edited === 'string' && edited > best) best = edited;
  }
  return best;
}

function connectionTotalCount(connection: unknown): number {
  if (!connection || typeof connection !== 'object') return 0;
  const total = (connection as { totalCount?: unknown }).totalCount;
  return typeof total === 'number' && Number.isFinite(total) ? total : 0;
}

/**
 * Builds a compact status+remarks watch fingerprint from one GraphQL
 * `PullRequestWatchFingerprint` node. Pure and exported for tests.
 */
export function buildGitHubPullRequestWatchFingerprint(
  raw: unknown,
): GitHubPullRequestWatchFingerprint | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const pr = raw as {
    state?: unknown;
    mergeable?: unknown;
    headRefOid?: unknown;
    comments?: unknown;
    reviews?: unknown;
    reviewThreads?: unknown;
    mergeQueueRemovals?: { filteredCount?: unknown } | null;
    commits?: {
      nodes?: Array<{
        commit?: {
          statusCheckRollup?: {
            contexts?: {
              checkRunCountsByState?: unknown;
              statusContextCountsByState?: unknown;
            } | null;
          } | null;
        };
      }>;
    };
  };
  if (typeof pr.headRefOid !== 'string' || pr.headRefOid.length === 0) {
    return undefined;
  }
  let state: SessionPrState;
  switch (typeof pr.state === 'string' ? pr.state.toUpperCase() : '') {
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
      return undefined;
  }
  const mergeable =
    typeof pr.mergeable === 'string' ? pr.mergeable.toUpperCase() : 'UNKNOWN';
  const contexts = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  const checkRuns = canonicalStateCounts(contexts?.checkRunCountsByState);
  const statusContexts = canonicalStateCounts(
    contexts?.statusContextCountsByState,
  );
  const removalCount =
    typeof pr.mergeQueueRemovals?.filteredCount === 'number' &&
    Number.isFinite(pr.mergeQueueRemovals.filteredCount)
      ? pr.mergeQueueRemovals.filteredCount
      : 0;
  const status = [
    state.toUpperCase(),
    mergeable,
    pr.headRefOid,
    checkRuns.encoded,
    statusContexts.encoded,
    removalCount,
  ].join(' ');
  const remarks = [
    connectionTotalCount(pr.comments),
    newestEditedTimestamp(pr.comments),
    connectionTotalCount(pr.reviews),
    newestEditedTimestamp(pr.reviews),
    connectionTotalCount(pr.reviewThreads),
  ].join(' ');
  const inFlight =
    state === 'open' &&
    (mergeable === 'UNKNOWN' || checkRuns.inFlight || statusContexts.inFlight);
  return {
    status,
    remarks,
    state,
    headSha: pr.headRefOid,
    inFlight,
  };
}

function fingerprintBatchQuery(
  items: ReadonlyArray<{ number: number }>,
  githubCom: boolean,
): string[] {
  const mergeQueueField = githubCom
    ? `\n  mergeQueueRemovals: timelineItems(itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {\n    filteredCount\n  }`
    : '';
  const fragment = `fragment PrWatchFingerprintFields on PullRequest {
  state
  mergeable
  headRefOid
  comments(first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
    totalCount
    nodes {
      lastEditedAt
    }
  }
  reviews(last: 100) {
    totalCount
    nodes {
      lastEditedAt
    }
  }
  reviewThreads {
    totalCount
  }${mergeQueueField}
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup {
          contexts {
            checkRunCountsByState {
              state
              count
            }
            statusContextCountsByState {
              state
              count
            }
          }
        }
      }
    }
  }
}`;
  const aliases = items.map(
    ({ number }, i) =>
      `pr${i}: pullRequest(number: ${number}) { ...PrWatchFingerprintFields }`,
  );
  return [
    '-f',
    `query=query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${aliases.join('\n')} } }\n${fragment}`,
  ];
}

/**
 * Fetches lightweight watch fingerprints for up to
 * {@link GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE} PRs per repo in a single
 * GraphQL query. Returns `{ kind: 'unsupported' }` on older GHES instances
 * lacking count/edit fields so callers fall back cleanly to full views.
 */
export async function fetchGitHubPullRequestWatchFingerprintsBatch(
  urls: readonly string[],
  cwd: string,
  env?: BatchEnv,
  options?: BatchOptions,
): Promise<Map<string, FetchGitHubPullRequestWatchFingerprintResult>> {
  const results = new Map<
    string,
    FetchGitHubPullRequestWatchFingerprintResult
  >();
  const groups = new Map<
    string,
    Map<number, { url: string; urls: string[]; number: number }>
  >();
  const problem = viewWorkingDirectoryProblem(cwd);
  for (const raw of urls) {
    const url = pullRequestViewUrl(raw);
    if (!url || problem) {
      results.set(
        raw,
        !url
          ? {
              kind: 'failed',
              reason: 'not_a_pr_url',
              message: 'not a pull request URL',
            }
          : { kind: 'failed', ...problem! },
      );
      continue;
    }
    const parsed = new URL(url);
    if (parsed.protocol === 'http:') {
      results.set(raw, {
        kind: 'unsupported',
        message: 'fingerprint batch requires https',
      });
      continue;
    }
    const [, owner, repo, n] = PULL_REQUEST_URL_PATH.exec(parsed.pathname)!;
    const key =
      `${parsed.protocol}//${canonicalGhRepoHost(parsed.host)}/${owner}/${repo}`.toLowerCase();
    let group = groups.get(key);
    if (!group) {
      group = new Map();
      groups.set(key, group);
    }
    const number = Number(n);
    const entry = group.get(number) ?? { url, urls: [], number };
    entry.urls.push(raw);
    group.set(number, entry);
  }

  const put = (
    item: { urls: string[] },
    value: FetchGitHubPullRequestWatchFingerprintResult,
  ) => {
    for (const u of item.urls) results.set(u, value);
  };

  const limited = new Map<
    string,
    FetchGitHubPullRequestWatchFingerprintResult
  >();
  let unavailable: FetchGitHubPullRequestWatchFingerprintResult | undefined;
  const canStart = () =>
    !options?.signal?.aborted && (options?.canStart?.() ?? true);

  for (const group of groups.values()) {
    const items = [...group.values()];
    const parsed = new URL(items[0]!.url);
    const host = canonicalGhRepoHost(parsed.host);
    const [, owner, repo] = PULL_REQUEST_URL_PATH.exec(parsed.pathname)!;
    const childEnv = parsed.port
      ? { ...(env ?? process.env), GH_HOST: host }
      : env;
    const hostArgs = parsed.port ? [] : ['--hostname', host];
    const githubCom = isGithubComHost(host);

    for (
      let offset = 0;
      offset < items.length;
      offset += GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE
    ) {
      const chunk = items.slice(
        offset,
        offset + GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE,
      );
      const blocked = unavailable ?? limited.get(host);
      if (blocked) {
        for (const item of chunk) put(item, blocked);
        continue;
      }
      if (!canStart()) return results;
      const raw = await runGhRaw(
        [
          'api',
          'graphql',
          ...hostArgs,
          '-f',
          `owner=${owner}`,
          '-f',
          `repo=${repo}`,
          ...fingerprintBatchQuery(chunk, githubCom),
        ],
        cwd,
        childEnv,
        GH_BATCH_TIMEOUT_MS,
        options?.signal,
      );
      if (raw.aborted || options?.signal?.aborted) return results;
      if (raw.error?.code === 'ENOENT') {
        unavailable = {
          kind: 'cli_unavailable',
          ...fallbackBinaryField(ghEnv(childEnv), cwd),
        };
        for (const item of chunk) put(item, unavailable);
        continue;
      }
      const envelope = batchEnvelope(raw.stdout);
      const errors = Array.isArray(envelope?.errors)
        ? envelope.errors.filter((e) => e && typeof e === 'object')
        : [];
      const rate = (e: BatchError) =>
        e.type === 'RATE_LIMITED' ||
        isGitHubRateLimitMessage(String(e.message ?? ''));
      const throttled =
        errors.some(rate) ||
        isGitHubRateLimitMessage(raw.stderr) ||
        isGitHubRateLimitMessage(String(envelope?.message ?? ''));
      if (throttled) {
        const rateResult: FetchGitHubPullRequestWatchFingerprintResult = {
          kind: 'failed',
          reason: 'gh_failed',
          message: 'API rate limit exceeded',
          ...fallbackBinaryField(ghEnv(childEnv), cwd),
        };
        limited.set(host, rateResult);
        if (!errors.some(rate) || !envelope?.data?.repository) {
          for (const item of chunk) put(item, rateResult);
          continue;
        }
      }

      const unsupportedErr = errors.find((e) =>
        FINGERPRINT_UNSUPPORTED_PATTERN.test(String(e.message ?? '')),
      );
      if (unsupportedErr || FINGERPRINT_UNSUPPORTED_PATTERN.test(raw.stderr)) {
        const message =
          typeof unsupportedErr?.message === 'string'
            ? unsupportedErr.message.slice(0, GH_ERROR_RAW_MAX)
            : 'watch fingerprint fields unsupported by host';
        for (const item of chunk) put(item, { kind: 'unsupported', message });
        continue;
      }

      const repository = envelope?.data?.repository;
      const globalError = errors.find(
        (e) =>
          e.path?.[0] !== 'repository' ||
          !chunk.some((_, i) => e.path?.[1] === `pr${i}`),
      );
      if (!repository || globalError || (raw.error && !errors.length)) {
        const reason: GitHubPullRequestViewFailure =
          raw.error?.killed === true ? 'timed_out' : 'gh_failed';
        const message =
          typeof globalError?.message === 'string'
            ? globalError.message.slice(0, GH_ERROR_RAW_MAX)
            : ghErrorMessage(raw.error ?? new Error(raw.stderr), 'gh api');
        const result: FetchGitHubPullRequestWatchFingerprintResult = {
          kind: 'failed',
          reason,
          message,
          ...fallbackBinaryField(ghEnv(childEnv), cwd),
        };
        for (const item of chunk) put(item, result);
        continue;
      }

      for (const [i, item] of chunk.entries()) {
        const alias = `pr${i}`;
        const local = errors.filter((e) => e.path?.[1] === alias);
        if (local.some(rate)) {
          put(item, limited.get(host)!);
          continue;
        }
        const node = repository[alias];
        if (local.length > 0 || !node) {
          const msg =
            typeof local[0]?.message === 'string'
              ? local[0].message.slice(0, GH_ERROR_RAW_MAX)
              : 'Could not resolve to a PullRequest';
          put(item, {
            kind: 'failed',
            reason: 'gh_failed',
            message: msg,
            ...fallbackBinaryField(ghEnv(childEnv), cwd),
          });
          continue;
        }
        const fingerprint = buildGitHubPullRequestWatchFingerprint(node);
        if (!fingerprint) {
          put(item, {
            kind: 'unsupported',
            message: 'incomplete watch fingerprint payload',
          });
        } else {
          put(item, { kind: 'ok', fingerprint });
        }
      }
    }
  }
  return results;
}

// ── PR changed files ───────────────────────────────────────

const GH_PR_FILES_FIELDS =
  'files,additions,deletions,headRefOid,changedFiles,id,url';

/** Upper bound on the per-file rows a PR files result reports. */
export const GITHUB_PR_FILES_MAX = 300;

export type GitHubPullRequestFileViewedState =
  | 'VIEWED'
  | 'UNVIEWED'
  | 'DISMISSED';

export type GitHubPullRequestViewedStateStatus =
  | 'available'
  | 'partial'
  | 'unavailable';

export interface GitHubPullRequestFile {
  path: string;
  additions: number;
  deletions: number;
  viewedState?: GitHubPullRequestFileViewedState;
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
  /** GraphQL PR node ID (e.g. `PR_kwDO...`) when returned by GitHub. */
  prNodeId?: string;
  /** Canonical PR web URL when returned by `gh pr view`; internal helper for viewed-state lookup. */
  prUrl?: string;
  /** Authoritative read status for per-file `viewedState`. */
  viewedStateStatus?: GitHubPullRequestViewedStateStatus;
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
      reason?: 'invalid_repo' | 'repository_changed';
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
    id?: unknown;
    url?: unknown;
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
  const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
  let hasUnsafeIdChar = false;
  for (let i = 0; i < rawId.length; i += 1) {
    const code = rawId.charCodeAt(i);
    if (code <= 32 || code === 127) {
      hasUnsafeIdChar = true;
      break;
    }
  }
  const prNodeId = rawId.length > 0 && !hasUnsafeIdChar ? rawId : undefined;
  const prUrl =
    typeof entry.url === 'string' ? pullRequestViewUrl(entry.url) : undefined;
  return {
    files,
    hiddenCount: Math.max(0, totalCount - files.length),
    additions,
    deletions,
    headSha: typeof entry.headRefOid === 'string' ? entry.headRefOid : '',
    ...(prNodeId !== undefined ? { prNodeId } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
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

// Bounded window: `comments(last: 15)` covers recent conversation comments
// (including sandboxed verification comments), `reviews(last: 20)` with
// `comments(last: 10)` covers recent submitted reviews and inline comments,
// `reviewThreads(last: 100)` with each thread's first comment review state
// and author counts unresolved submitted inline threads, and
// `latestOpinionatedReviews(last: 20)` reads active approving and
// changes-requested reviewer logins. Only the final reply ID and state are
// sampled in addition to the first comment. Raw comment bodies are processed
// in memory only — never returned verbatim — to derive a bounded sanitized
// `excerpt` for the winning latest comment and a closed-enum `verification` summary.
const GH_PR_COMMENT_ACTIVITY_FIELDS = `      reviewDecision
      headRefOid
      timelineItems(last: 20, itemTypes: [REVIEW_REQUESTED_EVENT]) {
        nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } }
      }
      reviewRequests(first: 20) {
        pageInfo { hasNextPage }
        nodes { requestedReviewer { ... on User { login } } }
      }
      comments(last: 15) {
        nodes { id createdAt updatedAt body author { login } }
      }
      reviews(last: 20) {
        nodes {
          id body state createdAt submittedAt author { login }
          comments(last: 10) {
            nodes { id createdAt body author { login } }
          }
        }
      }
      latestOpinionatedReviews(last: 20) {
        pageInfo { hasPreviousPage }
        nodes {
          id
          state
          submittedAt
          commit { oid }
          author { login }
        }
      }
      reviewThreads(last: 100) {
        pageInfo { hasPreviousPage }
        nodes {
          id
          isResolved
          latest: comments(last: 1) { nodes { id state } }
          comments(first: 1) {
            nodes {
              author { login }
              pullRequestReview { state }
            }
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
  attentionReview?: {
    headSha: string;
    requestKey?: string;
    targetsCurrentHead?: boolean;
    threadKey?: string;
    rerequestedAt?: number;
    noRequests?: true;
    noThreads?: true;
  };
  /** GitHub's review decision for the PR; `null` when reported as no decision. */
  reviewDecision?: GitHubPullRequestReviewDecision | null;
  latestComment?: SessionPrCommentActivity;
  /**
   * Every comment candidate in the bounded query window (oldest→newest) so
   * callers can select the newest actionable comment when the latest is
   * bot/self noise. Slicing this further would let a burst of noise inside the
   * window hide an older human comment once the baseline moves past it.
   */
  recentComments?: SessionPrCommentActivity[];
  /** Latest sandboxed verification summary parsed from the recent issue-comment window. */
  verification?: SessionPrVerification;
  /** Unresolved submitted inline review threads in the last-100 window (0 when all resolved). */
  unresolvedReviewThreads?: number;
  /** True whenever earlier review threads exist outside the window, so the count is a lower bound (possibly 0). */
  unresolvedReviewThreadsTruncated?: true;
  /** True whenever earlier review threads exist outside the last-100 window, even if all visible threads are resolved. */
  reviewThreadsHasPreviousPage?: true;
  /** Unresolved submitted inline review threads grouped by initiating author (count descending, then login). */
  unresolvedReviewThreadAuthors?: SessionPrUnresolvedReviewThreadAuthor[];
  /** Active approving reviewer logins from `latestOpinionatedReviews(last: 20)`, newest first; empty when none. */
  approvedBy?: string[];
  /** Active changes-requested reviewer logins from `latestOpinionatedReviews(last: 20)`, newest first; empty when none. */
  changesRequestedBy?: string[];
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

interface CommentCandidateEntry {
  comment: SessionPrCommentActivity;
  rawBody?: string;
}

function commentCandidate(
  value: unknown,
  createdAtField: 'createdAt' | 'submittedAt' = 'createdAt',
): CommentCandidateEntry | undefined {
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
  const rawBody = typeof node['body'] === 'string' ? node['body'] : undefined;
  return {
    comment: {
      id,
      createdAt,
      ...(safeAuthor ? { author: safeAuthor } : {}),
    },
    ...(rawBody !== undefined ? { rawBody } : {}),
  };
}

function commentNodes(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [];
  const nodes = (value as Record<string, unknown>)['nodes'];
  return Array.isArray(nodes) ? nodes : [];
}

function completeNodes(value: unknown, limit: number): unknown[] | undefined {
  const page = value as {
    nodes?: unknown;
    pageInfo?: { hasPreviousPage?: unknown };
  } | null;
  if (
    page?.pageInfo?.hasPreviousPage !== false ||
    !Array.isArray(page.nodes) ||
    page.nodes.length > limit
  )
    return undefined;
  return page.nodes;
}

function validNodeId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length <= 256 &&
    id.trim().length > 0 &&
    !hasControlChar(id)
  );
}

function attentionKey(ids: string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(ids.sort()))
    .digest('hex')
    .slice(0, 16);
}

function reviewRequests(record: Record<string, unknown>, headSha: string) {
  const nodes = completeNodes(record['latestOpinionatedReviews'], 20);
  if (!nodes) return undefined;
  const active = new Set(
    commentNodes(record['reviewRequests']).map(
      (n) =>
        (n as { requestedReviewer?: { login?: string } } | null)
          ?.requestedReviewer?.login,
    ),
  );
  const requests = new Map<string, number>();
  for (const item of commentNodes(record['timelineItems'])) {
    const event = item as {
      createdAt?: string;
      requestedReviewer?: { login?: string };
    } | null;
    const login = event?.requestedReviewer?.login;
    if (login && active.has(login) && event?.createdAt)
      requests.set(login, Date.parse(event.createdAt));
  }
  let rerequestedAt = Infinity;
  const ids = new Set<string>();
  let targetsCurrentHead = false;
  for (const node of nodes) {
    const review = node as {
      id?: unknown;
      state?: unknown;
      submittedAt?: unknown;
      author?: { login?: string };
      commit?: { oid?: unknown };
    } | null;
    if (review?.state === 'APPROVED' || review?.state === 'DISMISSED') continue;
    const oid = review?.commit?.oid;
    if (
      review?.state !== 'CHANGES_REQUESTED' ||
      !validNodeId(review.id) ||
      typeof review.submittedAt !== 'string' ||
      !Number.isFinite(Date.parse(review.submittedAt)) ||
      typeof oid !== 'string' ||
      !HEAD_SHA_PATTERN.test(oid)
    )
      return undefined;
    ids.add(review.id);
    const requested = requests.get(review.author?.login ?? '');
    rerequestedAt = Math.min(
      rerequestedAt,
      requested && requested > Date.parse(review.submittedAt) ? requested : NaN,
    );
    targetsCurrentHead ||= oid.toLowerCase() === headSha;
  }
  return ids.size
    ? {
        requestKey: attentionKey([...ids]),
        targetsCurrentHead,
        ...(Number.isFinite(rerequestedAt) ? { rerequestedAt } : {}),
      }
    : { noRequests: true as const };
}

function unresolvedThreadEvidence(value: unknown) {
  const nodes = completeNodes(value, 100);
  if (!nodes) return undefined;
  const ids = new Set<string>();
  for (const node of nodes) {
    const thread = node as {
      id?: unknown;
      isResolved?: unknown;
      latest?: unknown;
      comments?: unknown;
    } | null;
    if (thread?.isResolved === true) continue;
    if (thread?.isResolved !== false) return undefined;
    const first = commentNodes(thread.comments)[0] as
      | { pullRequestReview?: { state?: unknown } }
      | undefined;
    if (first?.pullRequestReview?.state === 'PENDING') continue;
    const last = commentNodes(thread.latest)[0] as
      | { id?: unknown; state?: unknown }
      | undefined;
    if (
      !validNodeId(thread.id) ||
      !validNodeId(last?.id) ||
      last.state !== 'SUBMITTED'
    )
      return undefined;
    ids.add(JSON.stringify([thread.id, last.id]));
  }
  return ids.size
    ? { threadKey: attentionKey([...ids]) }
    : { noThreads: true as const };
}

/** Parse one GraphQL pullRequest node into bounded comment/thread/approver metadata. */
function parseGhPrCommentActivityRecord(
  record: Record<string, unknown>,
  onUntrustedPublisher?: (login: string) => void,
): GitHubPullRequestCommentActivity {
  const candidates: CommentCandidateEntry[] = [];
  const issueCommentNodes = commentNodes(record['comments']);
  for (const node of issueCommentNodes) {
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
      Date.parse(left.comment.createdAt) -
        Date.parse(right.comment.createdAt) ||
      left.comment.id.localeCompare(right.comment.id),
  );
  const selectedCandidate = candidates.at(-1);
  const excerpt =
    selectedCandidate?.rawBody !== undefined
      ? extractCommentExcerpt(selectedCandidate.rawBody)
      : undefined;
  const latestComment: SessionPrCommentActivity | undefined = selectedCandidate
    ? {
        ...selectedCandidate.comment,
        ...(excerpt !== undefined ? { excerpt } : {}),
      }
    : undefined;
  const recentComments = candidates.map((candidate) => candidate.comment);
  const verification = parseSandboxedVerificationFromComments(
    issueCommentNodes.filter(
      (node): node is PrCommentInsightInput =>
        node !== null && typeof node === 'object' && !Array.isArray(node),
    ),
    onUntrustedPublisher,
  );

  const threadsContainer = record['reviewThreads'];
  let unresolvedReviewThreads: number | undefined;
  let unresolvedReviewThreadsTruncated: true | undefined;
  let reviewThreadsHasPreviousPage: true | undefined;
  let unresolvedReviewThreadAuthors:
    | SessionPrUnresolvedReviewThreadAuthor[]
    | undefined;
  if (
    threadsContainer !== null &&
    typeof threadsContainer === 'object' &&
    !Array.isArray(threadsContainer)
  ) {
    const rawThreads = (threadsContainer as Record<string, unknown>)['nodes'];
    if (Array.isArray(rawThreads)) {
      const summary = summarizeUnresolvedReviewThreads(rawThreads);
      unresolvedReviewThreads = summary.unresolvedReviewThreads;
      unresolvedReviewThreadAuthors = summary.unresolvedReviewThreadAuthors;
      const pageInfo = (threadsContainer as Record<string, unknown>)[
        'pageInfo'
      ];
      if (
        pageInfo !== null &&
        typeof pageInfo === 'object' &&
        (pageInfo as Record<string, unknown>)['hasPreviousPage'] === true
      ) {
        reviewThreadsHasPreviousPage = true;
        unresolvedReviewThreadsTruncated = true;
      }
    }
  }

  const latestOpinionatedContainer = record['latestOpinionatedReviews'];
  let approvedBy: string[] | undefined;
  let changesRequestedBy: string[] | undefined;
  if (
    latestOpinionatedContainer !== null &&
    typeof latestOpinionatedContainer === 'object' &&
    !Array.isArray(latestOpinionatedContainer)
  ) {
    const rawOpinionated = (
      latestOpinionatedContainer as Record<string, unknown>
    )['nodes'];
    if (Array.isArray(rawOpinionated)) {
      approvedBy = extractOpinionatedReviewLogins(rawOpinionated, 'APPROVED');
      changesRequestedBy = extractOpinionatedReviewLogins(
        rawOpinionated,
        'CHANGES_REQUESTED',
      );
    }
  }

  const hasReviewDecision = Object.prototype.hasOwnProperty.call(
    record,
    'reviewDecision',
  );
  const reviewDecision = hasReviewDecision
    ? mapReviewDecision(record['reviewDecision'])
    : undefined;

  const head = record['headRefOid'];
  const headSha =
    typeof head === 'string' && HEAD_SHA_PATTERN.test(head)
      ? head.toLowerCase()
      : undefined;
  return {
    ...(headSha
      ? {
          attentionReview: {
            headSha,
            ...reviewRequests(record, headSha),
            ...unresolvedThreadEvidence(threadsContainer),
          },
        }
      : {}),
    ...(reviewDecision !== undefined ? { reviewDecision } : {}),
    ...(latestComment ? { latestComment } : {}),
    ...(recentComments.length > 0 ? { recentComments } : {}),
    ...(verification ? { verification } : {}),
    ...(unresolvedReviewThreads !== undefined
      ? { unresolvedReviewThreads }
      : {}),
    ...(unresolvedReviewThreadsTruncated
      ? { unresolvedReviewThreadsTruncated: true }
      : {}),
    ...(reviewThreadsHasPreviousPage
      ? { reviewThreadsHasPreviousPage: true }
      : {}),
    ...(unresolvedReviewThreadAuthors !== undefined
      ? { unresolvedReviewThreadAuthors }
      : {}),
    ...(approvedBy !== undefined ? { approvedBy } : {}),
    ...(changesRequestedBy !== undefined ? { changesRequestedBy } : {}),
  };
}

/** Parse the bounded GraphQL comment envelope into one latest visible item. */
export function parseGhPrCommentActivity(
  raw: string,
  onUntrustedPublisher?: (login: string) => void,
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
  return parseGhPrCommentActivityRecord(
    pr as Record<string, unknown>,
    onUntrustedPublisher,
  );
}

/**
 * Reads the latest visible PR comment metadata (conversation comment, non-empty
 * submitted review, or inline review comment) and any sandboxed verification
 * summary from the recent issue-comment window. Raw comment bodies stay in
 * memory; only a sanitized bounded `excerpt` for the selected latest comment
 * and the closed-enum `verification` summary are returned.
 */
export async function fetchGitHubPullRequestCommentActivity(
  url: string,
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: {
    signal?: AbortSignal;
    onUntrustedPublisher?: (login: string) => void;
  },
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
    return {
      kind: 'ok',
      ...parseGhPrCommentActivity(stdout, options?.onUntrustedPublisher),
    };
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

export function fetchGitHubPullRequestCommentActivitiesBatch(
  urls: readonly string[],
  cwd: string,
  env?: BatchEnv,
  options?: BatchOptions,
) {
  return runGroupedBatch<CommentResult>(
    urls,
    cwd,
    env,
    options,
    true,
    fetchGitHubPullRequestCommentActivity,
    (_item, node) => {
      const record = node as Record<string, unknown>;
      if (!record['comments'] || !record['reviews'])
        throw new Error('incomplete PR activity');
      return {
        kind: 'ok',
        ...parseGhPrCommentActivityRecord(
          record,
          options?.onUntrustedPublisher,
        ),
      };
    },
    (error) => {
      if (error.kind === 'cli_unavailable') return error;
      const { message, binary } = error;
      return { kind: 'failed', message, ...(binary ? { binary } : {}) };
    },
  );
}

// ── Create PR ──────────────────────────────────────────────

export interface CreateGitHubPullRequestOptions {
  title: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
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
  if (opts.draft === true) args.push('--draft');
  return runGh(args, gitRoot, env, GH_CREATE_TIMEOUT_MS);
}

export {
  GITHUB_PR_TEMPLATE_CANDIDATES,
  GITHUB_PR_TEMPLATE_MAX_BYTES,
  readGitHubPullRequestTemplate,
} from './github-pr-template.js';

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
    if (!/no pull requests found/i.test(stderr)) return { status: 'error' };
    // Fork checkouts without a fork upstream (or tracking `origin/main`) get
    // "no pull requests found" from parameterless `gh pr view`; resolve by the
    // checked-out branch name before treating the branch as PR-less.
    const branch = await fetchCurrentBranchName(gitRoot);
    if (branch === undefined) return { status: 'none' };
    const headSnapshot = await fetchPullRequestsForHead(
      gitRoot,
      branch,
      undefined,
      env,
    );
    if (headSnapshot.status === 'error') return { status: 'error' };
    const match = pickBranchPullRequestMatch(headSnapshot.prs, branch);
    return match === undefined
      ? { status: 'none' }
      : {
          status: 'pr',
          number: match.number,
          url: match.url,
          state: match.state,
          ...(match.headRefName !== undefined
            ? { headRefName: match.headRefName }
            : {}),
        };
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
 * Lists the repo's PRs whose head branch matches `head` (`owner:branch` or
 * `branch`). `gh pr list --head` matches the branch name (`headRefName`)
 * without an `owner:` prefix, so only the branch part is passed to gh.
 */
export async function fetchPullRequestsForHead(
  cwd: string,
  head: string,
  repo?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<HeadPullRequestsSnapshot> {
  const branch = headBranchName(head);
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot || branch === '') return { status: 'error' };
  const childEnv = ghEnv(env);
  const { error, stdout } = await execTrackedGhSubprocess(
    resolveGhBinary(childEnv, gitRoot),
    buildHeadPrListArgs(branch, repo),
    {
      cwd: gitRoot,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      env: childEnv,
    },
  );
  if (error) return { status: 'error' };
  const prs = parseHeadPullRequests(stdout);
  return prs === undefined ? { status: 'error' } : { status: 'ok', prs };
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
  options?: { repo?: string; skipGitRootLookup?: boolean },
): Promise<PullRequestReferenceResolution> {
  const childEnv = ghEnv(env);
  if (options?.repo !== undefined && !isSafeGhRepoArg(options.repo)) {
    return { status: 'error', reason: 'failed' };
  }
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
  // context; callers that already validated cwd confinement can pass
  // skipGitRootLookup so gh never runs with a parent checkout outside the
  // Workspace as its working directory.
  const runDir = options?.skipGitRootLookup ? cwd : (findGitRoot(cwd) ?? cwd);
  const parsed = parsePullRequestViewUrlParts(reference);
  const selector = parsed ? prViewUrlArgs(parsed) : [reference];
  if (!selector || (parsed && options?.repo !== undefined)) {
    return { status: 'error', reason: 'failed' };
  }
  const args = ['pr', 'view', ...selector];
  if (options?.repo !== undefined) {
    args.push('--repo', options.repo);
  }
  args.push('--json', 'number,url,state');
  const { error, stdout } = await execTrackedGhSubprocess(
    resolveGhBinary(childEnv, runDir),
    args,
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
