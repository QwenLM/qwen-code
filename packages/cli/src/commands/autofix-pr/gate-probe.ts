/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Two-stage lightweight probe and stepped idle backoff for `snapshot --gate`.
//
// Stage 0 (idle backoff): skips remote GitHub queries on consecutive settled
// quiet ticks (2m -> 4m -> 8m cap) while `runGate` still refreshes
// `checkedPath` so `status` and Web Shell keep `checkedRecently` true.
//
// Stage 1 (lightweight probe): sends a 1-point GraphQL header/watermark query
// covering PR state, mergeability, check-run/status-context state counts,
// check suites, legacy commit statuses, review threads (up to 100), latest
// review, and issue comment revisions (up to 100). Matches against the
// canonical fingerprint computed from the last complete read to skip full
// `PR_QUERY` + pagination.

import { createHash } from 'node:crypto';
import { gh } from '../review/lib/gh.js';
import { DEFAULT_EVERY } from './schedule.js';
import type { AutofixPrGateBackoff, AutofixPrState } from './state.js';

/** Maximum idle backoff interval for scheduled gate ticks (8 minutes). */
export const MAX_IDLE_BACKOFF_MS = 8 * 60_000;

/** Grace window subtracted from backoff comparison so minor cron early-fire
 * jitter does not overshoot into an extra skipped tick. */
export const CRON_JITTER_GRACE_MS = 15_000;

export interface GateProbeStateCount {
  state: string;
  count: number;
}

export interface GateProbeCommitStatus {
  contexts: Array<{
    context: string;
    state: string;
    createdAt?: string | null;
  }>;
}

export interface GateProbeSuiteNode {
  databaseId: number;
  status?: string | null;
  conclusion: string | null;
  updatedAt?: string | null;
}

export interface GateProbeData {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  updatedAt?: string;
  headRefOid: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  commits: {
    nodes: Array<{
      commit: {
        oid: string;
        statusCheckRollup?: {
          state?: string;
          contexts: {
            totalCount?: number;
            checkRunCountsByState?: GateProbeStateCount[] | null;
            statusContextCountsByState?: GateProbeStateCount[] | null;
          };
        } | null;
        checkSuites?: {
          totalCount?: number;
          pageInfo?: { hasPreviousPage: boolean };
          nodes: GateProbeSuiteNode[];
        } | null;
        status?: GateProbeCommitStatus | null;
      };
    }>;
  };
  reviewThreads: {
    totalCount?: number;
    pageInfo: { hasNextPage: boolean };
    nodes: Array<{
      id: string;
      isResolved: boolean;
      comments: {
        totalCount?: number;
        nodes: Array<{ id: string; state?: string }>;
      };
    }>;
  };
  reviews: {
    totalCount?: number;
    nodes: Array<{ id: string; state?: string }>;
  };
  comments: {
    totalCount?: number;
    pageInfo?: { hasPreviousPage?: boolean };
    nodes: Array<{ id: string; updatedAt?: string }>;
  };
}

