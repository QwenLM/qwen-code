/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// This module must stay OUT of the serve pre-listen static closure: it
// pulls the SessionService chain (glob et al.) via the core barrel, which
// the fast-path bundle closure check forbids before listen. `run-qwen-serve`
// therefore loads it through a dynamic import(); keep every import here
// static — a dynamic import() of the barrel from inside would make the
// barrel's full namespace live and poison the shared chunk for every
// static barrel importer (ACP agent included).
import type { BoundPromptLanguage } from '@qwen-code/channel-base';
import { existsSync } from 'node:fs';
import {
  readSessionPrsDetailed,
  sameSessionPrActivity,
  toSessionPrInfo,
  updateSessionPrStates,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  fetchGitHubPullRequestIssues,
  isGhRepoUnresolvedMessage,
} from '@qwen-code/qwen-code-core/utils/github-pr-issues.js';
import {
  fetchGitHubPullRequests,
  fetchAttributionRepoKeys,
  terminateAndReapActiveGhSubprocesses,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type {
  FetchGitHubPullRequestIssuesResult,
  FetchGitHubPullRequestsResult,
  SessionPrActivity,
  SessionPrIssue,
  SessionPrState,
} from '@qwen-code/qwen-code-core';
import {
  AONE_MAX_MR_VIEW_CALLS_PER_RUN,
  defaultAoneMrBackend,
  isAoneDetailUrlForRepo,
  resolveAoneWorkspaceRepo,
  type AoneMrBackend,
} from './aone-mrs.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  DaemonDrainingError,
  type SessionArchiveCoordinator,
} from './session-archive.js';
import { invalidateWorkspaceSessionListCache } from './session-list.js';
import { isAllowedPrSelectorHost } from './pr-watch-gh-hosts.js';
import {
  pullRequestKey,
  pullRequestRepoSelector,
  samePullRequest,
} from './session-pr-url.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  claimPrWatchOwnership,
  isPrWatchTransitionSuppressed,
  listPrWatchStateFiles,
  PR_WATCH_SUPPRESS_ALL,
  prWatchFileKey,
  prWatchFilePath,
  prWatchStateFileStem,
  readPrWatchState,
  releaseOwnedPrWatch,
  writePrWatchState,
  PR_WATCH_PENDING_CAP,
  type PrTransitionType,
  type PrWatchClaimResult,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  observeWorkspacePrBindings,
  runPrWatchObservationTick,
  type PrWatchObservationTickDeps,
  prWatchIdentityFromUrl,
  detectPrTransitions,
  normalizeWatchHost,
  type PrWatchViewFailureStreak,
} from './pr-watch-observation.js';
import {
  scanWorkspaceBindings,
  warnDroppedSessionPrSnapshots,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import {
  createPrWatchDrainState,
  PR_WATCH_SHUTDOWN_WAIT_MS,
  runPrWatchDrainTick,
  stopPrWatch,
  type PrWatchDrainDeps,
} from './pr-watch-drain.js';
import {
  createSessionPrFastRefreshScheduler,
  notifyUnknownMergeableStates,
  type ResolvedMergeableHandler,
  type ScheduleBoundSessionPrBindRefresh,
  type UnknownMergeableHandler,
} from './session-pr-fast-refresh.js';

export const DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60_000;
type SessionPrInfo = ReturnType<typeof toSessionPrInfo>;

/**
 * Aggregate deadline for one workspace's capped `mr view` loop. The
 * per-call timeout bounds a single view; this bounds the loop — worst case
 * 25 sequential views x 20s would outrun the sweep interval, and the
 * timer's re-entrancy guard would then pause EVERY workspace's refresh for
 * the whole stall. Once past the deadline the loop stops starting views;
 * the remainder degrades exactly like a per-number failure and the
 * rotating window retries it on later sweeps.
 */
export const AONE_SWEEP_VIEW_BUDGET_MS = 60_000;

/**
 * The slice of {@link SessionArchiveCoordinator} the sweep needs: the
 * per-session shared lane that archive/delete take exclusively, so a sidecar
 * commit and an archive move of the same session never interleave.
 */
export type SessionPrArchiveLane = Pick<
  SessionArchiveCoordinator,
  'runSharedMany'
>;

export interface SessionPrRefreshOptions {
  observePrs?: import('../inbox/collector.js').DaemonInbox['observePrs'];
  /**
   * Serialises each sidecar commit with archive/delete of the same session.
   * Omitted only by callers that own no coordinator (tests); the daemon
   * always passes the app-wide one.
   */
  archiveCoordinator?: SessionPrArchiveLane;
  /**
   * The a1 read backend for Aone workspaces. Tests substitute fakes; the
   * daemon uses {@link defaultAoneMrBackend}.
   */
  aoneBackend?: AoneMrBackend;
  /**
   * Start offset of the capped Aone view window into the pending set. The
   * timer advances it per workspace per sweep, so a pending set larger
   * than the cap is refreshed in consecutive windows instead of starving a
   * fixed prefix. Defaults to 0.
   */
  sweepStart?: number;
  /**
   * Start offset of the rotating fallback-repository window. A workspace
   * that resolves no repository of its own is refreshed against one bound
   * repository per sweep; the timer advances this per workspace so bindings
   * spanning several repositories are all reached instead of starving a
   * fixed prefix. Defaults to 0.
   */
  repoSweepStart?: number;
  /** Injectable clock for the aggregate view budget (tests substitute). */
  now?: () => number;
  /** Daemon log sink for deduped warnings when malformed sidecar fields are dropped. */
  daemonLog?: DaemonLogger;
  /**
   * The PR watch's storage seam. Present only when the watch is enabled, so
   * the listing records each listed PR's state in its watch file and returns
   * the keys it covered. Omitted by every other caller, which keeps the
   * refresh's own behaviour unchanged.
   */
  prWatch?: {
    watchDir: string;
    locks: PathMutexRegistry;
    /**
     * The same set the observation gates views on. The listing write needs it
     * too: it now records transitions, and the drain delivers `pending`
     * without any host check of its own.
     */
    allowedHosts: ReadonlySet<string>;
    /**
     * The same subscription the observation filters on. The listing write is
     * the second producer of transitions, so it must filter identically —
     * otherwise an operator who did not subscribe `state_change` would still
     * receive it from a closure the listing observed first.
     */
    events?: ReadonlySet<PrTransitionType>;
    /** Per-host subscription when the deprecated channel alias is in effect. */
    eventsForHost?: (host: string) => ReadonlySet<PrTransitionType>;
    /** The language the listing write persists its summaries in. */
    language?: BoundPromptLanguage;
    /**
     * State-file stems still holding a pre-switch baseline, shared with the
     * observation so whichever producer refreshes a key first retires it.
     */
    suppressTransitionFiles?: Set<string>;
    log?: (message: string) => void;
  };
  onUnknownMergeable?: UnknownMergeableHandler;
  onMergeableResolved?: ResolvedMergeableHandler;
  /** Cancels in-flight `gh` subprocesses and skips further network fetches. */
  signal?: AbortSignal;
}

/**
 * `QWEN_SESSION_PR_REFRESH_MINUTES`: refresh interval in minutes; `0`
 * disables the sweep. Missing, blank, invalid, sub-minute, and
 * timer-overflowing values fall back to the default.
 */
export function resolveSessionPrRefreshIntervalMs(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env['QWEN_SESSION_PR_REFRESH_MINUTES'];
  // Blank means "unset" in templated env files; Number('') is 0 and would
  // silently disable the sweep.
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
  }
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) {
    return DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
  }
  if (minutes === 0) return undefined;
  // Sub-minute values degenerate into a near-continuous sweep, and once the
  // converted ms exceeds setInterval's 32-bit max Node clamps the delay to
  // 1 ms — turning a "longer" interval into a hot loop.
  if (minutes < 1) return DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
  const ms = minutes * 60_000;
  return ms <= 2 ** 31 - 1 ? ms : DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
}

export interface SessionPrRefreshResult {
  /** Sidecars read (sessions with at least one binding). */
  scanned: number;
  /** Bindings whose state or issue snapshot was rewritten. */
  updated: number;
  /**
   * Aone only: how many unique numbers the view loop actually started this
   * sweep. The timer advances the rotating window by THIS, not the fixed
   * cap — when the aggregate budget truncates the sweep, the next window
   * must pick up where this one stopped, or the truncated tail falls in the
   * gap between consecutive windows and is never revisited. Absent on the
   * GitHub path.
   */
  aoneConsumed?: number;
  /**
   * GitHub only: how many rotation slots this sweep consumed addressing a
   * repository derived from the bindings, because the workspace resolves none
   * of its own. Includes slots skipped because the leg cannot address them
   * (a port-bearing host on the closing-issue leg), so the rotation moves past
   * an unusable entry instead of picking it forever. Absent when the
   * workspace's own repository served the sweep, or nothing needed one.
   */
  fallbackRepoConsumed?: number;
  /**
   * GitHub only: the selector this sweep addressed on the fallback path,
   * whether or not the query succeeded. The timer uses it to re-arm the
   * per-selector failure latch, and to clear a workspace's latches once its
   * own repository serves the sweep again.
   */
  fallbackRepo?: string;
  /**
   * GitHub only: the workspace resolves no repository and no binding URL
   * names one gh may serve, so nothing can refresh its bindings. The timer
   * logs this once per workspace; without it the failure is silent and the
   * badges merely look stale.
   */
  repoUnresolved?: boolean;
  /**
   * GitHub only: the selector and leg whose fallback query did not succeed —
   * the repository is renamed, deleted, unreachable, or the credential lost
   * access. Distinct from `repoUnresolved` (nothing to address) and from a
   * transient failure of the workspace's own repository. The leg matters: a
   * failed listing leaves PR states stale, while a failed closing-issue lookup
   * leaves only the issue snapshot stale and may follow a listing that just
   * refreshed those states. The timer logs once per selector-and-leg, so a dead
   * repository in a rotation does not re-log every time the window returns to
   * it, and an issue-leg failure never claims the states are stale.
   */
  fallbackRepoFailed?: ReadonlyArray<{
    selector: string;
    leg: 'list' | 'issues';
  }>;
  /**
   * GitHub only: the selector and leg whose fallback query succeeded. The timer
   * clears that selector-and-leg's failure latch — and only that one, since a
   * sweep addressing a different repository, or the other leg of the same
   * repository, says nothing about this one.
   */
  fallbackRepoOk?: ReadonlyArray<{ selector: string; leg: 'list' | 'issues' }>;
  /**
   * GitHub only: hosts the trust gate refused while deriving the window. Their
   * bindings stay at their last snapshot with no query, so the timer names them
   * once; without this a refused host beside an allowed one freezes silently.
   */
  ignoredHosts?: readonly string[];
  /**
   * PR keys the slim listing returned this sweep. The timer carries them into
   * the next tick's observation so a closed PR the listing covered leaves the
   * view rotation, while a closed PR outside the listing stays to catch a
   * reopen. Absent on the Aone path and when the listing did not run or failed.
   */
  listedKeys?: ReadonlySet<string>;
}

/**
 * Records what the slim listing already observed, and returns the keys it
 * covered. The listing is an observation of every PR it returns, so its state
 * is recorded without spending a `gh pr view`; the returned keys are what lets
 * the observation drop a closed PR from the view rotation while keeping one the
 * listing did not cover. Only PRs with an active binding get a file — the keys
 * still cover the whole listing.
 *
 * Writes only while this daemon holds the owner record — a non-owner records
 * nothing, exactly as it views nothing — and each write takes the same per-PR
 * lock the observation uses, so a listing write and a view write of one PR
 * cannot interleave. A PR whose file cannot be read is skipped rather than
 * overwritten: the same fail-closed rule the observation applies before it
 * spends a view.
 */
