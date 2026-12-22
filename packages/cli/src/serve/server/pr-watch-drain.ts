/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { ciFailureKey } from '@qwen-code/channel-github/pr-ci-failure';
import {
  DEFAULT_BOUND_ROLE_GUIDANCE_BY_LANGUAGE,
  resolveBoundActionTemplate,
  renderBoundActionTemplate,
  buildBoundEventPrompt,
  type BoundActionValues,
  type BoundPromptLanguage,
} from '@qwen-code/channel-base/bound-session-prompt';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  detectAutofixHotspotCollisions,
  type AutofixFleetCollisionGroupSummary,
  type AutofixHotspotPrTarget,
} from './autofix-hotspot-conflict.js';
import {
  prWatchIdentityFromUrl,
  targetEndpointHost,
} from './pr-watch-observation.js';
import {
  AUTOFIX_MUTEX_TRANSITION_TYPES,
  shouldSuppressForActiveAutofixWatch,
  type AutofixWatchLookupCache,
} from './pr-watch-autofix-mutex.js';
import { verificationHeadMatches } from './pr-watch-evaluator.js';
import { DaemonDrainingError } from './session-archive.js';
import {
  claimPrWatchOwnership,
  deletePrWatchState,
  parsePrWatchState,
  PR_WATCH_DELIVERED_CAP,
  prWatchFilePath,
  readPrWatchState,
  releaseOwnedPrWatch,
  writePrWatchState,
  type PrWatchIdentity,
  type PrWatchPendingEntry,
  type PrWatchRoleGroup,
  type PrWatchState,
  type PrTransitionType,
} from './pr-watch-store.js';

/** Pending entries older than this are dropped with a log line (master §5). */
export const PR_WATCH_PENDING_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** The deletion horizon matches the pending age limit (master §2). */
export const PR_WATCH_UNBOUND_AGE_MS = PR_WATCH_PENDING_AGE_MS;
/**
 * Minimum elapsed time before a no-op drain refreshes `lastBoundAt`. Far below
 * the 7-day `PR_WATCH_UNBOUND_AGE_MS` horizon so bound files stay safe during
 * partial scans without rewriting every watch file on every tick.
 */
export const PR_WATCH_LAST_BOUND_REFRESH_MS = 6 * 60 * 60 * 1000;
/** Retained rows kept across partial scans, oldest dropped first (master §4). */
export const PR_WATCH_MAX_PARTIAL_RETAINED = 1024;
/** Dormant restores started without waiting, at most this many at once. */
export const PR_WATCH_MAX_CONCURRENT_RESTORES = 4;
/** A Gone recipient is excluded for this long before it rejoins (master §4). */
export const PR_WATCH_GONE_REJOIN_MS = 60 * 60 * 1000;

const ROLE_GROUPS: readonly PrWatchRoleGroup[] = [
  'review',
  'verify',
  'fix',
  'untyped',
];

export type PrWatchWakeOutcome =
  | { kind: 'restored'; release: () => Promise<void> }
  | { kind: 'gone' }
  | { kind: 'unavailable' };

export interface PrWatchRecipient {
  sessionId: string;
  workspaceCwd: string;
  role?: 'review' | 'verify' | 'fix';
  url: string;
}

/**
 * The provenance line, per language. The summary is not here: it was rendered
 * in the detection language by the observation and is passed through.
 */
const DRAIN_PROVENANCE: Readonly<Record<BoundPromptLanguage, string>> = {
  en: 'Detected by the daemon PR-state watch.',
  zh: '由 daemon PR 状态监视检测。',
};

export interface PrWatchDrainDeps {
  hasAutofixOwner?: (pr: PrWatchIdentity) => Promise<boolean>;
  watchDir: string;
  locks: PathMutexRegistry;
  scanBindings: (
    runtime: WorkspaceRuntime,
  ) => Promise<{ bindings: SessionPrBindingSummary[]; partial: boolean }>;
  resolveRuntime: (workspaceCwd: string) => WorkspaceRuntime | undefined;
  isSessionLive: (runtime: WorkspaceRuntime, sessionId: string) => boolean;
  wakeSession: (
    sessionId: string,
    workspaceCwd: string,
  ) => Promise<PrWatchWakeOutcome>;
  admitPrompt: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    promptText: string,
    idempotencyKey: string,
  ) => Promise<{ deduplicated: boolean }>;
  strictCheckout?: (recipient: PrWatchRecipient) => Promise<string | undefined>;
  readPushedHeads: (
    recipient: PrWatchRecipient,
  ) => Promise<ReadonlySet<string> | undefined>;
  /**
   * The templates for one entry's type on its PR's host. Undefined keeps the
   * legacy single winner; a map — possibly empty — selects role-aware
   * delivery. An empty map means no role subscribed that type.
   */
  actionsForEvent?: (
    type: PrTransitionType,
    host: string,
  ) => ReadonlyMap<string, string> | undefined;
  wakeDormant?: boolean;
  /**
   * The language of the envelope, role guidance and provenance this drain
   * composes. Absent means English. The transition summary is unaffected: it
   * was persisted in the detection language by the observation.
   */
  language?: BoundPromptLanguage;
  /**
   * Optional daemon central PR watch driver (Slice 3). When supplied, handles
   * merged-PR closeout and, when `isEnabled()` is true, routes actionable
   * transitions and review deltas through the global concurrency gate.
   */
  autofixCentralDriver?: {
    isEnabled(): boolean;
    isSessionGone?(sessionId: string): boolean;
    updateHotspotCollisions?(
      groupKeyByPrKey: ReadonlyMap<string, string>,
      collisionGroups: readonly AutofixFleetCollisionGroupSummary[],
    ): void;
    handlePrWatchState(observation: {
      strict?: boolean;
      state: PrWatchState;
      recipient: {
        sessionId: string;
        workspaceCwd: string;
        url: string;
        worktreePath?: string;
      };
      pending: readonly PrWatchPendingEntry[];
    }): Promise<{
      handledPendingKeys: Set<string>;
      deferredPendingKeys?: Set<string>;
      suppressedPendingKeys?: Set<string>;
    }>;
  };
  /**
   * Whether the operator's actual PR watch subscription included `type` on
   * `host`. Closeout-only opt-in forces `state_change` observation without a
   * prompt subscription, so entries it forced must not reach the legacy path.
   */
  isEventSubscribed?: (type: PrTransitionType, host: string) => boolean;
  /** Optional resolver for a session's dedicated worktree path (used for post-merge closeout). */
  resolveSessionWorktreePath?: (
    recipient: PrWatchRecipient,
  ) => string | undefined | Promise<string | undefined>;
  /**
   * Optional predicate returning true when an active `/autofix-pr` watch owns
   * repair-oriented reactions for this PR. Suppresses `fix` / `untyped`
   * deliveries for repair/review/comment transitions while leaving independent
   * `review` / `verify` roles and lifecycle terminal events intact.
   */
  isAutofixWatchActive?: (
    pr: PrWatchIdentity,
    candidateWorkspaceCwds?: readonly string[],
  ) => boolean | Promise<boolean>;
  /** Cleared after the tick so autofix lookups do not outlive the observation+drain pair. */
  autofixLookupCache?: Pick<AutofixWatchLookupCache, 'clear'>;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * The in-flight mark. `admitted` distinguishes a restore/admission still
 * running (false) from an admission whose recording write failed (true): a
 * later drain retries only the write for an admitted mark, never re-resolving
 * or re-admitting the key (master §5).
 */
