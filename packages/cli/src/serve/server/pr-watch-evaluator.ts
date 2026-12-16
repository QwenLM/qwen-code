/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure PR watch state machine: evaluates one observed PR snapshot and optional
 * remarks list against the persisted watch baseline without I/O or wall-clock
 * access.
 */

export const PR_WATCH_WAKE_LIMIT = 10;
export const PR_WATCH_NO_CHECKS_MS = 15 * 60 * 1000;
export const PR_WATCH_MAX_CHECK_LIST = 200;
export const PR_WATCH_MAX_REMARK_IDS = 128;

export type PrWatchCheckStatus =
  | 'success'
  | 'failure'
  | 'pending'
  | 'action-required'
  | 'cancelled'
  | 'skipped'
  | 'neutral';

export interface PrWatchCheckEntry {
  name: string;
  status: PrWatchCheckStatus;
  required?: boolean;
  url?: string | null;
  /**
   * Synthetic marker inserted when an auxiliary check lookup (such as fork PR
   * workflow approval inspection) failed. While any placeholder is present,
   * the evaluator withholds `checks-passed`, `no-checks`, and baseline exit.
   */
  placeholder?: boolean;
}

export interface PrWatchRemarkEntry {
  id: string;
  author?: string | null;
  createdAt: string;
  editedAt?: string | null;
  body?: string;
  kind?: 'issue-comment' | 'review' | 'review-thread';
  path?: string | null;
  reviewState?: string | null;
}

export interface PrWatchMergeQueueRemoval {
  id: string;
  removedAt: string;
  reason?: string | null;
}

export interface PrWatchEvalState {
  startedAt: string;
  headSha?: string;
  awaitingBaseline?: 'all' | 'checks';
  failedChecks: string[];
  passed: boolean;
  passedChecks: string[];
  owedChecks?: string[];
  awaitingApproval?: string[];
  approvalAnnounced?: boolean;
  checksPending?: boolean;
  checksAwaitedSince?: string | null;
  remarksThrough: string;
  remarkIds: string[];
  conflicting: boolean;
  rebaseRequired?: boolean;
  mergeQueueRemovalId?: string | null;
  wakes: number;
}

export interface PrWatchEvalDetail {
  state: 'open' | 'merged' | 'closed';
  headSha?: string | null;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  rebaseRequired?: boolean;
  checks: readonly PrWatchCheckEntry[];
  /**
   * `undefined` means merge queue history was not queried (e.g. GHES host);
   * `null` means queried and no removal event exists.
   */
  mergeQueueRemoval?: PrWatchMergeQueueRemoval | null;
  viewer?: string | null;
  author?: string | null;
  /**
   * True when the host reliably reports all checks (so an empty list after
   * {@link PR_WATCH_NO_CHECKS_MS} is actionable).
   */
  checksAlwaysReport?: boolean;
}

export type PrWatchEvalChange =
  | { kind: 'checks-failed'; checks: string[] }
  | { kind: 'checks-passed'; count: number; required: boolean }
  | { kind: 'checks-awaiting-approval'; checks: string[] }
  | { kind: 'no-checks' }
  | { kind: 'remarks'; remarks: PrWatchRemarkEntry[] }
  | { kind: 'conflict' }
  | { kind: 'rebase-required' }
  | { kind: 'merge-queue-removed'; reason: string | null }
  | { kind: 'merged' }
  | { kind: 'closed' };

export interface PrWatchEvalReport {
  changes: PrWatchEvalChange[];
  next: PrWatchEvalState;
  exhausted: boolean;
}

export interface CreatePrWatchEvalStateOptions {
  startedAt: string;
  headSha?: string;
  checksPendingAtStart?: boolean;
  endedWatch?: PrWatchEvalState;
}