async function recordListedPrStates(
  listed: ReadonlyArray<{
    number: number;
    state: 'open' | 'closed' | 'merged' | 'draft';
    url: string;
  }>,
  prWatch: NonNullable<SessionPrRefreshOptions['prWatch']>,
  boundKeys: ReadonlySet<string>,
  assertGenerationOpen: () => void,
  now: () => number,
): Promise<Set<string>> {
  const keys = new Set<string>();
  const rows: Array<{
    identity: PrWatchIdentity;
    stem: string;
    state: 'open' | 'merged' | 'closed';
    events?: ReadonlySet<PrTransitionType>;
  }> = [];
  for (const pr of listed) {
    const identity = prWatchIdentityFromUrl(pr.url);
    if (!identity) continue;
    const key = prWatchFileKey(identity);
    keys.add(key);
    // Only bound PRs get a watch file. The drain deletes unbound ones on a
    // complete scan, so writing them would create and delete the same files
    // every tick — and log a deletion for each.
    if (!boundKeys.has(key)) continue;
    // The observation refuses to view a non-allowed host, and the drain
    // delivers `pending` with no host check of its own — so writing a
    // transition for one would deliver an event the watch may not observe.
    if (!prWatch.allowedHosts.has(normalizeWatchHost(identity.host))) continue;
    const stem = prWatchStateFileStem(identity);
    const events = isPrWatchTransitionSuppressed(
      prWatch.suppressTransitionFiles,
      stem,
    )
      ? new Set<PrTransitionType>()
      : (prWatch.eventsForHost?.(normalizeWatchHost(identity.host)) ??
        prWatch.events);
    // The watch snapshot has no 'draft' variant — a draft is still open.
    const state = pr.state === 'draft' ? 'open' : pr.state;
    rows.push({ identity, stem, state, events });
  }
  if (rows.length === 0) return keys;
  const log = prWatch.log ?? (() => {});
  if ((await claimPrWatchOwnership(prWatch.watchDir, log)).kind === 'blocked') {
    return keys;
  }
  // This advances the same baseline the observation's slow-view guard reads.
  // Safe because the listing runs after the observation within a tick and
  // ticks never overlap, so it is always the newer observation of the two.
  const observedAt = new Date(now()).toISOString();
  for (const { identity, stem, state, events } of rows) {
    try {
      assertGenerationOpen();
      // This ladder mirrors the one in observeWorkspacePrBindings, which owns
      // the protocol: lock on the watch FILE PATH (not the logical key — that
      // would take a different mutex entry and serialize with nothing), read,
      // skip on a read error, log an invalid file, detect, log a pending
      // overflow, write. Keep those steps in sync with it. The final write
      // deliberately differs: the view path persists the detector's whole
      // state, while a listing is a partial observation and must carry the
      // fields it cannot see (title, headSha, checks) forward from the file.
      await prWatch.locks.runExclusive(
        prWatchFilePath(prWatch.watchDir, identity),
        async () => {
          const existing = await readPrWatchState(prWatch.watchDir, identity);
          if (existing.kind === 'error') {
            log(
              `PR watch: read error for ${existing.filePath}; listing write skipped: ${String(existing.error)}`,
            );
            return;
          }
          if (existing.kind === 'invalid') {
            // Same reason the observation logs it: a lost baseline must stay
            // distinguishable from a PR that simply had no transitions.
            log(
              `PR watch: invalid watch file ${existing.filePath}; listing write re-initialising it`,
            );
          }
          const base =
            existing.kind === 'state' ? existing.state : { pr: identity };
          // The listing is an observation too. When it is the first to see a
          // baselined PR leave open, it must fire the state_change the view
          // would have fired: the write below makes the observation skip that
          // view, and the view is the only other producer of transitions, so
          // without this the closure is recorded as a fait accompli and never
          // delivered. Reuse the detector so the two producers cannot drift.
          // Carrying the previous head/checks forward is what keeps it to
          // state_change alone — no head_change, ci_failure or merge_conflict.
          // A file with no headSha is not baselined and initialises silently,
          // exactly as it does on the view path.
          const detection =
            base.headSha !== undefined
              ? detectPrTransitions(
                  identity,
                  base,
                  {
                    state,
                    headSha: base.headSha,
                    checks: base.checks ?? 'none',
                    partial: true,
                  },
                  observedAt,
                  events,
                  prWatch.language,
                )
              : undefined;
          // Same diagnostic the view path emits: an evicted entry is a lost
          // notification, and without this an operator cannot tell it apart
          // from a transition that never happened.
          if (
            detection &&
            (base.pending?.length ?? 0) + detection.transitions.length >
              PR_WATCH_PENDING_CAP
          ) {
            log(
              `PR watch: pending overflow for ${identity.repo}#${identity.number}; dropping the oldest entries (cap ${PR_WATCH_PENDING_CAP})`,
            );
          }
          // Already-terminal files whose state did not change do not need
          // per-tick rewrites: `merged` skips ordinary observation, `closed`
          // stays covered by `listedKeys`, and the initial terminal write
          // already advanced `observedAt` past any earlier slow view.
          if (
            existing.kind === 'state' &&
            existing.state.state === state &&
            state !== 'open' &&
            existing.state.observedAt !== undefined &&
            (detection?.transitions.length ?? 0) === 0 &&
            (base.pending?.length ?? 0) <= PR_WATCH_PENDING_CAP &&
            (base.headSha !== undefined ||
              !prWatch.suppressTransitionFiles?.has(stem))
          ) {
            return;
          }
          await writePrWatchState(prWatch.watchDir, identity, {
            ...base,
            state,
            observedAt,
            ...(detection?.state.evalState !== undefined
              ? { evalState: detection.state.evalState }
              : {}),
            ...(detection?.state.pending !== undefined
              ? { pending: detection.state.pending }
              : {}),
          });
          // A listing is a partial observation: it carries headSha/checks
          // forward, so it only establishes a baseline when the file had none.
          // Retiring suppression on a carried-forward baseline would let the
          // next view compare the pre-switch head against the current one and
          // replay the gap. Leave that retirement to the view path, which
          // persists the detector's whole state.
          if (base.headSha === undefined) {
            prWatch.suppressTransitionFiles?.delete(stem);
          }
        },
      );
    } catch (error) {
      log(
        `PR watch: listing write failed for ${identity.repo}#${identity.number}: ${String(error)}`,
      );
    }
  }
  return keys;
}

function activityFromWatchState(
  state: PrWatchState,
): SessionPrActivity | undefined {
  if (state.detailObservedAt === undefined) return undefined;
  // Never project historical attention snapshots once the watch itself has
  // observed the PR merged or closed.
  if (state.state !== undefined && state.state !== 'open') return undefined;
  return {
    observedAt: state.detailObservedAt,
    ...(state.inboxAttention && state.inboxAttention.headSha === state.headSha
      ? { inboxAttention: structuredClone(state.inboxAttention) }
      : {}),
    ...(state.commentsObservedAt !== undefined
      ? { commentsObservedAt: state.commentsObservedAt }
      : {}),
    ...(state.headSha !== undefined ? { headSha: state.headSha } : {}),
    ...(state.isDraft !== undefined ? { isDraft: state.isDraft } : {}),
    ...(state.mergeableObserved !== undefined
      ? { mergeable: state.mergeableObserved }
      : {}),
    ...(state.mergeStateStatus !== undefined
      ? { mergeStateStatus: state.mergeStateStatus }
      : {}),
    ...(state.checks !== undefined ? { checks: state.checks } : {}),
    ...(state.failingChecks !== undefined
      ? { failingChecks: [...state.failingChecks] }
      : {}),
    ...(state.failingChecksTotal !== undefined
      ? { failingChecksTotal: state.failingChecksTotal }
      : {}),
    ...(state.pendingChecks !== undefined
      ? { pendingChecks: [...state.pendingChecks] }
      : {}),
    ...(state.pendingChecksTotal !== undefined
      ? { pendingChecksTotal: state.pendingChecksTotal }
      : {}),
    ...(state.reviewDecision !== undefined
      ? { reviewDecision: state.reviewDecision }
      : {}),
    ...(state.approvedBy !== undefined
      ? { approvedBy: [...state.approvedBy] }
      : {}),
    ...(state.approvedByTotal !== undefined
      ? { approvedByTotal: state.approvedByTotal }
      : {}),
    ...(state.changesRequestedBy !== undefined
      ? { changesRequestedBy: [...state.changesRequestedBy] }
      : {}),
    ...(state.changesRequestedByTotal !== undefined
      ? { changesRequestedByTotal: state.changesRequestedByTotal }
      : {}),
    ...(state.latestComment !== undefined
      ? { latestComment: { ...state.latestComment } }
      : {}),
    ...(state.verification !== undefined
      ? { verification: { ...state.verification } }
      : {}),
    ...(state.unresolvedReviewThreads !== undefined
      ? { unresolvedReviewThreads: state.unresolvedReviewThreads }
      : {}),
    ...(state.unresolvedReviewThreadsTruncated === true
      ? { unresolvedReviewThreadsTruncated: true }
      : {}),
    ...(state.unresolvedReviewThreadAuthors !== undefined
      ? {
          unresolvedReviewThreadAuthors:
            state.unresolvedReviewThreadAuthors.map((entry) => ({ ...entry })),
        }
      : {}),
    ...(state.unresolvedReviewThreadAuthorsTotal !== undefined
      ? {
          unresolvedReviewThreadAuthorsTotal:
            state.unresolvedReviewThreadAuthorsTotal,
        }
      : {}),
  };
}

interface WatchBindingProjection {
  state?: SessionPrState;
  activity?: SessionPrActivity;
  headRefName?: string;
  baseRefName?: string;
}

/**
 * Projects a watch snapshot onto a binding, never backwards. After a runtime
 * watch-dir switch the newly selected directory can hold a snapshot older than
 * the sidecar's (a key past the view cap, past the shared deadline, or whose
 * view failed is not re-observed on the switch tick), and publishing it would
 * regress `activity.observedAt`, the latest comment and the head — which the
 * badge then reads as an unacknowledgeable remote update.
 *
 * `previousActivity` is the sidecar's own snapshot: a snapshot that never
 * learned the approvers keeps theirs. With `preserveUnobservedComments` the
 * comment-derived fields this refresh did not observe are kept as well.
 */
async function watchProjectionForBinding(
  url: string,
  prWatch: SessionPrRefreshOptions['prWatch'] | undefined,
  sidecarObservedAt?: string,
  previousActivity?: SessionPrActivity,
  preserveUnobservedComments = false,
): Promise<WatchBindingProjection | undefined> {
  if (!prWatch) return undefined;
  const identity = prWatchIdentityFromUrl(url);
  if (!identity) return undefined;
  const sidecarAt = sidecarObservedAt ? Date.parse(sidecarObservedAt) : NaN;
  return prWatch.locks.runExclusive(
    prWatchFilePath(prWatch.watchDir, identity),
    async () => {
      const read = await readPrWatchState(prWatch.watchDir, identity);
      if (read.kind !== 'state') return undefined;
      const snapshotTime = read.state.detailObservedAt ?? read.state.observedAt;
      if (Number.isFinite(sidecarAt) && snapshotTime !== undefined) {
        const snapshotAt = Date.parse(snapshotTime);
        if (Number.isFinite(snapshotAt) && snapshotAt < sidecarAt) {
          return undefined;
        }
      }
      const activity = activityFromWatchState(read.state);
      let watchHasNewerComments = false;
      if (activity && previousActivity) {
        // Approvers ride the comment query. A snapshot that never learned
        // them (a fresh watch directory, comment reads failing since, or a
        // file written before the field existed) must not erase what the
        // sidecar last stored; one that observed none carries `[]`.
        if (activity.approvedBy === undefined) {
          if (previousActivity.approvedBy !== undefined) {
            activity.approvedBy = [...previousActivity.approvedBy];
          }
          if (
            activity.approvedByTotal === undefined &&
            previousActivity.approvedByTotal !== undefined
          ) {
            activity.approvedByTotal = previousActivity.approvedByTotal;
          }
        }
        if (activity.changesRequestedBy === undefined) {
          if (previousActivity.changesRequestedBy !== undefined) {
            activity.changesRequestedBy = [
              ...previousActivity.changesRequestedBy,
            ];
          }
          if (
            activity.changesRequestedByTotal === undefined &&
            previousActivity.changesRequestedByTotal !== undefined
          ) {
            activity.changesRequestedByTotal =
              previousActivity.changesRequestedByTotal;
          }
        }
        // Verification rides the comment query alongside commentsObservedAt.
        // Keep the entire comment slice at the sidecar's fresher stamp when the
        // watch snapshot's comment observation is strictly older (or absent) so
        // a stale verdict cannot overwrite a fresher one and a second sweep
        // under continued comment-read failures cannot self-certify and drop it.
        const sidecarCommentsAt = previousActivity.commentsObservedAt
          ? Date.parse(previousActivity.commentsObservedAt)
          : NaN;
        const watchCommentsAt = activity.commentsObservedAt
          ? Date.parse(activity.commentsObservedAt)
          : NaN;
        watchHasNewerComments =
          Number.isFinite(watchCommentsAt) &&
          (!Number.isFinite(sidecarCommentsAt) ||
            watchCommentsAt > sidecarCommentsAt);
        const watchHasOlderComments =
          Number.isFinite(sidecarCommentsAt) &&
          (!Number.isFinite(watchCommentsAt) ||
            watchCommentsAt < sidecarCommentsAt);
        if (watchHasOlderComments) {
          if (
            previousActivity.inboxAttention &&
            previousActivity.inboxAttention.headSha === activity.headSha
          ) {
            activity.inboxAttention = structuredClone(
              previousActivity.inboxAttention,
            );
          } else {
            delete activity.inboxAttention;
          }
          activity.commentsObservedAt = previousActivity.commentsObservedAt;
          if (previousActivity.approvedBy !== undefined) {
            activity.approvedBy = [...previousActivity.approvedBy];
          } else {
            delete activity.approvedBy;
          }
          if (previousActivity.approvedByTotal !== undefined) {
            activity.approvedByTotal = previousActivity.approvedByTotal;
          } else {
            delete activity.approvedByTotal;
          }
          if (previousActivity.changesRequestedBy !== undefined) {
            activity.changesRequestedBy = [
              ...previousActivity.changesRequestedBy,
            ];
          } else {
            delete activity.changesRequestedBy;
          }
          if (previousActivity.changesRequestedByTotal !== undefined) {
            activity.changesRequestedByTotal =
              previousActivity.changesRequestedByTotal;
          } else {
            delete activity.changesRequestedByTotal;
          }
          if (previousActivity.latestComment !== undefined) {
            activity.latestComment = { ...previousActivity.latestComment };
          } else {
            delete activity.latestComment;
          }
          if (previousActivity.verification !== undefined) {
            activity.verification = { ...previousActivity.verification };
          } else {
            delete activity.verification;
          }
          if (previousActivity.unresolvedReviewThreads !== undefined) {
            activity.unresolvedReviewThreads =
              previousActivity.unresolvedReviewThreads;
          } else {
            delete activity.unresolvedReviewThreads;
          }
          if (previousActivity.unresolvedReviewThreadsTruncated !== undefined) {
            activity.unresolvedReviewThreadsTruncated =
              previousActivity.unresolvedReviewThreadsTruncated;
          } else {
            delete activity.unresolvedReviewThreadsTruncated;
          }
          if (previousActivity.unresolvedReviewThreadAuthors !== undefined) {
            activity.unresolvedReviewThreadAuthors =
              previousActivity.unresolvedReviewThreadAuthors.map((entry) => ({
                ...entry,
              }));
          } else {
            delete activity.unresolvedReviewThreadAuthors;
          }
          if (
            previousActivity.unresolvedReviewThreadAuthorsTotal !== undefined
          ) {
            activity.unresolvedReviewThreadAuthorsTotal =
              previousActivity.unresolvedReviewThreadAuthorsTotal;
          } else {
            delete activity.unresolvedReviewThreadAuthorsTotal;
          }
        } else if (!watchHasNewerComments) {
          // Equal comment timestamps (or neither carries commentsObservedAt):
          // require a strictly newer comment observation to clear a verdict,
          // and keep the fresher verification.updatedAt when both exist.
          if (
            activity.verification === undefined &&
            previousActivity.verification !== undefined
          ) {
            activity.verification = { ...previousActivity.verification };
          } else if (
            activity.verification !== undefined &&
            previousActivity.verification !== undefined
          ) {
            const prevUpdatedAt = Date.parse(
              previousActivity.verification.updatedAt,
            );
            const nextUpdatedAt = Date.parse(activity.verification.updatedAt);
            if (
              Number.isFinite(prevUpdatedAt) &&
              Number.isFinite(nextUpdatedAt) &&
              prevUpdatedAt > nextUpdatedAt
            ) {
              activity.verification = { ...previousActivity.verification };
            }
          }
          if (
            activity.unresolvedReviewThreads !== undefined &&
            activity.unresolvedReviewThreads ===
              previousActivity.unresolvedReviewThreads &&
            activity.unresolvedReviewThreadAuthors === undefined &&
            previousActivity.unresolvedReviewThreadAuthors !== undefined
          ) {
            activity.unresolvedReviewThreadAuthors =
              previousActivity.unresolvedReviewThreadAuthors.map((entry) => ({
                ...entry,
              }));
            if (
              activity.unresolvedReviewThreadAuthorsTotal === undefined &&
              previousActivity.unresolvedReviewThreadAuthorsTotal !== undefined
            ) {
              activity.unresolvedReviewThreadAuthorsTotal =
                previousActivity.unresolvedReviewThreadAuthorsTotal;
            }
          }
        }
      }
      if (
        activity &&
        previousActivity &&
        preserveUnobservedComments &&
        !watchHasNewerComments
      ) {
        if (activity.commentsObservedAt === undefined) {
          activity.commentsObservedAt = previousActivity.commentsObservedAt;
        }
        if (
          activity.inboxAttention === undefined &&
          previousActivity.inboxAttention &&
          previousActivity.inboxAttention.headSha === activity.headSha
        ) {
          activity.inboxAttention = structuredClone(
            previousActivity.inboxAttention,
          );
        }
        if (activity.latestComment === undefined) {
          activity.latestComment = previousActivity.latestComment;
        }
        if (activity.unresolvedReviewThreads === undefined) {
          activity.unresolvedReviewThreads =
            previousActivity.unresolvedReviewThreads;
          if (
            activity.unresolvedReviewThreads !== undefined &&
            previousActivity.unresolvedReviewThreadAuthors !== undefined
          ) {
            activity.unresolvedReviewThreadAuthors =
              previousActivity.unresolvedReviewThreadAuthors.map((entry) => ({
                ...entry,
              }));
          }
          if (
            activity.unresolvedReviewThreads !== undefined &&
            previousActivity.unresolvedReviewThreadAuthorsTotal !== undefined
          ) {
            activity.unresolvedReviewThreadAuthorsTotal =
              previousActivity.unresolvedReviewThreadAuthorsTotal;
          }
        }
        if (activity.unresolvedReviewThreadsTruncated === undefined) {
          activity.unresolvedReviewThreadsTruncated =
            previousActivity.unresolvedReviewThreadsTruncated;
        }
      }
      return {
        ...(read.state.state !== undefined ? { state: read.state.state } : {}),
        ...(activity ? { activity } : {}),
        // Branch refs outlive the open state: a merged PR's base still names
        // the upstream its stacked children were built on.
        ...(read.state.headRefName !== undefined
          ? { headRefName: read.state.headRefName }
          : {}),
        ...(read.state.baseRefName !== undefined
          ? { baseRefName: read.state.baseRefName }
          : {}),
      };
    },
  );
}