export interface PrWatchInFlightMark {
  sessionId: string;
  admitted: boolean;
  group: PrWatchRoleGroup | null;
}

export interface PrWatchDrainState {
  retained: Map<string, SessionPrBindingSummary>;
  inFlight: Map<string, PrWatchInFlightMark>;
  restoring: Set<string>;
  /** Recipients with a permanent Gone outcome, sessionId -> excluded-at ms. */
  gone: Map<string, number>;
  /**
   * Resolves once no tick and no restore is in flight, so a shutting-down
   * owner can release its record without a successor overlapping it. An
   * admitted mark left by a failed recording write is NOT in-flight work — it
   * is a retry the next owner performs — so it never holds this open.
   * Unbounded on purpose: the caller bounds it, since only the caller knows
   * its shutdown deadline.
   */
  idle: () => Promise<void>;
  /** Whether a drain tick or off-tick restore is currently in flight. */
  isBusy?: () => boolean;
}

interface PrWatchDrainLiveness {
  activeTicks: number;
  waiters: Set<() => void>;
}

/** Kept out of the public state so only this module can settle it. */
const drainLiveness = new WeakMap<PrWatchDrainState, PrWatchDrainLiveness>();

function livenessOf(state: PrWatchDrainState): PrWatchDrainLiveness {
  let liveness = drainLiveness.get(state);
  if (!liveness) {
    liveness = { activeTicks: 0, waiters: new Set() };
    drainLiveness.set(state, liveness);
  }
  return liveness;
}

function settleIfIdle(state: PrWatchDrainState): void {
  const liveness = drainLiveness.get(state);
  if (!liveness || liveness.activeTicks > 0 || state.restoring.size > 0) return;
  for (const resolve of liveness.waiters) resolve();
  liveness.waiters.clear();
}

export function createPrWatchDrainState(): PrWatchDrainState {
  const state: PrWatchDrainState = {
    retained: new Map(),
    inFlight: new Map(),
    restoring: new Set(),
    gone: new Map(),
    idle: () =>
      new Promise<void>((resolve) => {
        const liveness = livenessOf(state);
        if (liveness.activeTicks === 0 && state.restoring.size === 0) {
          resolve();
          return;
        }
        liveness.waiters.add(resolve);
      }),
    isBusy: () => {
      const liveness = livenessOf(state);
      return liveness.activeTicks > 0 || state.restoring.size > 0;
    },
  };
  livenessOf(state);
  return state;
}

export interface PrWatchDrainResult {
  claimed: boolean;
  delivered: number;
  dropped: number;
  deleted: number;
}

/**
 * Default bound on the shutdown wait. This is the only thing keeping `close()`
 * finite: `closeOnce` gives app drains no deadline of their own, and its
 * `DEFAULT_CLOSE_TIMEOUT_MS` bounds the listener close, which runs concurrently
 * with the drains. Kept equal to that 5s so shutdown stays ~5s rather than
 * becoming additive — raising it silently lengthens every daemon shutdown.
 */
export const PR_WATCH_SHUTDOWN_WAIT_MS = 5_000;