export const GATE_PROBE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      updatedAt
      headRefOid
      mergeable
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts {
                totalCount
                checkRunCountsByState { state count }
                statusContextCountsByState { state count }
              }
            }
            checkSuites(last: 100) {
              totalCount
              pageInfo { hasPreviousPage }
              nodes { databaseId status conclusion updatedAt }
            }
            status {
              contexts { context state createdAt }
            }
          }
        }
      }
      reviewThreads(first: 100) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          id
          isResolved
          comments(last: 1) {
            totalCount
            nodes { id state }
          }
        }
      }
      reviews(last: 1) {
        totalCount
        nodes { id state }
      }
      comments(last: 100) {
        totalCount
        pageInfo { hasPreviousPage }
        nodes { id updatedAt }
      }
    }
  }
}`;

const PENDING_CHECK_RUN_STATES = new Set([
  'IN_PROGRESS',
  'QUEUED',
  'PENDING',
  'WAITING',
]);

const PENDING_STATUS_STATES = new Set(['PENDING', 'EXPECTED']);

function normalizeCounts(
  counts: GateProbeStateCount[] | null | undefined,
): Array<[string, number]> | undefined {
  if (!Array.isArray(counts)) return undefined;
  return counts
    .filter((entry) => entry.count > 0)
    .map((entry): [string, number] => [entry.state, entry.count])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * Compact signature of local deferral/rerun state (`deferredRuns`,
 * `heldChecks`, and `rerunChecks`) folded into the probe fingerprint so a
 * newly deferred or re-run check cannot be masked by an earlier fingerprint.
 */
export function gateDeferredSig(
  state: Pick<
    AutofixPrState,
    'deferredRuns' | 'heldChecks' | 'rerunChecks'
  > | null,
): string {
  if (!state) return '';
  const runs = [...(state.deferredRuns ?? [])].sort((a, b) => a - b).join(',');
  const held = [...(state.heldChecks ?? [])].sort().join(',');
  const reruns = [...(state.rerunChecks ?? [])].sort().join(',');
  return `${runs}|${held}|${reruns}`;
}

/**
 * Compact signature of local watch state for backoff invalidation: any local
 * round progress (`sync`, `push`, `reply`, `schedule`) changes the signature
 * and immediately resets idle backoff.
 */
export function gateStateSig(state: AutofixPrState): string {
  const revisionsSig = state.commentRevisions
    ? Object.entries(state.commentRevisions)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, rev]) => `${id}=${rev}`)
        .join(',')
    : '';
  return [
    state.watch?.task ?? '',
    state.watch?.every ?? DEFAULT_EVERY,
    state.lastKnownHeadSha,
    state.pushedShas.length,
    state.handledCommentIds.length,
    state.handledChecks?.length ?? 0,
    state.needsHuman?.length ?? 0,
    state.handledConflictSha ?? '',
    gateDeferredSig(state),
    revisionsSig,
  ].join('\0');
}

/**
 * Canonical fingerprint shared by `GATE_PROBE_QUERY` and `PR_QUERY`.
 * Returns `undefined` (fail-closed, disabling Stage 1 short-circuit) when:
 * - required probe metadata fields are absent (e.g. legacy test mocks), or
 * - `reviewThreads` or `checkSuites` overflows page 1 (>100 items), or
 * - the caller marks the page-1 response as non-probeable.
 */
export function buildProbeFingerprint(
  data: GateProbeData,
  deferredKey = '',
  page1Probeable = true,
): string | undefined {
  if (typeof data.updatedAt !== 'string') return undefined;
  if (data.state !== 'OPEN') return `closed:${data.state}`;
  if (!page1Probeable) return undefined;
  if (data.reviewThreads.pageInfo.hasNextPage) return undefined;
  if (typeof data.reviewThreads.totalCount !== 'number') return undefined;
  if (typeof data.reviews.totalCount !== 'number') return undefined;
  if (typeof data.comments.totalCount !== 'number') return undefined;
  if (data.comments.pageInfo?.hasPreviousPage === true) return undefined;

  const commit = data.commits.nodes[0]?.commit ?? null;
  let commitPayload: unknown = null;
  if (commit !== null) {
    if (
      commit.statusCheckRollup === undefined ||
      commit.checkSuites === undefined ||
      commit.status === undefined
    ) {
      return undefined;
    }
    let rollupPayload: unknown = null;
    if (commit.statusCheckRollup !== null) {
      const rollup = commit.statusCheckRollup;
      const checkRunCounts = normalizeCounts(
        rollup.contexts.checkRunCountsByState,
      );
      const statusContextCounts = normalizeCounts(
        rollup.contexts.statusContextCountsByState,
      );
      if (
        typeof rollup.state !== 'string' ||
        typeof rollup.contexts.totalCount !== 'number' ||
        checkRunCounts === undefined ||
        statusContextCounts === undefined
      ) {
        return undefined;
      }
      rollupPayload = {
        state: rollup.state,
        totalCount: rollup.contexts.totalCount,
        checkRunCounts,
        statusContextCounts,
      };
    }

    let suitesPayload: unknown = null;
    if (commit.checkSuites !== null) {
      if (
        commit.checkSuites.pageInfo?.hasPreviousPage ||
        typeof commit.checkSuites.totalCount !== 'number'
      ) {
        return undefined;
      }
      suitesPayload = {
        totalCount: commit.checkSuites.totalCount,
        nodes: [...commit.checkSuites.nodes]
          .sort((a, b) => a.databaseId - b.databaseId)
          .map((suite) => [
            suite.databaseId,
            suite.status ?? null,
            suite.conclusion ?? null,
            suite.updatedAt ?? null,
          ]),
      };
    }

    const statusPayload =
      commit.status === null
        ? null
        : [...commit.status.contexts]
            .map((ctx): [string, string, string | null] => [
              ctx.context,
              ctx.state,
              ctx.createdAt ?? null,
            ])
            .sort((a, b) =>
              a[0] !== b[0]
                ? a[0] < b[0]
                  ? -1
                  : 1
                : a[1] !== b[1]
                  ? a[1] < b[1]
                    ? -1
                    : 1
                  : (a[2] ?? '') < (b[2] ?? '')
                    ? -1
                    : (a[2] ?? '') > (b[2] ?? '')
                      ? 1
                      : 0,
            );

    commitPayload = {
      oid: commit.oid,
      rollup: rollupPayload,
      suites: suitesPayload,
      status: statusPayload,
    };
  }

  const threads: Array<
    [string, boolean, number, string | null, string | null]
  > = [];
  for (const thread of data.reviewThreads.nodes) {
    if (typeof thread.comments.totalCount !== 'number') return undefined;
    const lastThreadComment = thread.comments.nodes.at(-1);
    threads.push([
      thread.id,
      Boolean(thread.isResolved),
      thread.comments.totalCount,
      lastThreadComment?.id ?? null,
      lastThreadComment?.state ?? null,
    ]);
  }
  threads.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const lastReview = data.reviews.nodes.at(-1);
  const commentRevisions = data.comments.nodes
    .map((comment) => `${comment.id}:${comment.updatedAt ?? ''}`)
    .sort();
  const canonical = JSON.stringify({
    v: 2,
    state: data.state,
    updatedAt: data.updatedAt,
    headRefOid: data.headRefOid,
    mergeable: data.mergeable,
    commit: commitPayload,
    reviewThreads: { totalCount: data.reviewThreads.totalCount, threads },
    reviews: [
      data.reviews.totalCount,
      lastReview?.id ?? null,
      lastReview?.state ?? null,
    ],
    comments: [data.comments.totalCount, commentRevisions],
    deferredKey,
  });
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `open:${digest}`;
}

/**
 * Whether the PR is settled enough for idle backoff (no checks or suites
 * actively running, mergeability computed, and no deferred reruns waiting).
 */
export function isProbeSettled(
  probe: Pick<GateProbeData, 'state' | 'mergeable' | 'commits'>,
  deferredRuns: readonly number[] = [],
): boolean {
  if (probe.state !== 'OPEN') return true;
  if (probe.mergeable === 'UNKNOWN') return false;
  if (deferredRuns.length > 0) return false;
  const commit = probe.commits.nodes[0]?.commit;
  if (!commit) return true;
  const rollup = commit.statusCheckRollup;
  if (rollup) {
    if (
      rollup.contexts.checkRunCountsByState?.some(
        (entry) => entry.count > 0 && PENDING_CHECK_RUN_STATES.has(entry.state),
      )
    ) {
      return false;
    }
    if (
      rollup.contexts.statusContextCountsByState?.some(
        (entry) => entry.count > 0 && PENDING_STATUS_STATES.has(entry.state),
      )
    ) {
      return false;
    }
  }
  if (
    commit.checkSuites?.nodes.some(
      (suite) =>
        suite.status !== undefined &&
        suite.status !== null &&
        suite.status !== 'COMPLETED',
    )
  ) {
    return false;
  }
  if (
    commit.status?.contexts.some((ctx) => PENDING_STATUS_STATES.has(ctx.state))
  ) {
    return false;
  }
  return true;
}

/**
 * Stepped idle backoff interval in milliseconds.
 * - Normal idle (`every = 2m`): quiet#1 -> 2m, quiet#2 -> 4m, quiet#3+ -> 8m cap.
 * - Waiting on human (`needsHuman` non-empty or PR stopped): quiet#1 -> 4m, quiet#2+ -> 8m cap.
 */
export function computeIdleBackoffMs(
  everyMinutes: number,
  quietStreak: number,
  waitingHuman: boolean,
): number {
  const everyMs = Math.max(1, everyMinutes) * 60_000;
  const capMs = Math.max(MAX_IDLE_BACKOFF_MS, everyMs);
  if (quietStreak <= 0) return everyMs;
  const exponent = waitingHuman ? quietStreak : quietStreak - 1;
  if (exponent <= 0) return everyMs;
  return Math.min(everyMs * 2 ** Math.min(exponent, 4), capMs);
}

/**
 * Whether a scheduled gate tick should skip its remote GitHub query due to
 * active idle backoff. Manual probes (`session === ''`), pending abandoned
 * fixes, state changes, and backwards clock jumps always bypass backoff.
 */
export function shouldSkipForBackoff(args: {
  session: string;
  state: AutofixPrState | null;
  backoff: AutofixPrGateBackoff | undefined;
  hasProbeFingerprint: boolean;
  hasUnreportedAbandonedFix: boolean;
  nowMs: number;
}): boolean {
  const {
    session,
    state,
    backoff,
    hasProbeFingerprint,
    hasUnreportedAbandonedFix,
    nowMs,
  } = args;
  if (session === '' || !state || !backoff || !hasProbeFingerprint) {
    return false;
  }
  if (hasUnreportedAbandonedFix) return false;
  if (backoff.stateSig !== gateStateSig(state)) return false;
  const nextMs = Date.parse(backoff.nextRemoteCheckAt);
  if (!Number.isFinite(nextMs)) return false;
  const everyMs = (state.watch?.every ?? DEFAULT_EVERY) * 60_000;
  const capMs = Math.max(MAX_IDLE_BACKOFF_MS, everyMs);
  const graceMs = Math.min(CRON_JITTER_GRACE_MS, Math.floor(everyMs / 4));
  const remaining = nextMs - nowMs;
  return remaining > graceMs && remaining <= capMs;
}

/** Compute updated backoff cursor entry after an unchanged settled probe. */
export function computeNextBackoff(args: {
  state: AutofixPrState;
  previous: AutofixPrGateBackoff | undefined;
  stopped: 'merged' | 'closed' | null;
  nowMs: number;
}): AutofixPrGateBackoff {
  const { state, previous, stopped, nowMs } = args;
  const stateSig = gateStateSig(state);
  const prevStreak = previous?.stateSig === stateSig ? previous.quietStreak : 0;
  const quietStreak = prevStreak + 1;
  const every = state.watch?.every ?? DEFAULT_EVERY;
  const everyMs = every * 60_000;
  const waitingHuman = (state.needsHuman?.length ?? 0) > 0 || stopped !== null;
  const intervalMs = computeIdleBackoffMs(every, quietStreak, waitingHuman);
  // When still at 1 * every (e.g. first normal quiet check), record nowMs so
  // the next scheduled tick still probes while remembering `quietStreak: 1`.
  const nextRemoteCheckAt = new Date(
    intervalMs > everyMs ? nowMs + intervalMs : nowMs,
  ).toISOString();
  return { quietStreak, nextRemoteCheckAt, stateSig };
}

const UNSUPPORTED_FIELD_RE =
  /(?:Field ['"]|Cannot query field ['"])(?:checkRunCountsByState|statusContextCountsByState|totalCount|updatedAt|status|state)['"](?: doesn't exist| on type)|Unknown field/i;

export function isUnsupportedProbeFieldError(err: unknown): boolean {
  const stderr =
    typeof (err as { stderr?: unknown } | null)?.stderr === 'string'
      ? (err as { stderr: string }).stderr
      : '';
  const stdout =
    typeof (err as { stdout?: unknown } | null)?.stdout === 'string'
      ? (err as { stdout: string }).stdout
      : '';
  const msg = err instanceof Error ? err.message : '';
  return (
    UNSUPPORTED_FIELD_RE.test(stderr) ||
    UNSUPPORTED_FIELD_RE.test(stdout) ||
    UNSUPPORTED_FIELD_RE.test(msg)
  );
}

/**
 * Stage 1 lightweight probe query. Returns `{ unsupported: true }` when an
 * older GHES instance rejects newer probe fields so the caller falls back
 * transparently to Stage 2 full `PR_QUERY`.
 */
export function fetchGateProbe(target: {
  owner: string;
  repo: string;
  prNumber: number;
}):
  | { ok: true; probe: GateProbeData | null }
  | { ok: false; unsupported: true } {
  let raw: string;
  try {
    raw = gh(
      'api',
      'graphql',
      '-f',
      `query=${GATE_PROBE_QUERY}`,
      '-f',
      `owner=${target.owner}`,
      '-f',
      `name=${target.repo}`,
      '-F',
      `number=${target.prNumber}`,
    );
  } catch (err) {
    if (isUnsupportedProbeFieldError(err)) {
      return { ok: false, unsupported: true };
    }
    throw err;
  }
  const parsed = JSON.parse(raw) as {
    errors?: Array<{ message?: string }>;
    data?: { repository?: { pullRequest?: GateProbeData | null } | null };
  };
  if (parsed.errors && parsed.errors.length > 0) {
    const joined = parsed.errors.map((e) => e.message ?? '').join('; ');
    if (UNSUPPORTED_FIELD_RE.test(joined)) {
      return { ok: false, unsupported: true };
    }
    throw new Error(`GraphQL gate probe error: ${joined}`);
  }
  return {
    ok: true,
    probe: parsed.data?.repository?.pullRequest ?? null,
  };
}