const ACTIONS_RUN_URL_PATTERN =
  /^(https?:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/\d+)(?:[/?#]|$)/i;

/**
 * Extracts a canonical workflow-run key from a check URL when it points to a
 * GitHub Actions run, falling back to the check name so multiple jobs under
 * one gated workflow share a single approval identity.
 */
export function extractApprovalKey(check: PrWatchCheckEntry): string {
  if (typeof check.url === 'string' && check.url.trim().length > 0) {
    const match = ACTIONS_RUN_URL_PATTERN.exec(check.url.trim());
    if (match) return match[1]!.toLowerCase();
  }
  return check.name.trim();
}

function uniqBounded(values: readonly string[], cap: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= cap) break;
  }
  return out;
}

// Qwen Code contract: concurrency-group cancellations (`cancelled`) are never
// CI failures; only `failure` counts as failed.
function isFailedCheck(check: PrWatchCheckEntry): boolean {
  return check.placeholder !== true && check.status === 'failure';
}

function isPassedCheck(check: PrWatchCheckEntry): boolean {
  return (
    check.placeholder !== true &&
    (check.status === 'success' ||
      check.status === 'neutral' ||
      check.status === 'skipped')
  );
}

function isPendingCheck(check: PrWatchCheckEntry): boolean {
  return check.placeholder !== true && check.status === 'pending';
}

function isAwaitingApprovalCheck(check: PrWatchCheckEntry): boolean {
  return check.placeholder !== true && check.status === 'action-required';
}

/**
 * Truncates a snippet to at most `maxUnits` UTF-16 code units without
 * splitting an astral surrogate pair (e.g. emoji) and strips control/bidi
 * characters.
 */
export function truncatePrWatchSnippet(raw: string, maxUnits: number): string {
  const cleaned = Array.from(raw)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      if (code <= 31 || (code >= 127 && code <= 159)) return false;
      if (code >= 0x200b && code <= 0x200f) return false;
      if (code >= 0x202a && code <= 0x202e) return false;
      if (code >= 0x2066 && code <= 0x2069) return false;
      return code !== 0xfeff;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxUnits) return cleaned;
  let units = 0;
  let end = 0;
  for (const ch of cleaned) {
    if (units + ch.length > maxUnits) break;
    units += ch.length;
    end += ch.length;
  }
  return cleaned.slice(0, end).trimEnd();
}

/**
 * Creates a fresh watch evaluator state, optionally inheriting already-reported
 * check/conflict/queue baselines from a prior `endedWatch` so re-watching a PR
 * does not replay stale alerts.
 */
export function createPrWatchEvalState(
  options: CreatePrWatchEvalStateOptions,
): PrWatchEvalState {
  const { startedAt, headSha, checksPendingAtStart, endedWatch } = options;
  if (endedWatch) {
    const inherited: PrWatchEvalState = {
      startedAt,
      ...(endedWatch.headSha !== undefined
        ? { headSha: endedWatch.headSha }
        : headSha !== undefined
          ? { headSha }
          : {}),
      ...(endedWatch.awaitingBaseline !== undefined
        ? { awaitingBaseline: endedWatch.awaitingBaseline }
        : {}),
      failedChecks: [...endedWatch.failedChecks],
      passed: endedWatch.passed,
      passedChecks: [...endedWatch.passedChecks],
      ...(endedWatch.owedChecks !== undefined
        ? { owedChecks: [...endedWatch.owedChecks] }
        : {}),
      ...(endedWatch.awaitingApproval !== undefined
        ? { awaitingApproval: [...endedWatch.awaitingApproval] }
        : {}),
      ...(endedWatch.approvalAnnounced !== undefined
        ? { approvalAnnounced: endedWatch.approvalAnnounced }
        : {}),
      ...(checksPendingAtStart !== undefined
        ? { checksPending: checksPendingAtStart }
        : endedWatch.checksPending !== undefined
          ? { checksPending: endedWatch.checksPending }
          : {}),
      ...(endedWatch.checksAwaitedSince !== undefined
        ? { checksAwaitedSince: endedWatch.checksAwaitedSince }
        : {}),
      remarksThrough: startedAt,
      remarkIds: [],
      conflicting: endedWatch.conflicting,
      ...(endedWatch.rebaseRequired !== undefined
        ? { rebaseRequired: endedWatch.rebaseRequired }
        : {}),
      ...(endedWatch.mergeQueueRemovalId !== undefined
        ? { mergeQueueRemovalId: endedWatch.mergeQueueRemovalId }
        : {}),
      wakes: 0,
    };
    return inherited;
  }

  return {
    startedAt,
    ...(headSha !== undefined ? { headSha } : {}),
    awaitingBaseline: 'all',
    failedChecks: [],
    passed: false,
    passedChecks: [],
    ...(checksPendingAtStart !== undefined
      ? { checksPending: checksPendingAtStart }
      : {}),
    remarksThrough: startedAt,
    remarkIds: [],
    conflicting: false,
    wakes: 0,
  };
}