export interface PrWatchShutdownOptions {
  state: PrWatchDrainState;
  watchDir: string | (() => string | undefined);
  /** Stops the refresh timer so no new tick can start. */
  stopTimer: () => void;
  /**
   * Settles the refresh tick that holds the owner record. The observation
   * claims it for the whole tick but is not drain work, so `state.idle()`
   * cannot see it — releasing without this would let a successor claim and
   * deliver while this daemon is still viewing.
   */
  waitForTick?: () => Promise<void>;
  timeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * Stop the watch, let in-flight work settle, then release the owner record —
 * in that order, so a successor never overlaps this daemon's observation,
 * restores and admissions (master §2).
 *
 * On timeout the record is deliberately KEPT. Releasing it while a restore is
 * still admitting would let a successor claim and deliver the same transition
 * twice; leaving it is safe because the claim sweeps a record whose process is
 * provably gone, so the successor takes over once this process exits.
 */
export async function stopPrWatch(
  options: PrWatchShutdownOptions,
): Promise<void> {
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? PR_WATCH_SHUTDOWN_WAIT_MS;
  options.stopTimer();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  // Sequential, not parallel: a tick that is still observing has not entered a
  // drain tick yet, so sampling drain-idle alongside it resolves immediately —
  // and that tick then dispatches a restore which outlives it. Drain-idle has
  // to be sampled after the tick ends. Both arms share one timeout budget.
  const settled = (async () => {
    await options.waitForTick?.();
    await options.state.idle();
  })();
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (timedOut) {
    log(
      `PR watch: shutdown wait exceeded ${timeoutMs}ms with work still in flight; keeping the owner record for the successor to sweep`,
    );
    return;
  }
  const watchDir =
    typeof options.watchDir === 'function'
      ? options.watchDir()
      : options.watchDir;
  if (watchDir === undefined) return;
  const outcome = await releaseOwnedPrWatch(watchDir);
  if (outcome === 'released') {
    log('PR watch: released the owner record on shutdown');
  } else if (outcome !== 'absent') {
    // 'absent' is the ordinary never-claimed case and stays silent. Every
    // other refusal kept a record this daemon expected to hand back, which an
    // operator cannot otherwise distinguish from a clean release.
    log(`PR watch: shutdown finished but kept the owner record (${outcome})`);
  }
}

function roleGroupOf(role: PrWatchRecipient['role']): PrWatchRoleGroup {
  return role ?? 'untyped';
}

function admissionKey(
  entry: PrWatchPendingEntry,
  recipient: PrWatchRecipient,
  fallback: string,
): string {
  if (entry.type !== 'ci_failure' || !entry.ciFailure) return fallback;
  const pr = prWatchIdentityFromUrl(recipient.url);
  const host = targetEndpointHost(recipient.url);
  return pr && host && host === entry.ciFailure.endpoint
    ? ciFailureKey({ ...pr, host }, entry.ciFailure, recipient.role)
    : fallback;
}

function groupKey(key: string, group: PrWatchRoleGroup | null): string {
  return group === null ? key : `${key}:${group}`;
}

function sameWatchIdentity(a: PrWatchIdentity, b: PrWatchIdentity): boolean {
  return a.host === b.host && a.repo === b.repo && a.number === b.number;
}

/**
 * Merge the aggregated scan rows with the retained rows. On a partial scan,
 * sessions the scan does not list keep their last row (bounded, oldest
 * dropped first); on a complete scan a retained row the scan omits is dropped.
 * Channel-owned rows are kept: the observation watches their PRs too, so
 * dropping them here would make a complete scan delete a file the observation
 * keeps rewriting. They are excluded from recipients, not from coverage.
 */
export function mergeBindingRows(
  scanned: readonly SessionPrBindingSummary[],
  partial: boolean,
  state: PrWatchDrainState,
  log: (message: string) => void,
): Map<string, SessionPrBindingSummary> {
  const rows = new Map<string, SessionPrBindingSummary>();
  for (const summary of scanned) {
    rows.set(summary.sessionId, summary);
  }
  if (partial) {
    for (const [sessionId, summary] of state.retained) {
      if (!rows.has(sessionId)) rows.set(sessionId, summary);
    }
    if (rows.size > PR_WATCH_MAX_PARTIAL_RETAINED) {
      const ordered = [...rows.values()].sort(
        (a, b) => recencyOf(b) - recencyOf(a),
      );
      rows.clear();
      for (const summary of ordered.slice(0, PR_WATCH_MAX_PARTIAL_RETAINED)) {
        rows.set(summary.sessionId, summary);
      }
      log(
        `PR watch drain: partial-scan retention exceeded ${PR_WATCH_MAX_PARTIAL_RETAINED}; dropped the oldest rows`,
      );
    }
  }
  state.retained = new Map(rows);
  return rows;
}

function recencyOf(summary: SessionPrBindingSummary): number {
  const parsed = summary.updatedAt ? Date.parse(summary.updatedAt) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

interface Binder {
  summary: SessionPrBindingSummary;
  url: string;
  role?: 'review' | 'verify' | 'fix';
}

function bindersOf(
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  identity: PrWatchIdentity,
): Binder[] {
  const binders: Binder[] = [];
  for (const summary of rows.values()) {
    for (const entry of summary.prs) {
      const entryIdentity = prWatchIdentityFromUrl(entry.url);
      if (!entryIdentity || !sameWatchIdentity(entryIdentity, identity)) {
        continue;
      }
      binders.push({
        summary,
        url: entry.url,
        ...(entry.role !== undefined ? { role: entry.role } : {}),
      });
    }
  }
  binders.sort((a, b) => recencyOf(b.summary) - recencyOf(a.summary));
  return binders;
}

function toRecipient(binder: Binder): PrWatchRecipient {
  return {
    sessionId: binder.summary.sessionId,
    workspaceCwd: binder.summary.workspaceCwd,
    ...(binder.role !== undefined ? { role: binder.role } : {}),
    url: binder.url,
  };
}

/**
 * Resolve the recipients of one PR for one transition type: every candidate
 * of each matched role group in recency order (one group without actions), so
 * the drain can re-resolve past an excluded leader. Channel-owned sessions are
 * never recipients. `matchedGroups` lists the groups whose template chain
 * resolves, so the drain knows when every group has been served.
 */
export function resolvePrRecipients(
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  identity: PrWatchIdentity,
  actions: ReadonlyMap<string, string> | undefined,
  eventType: string,
): { recipients: PrWatchRecipient[]; matchedGroups: PrWatchRoleGroup[] } {
  const binders = bindersOf(rows, identity).filter(
    (b) => b.summary.sourceType !== 'channel',
  );
  // Candidates are returned in recency order so the drain can re-resolve to
  // the next binder when the leader is excluded (self-push or Gone); the
  // single winner is the first eligible candidate it delivers to.
  if (actions === undefined) {
    return { recipients: binders.map(toRecipient), matchedGroups: [] };
  }
  const matchedGroups = ROLE_GROUPS.filter(
    (group) =>
      resolveBoundActionTemplate(
        actions,
        group === 'untyped' ? undefined : group,
        eventType,
      ) !== undefined,
  );
  const recipients = binders
    .filter((b) => matchedGroups.includes(roleGroupOf(b.role)))
    .map(toRecipient);
  return { recipients, matchedGroups };
}

/**
 * The owner/repo as the winner's bound URL spells it. The watch identity is
 * lowercased for matching and file naming, so it must not drive display
 * (master §4: `%repo%` keeps the binding URL's case).
 */
function displayRepo(bindingUrl: string, identity: PrWatchIdentity): string {
  try {
    const segments = new URL(bindingUrl).pathname.split('/').filter(Boolean);
    if (segments.length >= 2) return `${segments[0]}/${segments[1]}`;
  } catch {
    // An unparsable binding URL falls back to the watch identity below.
  }
  return identity.repo;
}

function displayUrl(
  bindingUrl: string,
  identity: PrWatchIdentity,
  repo: string,
): string {
  try {
    const parsed = new URL(bindingUrl);
    const host = parsed.hostname.replace(/^www\./, '');
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${host}${port}/${repo}/pull/${identity.number}`;
  } catch {
    return `https://github.com/${repo}/pull/${identity.number}`;
  }
}

function formatFailingVerificationLine(
  state: PrWatchState,
): string | undefined {
  const verification = state.verification;
  if (
    verification?.status !== 'failed' ||
    !verificationHeadMatches(verification.headSha, state.headSha)
  ) {
    return undefined;
  }
  const parts: string[] = ['failed'];
  if (verification.reason) parts.push(`reason=${verification.reason}`);
  if (
    typeof verification.assertionsFailed === 'number' &&
    typeof verification.assertionsTotal === 'number'
  ) {
    parts.push(
      `assertions=${verification.assertionsFailed}/${verification.assertionsTotal} failed`,
    );
  }
  return `Verification: ${parts.join(', ')}`;
}

export function buildDrainPrompt(
  state: PrWatchState,
  entry: PrWatchPendingEntry,
  recipient: PrWatchRecipient,
  actions: ReadonlyMap<string, string> | undefined,
  language?: BoundPromptLanguage,
): string {
  const lang = language ?? 'en';
  const identity = state.pr;
  const repo = displayRepo(recipient.url, identity);
  const url = displayUrl(recipient.url, identity, repo);
  const values: BoundActionValues = {
    repo,
    pr: `${identity.number}`,
    url,
    title: state.title ?? '',
    event: entry.type,
    sender: entry.sender ?? 'GitHub',
    role: recipient.role ?? '',
  };
  const template =
    actions !== undefined
      ? resolveBoundActionTemplate(actions, recipient.role, entry.type)
      : undefined;
  const verificationLine = formatFailingVerificationLine(state);
  const dataLines = [
    `Repo: ${repo}`,
    `PR: #${identity.number}`,
    ...(state.title ? [`Title: ${state.title}`] : []),
    `URL: ${url}`,
    `Event: ${entry.type}`,
    ...(entry.sender ? [`Sender: ${entry.sender}`] : []),
    ...(entry.commentId ? [`Comment ID: ${entry.commentId}`] : []),
    ...(entry.commentCreatedAt
      ? [`Comment Created At: ${entry.commentCreatedAt}`]
      : []),
    `Summary: ${entry.summary}`,
    ...(verificationLine ? [verificationLine] : []),
  ];
  return buildBoundEventPrompt({
    platform: 'GitHub',
    language: lang,
    provenance: DRAIN_PROVENANCE[lang],
    ...(template !== undefined
      ? {
          instruction: {
            source: 'sessionPrWatch.actions',
            text: renderBoundActionTemplate(template, values),
          },
        }
      : {}),
    dataLines,
    // Inert once an operator instruction resolved; without actions it keeps a
    // reviewer from being told to "handle the event with your normal workflow"
    // and pushing to the PR branch (master §4).
    ...(recipient.role !== undefined
      ? {
          role: recipient.role,
          roleGuidance:
            DEFAULT_BOUND_ROLE_GUIDANCE_BY_LANGUAGE[lang][recipient.role],
        }
      : {}),
    body: entry.summary,
  });
}

interface WatchedFile {
  identity: PrWatchIdentity;
}

/** Enumerate watch files, recovering each identity from its validated content. */
async function listWatchedFiles(
  watchDir: string,
  log: (message: string) => void,
): Promise<WatchedFile[]> {
  let names: string[];
  try {
    names = await readdir(watchDir);
  } catch {
    return [];
  }
  const out: WatchedFile[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const filePath = path.join(watchDir, name);
    try {
      const stats = await lstat(filePath);
      if (!stats.isFile()) {
        log(`PR watch drain: ${filePath} is not a regular file; skipping`);
        continue;
      }
      const parsed = parsePrWatchState(
        JSON.parse(await readFile(filePath, 'utf-8')),
      );
      if (!parsed) {
        log(`PR watch drain: invalid watch file ${filePath}; skipping`);
        continue;
      }
      out.push({ identity: parsed.pr });
    } catch (error) {
      log(
        `PR watch drain: read error for ${filePath}; skipping this tick: ${String(error)}`,
      );
    }
  }
  return out;
}

/**
 * One delivery drain tick. `coveragePartial` carries the caller's knowledge
 * that the workspace list itself is incomplete: the registry's `listAll()`
 * omits every non-active entry, so a draining or transitioning workspace's
 * bindings are unknown, not absent. Without it a complete-looking scan would
 * delete the watch file of a PR whose only binder lives there.
 */
export async function runPrWatchDrainTick(
  workspaces: readonly WorkspaceRuntime[],
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  coveragePartial = false,
  onClaimed?: () => void,
): Promise<PrWatchDrainResult> {
  const liveness = livenessOf(state);
  liveness.activeTicks += 1;
  try {
    return await drainTick(workspaces, deps, state, coveragePartial, onClaimed);
  } finally {
    deps.autofixLookupCache?.clear();
    liveness.activeTicks -= 1;
    settleIfIdle(state);
  }
}

async function drainTick(
  workspaces: readonly WorkspaceRuntime[],
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  coveragePartial: boolean,
  onClaimed?: () => void,
): Promise<PrWatchDrainResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const claim = await claimPrWatchOwnership(deps.watchDir, log);
  if (claim.kind === 'blocked') {
    return { claimed: false, delivered: 0, dropped: 0, deleted: 0 };
  }
  onClaimed?.();

  // Drop Gone exclusions past the rejoin horizon so the map stays bounded and
  // a recipient that comes back is eligible again (master §4).
  for (const [sessionId, at] of state.gone) {
    if (now() - at >= PR_WATCH_GONE_REJOIN_MS) state.gone.delete(sessionId);
  }

  // Aggregate every covered workspace's scan, then merge retention once. An
  // empty list is a degenerate coverage signal (a primary replacement leaves
  // it momentarily empty), never evidence that every PR is unbound.
  const scanned: SessionPrBindingSummary[] = [];
  let partial = coveragePartial || workspaces.length === 0;
  for (const runtime of workspaces) {
    try {
      const result = await deps.scanBindings(runtime);
      scanned.push(...result.bindings);
      partial = partial || result.partial;
    } catch (error) {
      partial = true;
      log(
        `PR watch drain: bindings scan failed for ${runtime.workspaceCwd}: ${String(error)}`,
      );
    }
  }
  const rows = mergeBindingRows(scanned, partial, state, log);

  const watchedFiles = await listWatchedFiles(deps.watchDir, log);
  if (
    deps.autofixCentralDriver?.isEnabled() &&
    deps.autofixCentralDriver.updateHotspotCollisions &&
    deps.resolveSessionWorktreePath
  ) {
    await refreshHotspotCollisionsForTick(
      watchedFiles,
      rows,
      deps,
      state,
      now,
      log,
    );
  }

  let delivered = 0;
  let dropped = 0;
  let deleted = 0;
  for (const file of watchedFiles) {
    try {
      const outcome = await drainOnePr(
        file.identity,
        rows,
        partial,
        deps,
        state,
        now,
        log,
      );
      delivered += outcome.delivered;
      dropped += outcome.dropped;
      if (outcome.deleted) deleted += 1;
    } catch (error) {
      // A draining daemon aborts the whole tick; any other failure (an
      // EACCES delete, a dependency throw) is contained per PR so one bad
      // file cannot starve every PR after it in readdir order.
      if (error instanceof DaemonDrainingError) throw error;
      log(
        `PR watch drain: ${file.identity.repo}#${file.identity.number} failed; continuing with the next PR: ${String(error)}`,
      );
    }
  }
  return { claimed: true, delivered, dropped, deleted };
}

function shouldRefreshLastBoundAt(
  lastBoundAt: string | undefined,
  nowMs: number,
): boolean {
  if (lastBoundAt === undefined) return true;
  const parsed = Date.parse(lastBoundAt);
  if (!Number.isFinite(parsed)) return true;
  return Math.abs(nowMs - parsed) >= PR_WATCH_LAST_BOUND_REFRESH_MS;
}

async function refreshHotspotCollisionsForTick(
  watchedFiles: ReadonlyArray<{ identity: PrWatchIdentity }>,
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  now: () => number,
  log: (message: string) => void,
): Promise<void> {
  const driver = deps.autofixCentralDriver;
  const resolveWorktree = deps.resolveSessionWorktreePath;
  if (!driver?.updateHotspotCollisions || !resolveWorktree) {
    return;
  }
  const targets: AutofixHotspotPrTarget[] = [];
  for (const file of watchedFiles) {
    const binders = bindersOf(rows, file.identity).filter((b) => {
      if (b.summary.sourceType === 'channel') return false;
      if (driver.isSessionGone?.(b.summary.sessionId) === true) return false;
      const goneAt = state.gone.get(b.summary.sessionId);
      return goneAt === undefined || now() - goneAt >= PR_WATCH_GONE_REJOIN_MS;
    });
    const primary =
      binders.find((b) => b.role === 'fix' || b.role === undefined) ??
      binders[0];
    if (!primary) continue;
    const chosen = toRecipient(primary);
    const worktreePath = await Promise.resolve()
      .then(() => resolveWorktree(chosen))
      .catch(() => undefined);
    if (!worktreePath) continue;
    const prKey = `${file.identity.host.toLowerCase()}/${file.identity.repo.toLowerCase()}#${file.identity.number}`;
    targets.push({
      prKey,
      worktreePath,
      repoKey: `${file.identity.host.toLowerCase()}/${file.identity.repo.toLowerCase()}`,
    });
  }
  if (targets.length < 2) {
    driver.updateHotspotCollisions(new Map(), []);
    return;
  }
  try {
    const detected = await detectAutofixHotspotCollisions(targets);
    driver.updateHotspotCollisions(
      detected.groupKeyByPrKey,
      detected.collisionGroups,
    );
  } catch (error) {
    log(
      `PR watch drain: hotspot collision scan failed; keeping previous clusters: ${String(error)}`,
    );
  }
}

function sameServedGroups(
  before: readonly PrWatchRoleGroup[] | undefined,
  after: readonly PrWatchRoleGroup[] | undefined,
): boolean {
  const a = before ?? [];
  const b = after ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function drainOnePr(
  identity: PrWatchIdentity,
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  partial: boolean,
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  now: () => number,
  log: (message: string) => void,
): Promise<{ delivered: number; dropped: number; deleted: boolean }> {
  const filePath = prWatchFilePath(deps.watchDir, identity);
  let delivered = 0;
  let dropped = 0;
  let deleted = false;
  await deps.locks.runExclusive(filePath, async () => {
    const read = await readPrWatchState(deps.watchDir, identity);
    if (read.kind === 'error') {
      log(`PR watch drain: read error for ${filePath}; skipping this tick`);
      return;
    }
    if (read.kind !== 'state') return;
    const initialDelivered = read.state.delivered;
    let current: PrWatchState = { ...read.state };
    const nowMs = now();

    const hasBinder = bindersOf(rows, identity).length > 0;
    if (!hasBinder) {
      if (!partial) {
        if (
          await deletePrWatchState(deps.watchDir, identity, {
            expectedDigest: read.rawDigest,
          })
        ) {
          log(
            `PR watch drain: deleted unbound watch file for ${identity.repo}#${identity.number}`,
          );
          deleted = true;
        }
        return;
      }
      if (
        current.lastBoundAt !== undefined &&
        nowMs - Date.parse(current.lastBoundAt) > PR_WATCH_UNBOUND_AGE_MS
      ) {
        if (
          await deletePrWatchState(deps.watchDir, identity, {
            expectedDigest: read.rawDigest,
          })
        ) {
          log(
            `PR watch drain: deleted stale watch file for ${identity.repo}#${identity.number}`,
          );
          deleted = true;
        }
        return;
      }
    }

    const pending = current.pending ?? [];
    const freshPending: PrWatchPendingEntry[] = [];
    const remaining: PrWatchPendingEntry[] = [];
    let pendingChanged =
      read.state.pending !== undefined && read.state.pending.length === 0;
    for (const entry of pending) {
      if (now() - Date.parse(entry.detectedAt) > PR_WATCH_PENDING_AGE_MS) {
        log(`PR watch drain: dropping aged pending ${entry.key}`);
        dropped += 1;
        pendingChanged = true;
        continue;
      }
      freshPending.push(entry);
    }

    let autofixActiveResult: boolean | undefined;
    const checkAutofixActive = async (
      candidateWorkspaceCwds: readonly string[],
    ): Promise<boolean> => {
      if (!deps.isAutofixWatchActive) return false;
      if (autofixActiveResult !== undefined) return autofixActiveResult;
      try {
        autofixActiveResult = Boolean(
          await deps.isAutofixWatchActive(identity, candidateWorkspaceCwds),
        );
      } catch (error) {
        log(
          `PR watch drain: autofix-pr mutex check failed for ${identity.repo}#${identity.number}; proceeding with delivery: ${String(error)}`,
        );
        autofixActiveResult = false;
      }
      return autofixActiveResult;
    };
    const native = await deps.hasAutofixOwner?.(identity);

    const handledByCentralDriver = new Set<string>();
    const deferredByCentralDriver = new Set<string>();
    const suppressedByCentralDriver = new Set<string>();
    let centralDriverRan = false;
    if (!native && deps.autofixCentralDriver) {
      const centralBinders = bindersOf(rows, identity).filter((b) => {
        if (b.summary.sourceType === 'channel') return false;
        if (
          deps.autofixCentralDriver?.isSessionGone?.(b.summary.sessionId) ===
          true
        ) {
          return false;
        }
        const goneAt = state.gone.get(b.summary.sessionId);
        return (
          goneAt === undefined || now() - goneAt >= PR_WATCH_GONE_REJOIN_MS
        );
      });
      const fixBinders = centralBinders.filter(
        (b) => b.role === 'fix' || b.role === undefined,
      );
      let primaryBinder = fixBinders[0] ?? centralBinders[0];
      let strictPath: string | undefined;
      if (
        deps.strictCheckout &&
        current.state === 'open' &&
        deps.autofixCentralDriver.isEnabled()
      ) {
        for (const binder of fixBinders) {
          strictPath = await deps.strictCheckout(toRecipient(binder));
          if (strictPath) {
            primaryBinder = binder;
            break;
          }
        }
      }
      if (primaryBinder) {
        centralDriverRan = true;
        const chosen = toRecipient(primaryBinder);
        const suppressedByLocalAutofix =
          deps.autofixCentralDriver.isEnabled() &&
          current.state === 'open' &&
          (primaryBinder.role === 'fix' || primaryBinder.role === undefined) &&
          !strictPath &&
          (await checkAutofixActive(
            centralBinders.map((b) => b.summary.workspaceCwd),
          ));
        if (suppressedByLocalAutofix) {
          // The mutex owns every pending entry while a local autofix watch
          // owns the open PR. Routing non-mutex entries through
          // handlePrWatchState instead would also run its review-cursor delta
          // and re-emit review rounds the local watch already owns. Dropping
          // them here is currently safe because: state_change only fires on
          // terminal merged/closed states (this branch requires
          // current.state === 'open'), and informational checks_passed /
          // checks_awaiting_approval / no_checks are discarded by the central
          // driver itself (autofix-central-driver.ts). A future non-mutex edge
          // that can land on an open PR must be routed explicitly instead.
          for (const entry of freshPending) {
            if (AUTOFIX_MUTEX_TRANSITION_TYPES.has(entry.type)) {
              log(
                `PR watch drain: suppressed ${entry.type} (${entry.key}) for ${identity.repo}#${identity.number} in central-driver mode because an active /autofix-pr watch owns this PR`,
              );
              recordKey(current, entry.key);
            }
            suppressedByCentralDriver.add(entry.key);
            dropped += 1;
          }
        } else {
          let driverPending = freshPending;
          if (
            deps.autofixCentralDriver.isEnabled() &&
            freshPending.some((entry) => entry.type === 'head_change')
          ) {
            const pushed = await deps.readPushedHeads(chosen);
            if (pushed && pushed.size > 0) {
              driverPending = [];
              for (const entry of freshPending) {
                const head = entry.headSha ?? current.headSha;
                if (entry.type === 'head_change' && head && pushed.has(head)) {
                  log(
                    `PR watch drain: self-pushed head suppressed for ${chosen.sessionId}`,
                  );
                  recordKey(current, entry.key);
                  handledByCentralDriver.add(entry.key);
                  continue;
                }
                driverPending.push(entry);
              }
            }
          }
          const needsWorktreePath =
            current.state === 'merged' ||
            driverPending.some(
              (entry) =>
                entry.type === 'state_change' &&
                /\bmerged\b/i.test(entry.summary),
            );
          const worktreePath =
            strictPath ??
            (needsWorktreePath
              ? await deps.resolveSessionWorktreePath?.(chosen)
              : undefined);
          const centralOutcome =
            await deps.autofixCentralDriver.handlePrWatchState({
              ...(strictPath ? { strict: true } : {}),
              state: current,
              recipient: {
                sessionId: chosen.sessionId,
                workspaceCwd: chosen.workspaceCwd,
                url: chosen.url,
                ...(worktreePath ? { worktreePath } : {}),
              },
              pending: driverPending,
            });
          for (const handledKey of centralOutcome.handledPendingKeys) {
            recordKey(current, handledKey);
            handledByCentralDriver.add(handledKey);
            delivered += 1;
          }
          for (const deferredKey of centralOutcome.deferredPendingKeys ?? []) {
            deferredByCentralDriver.add(deferredKey);
          }
          for (const suppressedKey of centralOutcome.suppressedPendingKeys ??
            []) {
            suppressedByCentralDriver.add(suppressedKey);
            dropped += 1;
          }
        }
      }
    }

    for (const entry of freshPending) {
      if (
        handledByCentralDriver.has(entry.key) ||
        suppressedByCentralDriver.has(entry.key)
      ) {
        pendingChanged = true;
        continue;
      }
      if (deferredByCentralDriver.has(entry.key)) {
        remaining.push(entry);
        continue;
      }
      if (native) {
        if (!deps.actionsForEvent?.(entry.type, identity.host)) {
          pendingChanged = true;
          continue;
        }
        entry.served = [
          ...new Set<PrWatchRoleGroup>([
            ...(entry.served ?? []),
            'fix',
            'untyped',
          ]),
        ];
        pendingChanged = true;
      } else if (deps.autofixCentralDriver) {
        if (deps.autofixCentralDriver.isEnabled()) {
          if (!centralDriverRan || partial) {
            // Incomplete scans or ticks where every binder is excluded by
            // gone/rejoin windows are transient: keep the entry pending until
            // the binder returns instead of dropping the transition.
            remaining.push(entry);
            continue;
          }
          // The central driver owns every transition while enabled; an
          // unclassified entry must not slip into the unbounded legacy path.
          log(
            `PR watch drain: central driver left pending ${entry.key} unclassified; dropping`,
          );
          dropped += 1;
          pendingChanged = true;
          continue;
        }
        if (
          deps.isEventSubscribed !== undefined &&
          !deps.isEventSubscribed(entry.type, current.pr.host)
        ) {
          // Closeout-only opt-in forces some observation events without a
          // prompt subscription; never deliver those through the legacy path.
          log(
            `PR watch drain: drop unsubscribed forced entry ${entry.key} in closeout-only mode`,
          );
          dropped += 1;
          pendingChanged = true;
          continue;
        }
      }
      const outcome = await drainEntry(
        current,
        entry,
        rows,
        partial,
        deps,
        state,
        now,
        log,
        checkAutofixActive,
      );
      delivered += outcome.delivered;
      if (outcome.done) {
        pendingChanged = true;
      } else {
        if (!sameServedGroups(entry.served, outcome.entry.served)) {
          pendingChanged = true;
        }
        remaining.push(outcome.entry);
      }
    }
    const deliveredChanged = current.delivered !== initialDelivered;
    const refreshLastBound =
      hasBinder && shouldRefreshLastBoundAt(current.lastBoundAt, nowMs);
    if (!pendingChanged && !deliveredChanged && !refreshLastBound) {
      for (const key of current.delivered ?? []) state.inFlight.delete(key);
      return;
    }
    current = {
      ...current,
      ...(hasBinder ? { lastBoundAt: new Date(nowMs).toISOString() } : {}),
    };
    if (remaining.length > 0) current.pending = remaining;
    else delete current.pending;
    try {
      await writePrWatchState(deps.watchDir, identity, current);
      // The write landed: every key now in `delivered` is persisted, so its
      // in-flight mark is no longer needed (master §5 clears the mark after
      // the recording write). A failed write below keeps the marks instead.
      for (const key of current.delivered ?? []) state.inFlight.delete(key);
    } catch (error) {
      // Keep the admitted marks; a later drain retries only the write.
      log(
        `PR watch drain: recording write failed for ${identity.repo}#${identity.number}: ${String(error)}`,
      );
    }
  });
  return { delivered, dropped, deleted };
}

async function drainEntry(
  current: PrWatchState,
  entry: PrWatchPendingEntry,
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  partial: boolean,
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  now: () => number,
  log: (message: string) => void,
  checkAutofixActive?: (
    candidateWorkspaceCwds: readonly string[],
  ) => Promise<boolean>,
): Promise<{ delivered: number; done: boolean; entry: PrWatchPendingEntry }> {
  const identity = current.pr;
  // The subscription decides per type: undefined keeps the legacy single
  // winner, while a map — possibly empty — selects role-aware delivery. The
  // alias uses the empty map to mean "no role subscribed", which must not
  // fall back to the single winner.
  const actions = deps.actionsForEvent?.(entry.type, identity.host);
  const roleAware = actions !== undefined;
  const deliveredKeys = new Set(current.delivered ?? []);
  const isGone = (sessionId: string): boolean => {
    const at = state.gone.get(sessionId);
    return at !== undefined && now() - at < PR_WATCH_GONE_REJOIN_MS;
  };
  const { recipients, matchedGroups } = resolvePrRecipients(
    rows,
    identity,
    actions,
    entry.type,
  );
  if (roleAware && matchedGroups.length === 0) {
    // No template resolves for this event type, so no group can ever be
    // served. The template map is config, not scan coverage, so this drop
    // does not wait for a complete scan; without it the entry would be
    // rewritten every tick until it ages out, with no log line.
    log(`PR watch drain: no template for ${entry.key}; dropping`);
    return { delivered: 0, done: true, entry };
  }
  const served = new Set<PrWatchRoleGroup>(entry.served ?? []);
  let delivered = 0;
  let pendingInFlight = false;

  const groups: Array<PrWatchRoleGroup | null> = roleAware
    ? matchedGroups
    : [null];
  for (const group of groups) {
    if (group !== null && served.has(group)) continue;
    const key = groupKey(entry.key, group);
    if (deliveredKeys.has(key)) {
      if (group !== null) served.add(group);
      continue;
    }
    const mark = state.inFlight.get(key);
    if (mark) {
      if (mark.admitted) {
        // Admission landed but the recording write failed: record it now and
        // keep the mark — the caller clears it only after the write lands, so
        // a repeated write failure still retries the write, never re-admits.
        recordKey(current, key);
        if (group !== null) served.add(group);
      } else {
        pendingInFlight = true;
      }
      continue;
    }

    const candidateCwds = recipients.map((r) => r.workspaceCwd);
    if (
      group !== null &&
      shouldSuppressForActiveAutofixWatch(entry.type, group) &&
      (await checkAutofixActive?.(candidateCwds))
    ) {
      log(
        `PR watch drain: suppressed ${entry.type} (${key}) for ${identity.repo}#${identity.number} (role=${group}) because an active /autofix-pr watch owns this PR`,
      );
      recordKey(current, key);
      served.add(group);
      continue;
    }

    const candidates = (
      group === null
        ? recipients
        : recipients.filter((r) => roleGroupOf(r.role) === group)
    ).filter((r) => !isGone(r.sessionId));
    let handled = false;
    let suppressedByAutofix = false;
    // Candidates left after the self-push exclusion (Gone is already filtered
    // out of `candidates`). Self-push is permanent for this head, so an entry
    // whose only binder pushed it reaches the no-candidate drop instead of
    // being rewritten every tick for the whole age horizon. An unregistered or
    // retired workspace is transient by contrast: it stays a candidate and the
    // entry waits, so a transition is not lost while the workspace comes back.
    let eligible = candidates.length;
    for (const recipient of candidates) {
      if (entry.type === 'head_change') {
        // Judge against the head this entry was detected for: a later
        // observation may have moved the file's head on, and that newer head
        // says nothing about who pushed this one.
        const head = entry.headSha ?? current.headSha;
        if (head) {
          const ledger = await deps.readPushedHeads(recipient);
          if (ledger?.has(head)) {
            log(
              `PR watch drain: self-pushed head suppressed for ${recipient.sessionId}`,
            );
            eligible -= 1;
            continue;
          }
        }
      }
      if (
        group === null &&
        shouldSuppressForActiveAutofixWatch(
          entry.type,
          roleGroupOf(recipient.role),
        ) &&
        (await checkAutofixActive?.(candidateCwds))
      ) {
        log(
          `PR watch drain: suppressed ${entry.type} (${key}) for ${identity.repo}#${identity.number} (session=${recipient.sessionId}, role=${roleGroupOf(recipient.role)}) because an active /autofix-pr watch owns this PR`,
        );
        suppressedByAutofix = true;
        eligible -= 1;
        continue;
      }
      const runtime = deps.resolveRuntime(recipient.workspaceCwd);
      if (!runtime) {
        log(
          `PR watch drain: workspace not registered for ${recipient.sessionId}`,
        );
        continue;
      }
      try {
        runtime.generationGuard?.assertOpen();
      } catch {
        log(`PR watch drain: generation retired for ${recipient.sessionId}`);
        continue;
      }
      if (!deps.isSessionLive(runtime, recipient.sessionId)) {
        // A dormant leader waits for its own restore (or its next live turn
        // with wakeDormant off). Falling through to a lower-priority binder
        // would consume the transition the leader is owed.
        if (deps.wakeDormant === false) {
          pendingInFlight = true;
          break;
        }
        if (state.restoring.has(recipient.sessionId)) {
          pendingInFlight = true;
          break;
        }
        if (state.restoring.size >= PR_WATCH_MAX_CONCURRENT_RESTORES) {
          pendingInFlight = true;
          break;
        }
        state.restoring.add(recipient.sessionId);
        state.inFlight.set(key, {
          sessionId: recipient.sessionId,
          admitted: false,
          group,
        });
        pendingInFlight = true;
        handled = true;
        void restoreAndAdmit(
          deps,
          state,
          identity,
          entry,
          key,
          group,
          recipient,
          log,
        ).finally(() => {
          state.restoring.delete(recipient.sessionId);
          settleIfIdle(state);
        });
        break;
      }
      const promptText = buildDrainPrompt(
        current,
        entry,
        recipient,
        actions,
        deps.language,
      );
      state.inFlight.set(key, {
        sessionId: recipient.sessionId,
        admitted: false,
        group,
      });
      try {
        await deps.admitPrompt(
          runtime,
          recipient.sessionId,
          promptText,
          admissionKey(entry, recipient, key),
        );
      } catch (error) {
        state.inFlight.delete(key);
        log(
          `PR watch drain: admission failed for ${recipient.sessionId}: ${String(error)}`,
        );
        handled = true;
        break;
      }
      // Admitted: mark admitted, then record. The caller's write persists it;
      // if that write fails the mark stays admitted for a write-only retry.
      state.inFlight.set(key, {
        sessionId: recipient.sessionId,
        admitted: true,
        group,
      });
      recordKey(current, key);
      if (group !== null) served.add(group);
      delivered += 1;
      handled = true;
      break;
    }
    if (!handled && !pendingInFlight && !partial && eligible === 0) {
      if (group !== null) {
        // Matched group with no eligible binder on a complete scan: skip it.
        served.add(group);
      } else {
        if (suppressedByAutofix) {
          recordKey(current, key);
        } else {
          // No candidate at all on a complete scan: drop the transition.
          log(
            `PR watch drain: no candidate for ${entry.key}; dropping on complete scan`,
          );
        }
        return { delivered, done: true, entry };
      }
    }
  }

  const servedAll = roleAware
    ? matchedGroups.length > 0 && matchedGroups.every((g) => served.has(g))
    : deliveredKeys.has(entry.key) ||
      (current.delivered ?? []).includes(entry.key);
  const done = servedAll && !pendingInFlight;
  const updatedEntry: PrWatchPendingEntry = {
    ...entry,
    ...(served.size > 0 ? { served: [...served] } : {}),
  };
  return { delivered, done, entry: updatedEntry };
}

function recordKey(current: PrWatchState, key: string): void {
  current.delivered = [...(current.delivered ?? []), key].slice(
    -PR_WATCH_DELIVERED_CAP,
  );
}

async function restoreAndAdmit(
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  identity: PrWatchIdentity,
  entry: PrWatchPendingEntry,
  key: string,
  group: PrWatchRoleGroup | null,
  recipient: PrWatchRecipient,
  log: (message: string) => void,
): Promise<void> {
  try {
    const outcome = await deps.wakeSession(
      recipient.sessionId,
      recipient.workspaceCwd,
    );
    if (outcome.kind !== 'restored') {
      state.inFlight.delete(key);
      if (outcome.kind === 'gone') {
        // Exclude the Gone recipient so the next drain re-resolves to the next
        // binder instead of restoring it again; it rejoins after the horizon.
        state.gone.set(recipient.sessionId, (deps.now ?? Date.now)());
        log(
          `PR watch drain: recipient gone ${recipient.sessionId}; will re-resolve`,
        );
      }
      return;
    }
    try {
      const runtime = deps.resolveRuntime(recipient.workspaceCwd);
      if (!runtime) {
        state.inFlight.delete(key);
        return;
      }
      const filePath = prWatchFilePath(deps.watchDir, identity);
      await deps.locks.runExclusive(filePath, async () => {
        const read = await readPrWatchState(deps.watchDir, identity);
        if (read.kind !== 'state') {
          state.inFlight.delete(key);
          return;
        }
        const current = read.state;
        if (
          group !== 'review' &&
          group !== 'verify' &&
          (await deps.hasAutofixOwner?.(identity))
        ) {
          state.inFlight.delete(key);
          return;
        }
        if ((current.delivered ?? []).includes(key)) {
          state.inFlight.delete(key);
          return;
        }
        // A later tick may have served a sibling group and written its marks
        // after this restore was dispatched. Merge from the entry on disk, not
        // from the dispatch-time snapshot, or those marks are lost; an entry
        // that completed meanwhile must not be resurrected either.
        const liveEntry = (current.pending ?? []).find(
          (p) => p.key === entry.key,
        );
        const actions = deps.actionsForEvent?.(entry.type, identity.host);
        const promptText = buildDrainPrompt(
          current,
          liveEntry ?? entry,
          recipient,
          actions,
          deps.language,
        );
        try {
          await deps.admitPrompt(
            runtime,
            recipient.sessionId,
            promptText,
            admissionKey(liveEntry ?? entry, recipient, key),
          );
        } catch (error) {
          state.inFlight.delete(key);
          log(
            `PR watch drain: restored admission failed for ${recipient.sessionId}: ${String(error)}`,
          );
          return;
        }
        state.inFlight.set(key, {
          sessionId: recipient.sessionId,
          admitted: true,
          group,
        });
        recordKey(current, groupKey(entry.key, group));
        const served = new Set<PrWatchRoleGroup>(liveEntry?.served ?? []);
        if (group !== null) served.add(group);
        const { matchedGroups } = resolvePrRecipients(
          state.retained,
          identity,
          actions,
          entry.type,
        );
        const servedAll =
          liveEntry === undefined ||
          (actions === undefined
            ? true
            : matchedGroups.every((g) => served.has(g)));
        const others = (current.pending ?? []).filter(
          (p) => p.key !== entry.key,
        );
        const next: PrWatchState = { ...current };
        if (servedAll) {
          if (others.length > 0) next.pending = others;
          else delete next.pending;
        } else {
          next.pending = [
            ...others,
            {
              ...(liveEntry ?? entry),
              ...(served.size > 0 ? { served: [...served] } : {}),
            },
          ];
        }
        try {
          await writePrWatchState(deps.watchDir, identity, next);
          state.inFlight.delete(key);
        } catch (error) {
          log(
            `PR watch drain: restored recording write failed for ${identity.repo}#${identity.number}: ${String(error)}`,
          );
        }
      });
    } finally {
      await outcome.release();
    }
  } catch (error) {
    state.inFlight.delete(key);
    log(
      `PR watch drain: restore failed for ${recipient.sessionId}: ${String(error)}`,
    );
  }
}
