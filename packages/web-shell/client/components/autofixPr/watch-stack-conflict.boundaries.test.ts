/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import {
  STACK_ACTIVITY_HISTORY_LIMIT,
  STACK_WATCH_ACTIVITY_MAX_AGE_MS,
  deriveWatchStackConflictAdvice,
  mergeStackActivityHistory,
  selectStackConflictActivity,
  type StackWatchPrInfo,
  type StackWatchSession,
} from './watch-stack-conflict';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const WORKSPACE = '/repo';

function url(number: number): string {
  return `https://github.com/acme/widgets/pull/${number}`;
}

function activityKey(value: string): string {
  return new URL(value).href.toLowerCase();
}

function observed(ageMs = 0): string {
  return new Date(NOW - ageMs).toISOString();
}

function activity(
  mergeable: DaemonSessionPrActivity['mergeable'],
  over: Partial<DaemonSessionPrActivity> = {},
): DaemonSessionPrActivity {
  return { observedAt: observed(), mergeable, ...over };
}

function pr(
  number: number,
  over: Partial<StackWatchPrInfo> = {},
): StackWatchPrInfo {
  return {
    number,
    url: url(number),
    state: 'open',
    source: 'create',
    ...over,
  };
}

function advice(
  target: StackWatchSession,
  sessions: readonly StackWatchSession[],
  activities: ReadonlyMap<string, DaemonSessionPrActivity>,
) {
  return deriveWatchStackConflictAdvice({
    target: {
      prUrl: target.prs![0]!.url,
      sessionId: target.sessionId,
      workspaceCwd: WORKSPACE,
    },
    sessions,
    activityByCanonicalKey: activities,
    nowMs: NOW,
  });
}