function remarkActiveMs(remark: PrWatchRemarkEntry): number | undefined {
  const raw = remark.editedAt ?? remark.createdAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Evaluates a single PR observation against `watch` and produces the list of
 * actionable changes, the updated state, and whether the pure-comment wake
 * circuit breaker tripped.
 */
export function evaluatePrWatch(
  watch: PrWatchEvalState,
  detail: PrWatchEvalDetail,
  remarks: readonly PrWatchRemarkEntry[] | null,
  nowMs: number,
): PrWatchEvalReport {
  const changes: PrWatchEvalChange[] = [];
  const nextHeadSha =
    typeof detail.headSha === 'string' && detail.headSha.length > 0
      ? detail.headSha
      : watch.headSha;
  const headMoved =
    watch.headSha !== undefined &&
    nextHeadSha !== undefined &&
    watch.headSha !== nextHeadSha;

  const baselineAll = watch.awaitingBaseline === 'all';
  const checksBaseline = watch.awaitingBaseline !== undefined;
  const unread = detail.checks.some((check) => check.placeholder === true);

  // Terminal state check: emit merged/closed and stop waiting on checks.
  if (detail.state === 'merged' || detail.state === 'closed') {
    changes.push({ kind: detail.state });
    const next: PrWatchEvalState = {
      ...watch,
      ...(nextHeadSha !== undefined ? { headSha: nextHeadSha } : {}),
      checksPending: false,
      checksAwaitedSince: null,
      wakes: 0,
    };
    delete next.awaitingBaseline;
    return { changes, next, exhausted: false };
  }

  const realChecks = detail.checks.filter(
    (check) => check.placeholder !== true,
  );

  // 1. Workflow approval hold (`action-required`), kept separate from failures.
  const prevAwaitingApproval = headMoved ? [] : (watch.awaitingApproval ?? []);
  const prevApprovalAnnounced = headMoved
    ? false
    : watch.approvalAnnounced === true;
  const reportedApprovals = realChecks.filter(isAwaitingApprovalCheck);
  const reportedApprovalKeys = uniqBounded(
    reportedApprovals.map(extractApprovalKey),
    PR_WATCH_MAX_CHECK_LIST,
  );

  // Retain previously known gated runs through intermittent reads that miss
  // them until the run actually finishes or disappears only after producing
  // completed non-approval jobs.
  const jobsPendingByKey = new Set<string>();
  const finishedByKey = new Set<string>();
  for (const check of realChecks) {
    const key = extractApprovalKey(check);
    const trimmedName = check.name.trim();
    const target =
      isPendingCheck(check) || isAwaitingApprovalCheck(check)
        ? jobsPendingByKey
        : finishedByKey;
    if (key) target.add(key);
    if (trimmedName) target.add(trimmedName);
  }
  const carriedApprovals = prevAwaitingApproval.filter((key) => {
    if (reportedApprovalKeys.includes(key)) return true;
    if (unread) return true;
    if (jobsPendingByKey.has(key)) return true;
    // If the run has finished jobs and no pending/approval jobs remain, drop the hold.
    return !finishedByKey.has(key);
  });
  const nextAwaitingApproval = uniqBounded(
    [...carriedApprovals, ...reportedApprovalKeys],
    PR_WATCH_MAX_CHECK_LIST,
  );
  let nextApprovalAnnounced = prevApprovalAnnounced;
  if (
    nextAwaitingApproval.length > 0 &&
    !prevApprovalAnnounced &&
    !checksBaseline
  ) {
    const names = uniqBounded(
      reportedApprovals.length > 0
        ? reportedApprovals.map((check) => check.name)
        : nextAwaitingApproval,
      PR_WATCH_MAX_CHECK_LIST,
    );
    changes.push({ kind: 'checks-awaiting-approval', checks: names });
    nextApprovalAnnounced = true;
  } else if (nextAwaitingApproval.length > 0 && checksBaseline) {
    // Baseline existing approval holds silently so they do not alert later.
    nextApprovalAnnounced = true;
  }

  // 2. Failing checks (never includes `cancelled` or `action-required`).
  const prevFailed = headMoved ? [] : watch.failedChecks;
  const failedNow = uniqBounded(
    realChecks.filter(isFailedCheck).map((check) => check.name),
    PR_WATCH_MAX_CHECK_LIST,
  );
  const allowFirstReadFailures =
    !checksBaseline || watch.checksPending === true;
  const newFailed = failedNow.filter((name) => !prevFailed.includes(name));
  if (newFailed.length > 0 && allowFirstReadFailures) {
    changes.push({ kind: 'checks-failed', checks: newFailed });
  }
  const nextFailedChecks = unread
    ? uniqBounded([...prevFailed, ...failedNow], PR_WATCH_MAX_CHECK_LIST)
    : failedNow;

  // 3. Required vs advisory checks + `owedChecks`.
  const prevPassed = headMoved ? false : watch.passed;
  const prevPassedChecks = headMoved ? [] : watch.passedChecks;
  const prevOwedChecks = headMoved ? undefined : watch.owedChecks;

  const requiredChecks = realChecks.filter((check) => check.required === true);
  const hasRequired = requiredChecks.length > 0;
  const gate = hasRequired ? requiredChecks : realChecks;

  const passedNow =
    !unread &&
    nextAwaitingApproval.length === 0 &&
    gate.length > 0 &&
    gate.every(isPassedCheck);

  const gatePassedNames = passedNow
    ? uniqBounded(
        gate.map((check) => check.name),
        PR_WATCH_MAX_CHECK_LIST,
      )
    : [];

  // Re-notify when a new required check appears and passes after an earlier
  // required pass; ignore advisory additions and legacy watches without saved
  // `passedChecks`.
  const gateGrew =
    hasRequired &&
    prevPassed &&
    prevPassedChecks.length > 0 &&
    gatePassedNames.some((name) => !prevPassedChecks.includes(name));

  let nextPassed = prevPassed;
  let nextPassedChecks = prevPassedChecks;
  let nextOwedChecks = prevOwedChecks;

  if (passedNow) {
    const newlyPassed = !prevPassed || gateGrew;
    nextPassed = true;
    nextPassedChecks = gatePassedNames;
    if (newlyPassed) {
      if (!checksBaseline) {
        changes.push({
          kind: 'checks-passed',
          count: gate.length,
          required: hasRequired,
        });
      }
      if (hasRequired) {
        const pendingAdvisory = uniqBounded(
          realChecks
            .filter(
              (check) =>
                check.required !== true &&
                (isPendingCheck(check) || isAwaitingApprovalCheck(check)),
            )
            .map((check) => check.name),
          PR_WATCH_MAX_CHECK_LIST,
        );
        nextOwedChecks =
          pendingAdvisory.length > 0 ? pendingAdvisory : undefined;
      } else {
        nextOwedChecks = undefined;
      }
    } else if (prevOwedChecks && prevOwedChecks.length > 0) {
      const byName = new Map<string, PrWatchCheckEntry>();
      for (const check of realChecks) {
        byName.set(check.name, check);
      }
      const stillPending = prevOwedChecks.filter((name) => {
        const entry = byName.get(name);
        return (
          entry !== undefined &&
          (isPendingCheck(entry) || isAwaitingApprovalCheck(entry))
        );
      });
      if (stillPending.length > 0) {
        nextOwedChecks = stillPending;
      } else {
        nextOwedChecks = undefined;
        const anyOwedFailed = prevOwedChecks.some((name) => {
          const entry = byName.get(name);
          return entry !== undefined && isFailedCheck(entry);
        });
        if (!checksBaseline && !anyOwedFailed) {
          changes.push({
            kind: 'checks-passed',
            count: realChecks.length,
            required: false,
          });
        }
      }
    }
  } else if (!unread) {
    if (gate.some(isFailedCheck) || gate.some(isPendingCheck)) {
      nextPassed = false;
      nextPassedChecks = [];
      nextOwedChecks = undefined;
    }
  }

  // 4. 15-minute `no-checks` clock.
  const hasRealChecks = realChecks.length > 0;
  let nextChecksAwaitedSince: string | null | undefined;
  if (hasRealChecks) {
    nextChecksAwaitedSince = null;
  } else if (headMoved || baselineAll) {
    nextChecksAwaitedSince = new Date(nowMs).toISOString();
  } else if (typeof watch.checksAwaitedSince === 'string') {
    const awaitedMs = Date.parse(watch.checksAwaitedSince);
    if (
      !unread &&
      Number.isFinite(awaitedMs) &&
      nowMs - awaitedMs >= PR_WATCH_NO_CHECKS_MS
    ) {
      if (detail.checksAlwaysReport === true && !checksBaseline) {
        changes.push({ kind: 'no-checks' });
      }
      nextChecksAwaitedSince = null;
    } else {
      nextChecksAwaitedSince = watch.checksAwaitedSince;
    }
  } else {
    // Legacy watches saved before `checksAwaitedSince` existed do not
    // retroactively fire `no-checks` on their already-seen head.
    nextChecksAwaitedSince = null;
  }

  // 5. Conflict and rebase edge detection.
  const prevConflicting = headMoved ? false : watch.conflicting;
  const nextConflicting =
    detail.mergeable === 'conflicting'
      ? true
      : detail.mergeable === 'mergeable'
        ? false
        : prevConflicting;
  if (!baselineAll && nextConflicting && !prevConflicting) {
    changes.push({ kind: 'conflict' });
  }

  const prevRebaseRequired = headMoved ? false : watch.rebaseRequired === true;
  const nextRebaseRequired =
    typeof detail.rebaseRequired === 'boolean'
      ? detail.rebaseRequired
      : prevRebaseRequired;
  if (!baselineAll && nextRebaseRequired && !prevRebaseRequired) {
    changes.push({ kind: 'rebase-required' });
  }

  // 6. Merge queue removal (ignores `reason === 'merged'`, floors first read
  //    to the second the watch started, deduplicates by event id thereafter).
  let nextMergeQueueRemovalId = watch.mergeQueueRemovalId;
  if (detail.mergeQueueRemoval !== undefined) {
    if (detail.mergeQueueRemoval === null) {
      if (nextMergeQueueRemovalId === undefined) {
        nextMergeQueueRemovalId = null;
      }
    } else {
      const removal = detail.mergeQueueRemoval;
      const reason = removal.reason ?? null;
      const isMergedRemoval =
        typeof reason === 'string' && reason.trim().toLowerCase() === 'merged';
      const startedMs = Date.parse(watch.startedAt);
      const startedFloorMs = Number.isFinite(startedMs)
        ? Math.floor(startedMs / 1000) * 1000
        : 0;
      const removedMs = Date.parse(removal.removedAt);
      const isPreWatchHistory =
        watch.mergeQueueRemovalId === undefined &&
        Number.isFinite(removedMs) &&
        removedMs < startedFloorMs;

      if (
        !isMergedRemoval &&
        !isPreWatchHistory &&
        removal.id !== watch.mergeQueueRemovalId
      ) {
        changes.push({ kind: 'merge-queue-removed', reason });
      }
      nextMergeQueueRemovalId = removal.id;
    }
  }

  // 7. Remarks watermark + same-second ID deduplication + self filtering.
  let nextRemarksThrough = watch.remarksThrough;
  let nextRemarkIds = [...watch.remarkIds];
  if (remarks !== null) {
    const selfLogin = (detail.viewer ?? detail.author)?.trim().toLowerCase();
    const throughMs = Date.parse(watch.remarksThrough);
    const seenAtWatermark = new Set(watch.remarkIds);
    const fresh: Array<{ remark: PrWatchRemarkEntry; ms: number }> = [];
    for (const remark of remarks) {
      if (!remark.id) continue;
      const authorLogin = remark.author?.trim().toLowerCase();
      if (selfLogin && authorLogin === selfLogin) continue;
      const ms = remarkActiveMs(remark);
      if (ms === undefined) continue;
      if (
        !Number.isFinite(throughMs) ||
        ms > throughMs ||
        (ms === throughMs && !seenAtWatermark.has(remark.id))
      ) {
        fresh.push({ remark, ms });
      }
    }
    if (fresh.length > 0) {
      fresh.sort(
        (a, b) => a.ms - b.ms || a.remark.id.localeCompare(b.remark.id),
      );
      changes.push({
        kind: 'remarks',
        remarks: fresh.map((entry) => entry.remark),
      });
      let maxMs = Number.isFinite(throughMs) ? throughMs : -Infinity;
      for (const entry of fresh) {
        if (entry.ms > maxMs) maxMs = entry.ms;
      }
      const atMax = fresh
        .filter((entry) => entry.ms === maxMs)
        .map((entry) => entry.remark.id);
      if (!Number.isFinite(throughMs) || maxMs > throughMs) {
        nextRemarksThrough = new Date(maxMs).toISOString();
        nextRemarkIds = uniqBounded(atMax, PR_WATCH_MAX_REMARK_IDS);
      } else {
        nextRemarkIds = uniqBounded(
          [...watch.remarkIds, ...atMax],
          PR_WATCH_MAX_REMARK_IDS,
        );
      }
    }
  }

  // 8. Baseline exit & `checksPending` calculation.
  // Only a read that cannot be trusted to show checks leaves the baseline open.
  let nextAwaitingBaseline = watch.awaitingBaseline;
  if (nextAwaitingBaseline !== undefined) {
    if (unread || (nextHeadSha === undefined && realChecks.length === 0)) {
      nextAwaitingBaseline = 'checks';
    } else {
      nextAwaitingBaseline = undefined;
    }
  }

  const nextChecksPending =
    unread ||
    nextAwaitingBaseline !== undefined ||
    nextAwaitingApproval.length > 0 ||
    realChecks.some(isPendingCheck) ||
    typeof nextChecksAwaitedSince === 'string';

  // 9. Comment-only wake circuit breaker.
  const commentsOnly =
    changes.length > 0 && changes.every((change) => change.kind === 'remarks');
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const nextWakes = progress ? 0 : commentsOnly ? watch.wakes + 1 : watch.wakes;
  const exhausted = commentsOnly && nextWakes >= PR_WATCH_WAKE_LIMIT;

  const next: PrWatchEvalState = {
    startedAt: watch.startedAt,
    ...(nextHeadSha !== undefined ? { headSha: nextHeadSha } : {}),
    ...(nextAwaitingBaseline !== undefined
      ? { awaitingBaseline: nextAwaitingBaseline }
      : {}),
    failedChecks: nextFailedChecks,
    passed: nextPassed,
    passedChecks: nextPassedChecks,
    ...(nextOwedChecks !== undefined ? { owedChecks: nextOwedChecks } : {}),
    ...(nextAwaitingApproval.length > 0
      ? { awaitingApproval: nextAwaitingApproval }
      : {}),
    ...(nextApprovalAnnounced ? { approvalAnnounced: true } : {}),
    checksPending: nextChecksPending,
    ...(nextChecksAwaitedSince !== undefined
      ? { checksAwaitedSince: nextChecksAwaitedSince }
      : {}),
    remarksThrough: nextRemarksThrough,
    remarkIds: nextRemarkIds,
    conflicting: nextConflicting,
    ...(nextRebaseRequired ? { rebaseRequired: true } : {}),
    ...(nextMergeQueueRemovalId !== undefined
      ? { mergeQueueRemovalId: nextMergeQueueRemovalId }
      : {}),
    wakes: nextWakes,
  };

  return { changes, next, exhausted };
}
