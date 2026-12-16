/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  PR_WATCH_NO_CHECKS_MS,
  PR_WATCH_WAKE_LIMIT,
  createPrWatchEvalState,
  evaluatePrWatch,
  extractApprovalKey,
  truncatePrWatchSnippet,
  type PrWatchCheckEntry,
  type PrWatchEvalDetail,
  type PrWatchEvalState,
  type PrWatchRemarkEntry,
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

function remark(
  id: string,
  createdAt: string,
  extra: Partial<PrWatchRemarkEntry> = {},
): PrWatchRemarkEntry {
  return {
    id,
    author: 'reviewer',
    createdAt,
    body: `remark ${id}`,
    ...extra,
  };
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
        [],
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
        [],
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
        [],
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
        [],
        START_MS + 1_000,
      );
      expect(waiting.changes).toEqual([]);
      expect(waiting.next.awaitingBaseline).toBeUndefined();

      const failed = evaluatePrWatch(
        waiting.next,
        makeDetail({ checks: [check('test', 'failure')] }),
        [],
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
        [],
        START_MS + 1_000,
      );
      expect(baseline.changes).toEqual([]);

      const withSha = evaluatePrWatch(
        baseline.next,
        green,
        [],
        START_MS + 2_000,
      );
      expect(withSha.changes).toEqual([]);
      expect(withSha.next.headSha).toBe(green.headSha);

      const nextHead = evaluatePrWatch(
        withSha.next,
        { ...green, headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
        [],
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
        [],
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
        [],
        START_MS + 10_000,
      );
      expect(resolved.changes).toEqual([]);
      expect(resolved.next.awaitingBaseline).toBeUndefined();
      expect(resolved.next.approvalAnnounced).toBe(true);
    });

    it('inherits check, conflict, and merge-queue baselines from endedWatch while resetting remarks and wakes', () => {
      const ended = makeState({
        awaitingBaseline: undefined,
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        failedChecks: ['lint'],
        passed: false,
        conflicting: true,
        mergeQueueRemovalId: 'MQ_1',
        wakes: 10,
      });
      const restarted = createPrWatchEvalState({
        startedAt: '2026-12-16T01:00:00.000Z',
        endedWatch: ended,
      });
      expect(restarted.wakes).toBe(0);
      expect(restarted.remarksThrough).toBe('2026-12-16T01:00:00.000Z');
      expect(restarted.remarkIds).toEqual([]);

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
        [],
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
        [],
        START_MS + 1_000,
      ).next;

      const cancelled = evaluatePrWatch(
        base,
        makeDetail({
          checks: [check('build', 'success'), check('auto-label', 'cancelled')],
        }),
        [],
        START_MS + 10_000,
      );
      expect(cancelled.changes.some((c) => c.kind === 'checks-failed')).toBe(
        false,
      );
    });

    it('announces action-required once per head, holds through reads that miss it, and releases once jobs finish', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [check('lint', 'pending')] }),
        [],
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
        [],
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
        [],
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
        [],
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
        [],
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
        [],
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
        [],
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
        [],
        START_MS + 30_000,
      );
      expect(churn.changes).toEqual([]);
    });

    it('re-notifies when a new required check appears already passed, but ignores legacy empty passedChecks', () => {
      const passedOne = evaluatePrWatch(
        makeState({ awaitingBaseline: undefined }),
        makeDetail({ checks: [check('req-1', 'success', { required: true })] }),
        [],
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
        [],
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
        [],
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
        [],
        START_MS,
      );
      expect(first.changes).toEqual([]);
      expect(first.next.checksPending).toBe(true);
      expect(first.next.checksAwaitedSince).toBe(START_ISO);

      const before = evaluatePrWatch(
        first.next,
        makeDetail({ checks: [] }),
        [],
        START_MS + PR_WATCH_NO_CHECKS_MS - 1_000,
      );
      expect(before.changes).toEqual([]);
      expect(before.next.checksPending).toBe(true);

      const timedOut = evaluatePrWatch(
        before.next,
        makeDetail({ checks: [] }),
        [],
        START_MS + PR_WATCH_NO_CHECKS_MS,
      );
      expect(timedOut.changes).toEqual([{ kind: 'no-checks' }]);
      expect(timedOut.next.checksPending).toBe(false);
      expect(timedOut.next.checksAwaitedSince).toBeNull();

      // Does not fire a second time.
      const after = evaluatePrWatch(
        timedOut.next,
        makeDetail({ checks: [] }),
        [],
        START_MS + PR_WATCH_NO_CHECKS_MS + 60_000,
      );
      expect(after.changes).toEqual([]);
    });

    it('never fires no-checks when checksAlwaysReport is false or for legacy watches without checksAwaitedSince', () => {
      const first = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [], checksAlwaysReport: false }),
        [],
        START_MS,
      );
      const later = evaluatePrWatch(
        first.next,
        makeDetail({ checks: [], checksAlwaysReport: false }),
        [],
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
        [],
        START_MS + PR_WATCH_NO_CHECKS_MS * 2,
      );
      expect(legacyReport.changes).toEqual([]);
    });
  });

  describe('remarks watermark, same-second dedup, edits, self-filter, and wake breaker', () => {
    it('deduplicates same-second remarks by ID, tracks edits, filters self, and keeps watermark on null remarks', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ viewer: 'my-bot', author: 'pr-author' }),
        [],
        START_MS,
      ).next;

      const t1 = '2026-12-16T00:01:00.000Z';
      const firstBatch = evaluatePrWatch(
        base,
        makeDetail({ viewer: 'my-bot', author: 'pr-author' }),
        [
          remark('c1', t1, { author: 'pr-author' }),
          remark('c-self', t1, { author: 'MY-BOT' }),
        ],
        Date.parse(t1) + 500,
      );
      expect(firstBatch.changes).toEqual([
        {
          kind: 'remarks',
          remarks: [remark('c1', t1, { author: 'pr-author' })],
        },
      ]);
      expect(firstBatch.next.remarksThrough).toBe(t1);
      expect(firstBatch.next.remarkIds).toEqual(['c1']);

      // Late-arriving comment stamped in the same second is still detected.
      const sameSec = evaluatePrWatch(
        firstBatch.next,
        makeDetail({ viewer: 'my-bot', author: 'pr-author' }),
        [
          remark('c1', t1, { author: 'pr-author' }),
          remark('c2', t1, { author: 'other' }),
        ],
        Date.parse(t1) + 2_000,
      );
      expect(sameSec.changes).toEqual([
        { kind: 'remarks', remarks: [remark('c2', t1, { author: 'other' })] },
      ]);
      expect(sameSec.next.remarkIds).toEqual(['c1', 'c2']);

      // Truncated/unreadable remarks (`null`) never advance watermark.
      const truncated = evaluatePrWatch(
        sameSec.next,
        makeDetail({ viewer: 'my-bot', author: 'pr-author' }),
        null,
        Date.parse(t1) + 5_000,
      );
      expect(truncated.changes).toEqual([]);
      expect(truncated.next.remarksThrough).toBe(t1);
      expect(truncated.next.remarkIds).toEqual(['c1', 'c2']);

      // Editing an earlier comment reports once.
      const t2 = '2026-12-16T00:02:00.000Z';
      const edited = evaluatePrWatch(
        truncated.next,
        makeDetail({ viewer: 'my-bot', author: 'pr-author' }),
        [remark('c1', t1, { author: 'pr-author', editedAt: t2 })],
        Date.parse(t2) + 1_000,
      );
      expect(edited.changes).toHaveLength(1);
      expect(edited.next.remarksThrough).toBe(t2);
      expect(edited.next.remarkIds).toEqual(['c1']);
    });

    it('trips exhausted at PR_WATCH_WAKE_LIMIT comment-only wakes and resets on non-comment progress or headMoved', () => {
      let current = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [check('ci', 'pending')] }),
        [],
        START_MS,
      ).next;

      for (let i = 1; i <= PR_WATCH_WAKE_LIMIT; i += 1) {
        const ts = new Date(START_MS + i * 10_000).toISOString();
        const report = evaluatePrWatch(
          current,
          makeDetail({ checks: [check('ci', 'pending')] }),
          [remark(`r${i}`, ts)],
          START_MS + i * 10_000 + 500,
        );
        expect(report.next.wakes).toBe(i);
        expect(report.exhausted).toBe(i === PR_WATCH_WAKE_LIMIT);
        current = report.next;
      }

      // Check completion or head move resets wakes to 0.
      const reset = evaluatePrWatch(
        current,
        makeDetail({
          headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          checks: [check('ci', 'pending')],
        }),
        [remark('r-after', new Date(START_MS + 999_000).toISOString())],
        START_MS + 999_500,
      );
      expect(reset.next.wakes).toBe(0);
      expect(reset.exhausted).toBe(false);
    });
  });

  describe('conflicts, merge queue removals, terminal states, and helpers', () => {
    it('reports conflicts edge-triggered, preserves state across unknown, and re-alerts on headMoved', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ mergeable: 'mergeable' }),
        [],
        START_MS,
      ).next;

      const conflict = evaluatePrWatch(
        base,
        makeDetail({ mergeable: 'conflicting' }),
        [],
        START_MS + 10_000,
      );
      expect(conflict.changes).toEqual([{ kind: 'conflict' }]);

      const unknown = evaluatePrWatch(
        conflict.next,
        makeDetail({ mergeable: 'unknown' }),
        [],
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
        [],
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
        [],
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
        [],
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
        [],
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
        [],
        Date.parse('2026-12-16T00:06:05.000Z'),
      );
      expect(mergedOut.changes).toEqual([]);
    });

    it('emits terminal merged/closed and clears checksPending', () => {
      const base = evaluatePrWatch(
        makeState(),
        makeDetail({ checks: [check('ci', 'pending')] }),
        [],
        START_MS,
      ).next;
      const merged = evaluatePrWatch(
        base,
        makeDetail({ state: 'merged' }),
        [],
        START_MS + 10_000,
      );
      expect(merged.changes).toEqual([{ kind: 'merged' }]);
      expect(merged.next.checksPending).toBe(false);
    });

    it('extracts canonical run key and truncates without splitting emoji surrogate pairs', () => {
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

      // 'abc' (3 units) + '🚀' (2 units) = 5 units; cutting at 4 must keep 'abc' without lone surrogate.
      const cut = truncatePrWatchSnippet('abc🚀def\u202ehidden', 4);
      expect(cut).toBe('abc');
      expect(truncatePrWatchSnippet('abc🚀def\u202ehidden', 5)).toBe('abc🚀');
    });
  });
});