/**
 * A structural repository-resolution failure, as opposed to a transient one:
 * gh found no usable GitHub remote, or there is no checkout at all. Only this
 * class may trigger the binding-derived fallback — a timeout or a network
 * failure must keep the last snapshot and retry the workspace's own
 * repository on the next sweep.
 */
function isStructuralRepoFailure(
  result: FetchGitHubPullRequestsResult | FetchGitHubPullRequestIssuesResult,
): boolean {
  return (
    result.kind === 'not_a_repo' ||
    result.kind === 'repo_unresolved' ||
    (result.kind === 'failed' && isGhRepoUnresolvedMessage(result.message))
  );
}

/**
 * The distinct repositories the bindings needing refresh name, as `gh --repo`
 * selectors, sorted so the rotating window is deterministic across sweeps. A
 * workspace that is not a checkout resolves no repository of its own, and its
 * bindings' URLs are then the only source for an explicit selector.
 *
 * Every host passes `isAllowedPrSelectorHost` before it can reach gh. A binding
 * URL is stored text, and gh sends the credential it holds for whatever host a
 * selector names — an env-supplied `GH_ENTERPRISE_TOKEN` travels to ANY host —
 * so a URL naming a host gh does not serve contributes no selector at all. The
 * gate is the resolve route's, not the watch's optional seam: it applies whether
 * or not any PR-watch event is subscribed.
 */
async function bindingRepoWindow(
  targets: ReadonlyArray<{
    urls: Map<number, string[]>;
    issueEntries: Array<{ number: number; url: string; merged: boolean }>;
  }>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  assertGenerationOpen: () => void,
): Promise<{ allowed: string[]; ignoredHosts: string[] }> {
  const selectors = new Set<string>();
  for (const target of targets) {
    for (const urls of target.urls.values()) {
      for (const url of urls) {
        const selector = pullRequestRepoSelector(url);
        if (selector) selectors.add(selector);
      }
    }
    for (const entry of target.issueEntries) {
      const selector = pullRequestRepoSelector(entry.url);
      if (selector) selectors.add(selector);
    }
  }
  const allowed: string[] = [];
  const ignored = new Set<string>();
  const verdicts = new Map<string, boolean>();
  for (const selector of [...selectors].sort()) {
    const host = selector.slice(0, selector.indexOf('/'));
    let verdict = verdicts.get(host);
    if (verdict === undefined) {
      // Stored text, no request in flight: the workspace's own remote is not
      // a trust source here (a non-GitHub remote would receive gh's
      // enterprise credential every tick).
      // Pass the endpoint host directly (not `normalizeWatchHost`): keeping
      // `www.` distinct on enterprise hosts prevents a configured apex from
      // authorising `www.<appliance>`, where `gh api --hostname` would dial
      // the `www.` host verbatim with `GH_ENTERPRISE_TOKEN`.
      verdict = await isAllowedPrSelectorHost(host, cwd, env, {
        allowWorkspaceRemote: false,
      });
      verdicts.set(host, verdict);
    }
    if (verdict) allowed.push(selector);
    else ignored.add(host);
  }
  assertGenerationOpen();
  // A dropped host is reported even when another binding yielded a selector:
  // otherwise that binding stays frozen for the daemon's lifetime with no
  // query and no log line — the silent freeze this fallback exists to remove.
  return { allowed, ignoredHosts: [...ignored].sort() };
}

/**
 * The portless `host/owner/repo` identity of a selector, matching what
 * `pullRequestKey(url).repo` yields for the same repository. Used to decide
 * whether a binding belongs to the repository this sweep actually addressed.
 */
function selectorRepoKey(selector: string): string {
  const slash = selector.indexOf('/');
  // Identity, not endpoint: `pullRequestKey` folds `www.` and drops the port,
  // so this key must do both to stay comparable with it.
  const host = normalizeWatchHost(
    selector.slice(0, slash).replace(/:\d+$/, ''),
  );
  return `${host}/${selector.slice(slash + 1)}`;
}

/**
 * `gh api` takes no `--repo` and its `--hostname` rejects a port, so the
 * closing-issue leg can only address a portless host. A port-bearing Enterprise
 * selector still serves the listing leg (which refreshes `state`).
 */
function portlessSelector(selector: string | undefined): string | undefined {
  if (selector === undefined) return undefined;
  const host = selector.slice(0, selector.indexOf('/'));
  return host.includes(':') ? undefined : selector;
}

/**
 * The window entry a leg addresses, skipping entries that leg cannot use.
 * `consumed` counts the skipped slots too, so the rotation moves past an
 * unusable entry instead of picking it every sweep and starving the rest.
 */
function pickWindowEntry(
  window: readonly string[],
  start: number,
  usable: (selector: string) => boolean,
): { selector: string; consumed: number } | undefined {
  for (let offset = 0; offset < window.length; offset++) {
    const selector = window[(start + offset) % window.length]!;
    if (usable(selector)) return { selector, consumed: offset + 1 };
  }
  return undefined;
}

/**
 * Refreshes the persisted `state` snapshot of one workspace's PR bindings,
 * and on GitHub the `issues` snapshot (the closing references) too. Only
 * merged is terminal (closed PRs can reopen), so workspaces whose bindings
 * are all merged — with an issue snapshot in place — cost no platform call
 * at all. GitHub workspaces pay one slim `gh pr list --state all` per sweep
 * for states plus one by-number GraphQL lookup for the closing issues
 * (which can change while the PR is open, and which legacy bindings lack);
 * Aone workspaces pay one `a1 repo mr view` per unique pending number (list
 * output carries no state+URL pair, and closed MRs are not listable — a
 * reopen reappears as opened and self-heals). Rewritten in place (order and
 * createdAt preserved).
 */
