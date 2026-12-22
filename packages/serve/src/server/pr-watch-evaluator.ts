/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure PR watch state machine: evaluates one observed PR snapshot against the
 * persisted watch baseline without I/O or wall-clock access.
 */

export const PR_WATCH_NO_CHECKS_MS = 15 * 60 * 1000;
export const PR_WATCH_MAX_CHECK_LIST = 200;
export const PR_WATCH_VERIFICATION_REPORTED_HEADS_CAP = 64;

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

export interface PrWatchMergeQueueRemoval {
  id: string;
  removedAt: string;
  reason?: string | null;
}

export interface PrWatchEvalVerification {
  status?: string;
  headSha?: string;
  verdict?: string;
  summary?: string;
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
  conflicting: boolean;
  mergeQueueRemovalId?: string | null;
  verification?: PrWatchEvalVerification | null;
  /** Last head SHA for which a verification-failed event was emitted (or baselined). */
  verificationFailureReportedHeadSha?: string;
  /** Bounded heads whose verification failure was emitted (or baselined). */
  verificationFailureReportedHeads?: string[];
}

export interface PrWatchEvalDetail {
  state: 'open' | 'merged' | 'closed';
  headSha?: string | null;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  checks: readonly PrWatchCheckEntry[];
  /**
   * `undefined` means merge queue history was not queried (e.g. GHES host);
   * `null` means queried and no removal event exists.
   */
  mergeQueueRemoval?: PrWatchMergeQueueRemoval | null;
  /**
   * True when the host reliably reports all checks (so an empty list after
   * {@link PR_WATCH_NO_CHECKS_MS} is actionable).
   */
  checksAlwaysReport?: boolean;
  verification?: PrWatchEvalVerification | null;
}

export type PrWatchEvalChange =
  | { kind: 'checks-failed'; checks: string[] }
  | { kind: 'checks-passed'; count: number; required: boolean }
  | { kind: 'checks-awaiting-approval'; checks: string[] }
  | { kind: 'no-checks' }
  | { kind: 'conflict' }
  | { kind: 'merge-queue-removed'; reason: string | null }
  | { kind: 'verification-failed'; headSha: string; summary?: string }
  | { kind: 'merged' }
  | { kind: 'closed' };

export interface PrWatchEvalReport {
  changes: PrWatchEvalChange[];
  next: PrWatchEvalState;
}

export interface CreatePrWatchEvalStateOptions {
  startedAt: string;
  headSha?: string;
  checksPendingAtStart?: boolean;
  endedWatch?: PrWatchEvalState;
}

const ACTIONS_RUN_URL_PATTERN =
  /^(https?:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/\d+)(?:[/?#]|$)/i;

const VERIFICATION_HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;

/**
 * Case-insensitive 7–64 hex prefix match between a verification report's
 * headSha and the PR's current headSha.
 */
export function verificationHeadMatches(
  verificationHeadSha: string | null | undefined,
  prHeadSha: string | null | undefined,
): boolean {
  const a =
    typeof verificationHeadSha === 'string' ? verificationHeadSha.trim() : '';
  const b = typeof prHeadSha === 'string' ? prHeadSha.trim() : '';
  if (!a || !b) return false;
  if (!VERIFICATION_HEX_SHA_RE.test(a) || !VERIFICATION_HEX_SHA_RE.test(b)) {
    return false;
  }
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  return aLower.startsWith(bLower) || bLower.startsWith(aLower);
}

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
      checksAwaitedSince:
        typeof endedWatch.checksAwaitedSince === 'string'
          ? endedWatch.checksAwaitedSince
          : startedAt,
      conflicting: endedWatch.conflicting,
      ...(endedWatch.mergeQueueRemovalId !== undefined
        ? { mergeQueueRemovalId: endedWatch.mergeQueueRemovalId }
        : {}),
      ...(endedWatch.verification !== undefined
        ? {
            verification: endedWatch.verification
              ? { ...endedWatch.verification }
              : null,
          }
        : {}),
      ...(endedWatch.verificationFailureReportedHeadSha !== undefined
        ? {
            verificationFailureReportedHeadSha:
              endedWatch.verificationFailureReportedHeadSha,
          }
        : {}),
      ...(endedWatch.verificationFailureReportedHeads !== undefined
        ? {
            verificationFailureReportedHeads: [
              ...endedWatch.verificationFailureReportedHeads,
            ],
          }
        : {}),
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
    conflicting: false,
  };
}

export interface PrWatchVerificationEvaluationResult {
  change?: { kind: 'verification-failed'; headSha: string; summary?: string };
  nextVerification: PrWatchEvalVerification | null | undefined;
  nextVerificationFailureReportedHeadSha?: string;
  nextVerificationFailureReportedHeads?: string[];
}

/**
 * Shared verification state update + event generation used by both full
 * observation evaluation and fingerprint comment-only polling. Deduplicates
 * per head SHA via the bounded reported-heads list, so a same-head rerun
 * (`failed -> running -> failed`) and returning to an already reported head
 * (`A -> B -> A`) never emit twice within the retention window.
 */
