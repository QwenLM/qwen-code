/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import {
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