export async function refreshWorkspaceSessionPrStates(
  runtime: WorkspaceRuntime,
  fetchPullRequests: typeof fetchGitHubPullRequests = fetchGitHubPullRequests,
  options: SessionPrRefreshOptions = {},
): Promise<SessionPrRefreshResult> {
  // The runtime was snapshotted from the registry before this sweep awaited
  // anything; a trust/env replacement or removal closes its generation
  // guard while the sweep is in flight, and a retired generation must not
  // run `gh` with its stale env, commit sidecars, or notify its obsolete
  // bridge — the same guard every REST/ACP binding writer asserts.
  const assertGenerationOpen = (): void =>
    runtime.generationGuard?.assertOpen();
  const sessionService = createWorkspaceRuntimeSessionService(runtime);
  const pendingNumbers: Array<{
    sessionId: string;
    prPath: string;
    active: boolean;
    numbers: number[];
    /** Every stored URL per pending number — the Aone refreshability filter. */
    urls: Map<number, string[]>;
    /** GitHub only: bindings whose issue snapshot is refreshed this sweep. */
    issueEntries: Array<{
      number: number;
      url: string;
      merged: boolean;
      /**
       * The entry's persisted `issuesDropped` marker: `issues` is absent
       * because a malformed snapshot was dropped, not because it was never
       * fetched. Survives sibling writes, and vetoes terminal `issues: []`
       * convergence when the lookup could not answer authoritatively
       * (`cli_unavailable` / `not_a_repo` / `repo_unresolved` / `failed`) or
       * the binding points at a foreign repository. Never on Aone: it has no
       * closing-issues lookup, so its converge branch retires the entry anyway.
       */
      issuesDropped?: boolean;
      /**
       * The sidecar's own snapshot: a watch projection never regresses its
       * time, and keeps the approvers the snapshot never learned.
       */
      activity?: SessionPrActivity;
    }>;
  }> = [];
  let scanned = 0;
  for (const archiveState of ['active', 'archived'] as const) {
    // Sidecar-driven, not transcript-driven: a binding persisted before the
    // session's first flush has no transcript yet, and its state must not
    // stay frozen at bind time.
    for (const sessionId of sessionService.listSessionIdsWithPrSidecar(
      archiveState,
    )) {
      // The sidecar enumeration (unlike listSessions) sees foreign sessions
      // whose sanitized cwds collide onto this chats dir — never rewrite
      // another project's bindings.
      if (
        !(await sessionService.sessionPrSidecarBelongsToCurrentProject(
          sessionId,
          archiveState,
        ))
      ) {
        continue;
      }
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      let sidecar: Awaited<ReturnType<typeof readSessionPrsDetailed>>;
      try {
        sidecar = await readSessionPrsDetailed(prPath);
      } catch {
        continue;
      }
      if (sidecar.status !== 'ok') continue;
      warnDroppedSessionPrSnapshots(
        options.daemonLog,
        sessionId,
        sidecar.droppedSnapshots,
        `${archiveState}:${sessionId}`,
        archiveState,
      );
      const prs = sidecar.prs;
      if (archiveState === 'active')
        options.observePrs?.(runtime, sessionId, prs.map(toSessionPrInfo));
      scanned += 1;
      const pending = prs.filter(
        // Only merged is terminal: closed PRs can be reopened, so they
        // keep participating in the sweep.
        (p) => p.state !== 'merged',
      );
      // Closing references change while a PR is open; a merged binding
      // still needs one lookup when it predates the issue snapshot.
      const issueEntries = prs
        .filter((p) => p.state !== 'merged' || p.issues === undefined)
        .map(({ number, url, state, activity, issuesDropped }) => ({
          number,
          url,
          merged: state === 'merged',
          // Read from the entry, not from this read's drop list: the marker is
          // persisted, so it survives a sibling entry's whole-list write.
          ...(issuesDropped ? { issuesDropped: true } : {}),
          ...(activity ? { activity } : {}),
        }));
      if (pending.length > 0 || issueEntries.length > 0) {
        const urls = new Map<number, string[]>();
        for (const entry of pending) {
          const known = urls.get(entry.number);
          if (known) known.push(entry.url);
          else urls.set(entry.number, [entry.url]);
        }
        pendingNumbers.push({
          sessionId,
          prPath,
          active: archiveState === 'active',
          numbers: pending.map((p) => p.number),
          urls,
          issueEntries,
        });
      }
    }
  }
  if (pendingNumbers.length === 0) return { scanned, updated: 0 };
  if (options.signal?.aborted) return { scanned, updated: 0 };

  assertGenerationOpen();
  // The url rides along with the snapshot: the map is keyed by number, but a
  // binding may point at another repository whose same-numbered PR must
  // never supply this workspace's state or issues.
  const numberToFetch = new Map<
    number,
    {
      state?: SessionPrState;
      url: string;
      issues?: SessionPrIssue[];
      headRefName?: string;
      baseRefName?: string;
    }
  >();
  // Once true, a merged binding lacking a snapshot that no lookup resolved
  // gets a converging empty one, so it leaves the sweep instead of
  // re-entering the lookup forever: the lookup succeeded (the repository
  // does not know the number), it is structurally impossible (no gh, no
  // git root), or the platform has no closing references at all (Aone).
  // A transient failure never converges — the PR may well have references.
  let convergeMerged = false;
  // Set only when the GitHub closing-issues lookup actually answered
  // (`kind === 'ok'`), distinguishing an authoritative NOT_FOUND (converge
  // even a dropped snapshot so a deleted PR does not re-query forever) from
  // unavailable-lookup convergence (`cli_unavailable` / `not_a_repo` /
  // `repo_unresolved` / Aone).
  let lookupAnswered = false;
  // The repository the list query resolved, as a `host/owner/repo` key. A
  // binding outside it (another repository's same-numbered PR) can never
  // resolve here, so it stays out of the lookup — the GitHub twin of the
  // Aone refreshability filter. Unknown (no list result) fails open into
  // the lookup, whose per-alias NOT_FOUND then converges it.
  let repoKey: string | undefined;
  const isForeign = (url: string): boolean =>
    repoKey !== undefined && pullRequestKey(url)?.repo !== repoKey;
  // The repository the closing-issues lookup answered about. gh resolves ONE
  // repo per checkout and uses it for `repo view`, `pr list` and the GraphQL
  // query alike, preferring `upstream` when present: a fork+upstream checkout
  // resolves the parent and reports no `parent` key at all. Only an origin-only
  // fork resolves a repo that is itself a fork, and there the queries cover
  // that fork too. So `resolved` IS the lookup's repo in every layout, while
  // preferring `parent` would attest a repo no query covered. Measured with
  // real gh across all four remote layouts. Resolved lazily: only a marked
  // merged binding needs it.
  let lookupRepoKey: string | undefined;
  // Repo identity alone cannot authorize a terminal stamp: the number must
  // also have been part of the query that answered. An entry filtered out as
  // foreign was never asked about, whatever its repo matches.
  let queriedIssueNumbers: ReadonlySet<number> = new Set<number>();
  const isAttestedSameRepo = (url: string, number: number): boolean =>
    lookupRepoKey !== undefined &&
    queriedIssueNumbers.has(number) &&
    pullRequestKey(url)?.repo === lookupRepoKey;
  const aoneRepo = await resolveAoneWorkspaceRepo(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  let aoneConsumed: number | undefined;
  let listedKeys: Set<string> | undefined;
  let fallbackRepo: string | undefined;
  let fallbackConsumed: number | undefined;
  const fallbackRepoOk: Array<{ selector: string; leg: 'list' | 'issues' }> =
    [];
  const fallbackRepoFailed: Array<{
    selector: string;
    leg: 'list' | 'issues';
  }> = [];
  // Whether the binding-derived window was consulted at all. Separates "this
  // workspace's own repository served the sweep" from "the window was
  // consulted and nothing in it was addressable" — the latter must not
  // converge anything, because no lookup answered for any repository.
  let fallbackWindowConsulted = false;
  // The endpoint the CLOSING-ISSUE leg actually addressed, in the port-KEPT
  // selector spelling. Convergence is scoped to it, not to the listing's and
  // not to the port-stripped identity key: `host/o/r` and `host:8443/o/r` are
  // two endpoints, a port-bearing repository can be listed but never looked
  // up, and an empty snapshot is final.
  let issuesSelector: string | undefined;
  let ignoredHosts: string[] | undefined;
  let repoUnresolved = false;
  if (aoneRepo) {
    // A number whose every stored URL misses the detailUrl shape of THIS
    // repo — a foreign manual binding, a legacy fabricated entry awaiting
    // backfill repair, another repo's same-numbered MR — can never match
    // an attested detailUrl in updateSessionPrStates; viewing it would
    // only burn a capped slot, every sweep, forever.
    const refreshable = new Set<number>();
    for (const target of pendingNumbers) {
      for (const [number, urls] of target.urls) {
        if (refreshable.has(number)) continue;
        if (
          urls.some((url) =>
            isAoneDetailUrlForRepo(aoneRepo.repoPath, number, url),
          )
        ) {
          refreshable.add(number);
        }
      }
    }
    // Aone's global ids are platform-unique, so a number bound by several
    // sessions costs one mr view. The cap bounds one sweep's fan-out, and
    // the window ROTATES: the timer advances sweepStart per workspace per
    // sweep, so a refreshable set larger than the cap is fully refreshed
    // in ceil(size/cap) sweeps instead of starving a fixed prefix. A
    // per-number failure (403/404/timeout) leaves that entry at its last
    // state; the rotation retries it on a later sweep.
    const backend = options.aoneBackend ?? defaultAoneMrBackend;
    const all = [
      ...new Set(pendingNumbers.flatMap((target) => target.numbers)),
    ].filter((number) => refreshable.has(number));
    const start = all.length === 0 ? 0 : (options.sweepStart ?? 0) % all.length;
    const unique = [...all.slice(start), ...all.slice(0, start)].slice(
      0,
      AONE_MAX_MR_VIEW_CALLS_PER_RUN,
    );
    const now = options.now ?? Date.now;
    const deadline = now() + AONE_SWEEP_VIEW_BUDGET_MS;
    let consumed = 0;
    for (const number of unique) {
      // Aggregate budget: stop STARTING views once spent (the view in
      // flight may still finish out its own per-call timeout); the
      // remainder degrades like a per-number failure.
      if (options.signal?.aborted || now() > deadline) break;
      consumed += 1;
      try {
        const view = await backend.view(aoneRepo.repoPath, number);
        if (options.signal?.aborted) break;
        numberToFetch.set(view.number, { state: view.state, url: view.url });
      } catch {
        // Skip this entry; the rotation retries it on a later sweep.
      }
    }
    if (options.signal?.aborted) return { scanned, updated: 0 };
    // Report how far the window got: the timer advances the rotation by
    // this, so a budget-truncated sweep's tail is picked up next sweep
    // instead of falling in the gap between fixed-cap windows.
    aoneConsumed = consumed;
    // Closing references are a GitHub notion; without this a merged Aone
    // binding would keep the workspace pending (one origin resolution per
    // sweep) forever.
    convergeMerged = true;
  } else {
    if (options.signal?.aborted) return { scanned, updated: 0 };
    // A workspace that is not a checkout (an ops or docs directory) resolves
    // no repository: gh answers "no git remotes found" and every binding would
    // stay frozen at its bind-time state forever. The bindings' own URLs name
    // the repository to query instead — one per sweep, on a rotating window so
    // a workspace bound to several repositories reaches them all.
    //
    // Built on first need only: a workspace that resolves its own repository
    // never consults the host gate, so the healthy path pays nothing for this.
    let repoWindow: { allowed: string[]; ignoredHosts: string[] } | undefined;
    const ensureWindow = async (): Promise<{
      allowed: string[];
      ignoredHosts: string[];
    }> => {
      repoWindow ??= await bindingRepoWindow(
        pendingNumbers,
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
        assertGenerationOpen,
      );
      fallbackWindowConsulted = true;
      if (repoWindow.ignoredHosts.length > 0) {
        ignoredHosts = repoWindow.ignoredHosts;
      }
      return repoWindow;
    };
    const repoSweepStart = options.repoSweepStart ?? 0;
    if (pendingNumbers.some((target) => target.numbers.length > 0)) {
      let result = await fetchPullRequests(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
        {
          state: 'all',
          limit: 500,
          slim: true,
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
      if (options.signal?.aborted) return { scanned, updated: 0 };
      if (isStructuralRepoFailure(result)) {
        const window = await ensureWindow();
        if (options.signal?.aborted) return { scanned, updated: 0 };
        const pick = pickWindowEntry(
          window.allowed,
          repoSweepStart,
          () => true,
        );
        if (pick === undefined) repoUnresolved = true;
        else {
          fallbackRepo = pick.selector;
          fallbackConsumed = pick.consumed;
          // Name the addressed repository even when its listing comes back
          // empty, so `isForeign` and the convergence guard below both know
          // which repository this sweep actually spoke to.
          repoKey ??= selectorRepoKey(pick.selector);
          assertGenerationOpen();
          result = await fetchPullRequests(
            runtime.workspaceCwd,
            runtime.env.effectiveEnv,
            {
              state: 'all',
              limit: 500,
              slim: true,
              repo: pick.selector,
              ...(options.signal ? { signal: options.signal } : {}),
            },
          );
          if (options.signal?.aborted) return { scanned, updated: 0 };
          // A named repository that itself cannot be resolved (renamed,
          // deleted, access revoked) is otherwise indistinguishable from a
          // rate limit: nothing written, nothing logged, slot spent.
          if (result.kind !== 'ok') {
            fallbackRepoFailed.push({ selector: pick.selector, leg: 'list' });
          } else {
            fallbackRepoOk.push({ selector: pick.selector, leg: 'list' });
          }
        }
      }
      if (result.kind === 'ok') {
        for (const pr of result.pullRequests) {
          // The sidecar snapshot has no 'draft' variant — a draft is still
          // open.
          numberToFetch.set(pr.number, {
            state: pr.state === 'draft' ? 'open' : pr.state,
            url: pr.url,
            ...(pr.headRefName ? { headRefName: pr.headRefName } : {}),
            ...(pr.baseRefName ? { baseRefName: pr.baseRefName } : {}),
          });
        }
        const sample = result.pullRequests[0]?.url;
        if (sample !== undefined) repoKey = pullRequestKey(sample)?.repo;
        // Only the watch consumes these keys, so a caller without the seam
        // keeps the exact result shape it had before the watch existed.
        if (options.prWatch) {
          // Scanned here rather than at the top of the sweep: only this branch
          // has a listing to record, so an Aone workspace or an empty pending
          // list must not pay for a session-directory scan it discards.
          // The binder set is the shared scan's own answer, not a re-derivation
          // of it: that scan excludes archived, hidden-catalog and unreadable
          // sessions, and the drain deletes a watch file it does not list.
          const watchLog = options.prWatch.log ?? (() => {});
          const bindings: SessionPrBindingSummary[] = [];
          try {
            await scanWorkspaceBindings(runtime, bindings);
          } catch (error) {
            // Unknown binders, not absent ones: write nothing rather than guess.
            watchLog(
              `PR watch: bindings scan failed for ${runtime.workspaceCwd}; listing write skipped: ${String(error)}`,
            );
          }
          const boundKeys = new Set<string>();
          for (const summary of bindings) {
            for (const entry of summary.prs) {
              const identity = prWatchIdentityFromUrl(entry.url);
              if (identity) boundKeys.add(prWatchFileKey(identity));
            }
          }
          listedKeys = await recordListedPrStates(
            result.pullRequests,
            options.prWatch,
            boundKeys,
            assertGenerationOpen,
            options.now ?? Date.now,
          );
        }
      }
    }
    const issueNumbers = [
      ...new Set(
        pendingNumbers.flatMap((target) =>
          target.issueEntries
            .filter((entry) => !isForeign(entry.url))
            .map((entry) => entry.number),
        ),
      ),
    ];
    if (issueNumbers.length > 0 && !options.signal?.aborted) {
      assertGenerationOpen();
      // Preserve the exact call shape the pre-fallback sweep used: three
      // arguments when neither a repository nor a cancellation is named, so a
      // healthy workspace's call is indistinguishable from the old one.
      const callIssues = (numbers: number[], repo?: string) =>
        options.signal === undefined
          ? repo === undefined
            ? fetchGitHubPullRequestIssues(
                runtime.workspaceCwd,
                runtime.env.effectiveEnv,
                numbers,
              )
            : fetchGitHubPullRequestIssues(
                runtime.workspaceCwd,
                runtime.env.effectiveEnv,
                numbers,
                repo,
              )
          : fetchGitHubPullRequestIssues(
              runtime.workspaceCwd,
              runtime.env.effectiveEnv,
              numbers,
              repo,
              { signal: options.signal },
            );
      // Numbers grouped by the port-KEPT selector their binding names. The
      // identity key drops the port, but two spellings are two endpoints: an
      // answer from one must never retire a binding naming the other.
      const numbersBySelector = new Map<string, Set<number>>();
      for (const target of pendingNumbers) {
        for (const entry of target.issueEntries) {
          const selector = pullRequestRepoSelector(entry.url);
          if (selector === undefined) continue;
          let set = numbersBySelector.get(selector);
          if (set === undefined) {
            set = new Set<number>();
            numbersBySelector.set(selector, set);
          }
          set.add(entry.number);
        }
      }
      const scopeTo = (selector: string): number[] => {
        const set = numbersBySelector.get(selector);
        return set === undefined
          ? []
          : issueNumbers.filter((number) => set.has(number));
      };
      // The list leg may already have named this sweep's repository: pass it
      // into the FIRST call, so a workspace that resolves nothing does not pay
      // a second doomed placeholder spawn every tick. A port-bearing selector
      // cannot serve this leg at all (`gh api --hostname` rejects a port), and
      // then the placeholder call is skipped too: the workspace resolves no
      // repository, so `{owner}`/`{repo}` would fail the same way, and the
      // recovery below cannot re-pick because the list leg already consumed
      // this sweep's window slot. This is the listing-leg path only — with
      // nothing pending the list leg never runs, `fallbackRepo` stays
      // undefined, and the recovery below owns the port-bearing case.
      const knownRepo = portlessSelector(fallbackRepo);
      // Defence in depth: the explicit branch below also requires a defined
      // `knownRepo`, so either guard alone already stops a call carrying
      // `repo: undefined`. Keeping both means neither has to be re-derived
      // from the other when one of them changes.
      const knownNumbers = knownRepo === undefined ? [] : scopeTo(knownRepo);
      // Call shape stays three-argument when no repository is named, so a
      // healthy workspace's call is indistinguishable from the pre-fallback one.
      let issuesResult: FetchGitHubPullRequestIssuesResult | undefined;
      let sentIssueNumbers: readonly number[] = [];
      if (knownRepo === undefined && fallbackRepo === undefined) {
        sentIssueNumbers = issueNumbers;
        issuesResult = await callIssues(issueNumbers);
        if (options.signal?.aborted) return { scanned, updated: 0 };
      } else if (knownRepo !== undefined && knownNumbers.length > 0) {
        sentIssueNumbers = knownNumbers;
        issuesResult = await callIssues(knownNumbers, knownRepo);
        if (options.signal?.aborted) return { scanned, updated: 0 };
        issuesSelector = knownRepo;
        if (issuesResult.kind !== 'ok') {
          fallbackRepoFailed.push({ selector: knownRepo, leg: 'issues' });
        } else {
          fallbackRepoOk.push({ selector: knownRepo, leg: 'issues' });
        }
      }
      if (
        knownRepo === undefined &&
        fallbackRepo === undefined &&
        issuesResult !== undefined &&
        isStructuralRepoFailure(issuesResult)
      ) {
        // The merged-only case (nothing pending) never ran the list leg. Skip
        // window entries this leg cannot address (a port-bearing host) and
        // count the skipped slots, so the rotation still moves on.
        const window = await ensureWindow();
        if (options.signal?.aborted) return { scanned, updated: 0 };
        const pick = pickWindowEntry(
          window.allowed,
          repoSweepStart,
          (selector) => portlessSelector(selector) !== undefined,
        );
        if (pick === undefined) {
          // Nothing pending means no listing leg ran, and none will run for
          // these bindings: every one of them is merged. So an unaddressable
          // window here is permanent, whether it is empty (every host
          // refused) or entirely port-bearing (`gh api --hostname` rejects a
          // port). Report it either way, or the doomed placeholder lookup
          // repeats every tick with no diagnostic at all. On the LISTING path
          // a port-bearing window is not unresolvable — that leg serves it —
          // and this block is unreachable there.
          repoUnresolved = true;
        } else {
          fallbackRepo = pick.selector;
          fallbackConsumed = pick.consumed;
          repoKey ??= selectorRepoKey(pick.selector);
          // Only numbers whose binding names this exact endpoint can resolve
          // here; another repository's — or another port's — same-numbered PR
          // would come back NOT_FOUND and spend a lookup that cannot answer.
          const scoped = scopeTo(pick.selector);
          if (scoped.length > 0) {
            assertGenerationOpen();
            sentIssueNumbers = scoped;
            issuesResult = await callIssues(scoped, pick.selector);
            if (options.signal?.aborted) return { scanned, updated: 0 };
            issuesSelector = pick.selector;
            if (issuesResult.kind !== 'ok') {
              fallbackRepoFailed.push({
                selector: pick.selector,
                leg: 'issues',
              });
            } else {
              fallbackRepoOk.push({ selector: pick.selector, leg: 'issues' });
            }
          }
        }
      }
      if (issuesResult?.kind === 'ok') {
        if (options.signal?.aborted) return { scanned, updated: 0 };
        convergeMerged = true;
        lookupAnswered = true;
        // Only a marked merged binding needs the attestation, so the extra
        // resolution stays off the common path.
        if (
          pendingNumbers.some((target) =>
            target.issueEntries.some((e) => e.merged && e.issuesDropped),
          )
        ) {
          if (issuesSelector !== undefined) {
            // The fallback lookup addressed an explicit selector in a
            // workspace that resolves no checkout repo (`fetchAttributionRepoKeys`
            // would return `{}` and veto retirement forever). Attest against
            // that selector and only the numbers actually sent to it.
            lookupRepoKey = selectorRepoKey(issuesSelector);
            queriedIssueNumbers = new Set(sentIssueNumbers);
          } else {
            const keys = options.signal
              ? await fetchAttributionRepoKeys(
                  runtime.workspaceCwd,
                  runtime.env.effectiveEnv,
                  { signal: options.signal },
                )
              : await fetchAttributionRepoKeys(
                  runtime.workspaceCwd,
                  runtime.env.effectiveEnv,
                );
            if (options.signal?.aborted) return { scanned, updated: 0 };
            lookupRepoKey = keys.resolved;
            queriedIssueNumbers = new Set(sentIssueNumbers);
          }
        }
        for (const [number, { url, issues }] of issuesResult.pullRequests) {
          // Both queries resolve the same repository, so a number present
          // in both names one PR; the state (if any) stays from the list
          // query.
          numberToFetch.set(number, {
            ...(numberToFetch.get(number) ?? { url }),
            issues,
          });
        }
      } else if (
        issuesResult !== undefined &&
        (issuesResult.kind === 'cli_unavailable' ||
          issuesResult.kind === 'not_a_repo' ||
          issuesResult.kind === 'repo_unresolved')
      ) {
        convergeMerged = true;
      }
    }
  }

  let updated = 0;
  for (const target of pendingNumbers) {
    const states = new Map<
      number,
      {
        state?: SessionPrState;
        url: string;
        issues?: SessionPrIssue[];
        activity?: SessionPrActivity;
        headRefName?: string;
        baseRefName?: string;
      }
    >();
    for (const number of target.numbers) {
      const fetched = numberToFetch.get(number);
      // Only a number ABSENT from the fetched set is skipped (out of gh's
      // limit window, or beyond this a1 sweep's view cap); a present one
      // is authoritative — including an 'open' that supersedes a stale
      // 'closed' after a reopen.
      if (fetched !== undefined) states.set(number, fetched);
    }
    const extraForeignStates: Array<{
      number: number;
      entry: {
        state?: SessionPrState;
        url: string;
        issues?: SessionPrIssue[];
        activity?: SessionPrActivity;
        headRefName?: string;
        baseRefName?: string;
      };
    }> = [];
    for (const entry of target.issueEntries) {
      const fetched = numberToFetch.get(entry.number);
      if (fetched !== undefined && samePullRequest(fetched.url, entry.url)) {
        // Written under the entry's own url: the sidecar's canonical gate
        // would drop a `/files`-spelled binding's state or snapshot
        // otherwise — the state too, so a lookup outage never leaves such
        // a binding's badge stale. When `fetched` came only from closing-issues
        // for a beyond-window PR (`fetched.state === undefined`), fall back to
        // the watch snapshot's lifecycle state and activity as well.
        const watchProjection = !aoneRepo
          ? await watchProjectionForBinding(
              entry.url,
              options.prWatch,
              entry.activity?.observedAt,
              entry.activity,
            )
          : undefined;
        const resolvedState = fetched.state ?? watchProjection?.state;
        const resolvedActivity =
          resolvedState === undefined || resolvedState === 'open'
            ? watchProjection?.activity
            : undefined;
        states.set(entry.number, {
          // The listing is the fresher source and wins where it carries refs;
          // a beyond-window PR resolved only by closing-issues has none, so
          // the watch snapshot fills the gap. Spreading `fetched` last keeps
          // that priority without a per-field conditional.
          ...(watchProjection?.headRefName
            ? { headRefName: watchProjection.headRefName }
            : {}),
          ...(watchProjection?.baseRefName
            ? { baseRefName: watchProjection.baseRefName }
            : {}),
          ...fetched,
          url: entry.url,
          ...(resolvedState !== undefined ? { state: resolvedState } : {}),
          ...(resolvedActivity ? { activity: resolvedActivity } : {}),
        });
      } else if (
        entry.merged &&
        (convergeMerged || isForeign(entry.url)) &&
        (!fallbackWindowConsulted ||
          pullRequestRepoSelector(entry.url) === undefined ||
          (issuesSelector !== undefined &&
            pullRequestRepoSelector(entry.url) === issuesSelector &&
            lookupAnswered)) &&
        !(
          entry.issuesDropped &&
          // Aone has no closing-issues lookup at all; its converge branch
          // exists to retire merged bindings, so the marker must not veto it.
          aoneRepo === undefined &&
          (!lookupAnswered || !isAttestedSameRepo(entry.url, entry.number))
        )
      ) {
        // No lookup will ever snapshot this merged binding; an empty
        // snapshot (renders as none) retires it from the sweep. An entry
        // carrying the persisted dropped-issues marker skips that terminal
        // stamp whenever the lookup did not answer authoritatively or the URL
        // is foreign — but still converges when `kind === 'ok'` confirms the
        // repo has no such PR, avoiding endless 5-minute GraphQL lookups.
        // Open ones stay pending for their state anyway.
        //
        // Once the binding-derived window has been consulted, an empty
        // snapshot is FINAL: the entry leaves `issueEntries` and the window
        // for good. So it may only be written for the repository the
        // closing-issue leg actually addressed — never for another repository
        // of the rotation whose turn has not come, and never for a repository
        // some later tick could still address, and only once that endpoint
        // actually ANSWERED: `convergeMerged` is also set for a failed lookup
        // (repo_unresolved / cli_unavailable), so stamping `issues: []` for a
        // repository that was merely addressed would certify "closes no issues"
        // forever from a query that never answered — while the timer reports
        // the snapshot as kept. A URL that names no repository at all is the
        // exception: no window slot can ever name it either, so
        // holding it pending would pay a doomed lookup every tick forever
        // where the pre-fallback sweep retired it once. A workspace whose own
        // repository served the sweep never consults the window and keeps the
        // pre-existing rule.
        states.set(entry.number, { url: entry.url, issues: [] });
      } else if (!entry.merged && !aoneRepo) {
        // Foreign-repo or beyond-limit GitHub PR (including when this
        // workspace's repo also has a different PR sharing the same number).
        // Propagate whatever lifecycle state the watch observed — including
        // `open` after a reopen — and attach activity only when open.
        const watchProjection = await watchProjectionForBinding(
          entry.url,
          options.prWatch,
          entry.activity?.observedAt,
          entry.activity,
        );
        if (
          watchProjection &&
          (watchProjection.state !== undefined ||
            watchProjection.activity !== undefined)
        ) {
          const isOpen =
            watchProjection.state === undefined ||
            watchProjection.state === 'open';
          const update = {
            url: entry.url,
            ...(watchProjection.state !== undefined
              ? { state: watchProjection.state }
              : {}),
            ...(isOpen && watchProjection.activity
              ? { activity: watchProjection.activity }
              : {}),
            ...(watchProjection.headRefName
              ? { headRefName: watchProjection.headRefName }
              : {}),
            ...(watchProjection.baseRefName
              ? { baseRefName: watchProjection.baseRefName }
              : {}),
          };
          const occupied = states.get(entry.number);
          if (occupied && !samePullRequest(occupied.url, entry.url)) {
            extraForeignStates.push({ number: entry.number, entry: update });
          } else {
            states.set(entry.number, update);
          }
        }
      }
    }
    if (states.size === 0 && extraForeignStates.length === 0) continue;
    const commit = async (): Promise<number> => {
      const commitOpts = {
        assertCanCommit: () => {
          assertGenerationOpen();
          // Belt and braces under the archive lane: a sidecar that vanished
          // between the queued read and this commit step (a delete that
          // took no lane) must not be resurrected by the write.
          if (!existsSync(target.prPath)) {
            throw new Error(
              `session PR sidecar vanished during refresh: ${target.prPath}`,
            );
          }
        },
      };
      let count = 0;
      if (states.size > 0) {
        count += await updateSessionPrStates(target.prPath, states, commitOpts);
      }
      for (const extra of extraForeignStates) {
        count += await updateSessionPrStates(
          target.prPath,
          new Map([[extra.number, extra.entry]]),
          commitOpts,
        );
      }
      if (count && target.active && options.observePrs) {
        const committed = await readSessionPrsDetailed(target.prPath).catch(
          () => undefined,
        );
        if (committed?.status === 'ok')
          options.observePrs(
            runtime,
            target.sessionId,
            committed.prs.map(toSessionPrInfo),
          );
      }
      return count;
    };
    try {
      // The archive lane is what makes the existence check above sufficient:
      // archive/delete hold the session's exclusive lane across their
      // renames, so while this commit holds the shared lane neither can
      // move the transcript or sidecar out from under the atomic write.
      updated += await (options.archiveCoordinator
        ? options.archiveCoordinator.runSharedMany([target.sessionId], commit)
        : commit());
      notifyUnknownMergeableStates(
        target.sessionId,
        states,
        extraForeignStates,
        options.onUnknownMergeable,
        options.onMergeableResolved,
      );
    } catch (error) {
      // A draining daemon accepts no further session maintenance — stop the
      // sweep instead of failing every remaining target one by one.
      if (error instanceof DaemonDrainingError) throw error;
      // One unwritable (or archiving) sidecar must not starve the rest of
      // the sweep; the next tick picks it up.
    }
  }
  if (updated > 0) {
    // Same pairing as every other binding write in this feature: the
    // sidebar refetch is catalog-version-gated and the live-state payload
    // carries no `prs`, so a silent sidecar rewrite would leave stale
    // badges until an unrelated catalog change or a reload. Never notify a
    // retired generation's bridge: its successor owns the catalog now.
    assertGenerationOpen();
    invalidateWorkspaceSessionListCache({
      runtimeBaseDir: runtime.sessionRuntimeBaseDir,
      workspaceCwd: runtime.workspaceCwd,
      archiveStates: ['active', 'archived'],
    });
    runtime.bridge.markSessionCatalogChanged();
  }
  return {
    scanned,
    updated,
    aoneConsumed,
    ...(fallbackConsumed !== undefined
      ? { fallbackRepoConsumed: fallbackConsumed }
      : {}),
    ...(fallbackRepo !== undefined ? { fallbackRepo } : {}),
    ...(repoUnresolved ? { repoUnresolved: true } : {}),
    ...(fallbackRepoFailed.length > 0 ? { fallbackRepoFailed } : {}),
    // Each outcome names its leg, so a listing failure and an issue-leg
    // success on one selector are two distinct facts: the timer latches and
    // re-arms them separately, and one leg answering never makes the other
    // leg's failed query re-loggable.
    ...(fallbackRepoOk.length > 0 ? { fallbackRepoOk } : {}),
    ...(ignoredHosts !== undefined ? { ignoredHosts } : {}),
    ...(listedKeys !== undefined ? { listedKeys } : {}),
  };
}

export type RefreshBoundSessionPrResult =
  | { kind: 'ok'; pr: SessionPrInfo; rateLimited?: boolean }
  | {
      kind: 'error';
      status: 400 | 403 | 404 | 409 | 503;
      code: string;
      message: string;
      retryable: boolean;
    };

function formatPrWatchOwnerBlockedMessage(
  claim: Extract<PrWatchClaimResult, { kind: 'blocked' }>,
): string {
  if (claim.ownerPid !== undefined) {
    return `The PR watch is owned by another daemon (PID ${claim.ownerPid}); stop that daemon or try again later.`;
  }
  if (claim.unverifiedOwner) {
    return 'The PR watch has an unverified owner record from a previous boot or another host; check the daemon log for recovery steps.';
  }
  return 'The PR watch lock could not be claimed; check the daemon log and try again later.';
}

function sessionPrRefreshError(
  status: 400 | 403 | 404 | 409 | 503,
  code: string,
  message: string,
): RefreshBoundSessionPrResult {
  return {
    kind: 'error',
    status,
    code,
    message,
    retryable: status === 503,
  };
}

/**
 * Observe and publish exactly one persisted binding. The caller serializes
 * this with periodic work and owns any in-flight request coalescing.
 */
export async function refreshBoundSessionPr(
  runtime: WorkspaceRuntime,
  sessionId: string,
  prNumber: number,
  options: {
    archiveCoordinator?: SessionPrArchiveLane;
    prWatch: PrWatchObservationTickDeps;
    intervalMs?: number;
    onClaimed: () => void;
    signal?: AbortSignal;
    suppressTransitionFiles?: Set<string>;
    viewFailures?: Map<string, PrWatchViewFailureStreak>;
    automatic?: boolean;
    observePrs?: SessionPrRefreshOptions['observePrs'];
    now?: () => number;
  },
): Promise<RefreshBoundSessionPrResult> {
  const service = createWorkspaceRuntimeSessionService(runtime);
  let location = await service.getSessionLocation(sessionId);
  if (
    location === undefined &&
    options.automatic &&
    runtime.bridge.hasSessionOrPendingRegistration(sessionId)
  ) {
    location = 'active';
  }
  if (location === 'conflict' || location === undefined) {
    return sessionPrRefreshError(
      404,
      'session_not_found',
      'The session does not exist in the selected workspace.',
    );
  }
  const prPath = service.getPrSessionPathForArchiveState(sessionId, location);
  const sidecar = await readSessionPrsDetailed(prPath);
  if (sidecar.status === 'absent') {
    return sessionPrRefreshError(
      404,
      'pr_not_bound',
      'The session does not have this pull request binding.',
    );
  }
  if (sidecar.status !== 'ok') {
    return sessionPrRefreshError(
      503,
      'session_pr_sidecar_unavailable',
      'The session PR bindings could not be read; the previous snapshot was kept.',
    );
  }
  const candidates = sidecar.prs.filter((pr) => pr.number === prNumber);
  if (candidates.length !== 1) {
    return sessionPrRefreshError(
      404,
      'pr_not_bound',
      'Pull request number is not bound to this session.',
    );
  }
  const binding = candidates[0]!;
  const identity = prWatchIdentityFromUrl(binding.url);
  if (!identity) {
    return sessionPrRefreshError(
      400,
      'pr_refresh_unsupported',
      'Only GitHub pull request bindings support on-demand refresh.',
    );
  }
  if (!options.prWatch.allowedHosts.has(normalizeWatchHost(identity.host))) {
    return sessionPrRefreshError(
      403,
      'pr_host_not_allowed',
      'The pull request host is not allowed for daemon GitHub access.',
    );
  }
  if (binding.state === 'merged') {
    return sessionPrRefreshError(
      409,
      'pr_terminal',
      'Merged pull requests are terminal and are not refreshed on demand.',
    );
  }

  const claim = await claimPrWatchOwnership(
    options.prWatch.watchDir,
    options.prWatch.log,
  );
  if (claim.kind === 'blocked') {
    return sessionPrRefreshError(
      503,
      'pr_watch_owner_blocked',
      formatPrWatchOwnerBlockedMessage(claim),
    );
  }
  options.onClaimed();
  if (options.signal?.aborted) {
    return sessionPrRefreshError(
      503,
      'pr_refresh_stopped',
      'The daemon is stopping; the previous snapshot was kept.',
    );
  }

  const now = options.now ?? Date.now;
  let commentsObserved = false;
  const rateLimitedScopes = new Set<string>();
  const observation = await observeWorkspacePrBindings(
    [
      {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        prs: [binding],
      },
    ],
    {
      watchDir: options.prWatch.watchDir,
      locks: options.prWatch.locks,
      allowedHosts: options.prWatch.allowedHosts,
      eventsForHost: options.prWatch.eventsForHost,
      env: runtime.env.effectiveEnv,
      viewPullRequest: options.prWatch.viewPullRequest,
      viewFailures: options.automatic ? options.viewFailures : undefined,
      viewActionsJobFailure: options.prWatch.viewActionsJobFailure,
      viewWorkflowRunSupplements: options.prWatch.viewWorkflowRunSupplements,
      resolveSelfComments: options.prWatch.resolveSelfComments,
      ...(options.prWatch.viewCommentActivity
        ? { viewCommentActivity: options.prWatch.viewCommentActivity }
        : {}),
      ...(options.prWatch.language
        ? { language: options.prWatch.language }
        : {}),
      assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
      now,
      log: options.prWatch.log,
    },
    {
      ...(options.suppressTransitionFiles
        ? { suppressTransitionFiles: options.suppressTransitionFiles }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      rateLimitedScopes,
      intervalMs: options.intervalMs ?? DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS,
      onCommentsObserved: () => {
        commentsObserved = true;
      },
    },
  );
  let terminalWatchProjection: WatchBindingProjection | undefined;
  if (observation.observed !== 1) {
    if (observation.failed === 0 && !options.signal?.aborted) {
      const existingWatch = await readPrWatchState(
        options.prWatch.watchDir,
        identity,
      );
      if (
        existingWatch.kind === 'state' &&
        existingWatch.state.state === 'merged'
      ) {
        terminalWatchProjection = { state: 'merged' };
      }
    }
    if (!terminalWatchProjection) {
      return sessionPrRefreshError(
        503,
        'pr_view_unavailable',
        'A fresh pull request view could not be observed; the previous snapshot was kept.',
      );
    }
  }
  // An explicit user refresh that succeeded clears any periodic backoff streak
  // so subsequent background sweeps also resume immediately.
  if (!options.automatic && !rateLimitedScopes.size) {
    options.viewFailures?.delete(prWatchFileKey(identity));
  }

  const projection =
    terminalWatchProjection ??
    (await watchProjectionForBinding(
      binding.url,
      options.prWatch,
      binding.activity?.observedAt,
      binding.activity,
      !commentsObserved,
    ));
  const nextState = projection?.state ?? binding.state ?? 'open';
  if (!projection?.state || (nextState === 'open' && !projection.activity)) {
    return sessionPrRefreshError(
      503,
      'pr_projection_unavailable',
      'The observed pull request snapshot could not be safely projected.',
    );
  }
  const assertCanCommit = (): void => {
    runtime.generationGuard?.assertOpen();
    if (!existsSync(prPath)) {
      throw new Error('session PR sidecar vanished during refresh');
    }
  };
  const commit = async (): Promise<number> =>
    updateSessionPrStates(
      prPath,
      new Map([
        [
          prNumber,
          {
            url: binding.url,
            state: nextState,
            activity: nextState === 'open' ? projection.activity : null,
            ...(projection.headRefName
              ? { headRefName: projection.headRefName }
              : {}),
            ...(projection.baseRefName
              ? { baseRefName: projection.baseRefName }
              : {}),
          },
        ],
      ]),
      { assertCanCommit },
    );
  const updated = options.archiveCoordinator
    ? await options.archiveCoordinator.runSharedMany([sessionId], commit)
    : await commit();
  const committed = await readSessionPrsDetailed(prPath);
  const pr =
    committed.status === 'ok'
      ? committed.prs.find(
          (candidate) =>
            candidate.number === prNumber &&
            samePullRequest(candidate.url, binding.url),
        )
      : undefined;
  const alreadyCommitted =
    pr !== undefined &&
    (nextState === 'open'
      ? pr.state === 'open' &&
        sameSessionPrActivity(pr.activity, projection.activity)
      : pr.state === nextState && !pr.activity);
  if (updated !== 1 && !alreadyCommitted) {
    return sessionPrRefreshError(
      503,
      'pr_refresh_not_committed',
      'The fresh pull request snapshot was not committed; the previous snapshot was kept.',
    );
  }

  if (updated === 1) {
    runtime.generationGuard?.assertOpen();
    invalidateWorkspaceSessionListCache({
      runtimeBaseDir: runtime.sessionRuntimeBaseDir,
      workspaceCwd: runtime.workspaceCwd,
      archiveStates: ['active', 'archived'],
    });
    runtime.bridge.markSessionCatalogChanged();
  }
  if (!pr) {
    return sessionPrRefreshError(
      503,
      'pr_refresh_readback_failed',
      'The committed pull request snapshot could not be read back.',
    );
  }
  if (
    updated &&
    location === 'active' &&
    committed.status === 'ok' &&
    !runtime.generationGuard?.closed
  ) {
    options.observePrs?.(
      runtime,
      sessionId,
      committed.prs.map(toSessionPrInfo),
    );
  }
  return {
    kind: 'ok',
    pr: toSessionPrInfo(pr),
    ...(rateLimitedScopes.size ? { rateLimited: true } : {}),
  };
}

/**
 * Low-frequency daemon sweep that keeps bound PR states fresh. Runs off the
 * session-list polling path (its own timer), unref'd so it never keeps the
 * process alive, and the first run is delayed to stay out of boot's way.
 * Returns undefined when disabled via `QWEN_SESSION_PR_REFRESH_MINUTES=0`.
 */
export function startSessionPrRefreshTimer(deps: {
  observePrs?: SessionPrRefreshOptions['observePrs'];
  workspaceRegistry: WorkspaceRegistry;
  daemonLog?: DaemonLogger;
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Resolved per tick (not at start) because the daemon parks the
   * coordinator on the serve app, which is built after this timer starts.
   */
  getArchiveCoordinator?: () => SessionPrArchiveLane | undefined;
  /**
   * Test seam: the a1 backend handed to each sweep. The daemon omits it
   * (the sweep then uses {@link defaultAoneMrBackend}); tests substitute a
   * fake to observe the rotating view window without a live a1.
   */
  aoneBackend?: AoneMrBackend;
  /**
   * Test seam: the clock handed to each sweep's aggregate-budget deadline.
   * The daemon omits it (the sweep then uses Date.now); tests substitute a
   * controllable clock to drive budget truncation at the timer level.
   */
  now?: () => number;
  /**
   * Resolved per tick for the daemon PR-state watch observation. Once the watch
   * modules load, `resolvePrWatchDeps` always provides observation deps (using
   * an isolated `pr-watch-ui/` directory with an empty event set when no prompt
   * events are subscribed, and the shared `pr-watch/` directory when prompt
   * delivery is active). `drainEnabled` and `getPrDrainDeps` gate prompt
   * delivery independently.
   */
  getPrWatchDeps?: () => PrWatchObservationTickDeps | undefined;
  /**
   * Resolved per tick for the daemon PR-state watch delivery drain (master
   * §4/§5). The daemon parks the admission, restore, bindings-scan and
   * self-push access on the serve app; returns undefined when `drainEnabled` is
   * false so unsubscribed daemons never drain or wake sessions.
   */
  getPrDrainDeps?: () => PrWatchDrainDeps | undefined;
  /**
   * Test seam forcing the watch off (`false`). Absent or `true` runs UI
   * observation whenever `getPrWatchDeps` provides deps, while prompt delivery
   * remains independently gated by `drainEnabled` / `getPrDrainDeps`.
   */
  observationEnabled?: boolean;
  /**
   * Optional lightweight lifecycle hook for attributing background ticks in
   * daemon event-loop stall diagnostics.
   */
  trackBackgroundTask?: (name: string) => () => void;
}):
  | {
      dispose(): void;
      stopWatch(): Promise<void>;
      whenIdle(): Promise<void>;
      drainNow(workspaceCwd: string, sessionId?: string): Promise<void>;
      isRefreshAvailable(): boolean;
      refreshNow(
        runtime: WorkspaceRuntime,
        sessionId: string,
        prNumber: number,
      ): Promise<RefreshBoundSessionPrResult>;
      scheduleBindRefresh?: ScheduleBoundSessionPrBindRefresh;
    }
  | undefined {
  const intervalMs = resolveSessionPrRefreshIntervalMs(deps.env ?? process.env);
  if (intervalMs === undefined) return undefined;
  // Rotating Aone view-window offset per workspace: each sweep advances the
  // start by however many views the sweep actually STARTED (not the fixed
  // cap), so a pending set larger than the cap is fully refreshed over
  // consecutive sweeps, and a budget-truncated sweep's tail is picked up by
  // the next window instead of falling in the gap between fixed-cap
  // windows. Kept monotonic (not mod'd here) — the sweep reduces it modulo
  // the live set size itself, so a shrinking set never skews the rotation.
  const aoneSweepOffsets = new Map<string, number>();
  // Rotating fallback-repository offset per workspace: a workspace that
  // resolves no repository of its own is refreshed against one bound
  // repository per sweep, so the window advances like the Aone one.
  const fallbackRepoOffsets = new Map<string, number>();
  // Workspaces already warned about an unresolvable repository. Cleared by a
  // sweep that resolves one, so a workspace that regains a remote warns again
  // if it later loses it — and a permanent condition logs once, not every tick.
  const repoUnresolvedWarned = new Set<string>();
  // Per-workspace sets of `<selector>\0<leg>` that were addressed and could
  // not be queried: a rotation that succeeds against a DIFFERENT repository
  // says nothing about this one, so only that selector-and-leg's own success
  // re-arms it. Keyed by workspace cwd so pruning and clearing never need
  // composite prefix scans.
  const fallbackRepoFailedWarned = new Map<string, Set<string>>();
  // Last warned refused-host list (`ignored.join(',')`) per workspace cwd, so
  // a changed set warns again while an unchanged one stays quiet.
  const ignoredHostsWarned = new Map<string, string>();
  // Rotating GitHub view-window offset per workspace for the PR-state watch
  // observation, and a tick counter that rotates the workspace order so a
  // persistent deadline overrun starves no workspace (master design §1).
  const githubSweepOffsets = new Map<string, number>();
  // The observation runs before the refresh, so the keys one tick's listing
  // produced are consumed by the next tick's observation. Kept per workspace
  // for the same reason the view offsets are.
  const listedKeysByWorkspace = new Map<string, ReadonlySet<string>>();
  // Consecutive failed-view streaks, kept across ticks so a PR the daemon's
  // gh cannot read warns once after two failures and again only after a
  // successful view resets the streak.
  const prWatchViewFailures = new Map<string, PrWatchViewFailureStreak>();
  let watchSeam: NonNullable<SessionPrRefreshOptions['prWatch']> | undefined;
  let watchTickCount = 0;
  // Retained binding rows, in-flight marks and restore slots for the delivery
  // drain, kept across ticks (master §4/§5).
  const prDrainState = createPrWatchDrainState();
  // Set only once a gated path actually claimed the watch — the tick's
  // observation block (when `claimed === true`) or an on-demand drain — so
  // shutdown and dir-switch cleanup never target a directory owned by another
  // daemon or touch a watch seam while no deps are provisioned.
  let activeWatchDir: string | undefined;
  let lastWatchDir: string | undefined;
  // State-file stems that still hold a pre-switch baseline after a runtime
  // watchDir switch. Suppression is per key, not per tick: a view cap, the
  // shared deadline or a failed view can leave keys unrefreshed on the switch
  // tick, and those keys must stay silent until their own first refresh.
  let pendingSwitchFiles: Set<string> | undefined;
  /** The directory `pendingSwitchFiles` was computed for; undefined = unbound. */
  let pendingSwitchDir: string | undefined;
  let running = false;
  let tickRunning = false;
  const inFlightRefreshes = new Map<
    WorkspaceRuntime,
    Map<string, Promise<RefreshBoundSessionPrResult>>
  >();
  // Latched by stopWatch so an on-demand drain cannot claim the watch
  // directory after the owner record has been handed back.
  let stopped = false;
  let disposed = false;
  let stopWatchPromise: Promise<void> | undefined;
  const shutdownController = new AbortController();
  const isDraining = (): boolean =>
    disposed || stopped || shutdownController.signal.aborted;
  const fastRefresh = createSessionPrFastRefreshScheduler({
    refreshBoundPr: (r, id, n) => refreshNow(r, id, n, true),
    isRuntimeCurrent: (r) =>
      !r.generationGuard?.closed &&
      deps.workspaceRegistry.listAll().includes(r),
    isDraining,
  });
  // The observation holds the owner record for the whole tick, and the drain
  // state cannot see that phase, so shutdown waits on the tick itself too.
  const tickWaiters = new Set<() => void>();
  const tickIdle = (): Promise<void> =>
    running
      ? new Promise<void>((resolve) => {
          tickWaiters.add(resolve);
        })
      : Promise.resolve();
  const waitIdle = async (): Promise<void> => {
    while (running || tickRunning) await tickIdle();
  };
  const waitTickBounded = async (timeoutMs: number): Promise<void> => {
    if (!running && !tickRunning) return;
    let timerHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        waitIdle(),
        new Promise<void>((resolve) => {
          timerHandle = setTimeout(resolve, timeoutMs);
          timerHandle.unref?.();
        }),
      ]);
    } finally {
      if (timerHandle !== undefined) clearTimeout(timerHandle);
    }
  };
  const tick = async (): Promise<void> => {
    if (tickRunning || isDraining()) return;
    tickRunning = true;
    let endTask: (() => void) | undefined;
    try {
      while (running) await tickIdle();
      if (isDraining()) return;
      running = true;
      endTask = deps.trackBackgroundTask?.('pr-refresh-tick');
      // Anchor the watch deadline at the tick start (master §1).
      const tickStart = (deps.now ?? Date.now)();
      // Resolved per tick, not carried: a tick whose watch deps have gone away
      // must not keep writing watch files through the previous tick's seam.
      watchSeam = undefined;
      const archiveCoordinator = deps.getArchiveCoordinator?.();
      const live = deps.workspaceRegistry.listAll();
      const liveCwds = new Set(live.map((r) => r.workspaceCwd));
      // Daemon PR-state watch observation (master design §1). It runs BEFORE
      // the state refresh so the observation gets the tick-start deadline
      // window even when the refresh is slow: a refresh that outruns half the
      // interval would otherwise leave the observation no time and starve
      // every workspace's views. UI observation runs whenever `getPrWatchDeps`
      // provides deps (including when no prompt transition events are
      // subscribed, in which case `drainEnabled` is false, observation uses a
      // workspace-scoped directory `serve/pr-watch-ui/<hash>`, and no
      // transitions are recorded or delivered). The workspace order rotates per tick so a
      // persistent deadline overrun starves no workspace; the untrusted
      // primary is included for views only (its env resolver runs no gh in
      // the checkout).
      if (deps.observationEnabled !== false) {
        const watchDeps = deps.getPrWatchDeps?.();
        if (watchDeps) {
          const dirSwitched =
            lastWatchDir !== undefined && lastWatchDir !== watchDeps.watchDir;
          if (
            dirSwitched &&
            activeWatchDir !== undefined &&
            activeWatchDir !== watchDeps.watchDir
          ) {
            const dirToRelease = activeWatchDir;
            activeWatchDir = undefined;
            await releaseOwnedPrWatch(
              dirToRelease,
              () =>
                activeWatchDir !== dirToRelease &&
                deps.getPrWatchDeps?.()?.watchDir !== dirToRelease,
            );
          }
          // The pending set belongs to ONE directory. Recompute whenever the
          // selected directory is not the one it was computed for — including
          // switching back after a failed enumeration, where `lastWatchDir`
          // never advanced and `dirSwitched` alone would leave the previous
          // directory's wildcard swallowing every key here.
          if (
            (dirSwitched || pendingSwitchFiles !== undefined) &&
            pendingSwitchDir !== watchDeps.watchDir
          ) {
            // Every file already in the new directory carries a baseline this
            // daemon did not observe, so each one owes a silent refresh. Files
            // created after the switch baseline fresh and need no suppression.
            try {
              pendingSwitchFiles = new Set(
                (await listPrWatchStateFiles(watchDeps.watchDir)).map((name) =>
                  name.slice(0, -'.json'.length),
                ),
              );
              pendingSwitchDir = watchDeps.watchDir;
            } catch (error) {
              // An unreadable directory must neither crash the tick nor fall
              // open: suppress every key here, and leave the set unbound so the
              // next tick retries this directory and any switch recomputes.
              pendingSwitchFiles = new Set([PR_WATCH_SUPPRESS_ALL]);
              pendingSwitchDir = undefined;
              process.stderr.write(
                `[serve] PR watch: failed to list ${watchDeps.watchDir} after a watch-dir switch; suppressing transitions until it can be listed: ${String(error)}\n`,
              );
            }
          }
          lastWatchDir = watchDeps.watchDir;
          watchSeam = {
            watchDir: watchDeps.watchDir,
            locks: watchDeps.locks,
            allowedHosts: watchDeps.allowedHosts,
            eventsForHost: watchDeps.eventsForHost,
            ...(watchDeps.language ? { language: watchDeps.language } : {}),
            ...(pendingSwitchFiles
              ? { suppressTransitionFiles: pendingSwitchFiles }
              : {}),
            // Without this the seam's `log` is a declared-and-read field with
            // no setter, and every listing-write refusal stays silent — the
            // claim's contract is that a blocked outcome is always logged.
            ...(watchDeps.log ? { log: watchDeps.log } : {}),
          };
          const watchWorkspaces = live.filter((r) => r.trusted || r.primary);
          // `listAll()` omits every non-active entry, so a draining or
          // transitioning workspace's bindings are unknown, not absent. Share
          // the same coverage guard between observation-only pruning and drain.
          const coveragePartial = deps.workspaceRegistry
            .listAllEntries()
            .some(
              (entry) => entry.state !== 'active' || !entry.current?.runtime,
            );
          const rotation = watchTickCount % Math.max(watchWorkspaces.length, 1);
          const ordered = [
            ...watchWorkspaces.slice(rotation),
            ...watchWorkspaces.slice(0, rotation),
          ];
          watchTickCount += 1;
          try {
            await runPrWatchObservationTick(ordered, watchDeps, {
              intervalMs,
              sweepOffsets: githubSweepOffsets,
              listedKeysByWorkspace,
              viewFailures: prWatchViewFailures,
              deadline: tickStart + intervalMs / 2,
              coveragePartial,
              ...(pendingSwitchFiles
                ? { suppressTransitionFiles: pendingSwitchFiles }
                : {}),
              onClaimed: () => {
                activeWatchDir = watchDeps.watchDir;
              },
              signal: shutdownController.signal,
            });
          } catch (error) {
            if (error instanceof DaemonDrainingError) return;
            // A failed observation tick must not starve the state refresh,
            // but log it: every other failure path in the watch logs, and a
            // tick that throws every tick would otherwise be invisible while
            // the watch is enabled.
            process.stderr.write(
              `[serve] PR watch observation tick failed: ${String(error)}\n`,
            );
          }
          if (shutdownController.signal.aborted) return;
          for (const cwd of [...githubSweepOffsets.keys()]) {
            if (!liveCwds.has(cwd)) githubSweepOffsets.delete(cwd);
          }
          for (const cwd of [...listedKeysByWorkspace.keys()]) {
            if (!liveCwds.has(cwd)) listedKeysByWorkspace.delete(cwd);
          }
          // Delivery drain (master §4/§5): runs after the observation so it
          // can deliver the transitions this tick detected. Behind the same
          // deps-presence gate as the observation, so with no subscription it
          // is inert. Restores run off-tick inside the drain.
          const drainDeps = deps.getPrDrainDeps?.();
          if (drainDeps) {
            try {
              await runPrWatchDrainTick(
                ordered,
                drainDeps,
                prDrainState,
                coveragePartial,
              );
            } catch (error) {
              if (error instanceof DaemonDrainingError) return;
              process.stderr.write(
                `[serve] PR watch drain tick failed: ${String(error)}\n`,
              );
            }
          }
        }
      }
      for (const runtime of live) {
        if (shutdownController.signal.aborted) return;
        if (!runtime.trusted) continue;
        const sweepStart = aoneSweepOffsets.get(runtime.workspaceCwd) ?? 0;
        try {
          const result = await refreshWorkspaceSessionPrStates(
            runtime,
            undefined,
            {
              archiveCoordinator,
              observePrs: deps.observePrs,
              sweepStart,
              repoSweepStart:
                fallbackRepoOffsets.get(runtime.workspaceCwd) ?? 0,
              aoneBackend: deps.aoneBackend,
              now: deps.now,
              daemonLog: deps.daemonLog,
              signal: shutdownController.signal,
              ...(watchSeam
                ? {
                    prWatch: watchSeam,
                    onUnknownMergeable: fastRefresh.unknownHandlerFor(runtime),
                    onMergeableResolved:
                      fastRefresh.resolvedHandlerFor(runtime),
                  }
                : {}),
            },
          );
          // Only trusted workspaces are refreshed, so the untrusted primary
          // never contributes keys. Its closed PRs therefore stay in the view
          // rotation — more views, never a missed reopen.
          if (result.listedKeys !== undefined) {
            listedKeysByWorkspace.set(runtime.workspaceCwd, result.listedKeys);
          } else {
            listedKeysByWorkspace.delete(runtime.workspaceCwd);
          }
          // Both rotated windows report what they consumed — Aone view slots
          // and the GitHub fallback repository — so advance that workspace's
          // own offset by it. A path that reports nothing leaves its offset
          // unmoved, and the next tick retries the same window.
          if (result.aoneConsumed !== undefined) {
            aoneSweepOffsets.set(
              runtime.workspaceCwd,
              sweepStart + result.aoneConsumed,
            );
          }
          if (result.fallbackRepoConsumed !== undefined) {
            fallbackRepoOffsets.set(
              runtime.workspaceCwd,
              (fallbackRepoOffsets.get(runtime.workspaceCwd) ?? 0) +
                result.fallbackRepoConsumed,
            );
          }
          if (result.repoUnresolved) {
            if (!repoUnresolvedWarned.has(runtime.workspaceCwd)) {
              repoUnresolvedWarned.add(runtime.workspaceCwd);
              process.stderr.write(
                `[serve] PR state refresh: ${runtime.workspaceCwd} resolves no GitHub repository and no bound PR URL names one gh may serve; bound PR states stay at their last snapshot.\n`,
              );
            }
          } else {
            repoUnresolvedWarned.delete(runtime.workspaceCwd);
          }
          for (const { selector, leg } of result.fallbackRepoFailed ?? []) {
            const detail = `${selector}\0${leg}`;
            let warned = fallbackRepoFailedWarned.get(runtime.workspaceCwd);
            if (!warned?.has(detail)) {
              if (!warned) {
                warned = new Set<string>();
                fallbackRepoFailedWarned.set(runtime.workspaceCwd, warned);
              }
              warned.add(detail);
              process.stderr.write(
                leg === 'list'
                  ? `[serve] PR state refresh: ${selector}, derived from ${runtime.workspaceCwd}'s bindings, could not be queried; its bound PR states stay at their last snapshot.\n`
                  : `[serve] PR state refresh: the closing-issue snapshot for ${selector}, derived from ${runtime.workspaceCwd}'s bindings, could not be refreshed; its bound PRs keep their last issue snapshot.\n`,
              );
            }
          }
          for (const { selector, leg } of result.fallbackRepoOk ?? []) {
            // Only this selector-and-leg's own success re-arms its latch: the
            // other leg of the same repository is a separate fact.
            const warned = fallbackRepoFailedWarned.get(runtime.workspaceCwd);
            if (warned) {
              warned.delete(`${selector}\0${leg}`);
              if (warned.size === 0) {
                fallbackRepoFailedWarned.delete(runtime.workspaceCwd);
              }
            }
          }
          if (result.fallbackRepo === undefined) {
            // The workspace's own repository served the sweep (or nothing
            // needed a derived one): every derived-repository latch is stale.
            fallbackRepoFailedWarned.delete(runtime.workspaceCwd);
          }
          const ignored = result.ignoredHosts;
          if (ignored !== undefined && ignored.length > 0) {
            const summary = ignored.join(',');
            if (ignoredHostsWarned.get(runtime.workspaceCwd) !== summary) {
              ignoredHostsWarned.set(runtime.workspaceCwd, summary);
              process.stderr.write(
                `[serve] PR state refresh: ${runtime.workspaceCwd} binds PRs on ${ignored.join(', ')}, which gh is not configured to serve; those bindings get no query and stay at their last snapshot.\n`,
              );
            }
          } else {
            ignoredHostsWarned.delete(runtime.workspaceCwd);
          }
        } catch (error) {
          // A draining daemon rejects every workspace the same way.
          if (error instanceof DaemonDrainingError) return;
          // A single workspace's failure (including a generation retired
          // mid-sweep) must not starve the rest. Leave its offset unmoved
          // so the next tick retries the same window.
        }
      }
      // Prune per-workspace state for workspaces no longer in the registry
      // (removed or never Aone): the daemon runs indefinitely, so an entry per
      // ever-seen cwd would grow without bound.
      for (const cwd of [...aoneSweepOffsets.keys()]) {
        if (!liveCwds.has(cwd)) aoneSweepOffsets.delete(cwd);
      }
      for (const cwd of [...fallbackRepoOffsets.keys()]) {
        if (!liveCwds.has(cwd)) fallbackRepoOffsets.delete(cwd);
      }
      for (const cwd of [...repoUnresolvedWarned]) {
        if (!liveCwds.has(cwd)) repoUnresolvedWarned.delete(cwd);
      }
      for (const cwd of [...fallbackRepoFailedWarned.keys()]) {
        if (!liveCwds.has(cwd)) fallbackRepoFailedWarned.delete(cwd);
      }
      for (const cwd of [...ignoredHostsWarned.keys()]) {
        if (!liveCwds.has(cwd)) ignoredHostsWarned.delete(cwd);
      }
    } finally {
      endTask?.();
      running = false;
      tickRunning = false;
      for (const resolve of tickWaiters) resolve();
      tickWaiters.clear();
    }
  };
  const first = setTimeout(() => void tick(), FIRST_RUN_DELAY_MS);
  first.unref();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  const stopTimers = (): void => {
    clearTimeout(first);
    clearInterval(timer);
    fastRefresh.dispose();
  };
  const dispose = (): void => {
    disposed = true;
    stopTimers();
  };
  const refreshNow = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
    automatic = false,
  ): Promise<RefreshBoundSessionPrResult> => {
    const disabled = (): RefreshBoundSessionPrResult =>
      sessionPrRefreshError(
        503,
        'pr_refresh_disabled',
        'On-demand PR refresh is unavailable in this daemon configuration.',
      );
    if (deps.observationEnabled === false || isDraining()) return disabled();
    let forRuntime = inFlightRefreshes.get(runtime);
    if (!forRuntime) {
      forRuntime = new Map();
      inFlightRefreshes.set(runtime, forRuntime);
    }
    const key = `${automatic ? 'automatic' : 'manual'}\0${sessionId}\0${prNumber}`;
    const existing = forRuntime.get(key);
    if (existing) return existing;
    const target = forRuntime;
    const promise = (async (): Promise<RefreshBoundSessionPrResult> => {
      while (running) await tickIdle();
      if (isDraining()) return disabled();
      const watchDeps = deps.getPrWatchDeps?.();
      if (!watchDeps || deps.observationEnabled === false) return disabled();
      if (
        (lastWatchDir !== undefined && lastWatchDir !== watchDeps.watchDir) ||
        (activeWatchDir !== undefined && activeWatchDir !== watchDeps.watchDir)
      ) {
        return sessionPrRefreshError(
          503,
          'pr_watch_dir_changing',
          'The PR watch directory is changing; retry after the next observation tick.',
        );
      }
      running = true;
      const endTask = deps.trackBackgroundTask?.('pr-refresh-manual');
      try {
        const res = await refreshBoundSessionPr(runtime, sessionId, prNumber, {
          archiveCoordinator: deps.getArchiveCoordinator?.(),
          prWatch: watchDeps,
          intervalMs,
          onClaimed: () => {
            activeWatchDir = watchDeps.watchDir;
          },
          signal: shutdownController.signal,
          ...(pendingSwitchFiles
            ? { suppressTransitionFiles: pendingSwitchFiles }
            : {}),
          viewFailures: prWatchViewFailures,
          automatic,
          observePrs: deps.observePrs,
          now: deps.now,
        });
        if (!automatic)
          fastRefresh.observeRefreshResult(runtime, sessionId, prNumber, res);
        return res;
      } finally {
        endTask?.();
        running = false;
        for (const resolve of tickWaiters) resolve();
        tickWaiters.clear();
      }
    })();
    target.set(key, promise);
    try {
      return await promise;
    } finally {
      if (target.get(key) === promise) {
        target.delete(key);
        if (target.size === 0) inFlightRefreshes.delete(runtime);
      }
    }
  };
  return {
    dispose,
    whenIdle: waitIdle,
    /**
     * Stop the PR watch in the order master §2 requires: stop the timer, let
     * the in-flight observation, restores and admissions settle, then release
     * the owner record. A daemon that never ran the gated block has nothing to
     * stop and reads no seam, so the off state stays inert through shutdown too.
     * Any refresh tick still running after the graceful wait is aborted and its
     * `gh` subprocesses are terminated and reaped so nothing survives across a
     * daemon shutdown or `execve()` restart.
     */
    stopWatch(): Promise<void> {
      if (stopWatchPromise) return stopWatchPromise;
      stopped = true;
      stopWatchPromise = (async () => {
        const hasWatchWork =
          activeWatchDir !== undefined ||
          (prDrainState.isBusy?.() ?? false) ||
          (running &&
            deps.observationEnabled !== false &&
            deps.getPrWatchDeps !== undefined);
        if (!hasWatchWork) {
          stopTimers();
          shutdownController.abort();
          await waitTickBounded(PR_WATCH_SHUTDOWN_WAIT_MS);
          await terminateAndReapActiveGhSubprocesses();
          return;
        }
        await stopPrWatch({
          state: prDrainState,
          watchDir: () => activeWatchDir,
          stopTimer: stopTimers,
          waitForTick: waitIdle,
          log: (message) => process.stderr.write(`[serve] ${message}\n`),
        });
        shutdownController.abort();
        if (running) {
          await waitTickBounded(2_000);
        }
        await terminateAndReapActiveGhSubprocesses();
      })();
      return stopWatchPromise;
    },
    isRefreshAvailable(): boolean {
      return (
        deps.observationEnabled !== false &&
        !isDraining() &&
        Boolean(deps.getPrWatchDeps?.())
      );
    },
    refreshNow,
    scheduleBindRefresh: fastRefresh.scheduleOnBind,
    /**
     * Deliver a just-restored session's pending transitions without waiting for
     * the next tick (design §2). Runs on this timer's own drain state: a second
     * state would not see the in-flight marks and could deliver twice.
     *
     * Coverage is declared partial on purpose. Every watched workspace the
     * registry lists is scanned, but `listAll()` omits non-active entries, so a
     * draining or transitioning workspace's bindings are unknown rather than
     * absent — a complete-looking scan would delete the watch file of a PR
     * whose only binder lives there. Partial suppresses that unbound-delete
     * branch only: the stale age-out still runs, but its window is seven days
     * while a bound file's `lastBoundAt` is refreshed within one tick of
     * `PR_WATCH_LAST_BOUND_REFRESH_MS` (6 hours, 1/28 of the horizon) on the
     * full tick, so it cannot fire for a workspace the tick still sees.
     */
    async drainNow(workspaceCwd: string, sessionId?: string): Promise<void> {
      // Prompt drain stays gated by explicit subscription (`getPrDrainDeps`
      // returns undefined when `drainEnabled` is false), so with no
      // subscription a resume never delivers from watch files a previous
      // owner left behind.
      if (deps.observationEnabled === false) return;
      const drainDeps = deps.getPrDrainDeps?.();
      if (!drainDeps) return;
      const runtime = deps.workspaceRegistry
        .listAll()
        .find((candidate) => candidate.workspaceCwd === workspaceCwd);
      // Same trust filter as the tick's watch workspaces: an untrusted
      // non-primary is never observed, so it must not be drained on demand
      // either — the ledger would run git in its checkout.
      if (!runtime || !(runtime.trusted || runtime.primary)) return;
      // This drain claims the owner record too, and the first tick is a minute
      // away, so shutdown has to learn about the claim here as well. Otherwise
      // stopWatch takes its "nothing to stop" return, never waits for the
      // restores dispatched below, and leaves a record a successor reads as
      // held by a live pid — its whole watch stays inert until this process
      // dies. `runPrWatchDrainTick` increments `activeTicks` synchronously
      // before awaiting the claim, so `stopWatch`'s `isBusy` guard covers the
      // window until `onClaimed` assigns `activeWatchDir`.
      if (stopped) return;
      // This session was just restored, so a Gone mark an earlier archive or
      // worktree loss left for it is stale. Without clearing it the drain keeps
      // filtering the recipient out until the rejoin horizon expires, and the
      // resume this hook exists for delivers nothing.
      if (sessionId !== undefined) prDrainState.gone.delete(sessionId);
      // Recipient selection and the persisted `delivered` ring are global across
      // workspaces, and coveragePartial gates only the delete/drop branches —
      // never the delivery decision. Driving this with the resumed workspace
      // alone would hide a more recent binder in another workspace, deliver to
      // a lower-priority one, and record the key as delivered, permanently
      // consuming the transition the leader is owed. So the rows must be as
      // complete as the periodic tick's, while the trust gate above still
      // decides whether this resume may drain at all.
      const watched = deps.workspaceRegistry
        .listAll()
        .filter((candidate) => candidate.trusted || candidate.primary);
      const endTask = deps.trackBackgroundTask?.('pr-watch-drain');
      try {
        await runPrWatchDrainTick(
          watched,
          drainDeps,
          prDrainState,
          true,
          () => {
            // Record ownership once the async claim succeeds (mirrors
            // observation's onClaimed guard; `stopWatch` relies on `isBusy`
            // while the claim is in flight and reads `activeWatchDir` after).
            activeWatchDir = drainDeps.watchDir;
          },
        );
      } finally {
        endTask?.();
      }
    },
  };
}

