/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  PR_WATCH_NO_CHECKS_MS,
  createPrWatchEvalState,
  evaluatePrWatch,
  extractApprovalKey,
  verificationHeadMatches,
  type PrWatchCheckEntry,
  type PrWatchEvalDetail,
  type PrWatchEvalState,
} from './pr-watch-evaluator.js';

const START_ISO = '2026-12-16T00:00:00.000Z';
const START_MS = Date.parse(START_ISO);
const RUN_1 = 'https://github.com/o/r/actions/runs/1001';

function makeState(
  overrides: Partial<PrWatchEvalState> = {},
): PrWatchEvalState {
  return {
    ...createPrWatchEvalState({ startedAt: START_ISO }),
    ...overrides,
  };
}

function makeDetail(
  overrides: Partial<PrWatchEvalDetail> = {},
): PrWatchEvalDetail {
  return {
    state: 'open',
    headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    mergeable: 'mergeable',
    checks: [],
    checksAlwaysReport: true,
    ...overrides,
  };
}

function check(
  name: string,
  status: PrWatchCheckEntry['status'],
  extra: Partial<PrWatchCheckEntry> = {},
): PrWatchCheckEntry {
  return { name, status, ...extra };
}

describe('pr-watch-evaluator', () => {
  describe('baseline & first-read semantics', () => {
    it('baselines existing failures, conflicts, and approval holds silently, then reports new ones', () => {
      const first = evaluatePrWatch(
        makeState(),
        makeDetail({
          mergeable: 'conflicting',
          checks: [
            check('lint', 'failure'),
            check('deploy', 'action-required', { url: `${RUN_1}/job/1` }),
          ],
        }),
        START_MS + 1_000,
      );
      expect(first.changes).toEqual([]);
      expect(first.next.awaitingBaseline).toBeUndefined();
      expect(first.next.conflicting).toBe(true);
      expect(first.next.failedChecks).toEqual(['lint']);
      expect(first.next.approvalAnnounced).toBe(true);

      const second = evaluatePrWatch(
        first.next,
        makeDetail({
          mergeable: 'conflicting',
          checks: [
            check('lint', 'failure'),
            check('unit', 'failure'),
            check('deploy', 'action-required', { url: `${RUN_1}/job/1` }),
          ],
        }),
        START_MS + 60_000,
      );
      expect(second.changes).toEqual([
        { kind: 'checks-failed', checks: ['unit'] },
      ]);
    });

    it('reports failures on the first read when checksPendingAtStart is true', () => {
      const first = evaluatePrWatch(
        createPrWatchEvalState({
          startedAt: START_ISO,
          checksPendingAtStart: true,
        }),
        makeDetail({ checks: [check('unit', 'failure')] }),
        START_MS + 5_000,
      );
      expect(first.changes).toEqual([
        { kind: 'checks-failed', checks: ['unit'] },
      ]);
    });

    it('reports failures after a baseline taken without headSha once checks appear', () => {
      const waiting = evaluatePrWatch(
        makeState(),
        makeDetail({ headSha: undefined, checks: [check('test', 'pending')] }),
        START_MS + 1_000,
      );
      expect(waiting.changes).toEqual([]);
      expect(waiting.next.awaitingBaseline).toBeUndefined();

      const failed = evaluatePrWatch(
        waiting.next,
        makeDetail({ checks: [check('test', 'failure')] }),
        START_MS + 10_000,
      );
      expect(failed.changes).toEqual([
        { kind: 'checks-failed', checks: ['test'] },
      ]);
    });

    it('keeps a green baseline taken without headSha once the headSha arrives, then fires on a new head', () => {
      const green = makeDetail({ checks: [check('test', 'success')] });
      const baseline = evaluatePrWatch(
        makeState(),
        { ...green, headSha: undefined },
        START_MS + 1_000,
      );
      expect(baseline.changes).toEqual([]);

      const withSha = evaluatePrWatch(baseline.next, green, START_MS + 2_000);
      expect(withSha.changes).toEqual([]);
      expect(withSha.next.headSha).toBe(green.headSha);

      const nextHead = evaluatePrWatch(
        withSha.next,
        { ...green, headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
        START_MS + 3_000,
      );
      expect(nextHead.changes).toEqual([
        { kind: 'checks-passed', count: 1, required: false },
      ]);
    });

    it('keeps awaitingBaseline=checks while a placeholder unread entry is present', () => {
      const placeholder = check('workflow-approval', 'action-required', {
        placeholder: true,
      });
      const partial = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [check('bot', 'success'), placeholder] }),
        START_MS + 1_000,
      );
      expect(partial.changes).toEqual([]);
      expect(partial.next.awaitingBaseline).toBe('checks');
      expect(partial.next.checksPending).toBe(true);

      const resolved = evaluatePrWatch(
        partial.next,
        makeDetail({
          checks: [
            check('bot', 'success'),
            check('CI', 'action-required', { url: `${RUN_1}/job/2` }),
          ],
        }),
        START_MS + 10_000,
      );
      expect(resolved.changes).toEqual([]);
      expect(resolved.next.awaitingBaseline).toBeUndefined();
      expect(resolved.next.approvalAnnounced).toBe(true);
    });

    it('inherits check, conflict, and merge-queue baselines from endedWatch', () => {
      const ended = makeState({
        awaitingBaseline: undefined,
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        failedChecks: ['lint'],
        passed: false,
        conflicting: true,
        mergeQueueRemovalId: 'MQ_1',
      });
      const restarted = createPrWatchEvalState({
        startedAt: '2026-12-16T01:00:00.000Z',
        endedWatch: ended,
      });

      const report = evaluatePrWatch(
        restarted,
        makeDetail({
          mergeable: 'conflicting',
          checks: [check('lint', 'failure')],
          mergeQueueRemoval: {
            id: 'MQ_1',
            removedAt: '2026-12-16T00:30:00.000Z',
            reason: 'checks_failed',
          },
        }),
        Date.parse('2026-12-16T01:01:00.000Z'),
      );
      expect(report.changes).toEqual([]);
    });
  });

  describe('check classification: cancelled, action-required, required vs advisory', () => {
    it('never treats cancelled checks as failures (qwen-code concurrency-group invariant)', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [check('build', 'pending')] }),
        START_MS + 1_000,
      ).next;

      const cancelled = evaluatePrWatch(
        base,
        makeDetail({
          checks: [check('build', 'success'), check('auto-label', 'cancelled')],
        }),
        START_MS + 10_000,
      );
      expect(cancelled.changes.some((c) => c.kind === 'checks-failed')).toBe(
        false,
      );
      expect(cancelled.changes).toContainEqual({
        kind: 'checks-passed',
        count: 1,
        required: false,
      });
      expect(cancelled.next.passed).toBe(true);

      const requiredCancelled = evaluatePrWatch(
        makeState({ awaitingBaseline: undefined }),
        makeDetail({
          checks: [
            check('req', 'cancelled', { required: true }),
            check('adv', 'success'),
          ],
        }),
        START_MS + 20_000,
      );
      expect(requiredCancelled.changes).toEqual([]);
      expect(requiredCancelled.next.passed).toBe(false);
    });

    it('announces action-required once per head, holds through reads that miss it, and releases once jobs finish', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [check('lint', 'pending')] }),
        START_MS + 1_000,
      ).next;

      const gated = evaluatePrWatch(
        base,
        makeDetail({
          checks: [
            check('lint', 'success'),
            check('ci', 'action-required', { url: `${RUN_1}/job/10` }),
          ],
        }),
        START_MS + 10_000,
      );
      expect(gated.changes).toEqual([
        { kind: 'checks-awaiting-approval', checks: ['ci'] },
      ]);
      expect(gated.next.passed).toBe(false);
      expect(gated.next.checksPending).toBe(true);
      expect(gated.next.awaitingApproval).toEqual([RUN_1]);

      // Read misses the approval run transiently: still held, never passes, never re-announces.
      const missed = evaluatePrWatch(
        gated.next,
        makeDetail({ checks: [check('lint', 'success')] }),
        START_MS + 20_000,
      );
      expect(missed.changes).toEqual([]);
      expect(missed.next.passed).toBe(false);
      expect(missed.next.checksPending).toBe(true);

      // Run gets approved and finishes green: hold releases and checks-passed fires.
      const finished = evaluatePrWatch(
        missed.next,
        makeDetail({
          checks: [
            check('lint', 'success'),
            check('ci', 'success', { url: `${RUN_1}/job/10` }),
          ],
        }),
        START_MS + 30_000,
      );
      expect(finished.changes).toEqual([
        { kind: 'checks-passed', count: 2, required: false },
      ]);
      expect(finished.next.awaitingApproval).toBeUndefined();
      expect(finished.next.checksPending).toBe(false);
    });

    it('passes on required checks first, records pending advisory as owedChecks, and wakes once when owedChecks settle', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({
          checks: [
            check('req-test', 'pending', { required: true }),
            check('adv-lint', 'pending', { required: false }),
          ],
        }),
        START_MS + 1_000,
      ).next;

      const reqPassed = evaluatePrWatch(
        base,
        makeDetail({
          checks: [
            check('req-test', 'success', { required: true }),
            check('adv-lint', 'pending', { required: false }),
          ],
        }),
        START_MS + 10_000,
      );
      expect(reqPassed.changes).toEqual([
        { kind: 'checks-passed', count: 1, required: true },
      ]);
      expect(reqPassed.next.owedChecks).toEqual(['adv-lint']);
      expect(reqPassed.next.checksPending).toBe(true);

      const advPassed = evaluatePrWatch(
        reqPassed.next,
        makeDetail({
          checks: [
            check('req-test', 'success', { required: true }),
            check('adv-lint', 'success', { required: false }),
          ],
        }),
        START_MS + 20_000,
      );
      expect(advPassed.changes).toEqual([
        { kind: 'checks-passed', count: 2, required: false },
      ]);
      expect(advPassed.next.owedChecks).toBeUndefined();
      expect(advPassed.next.checksPending).toBe(false);

      // Later advisory additions or churn do not wake again.
      const churn = evaluatePrWatch(
        advPassed.next,
        makeDetail({
          checks: [
            check('req-test', 'success', { required: true }),
            check('adv-lint', 'success', { required: false }),
            check('adv-extra', 'success', { required: false }),
          ],
        }),
        START_MS + 30_000,
      );
      expect(churn.changes).toEqual([]);
    });

    it('re-notifies when a new required check appears already passed, but ignores legacy empty passedChecks', () => {
      const passedOne = evaluatePrWatch(
        makeState({ awaitingBaseline: undefined }),
        makeDetail({ checks: [check('req-1', 'success', { required: true })] }),
        START_MS + 1_000,
      ).next;

      const grew = evaluatePrWatch(
        passedOne,
        makeDetail({
          checks: [
            check('req-1', 'success', { required: true }),
            check('req-2', 'success', { required: true }),
          ],
        }),
        START_MS + 10_000,
      );
      expect(grew.changes).toEqual([
        { kind: 'checks-passed', count: 2, required: true },
      ]);

      // Legacy watch saved with `passed: true` and `passedChecks: []` must not re-alert.
      const legacy = makeState({
        awaitingBaseline: undefined,
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        passed: true,
        passedChecks: [],
      });
      const legacyReport = evaluatePrWatch(
        legacy,
        makeDetail({ checks: [check('req-1', 'success', { required: true })] }),
        START_MS + 20_000,
      );
      expect(legacyReport.changes).toEqual([]);
    });
  });

  describe('no-checks 15-minute clock', () => {
    it('fires no-checks once after 15 minutes when checksAlwaysReport is true', () => {
      const first = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [] }),
        START_MS,
      );
      expect(first.changes).toEqual([]);
      expect(first.next.checksPending).toBe(true);
      expect(first.next.checksAwaitedSince).toBe(START_ISO);

      const before = evaluatePrWatch(
        first.next,
        makeDetail({ checks: [] }),
        START_MS + PR_WATCH_NO_CHECKS_MS - 1_000,
      );
      expect(before.changes).toEqual([]);
      expect(before.next.checksPending).toBe(true);

      const timedOut = evaluatePrWatch(
        before.next,
        makeDetail({ checks: [] }),
        START_MS + PR_WATCH_NO_CHECKS_MS,
      );
      expect(timedOut.changes).toEqual([{ kind: 'no-checks' }]);
      expect(timedOut.next.checksPending).toBe(false);
      expect(timedOut.next.checksAwaitedSince).toBeNull();

      // Does not fire a second time.
      const after = evaluatePrWatch(
        timedOut.next,
        makeDetail({ checks: [] }),
        START_MS + PR_WATCH_NO_CHECKS_MS + 60_000,
      );
      expect(after.changes).toEqual([]);
    });

    it('never fires no-checks when checksAlwaysReport is false or for legacy watches without checksAwaitedSince', () => {
      const first = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [], checksAlwaysReport: false }),
        START_MS,
      );
      const later = evaluatePrWatch(
        first.next,
        makeDetail({ checks: [], checksAlwaysReport: false }),
        START_MS + PR_WATCH_NO_CHECKS_MS + 10_000,
      );
      expect(later.changes).toEqual([]);
      expect(later.next.checksPending).toBe(false);

      const legacy = makeState({
        awaitingBaseline: undefined,
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      const legacyReport = evaluatePrWatch(
        legacy,
        makeDetail({ checks: [], checksAlwaysReport: true }),
        START_MS + PR_WATCH_NO_CHECKS_MS * 2,
      );
      expect(legacyReport.changes).toEqual([]);
    });

    it('preserves the no-checks clock when baseline suppression coincides with the 15m deadline', () => {
      // T0: unread placeholder leaves the watch in `checks` baseline with the clock seeded.
      const held = evaluatePrWatch(
        makeState(),
        makeDetail({
          checks: [
            check('Workflow approval status', 'action-required', {
              placeholder: true,
            }),
          ],
        }),
        START_MS,
      );
      expect(held.changes).toEqual([]);
      expect(held.next.awaitingBaseline).toBe('checks');
      expect(held.next.checksAwaitedSince).toBe(START_ISO);

      // T0+15m: clean empty read exits baseline without consuming the clock.
      const exitBaseline = evaluatePrWatch(
        held.next,
        makeDetail({ checks: [] }),
        START_MS + PR_WATCH_NO_CHECKS_MS,
      );
      expect(exitBaseline.changes).toEqual([]);
      expect(exitBaseline.next.awaitingBaseline).toBeUndefined();
      expect(exitBaseline.next.checksAwaitedSince).toBe(START_ISO);
      expect(exitBaseline.next.checksPending).toBe(true);

      // T0+16m: next clean empty read fires no-checks once and clears the clock.
      const fired = evaluatePrWatch(
        exitBaseline.next,
        makeDetail({ checks: [] }),
        START_MS + PR_WATCH_NO_CHECKS_MS + 60_000,
      );
      expect(fired.changes).toEqual([{ kind: 'no-checks' }]);
      expect(fired.next.checksAwaitedSince).toBeNull();
      expect(fired.next.checksPending).toBe(false);

      // Does not fire a second time.
      const after = evaluatePrWatch(
        fired.next,
        makeDetail({ checks: [] }),
        START_MS + PR_WATCH_NO_CHECKS_MS + 120_000,
      );
      expect(after.changes).toEqual([]);
    });

    it('re-seeds checksAwaitedSince from startedAt when reopening an endedWatch with a null clock on the same head', () => {
      const closed = evaluatePrWatch(
        makeState(),
        makeDetail({ state: 'closed', checks: [] }),
        START_MS,
      );
      expect(closed.next.checksAwaitedSince).toBeNull();

      const reopenMs = START_MS + 60_000;
      const reopenIso = new Date(reopenMs).toISOString();
      const reopened = createPrWatchEvalState({
        startedAt: reopenIso,
        endedWatch: closed.next,
      });
      expect(reopened.checksAwaitedSince).toBe(reopenIso);

      const firstOpen = evaluatePrWatch(
        reopened,
        makeDetail({ state: 'open', checks: [] }),
        reopenMs,
      );
      expect(firstOpen.changes).toEqual([]);
      expect(firstOpen.next.checksPending).toBe(true);
      expect(firstOpen.next.checksAwaitedSince).toBe(reopenIso);

      const timedOut = evaluatePrWatch(
        firstOpen.next,
        makeDetail({ state: 'open', checks: [] }),
        reopenMs + PR_WATCH_NO_CHECKS_MS,
      );
      expect(timedOut.changes).toEqual([{ kind: 'no-checks' }]);
      expect(timedOut.next.checksPending).toBe(false);
      expect(timedOut.next.checksAwaitedSince).toBeNull();
    });
  });

  describe('conflicts, merge queue removals, terminal states, and helpers', () => {
    it('reports conflicts edge-triggered, preserves state across unknown, and re-alerts on headMoved', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ mergeable: 'mergeable' }),
        START_MS,
      ).next;

      const conflict = evaluatePrWatch(
        base,
        makeDetail({ mergeable: 'conflicting' }),
        START_MS + 10_000,
      );
      expect(conflict.changes).toEqual([{ kind: 'conflict' }]);

      const unknown = evaluatePrWatch(
        conflict.next,
        makeDetail({ mergeable: 'unknown' }),
        START_MS + 20_000,
      );
      expect(unknown.changes).toEqual([]);
      expect(unknown.next.conflicting).toBe(true);

      const newHeadStillConflicting = evaluatePrWatch(
        unknown.next,
        makeDetail({
          headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          mergeable: 'conflicting',
        }),
        START_MS + 30_000,
      );
      expect(newHeadStillConflicting.changes).toEqual([{ kind: 'conflict' }]);
    });

    it('reports merge queue removals once per id, ignores reason=merged and pre-watch history', () => {
      const watchWithStart = makeState({
        startedAt: '2026-12-16T00:05:00.800Z',
        awaitingBaseline: undefined,
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });

      // Pre-watch removal (before 00:05:00.000Z) is baselined silently.
      const oldRemoval = evaluatePrWatch(
        watchWithStart,
        makeDetail({
          mergeQueueRemoval: {
            id: 'MQ_OLD',
            removedAt: '2026-12-16T00:04:59.000Z',
            reason: 'checks_failed',
          },
        }),
        Date.parse('2026-12-16T00:05:10.000Z'),
      );
      expect(oldRemoval.changes).toEqual([]);
      expect(oldRemoval.next.mergeQueueRemovalId).toBe('MQ_OLD');

      // Removal in the same second as watch start is reported.
      const sameSecWatch = makeState({
        startedAt: '2026-12-16T00:05:00.800Z',
        awaitingBaseline: undefined,
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      const sameSec = evaluatePrWatch(
        sameSecWatch,
        makeDetail({
          mergeQueueRemoval: {
            id: 'MQ_NOW',
            removedAt: '2026-12-16T00:05:00.000Z',
            reason: 'merge_conflict',
          },
        }),
        Date.parse('2026-12-16T00:05:10.000Z'),
      );
      expect(sameSec.changes).toEqual([
        { kind: 'merge-queue-removed', reason: 'merge_conflict' },
      ]);

      // Repeated read with same id stays silent; reason=merged stays silent.
      const repeat = evaluatePrWatch(
        sameSec.next,
        makeDetail({
          mergeQueueRemoval: {
            id: 'MQ_NOW',
            removedAt: '2026-12-16T00:05:00.000Z',
            reason: 'merge_conflict',
          },
        }),
        Date.parse('2026-12-16T00:05:20.000Z'),
      );
      expect(repeat.changes).toEqual([]);

      const mergedOut = evaluatePrWatch(
        repeat.next,
        makeDetail({
          mergeQueueRemoval: {
            id: 'MQ_MERGED',
            removedAt: '2026-12-16T00:06:00.000Z',
            reason: 'MERGED',
          },
        }),
        Date.parse('2026-12-16T00:06:05.000Z'),
      );
      expect(mergedOut.changes).toEqual([]);
    });

    it('emits terminal merged/closed and clears checksPending', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [check('ci', 'pending')] }),
        START_MS,
      ).next;
      const merged = evaluatePrWatch(
        base,
        makeDetail({ state: 'merged' }),
        START_MS + 10_000,
      );
      expect(merged.changes).toEqual([{ kind: 'merged' }]);
      expect(merged.next.checksPending).toBe(false);
    });

    it('extracts canonical run key', () => {
      expect(
        extractApprovalKey(
          check('Job A', 'action-required', {
            url: 'https://github.com/Org/Repo/actions/runs/42/job/999?check_suite_focus=true',
          }),
        ),
      ).toBe('https://github.com/org/repo/actions/runs/42');
      expect(extractApprovalKey(check('Plain Check', 'action-required'))).toBe(
        'Plain Check',
      );
    });
  });

  describe('sandboxed verification failures', () => {
    const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const HEAD_B = 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5';

    it('matches 7-64 hex SHAs case-insensitively and rejects invalid or mismatched SHAs', () => {
      expect(verificationHeadMatches('A1B2C3D', HEAD_A)).toBe(true);
      expect(verificationHeadMatches(HEAD_A, 'a1b2c3d')).toBe(true);
      expect(verificationHeadMatches('a1b2c3', HEAD_A)).toBe(false);
      expect(verificationHeadMatches('zzzzzzz', HEAD_A)).toBe(false);
      expect(verificationHeadMatches('a'.repeat(65), HEAD_A)).toBe(false);
      expect(verificationHeadMatches(HEAD_B, HEAD_A)).toBe(false);
      expect(verificationHeadMatches(undefined, HEAD_A)).toBe(false);
    });

    it('emits verification-failed once per head (with prefix/case match), dedups repeats, and re-alerts on a new head', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({
          headSha: HEAD_A,
          verification: { status: 'running', headSha: HEAD_A },
        }),
        START_MS,
      ).next;

      const failed = evaluatePrWatch(
        base,
        makeDetail({
          headSha: HEAD_A,
          verification: {
            status: 'failed',
            headSha: 'A1B2C3D',
            verdict: 'findings',
            summary: '  2 assertions failed in sandbox  ',
          },
        }),
        START_MS + 10_000,
      );
      expect(failed.changes).toEqual([
        {
          kind: 'verification-failed',
          headSha: HEAD_A,
          summary: '2 assertions failed in sandbox',
        },
      ]);
      expect(failed.next.verification?.status).toBe('failed');

      // Same head repeated (full SHA, different casing) stays silent.
      const repeat = evaluatePrWatch(
        failed.next,
        makeDetail({
          headSha: HEAD_A,
          verification: {
            status: 'failed',
            headSha: HEAD_A.toUpperCase(),
            summary: '2 assertions failed in sandbox',
          },
        }),
        START_MS + 20_000,
      );
      expect(repeat.changes).toEqual([]);

      // Same head with different casing and omitted verification preserves dedup.
      const uppercaseNoVerify = evaluatePrWatch(
        repeat.next,
        makeDetail({ headSha: HEAD_A.toUpperCase() }),
        START_MS + 24_000,
      );
      expect(uppercaseNoVerify.changes).toEqual([]);

      // Unrelated stale-head or missing-head verification does not wipe dedup.
      const withMissingHead = evaluatePrWatch(
        uppercaseNoVerify.next,
        makeDetail({
          headSha: HEAD_A,
          verification: { status: 'failed' },
        }),
        START_MS + 25_000,
      );
      expect(withMissingHead.changes).toEqual([]);
      const repeatAfterMissing = evaluatePrWatch(
        withMissingHead.next,
        makeDetail({
          headSha: HEAD_A,
          verification: { status: 'failed', headSha: HEAD_A },
        }),
        START_MS + 26_000,
      );
      expect(repeatAfterMissing.changes).toEqual([]);

      // New head with matching failed verification re-alerts; blank summary is omitted.
      const newHeadFailed = evaluatePrWatch(
        repeatAfterMissing.next,
        makeDetail({
          headSha: HEAD_B,
          verification: {
            status: 'failed',
            headSha: HEAD_B.slice(0, 10),
            summary: '   ',
          },
        }),
        START_MS + 30_000,
      );
      expect(newHeadFailed.changes).toEqual([
        { kind: 'verification-failed', headSha: HEAD_B },
      ]);
    });

    it('ignores stale-head verification failures and baselines pre-existing failures silently', () => {
      const first = evaluatePrWatch(
        makeState(),
        makeDetail({
          headSha: HEAD_A,
          verification: {
            status: 'failed',
            headSha: HEAD_A,
            summary: 'old failure',
          },
        }),
        START_MS,
      );
      expect(first.changes).toEqual([]);
      expect(first.next.verification?.status).toBe('failed');

      // Re-reading the baselined failure on the same head stays silent.
      const second = evaluatePrWatch(
        first.next,
        makeDetail({
          headSha: HEAD_A,
          verification: {
            status: 'failed',
            headSha: HEAD_A,
            summary: 'old failure',
          },
        }),
        START_MS + 5_000,
      );
      expect(second.changes).toEqual([]);

      // Stale verification pointing at HEAD_A after moving to HEAD_B is ignored.
      const stale = evaluatePrWatch(
        second.next,
        makeDetail({
          headSha: HEAD_B,
          verification: {
            status: 'failed',
            headSha: HEAD_A,
            summary: 'stale failure',
          },
        }),
        START_MS + 10_000,
      );
      expect(stale.changes).toEqual([]);
      expect(stale.next.verification).toBeUndefined();
    });

    it('does not re-alert when the same head reruns and fails verification again', () => {
      const first = evaluatePrWatch(
        createPrWatchEvalState({
          startedAt: START_ISO,
          checksPendingAtStart: true,
        }),
        makeDetail({
          headSha: HEAD_A,
          verification: { status: 'failed', headSha: HEAD_A },
        }),
        START_MS,
      );
      expect(first.changes).toEqual([
        { kind: 'verification-failed', headSha: HEAD_A },
      ]);
      expect(first.next.verificationFailureReportedHeadSha).toBe(HEAD_A);

      const rerunning = evaluatePrWatch(
        first.next,
        makeDetail({
          headSha: HEAD_A,
          verification: { status: 'running', headSha: HEAD_A },
        }),
        START_MS + 10_000,
      );
      expect(rerunning.changes).toEqual([]);
      expect(rerunning.next.verification?.status).toBe('running');

      const failedAgain = evaluatePrWatch(
        rerunning.next,
        makeDetail({
          headSha: HEAD_A,
          verification: { status: 'failed', headSha: HEAD_A },
        }),
        START_MS + 20_000,
      );
      expect(failedAgain.changes).toEqual([]);
      expect(failedAgain.next.verification?.status).toBe('failed');

      // A new head still alerts once with the new head SHA.
      const newHead = evaluatePrWatch(
        failedAgain.next,
        makeDetail({
          headSha: HEAD_B,
          verification: { status: 'failed', headSha: HEAD_B },
        }),
        START_MS + 30_000,
      );
      expect(newHead.changes).toEqual([
        { kind: 'verification-failed', headSha: HEAD_B },
      ]);
    });

    it('preserves verification baseline across endedWatch inheritance and emits on checksPendingAtStart', () => {
      const first = evaluatePrWatch(
        createPrWatchEvalState({
          startedAt: START_ISO,
          checksPendingAtStart: true,
        }),
        makeDetail({
          headSha: HEAD_A,
          verification: {
            status: 'failed',
            headSha: HEAD_A,
            summary: 'first-read sandbox fail',
          },
        }),
        START_MS + 5_000,
      );
      expect(first.changes).toEqual([
        {
          kind: 'verification-failed',
          headSha: HEAD_A,
          summary: 'first-read sandbox fail',
        },
      ]);

      const closed = evaluatePrWatch(
        first.next,
        makeDetail({ state: 'closed', headSha: HEAD_A }),
        START_MS + 10_000,
      );
      const reopened = createPrWatchEvalState({
        startedAt: new Date(START_MS + 20_000).toISOString(),
        endedWatch: closed.next,
      });
      const afterReopen = evaluatePrWatch(
        reopened,
        makeDetail({
          headSha: HEAD_A,
          verification: {
            status: 'failed',
            headSha: HEAD_A,
            summary: 'first-read sandbox fail',
          },
        }),
        START_MS + 25_000,
      );
      expect(afterReopen.changes).toEqual([]);
    });
  });
});