describe('watch stack conflict boundary hardening', () => {
  it('rejects exact owners whose number does not match the PR URL', () => {
    const upstream = {
      sessionId: 'up',
      workspaceCwd: WORKSPACE,
      prs: [{ ...pr(1), number: undefined as unknown as number }],
    };
    const target: StackWatchSession = {
      sessionId: 'down',
      workspaceCwd: WORKSPACE,
      prs: [pr(2, { dependsOnPrs: [{ number: 1, url: url(1) }] })],
    };
    expect(
      advice(
        target,
        [target, upstream],
        new Map([
          [activityKey(url(1)), activity('conflicting')],
          [activityKey(url(2)), activity('conflicting')],
        ]),
      ),
    ).toBeUndefined();
  });

  it('keeps history bounded and pairs mergeability with its own time and head', () => {
    const oldConflict = activity('conflicting', {
      observedAt: observed(60_000),
      headSha: 'a'.repeat(40),
    });
    const freshChecksSameHead = {
      observedAt: observed(),
      headSha: 'a'.repeat(40),
      checks: 'passing',
    } as DaemonSessionPrActivity;
    const freshChecksNewHead = {
      ...freshChecksSameHead,
      headSha: 'b'.repeat(40),
    } as DaemonSessionPrActivity;
    const history = mergeStackActivityHistory([
      oldConflict,
      freshChecksSameHead,
    ]);
    expect(history.length).toBeLessThanOrEqual(STACK_ACTIVITY_HISTORY_LIMIT);
    expect(selectStackConflictActivity(history)).toMatchObject({
      mergeable: 'conflicting',
      observedAt: oldConflict.observedAt,
      headSha: oldConflict.headSha,
    });
    expect(
      selectStackConflictActivity(
        mergeStackActivityHistory([oldConflict, freshChecksNewHead]),
      ),
    ).toBeUndefined();

    const staleConflict = activity('conflicting', {
      observedAt: observed(STACK_WATCH_ACTIVITY_MAX_AGE_MS + 1),
      headSha: 'a'.repeat(40),
    });
    expect(
      selectStackConflictActivity(
        mergeStackActivityHistory([staleConflict, freshChecksSameHead]),
      ),
    ).toMatchObject({
      mergeable: 'conflicting',
      observedAt: staleConflict.observedAt,
    });
    const malformedHeads: unknown[] = ['', 'a', 'not-a-sha', null, 123];
    for (const headSha of malformedHeads) {
      const malformed = activity('conflicting', {
        observedAt: observed(60_000),
        headSha: headSha as string,
      });
      expect(() =>
        selectStackConflictActivity(
          mergeStackActivityHistory([malformed, freshChecksNewHead]),
        ),
      ).not.toThrow();
      expect(
        selectStackConflictActivity(
          mergeStackActivityHistory([malformed, freshChecksNewHead]),
        ),
      ).toBeUndefined();
      const malformedLatest = {
        ...freshChecksSameHead,
        headSha: headSha as string,
      } as DaemonSessionPrActivity;
      expect(() =>
        selectStackConflictActivity(
          mergeStackActivityHistory([oldConflict, malformedLatest]),
        ),
      ).not.toThrow();
      expect(
        selectStackConflictActivity(
          mergeStackActivityHistory([oldConflict, malformedLatest]),
        ),
      ).toBeUndefined();
    }

    const many = Array.from(
      { length: STACK_ACTIVITY_HISTORY_LIMIT + 5 },
      (_, index) =>
        activity(index % 2 ? 'conflicting' : 'mergeable', {
          observedAt: observed(index * 1000),
          headSha: (index % 16).toString(16).padStart(40, '0'),
        }),
    );
    const bounded = mergeStackActivityHistory(many);
    expect(bounded.length).toBeLessThanOrEqual(STACK_ACTIVITY_HISTORY_LIMIT);
    expect(bounded[0]?.observedAt).toBe(observed(0));
  });

  it.each(['mergeable', 'unknown'] as const)(
    'does not revive a conflict after a newer %s observation without a SHA',
    (mergeable) => {
      const headSha = 'a'.repeat(40);
      const conflict = activity('conflicting', {
        observedAt: observed(120_000),
        headSha,
      });
      const update = activity(mergeable, { observedAt: observed(60_000) });
      const checks = {
        observedAt: observed(),
        headSha,
        checks: 'passing',
      } as const;
      const select = (latest: DaemonSessionPrActivity) =>
        selectStackConflictActivity(
          mergeStackActivityHistory([conflict, latest, checks]),
        );
      expect(select(update)).toBeUndefined();
      expect(select({ ...update, headSha })?.mergeable).toBe(mergeable);
    },
  );

  it('keeps the last known head through a checks-only refresh without a SHA', () => {
    const conflict = activity('conflicting', {
      observedAt: observed(120_000),
      headSha: 'a'.repeat(40),
    });
    const checks = { observedAt: observed(), checks: 'passing' } as const;
    const afterRefresh = (headSha: string) =>
      selectStackConflictActivity(
        mergeStackActivityHistory([
          conflict,
          { observedAt: observed(60_000), headSha },
          checks,
        ]),
      );
    expect(afterRefresh('b'.repeat(40))).toBeUndefined();
    expect(afterRefresh('a'.repeat(40))).toEqual(conflict);
  });

  it('rejects malformed mergeability snapshots even after a headless refresh', () => {
    const malformedConflict = activity('conflicting', {
      observedAt: observed(60_000),
      headSha: 'bad',
    });
    const latestNoHead = {
      observedAt: observed(),
      checks: 'passing',
    } as DaemonSessionPrActivity;
    const selected = selectStackConflictActivity(
      mergeStackActivityHistory([malformedConflict, latestNoHead]),
    );
    expect(selected).not.toMatchObject({ mergeable: 'conflicting' });
  });

  it('treats 7- and 40-character SHA prefixes observed together as one head', () => {
    const at = observed();
    const selected = selectStackConflictActivity(
      mergeStackActivityHistory([
        activity('conflicting', {
          observedAt: at,
          headSha: 'a'.repeat(7),
        }),
        activity('conflicting', {
          observedAt: at,
          headSha: 'a'.repeat(40),
        }),
      ]),
    );
    expect(selected).toMatchObject({ mergeable: 'conflicting' });
  });
});