export function installSessionPrRefreshLocals(
  locals: Record<string, unknown>,
  options: {
    getTimer: () => ReturnType<typeof startSessionPrRefreshTimer>;
    handle: ReturnType<typeof startSessionPrRefreshTimer>;
    daemonLog?: Pick<DaemonLogger, 'warn'>;
    depsReady: Promise<void>;
    isCurrentGeneration: () => boolean;
  },
): Promise<void> {
  locals['prWatchDrainNow'] = (workspaceCwd: string, sessionId?: string) => {
    void options
      .getTimer()
      ?.drainNow(workspaceCwd, sessionId)
      .catch((error: unknown) => {
        options.daemonLog?.warn(
          `PR watch resume drain failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  };
  let depsSettled = false;
  const scheduleBindRefresh = options.handle?.scheduleBindRefresh
    ? (r: WorkspaceRuntime, id: string, n: number) => {
        const invoke = () => {
          if (!options.isCurrentGeneration()) return;
          options.getTimer()?.scheduleBindRefresh?.(r, id, n);
        };
        if (depsSettled) invoke();
        else void options.depsReady.then(invoke, () => undefined);
      }
    : undefined;
  if (scheduleBindRefresh && options.isCurrentGeneration()) {
    locals['scheduleBoundSessionPrBindRefresh'] = scheduleBindRefresh;
  }
  return options.depsReady.then(() => {
    depsSettled = true;
    if (!options.isCurrentGeneration()) return;
    Object.assign(locals, {
      sessionPrRefreshBoot: undefined,
      sessionPrRefreshBound: options.handle
        ? Object.assign(
            (r: WorkspaceRuntime, id: string, n: number) =>
              options.handle!.refreshNow(r, id, n),
            { isAvailable: () => options.handle!.isRefreshAvailable() },
          )
        : undefined,
      scheduleBoundSessionPrBindRefresh: scheduleBindRefresh,
    });
  });
}