export function evaluatePrWatchVerification(input: {
  watch: Pick<
    PrWatchEvalState,
    | 'headSha'
    | 'verification'
    | 'verificationFailureReportedHeadSha'
    | 'verificationFailureReportedHeads'
    | 'checksPending'
    | 'awaitingBaseline'
  >;
  nextHeadSha: string | undefined;
  detailVerification: PrWatchEvalVerification | null | undefined;
}): PrWatchVerificationEvaluationResult {
  const { watch, nextHeadSha, detailVerification } = input;
  const baselineAll = watch.awaitingBaseline === 'all';
  const reportedHeads: string[] = watch.verificationFailureReportedHeads
    ? [...watch.verificationFailureReportedHeads]
    : watch.verificationFailureReportedHeadSha !== undefined
      ? [watch.verificationFailureReportedHeadSha]
      : [];

  let nextVerification: PrWatchEvalVerification | null | undefined =
    watch.verification &&
    verificationHeadMatches(watch.verification.headSha, nextHeadSha)
      ? watch.verification
      : undefined;
  if (detailVerification === null) {
    nextVerification = null;
  } else if (
    detailVerification !== undefined &&
    verificationHeadMatches(detailVerification.headSha, nextHeadSha)
  ) {
    nextVerification = { ...detailVerification };
  }

  let nextReportedHead = watch.verificationFailureReportedHeadSha;
  let change: PrWatchVerificationEvaluationResult['change'];
  if (
    detailVerification &&
    detailVerification.status === 'failed' &&
    nextHeadSha !== undefined &&
    verificationHeadMatches(detailVerification.headSha, nextHeadSha)
  ) {
    const alreadyReported = reportedHeads.some((head) =>
      verificationHeadMatches(head, nextHeadSha),
    );
    if (!alreadyReported) {
      nextReportedHead = nextHeadSha;
      reportedHeads.push(nextHeadSha);
      if (reportedHeads.length > PR_WATCH_VERIFICATION_REPORTED_HEADS_CAP) {
        reportedHeads.splice(
          0,
          reportedHeads.length - PR_WATCH_VERIFICATION_REPORTED_HEADS_CAP,
        );
      }
      if (!baselineAll || watch.checksPending === true) {
        const summary =
          typeof detailVerification.summary === 'string' &&
          detailVerification.summary.trim().length > 0
            ? detailVerification.summary.trim()
            : undefined;
        change = {
          kind: 'verification-failed',
          headSha: nextHeadSha,
          ...(summary !== undefined ? { summary } : {}),
        };
        nextVerification = {
          ...detailVerification,
          status: 'failed',
          headSha: detailVerification.headSha ?? nextHeadSha,
        };
      }
    }
  }

  return {
    ...(change !== undefined ? { change } : {}),
    nextVerification,
    ...(nextReportedHead !== undefined
      ? { nextVerificationFailureReportedHeadSha: nextReportedHead }
      : {}),
    ...(reportedHeads.length > 0
      ? { nextVerificationFailureReportedHeads: reportedHeads }
      : {}),
  };
}

/**
 * Evaluates a single PR observation against `watch` and produces the list of
 * actionable changes and the updated state.
 */
export function evaluatePrWatch(
  watch: PrWatchEvalState,
  detail: PrWatchEvalDetail,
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
    };
    delete next.awaitingBaseline;
    return { changes, next };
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

  const decisiveChecks = realChecks.filter(
    (check) => check.status !== 'cancelled',
  );
  const requiredChecks = realChecks.filter((check) => check.required === true);
  const hasRequired = requiredChecks.length > 0;
  const gate = hasRequired ? requiredChecks : decisiveChecks;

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
            count: decisiveChecks.length,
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
      if (detail.checksAlwaysReport !== true) {
        nextChecksAwaitedSince = null;
      } else if (checksBaseline) {
        nextChecksAwaitedSince = watch.checksAwaitedSince;
      } else {
        changes.push({ kind: 'no-checks' });
        nextChecksAwaitedSince = null;
      }
    } else {
      nextChecksAwaitedSince = watch.checksAwaitedSince;
    }
  } else {
    // Legacy watches saved before `checksAwaitedSince` existed do not
    // retroactively fire `no-checks` on their already-seen head.
    nextChecksAwaitedSince = null;
  }

  // 5. Conflict edge detection.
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

  // 7. Sandboxed verification failure (matched to current headSha, deduped per head).
  const verificationUpdate = evaluatePrWatchVerification({
    watch,
    nextHeadSha,
    detailVerification: detail.verification,
  });
  if (verificationUpdate.change !== undefined) {
    changes.push(verificationUpdate.change);
  }
  const nextVerification = verificationUpdate.nextVerification;
  const nextVerificationFailureReportedHeadSha =
    verificationUpdate.nextVerificationFailureReportedHeadSha;
  const nextVerificationFailureReportedHeads =
    verificationUpdate.nextVerificationFailureReportedHeads;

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
    conflicting: nextConflicting,
    ...(nextMergeQueueRemovalId !== undefined
      ? { mergeQueueRemovalId: nextMergeQueueRemovalId }
      : {}),
    ...(nextVerification !== undefined
      ? { verification: nextVerification }
      : {}),
    ...(nextVerificationFailureReportedHeadSha !== undefined
      ? {
          verificationFailureReportedHeadSha:
            nextVerificationFailureReportedHeadSha,
        }
      : {}),
    ...(nextVerificationFailureReportedHeads !== undefined
      ? {
          verificationFailureReportedHeads: [
            ...nextVerificationFailureReportedHeads,
          ],
        }
      : {}),
  };

  return { changes, next };
}
