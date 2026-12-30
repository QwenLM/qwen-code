/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import type { PrGroup } from '../dialogs/PrLinkGroup';
import {
  deriveWatchStackConflictAdvice,
  indexStackActivity,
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

function session(
  sessionId: string,
  prs: StackWatchPrInfo[],
  over: Partial<StackWatchSession> = {},
): StackWatchSession {
  return { sessionId, workspaceCwd: WORKSPACE, prs, ...over };
}

function adviceFor(
  target: StackWatchSession,
  sessions: readonly StackWatchSession[],
  activities: ReadonlyMap<string, DaemonSessionPrActivity>,
) {
  return deriveWatchStackConflictAdvice({
    target: {
      prUrl: target.prs![0]!.url,
      sessionId: target.sessionId,
      workspaceCwd: target.workspaceCwd,
    },
    sessions,
    activityByCanonicalKey: activities,
    nowMs: NOW,
  });
}

function linkFor(
  upstreamUrl: string,
  over: Record<string, unknown> = {},
): PrGroup['links'][number] {
  return {
    kind: 'binding',
    role: 'fix',
    sessionId: 'up',
    url: upstreamUrl,
    cwd: WORKSPACE,
    ...over,
  } as unknown as PrGroup['links'][number];
}

describe('watch stack conflict guards', () => {
  it('scopes row observations by workspace and honors populated rows', () => {
    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up'],
    });
    const upstream = session('up', [pr(1)]);
    const row = (
      workspaceCwd: string,
      value: DaemonSessionPrActivity,
    ): PrGroup['rows'][number] =>
      ({
        workspaceCwd,
        watch: { url: url(1), session: 'up' },
        activity: value,
      }) as unknown as PrGroup['rows'][number];
    const observations = indexStackActivity(
      [target, upstream],
      [
        {
          key: url(1),
          rows: [
            row(WORKSPACE, activity('conflicting')),
            row('/other', activity('mergeable')),
          ],
          links: [],
        },
      ],
    );
    expect(
      adviceFor(target, [target, upstream], observations.get(WORKSPACE)!),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      advice: 'check-upstream',
    });
  });

  it.each([
    { role: 'review' },
    { role: 'verify' },
    { source: 'review' },
  ] as const)(
    'excludes %o observations from watches and untyped links',
    (binding) => {
      const clear = activity('mergeable', { observedAt: observed(60_000) });
      const conflict = activity('conflicting');
      const sessions = [
        session('up', [pr(1, { activity: clear })]),
        session('other', [pr(1, { ...binding, activity: conflict })]),
      ];
      const row = {
        workspaceCwd: WORKSPACE,
        watch: { url: url(1), session: 'other' },
        activity: conflict,
      } as PrGroup['rows'][number];
      const link = linkFor(url(1), {
        sessionId: 'other',
        role: undefined,
        activity: conflict,
      });
      for (const group of [
        { key: url(1), rows: [row], links: [] },
        { key: url(1), rows: [], links: [link] },
      ]) {
        expect(
          indexStackActivity(sessions, [group]).get(WORKSPACE)?.get(url(1)),
        ).toEqual(clear);
      }
    },
  );

  it('prefers the intact observedActivity over a field-wise merged activity', () => {
    const target = session(
      'down',
      [pr(2, { activity: activity('conflicting') })],
      { dependsOnSessionIds: ['up'] },
    );
    const upstream = session('up', [pr(1)]);
    const oldConflict = activity('conflicting', {
      observedAt: observed(60_000),
      headSha: 'a'.repeat(40),
    });
    const fresherWithoutMergeable = {
      observedAt: observed(),
      headSha: 'a'.repeat(40),
      checks: 'passing',
    } as DaemonSessionPrActivity;
    const observations = indexStackActivity(
      [target, upstream],
      [
        {
          key: url(1),
          rows: [],
          links: [
            linkFor(url(1), {
              observedActivity: oldConflict,
              activity: fresherWithoutMergeable,
            }),
          ],
        },
      ],
    );
    expect(
      adviceFor(target, [target, upstream], observations.get(WORKSPACE)!),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      advice: 'check-upstream',
    });
  });

  it.each(['review', 'verify'] as const)(
    'ignores %s binding links when collecting activity',
    (role) => {
      const target = session(
        'down',
        [pr(2, { activity: activity('conflicting') })],
        { dependsOnSessionIds: ['up'] },
      );
      const upstream = session('up', [pr(1)]);
      const observations = indexStackActivity(
        [target, upstream],
        [
          {
            key: url(1),
            rows: [],
            links: [
              linkFor(url(1), {
                role,
                activity: activity('conflicting'),
              }),
            ],
          },
        ],
      );
      expect(
        adviceFor(target, [target, upstream], observations.get(WORKSPACE)!),
      ).toMatchObject({
        upstreamConflicts: [],
        upstreamUnknown: true,
        advice: 'inspect-current',
      });
    },
  );

  it('suppresses target sessions with duplicate delivery bindings', () => {
    const target = session('down', [pr(2), pr(2, { source: undefined })], {
      dependsOnSessionIds: ['up'],
    });
    const upstream = session('up', [pr(1)]);
    expect(
      adviceFor(
        target,
        [target, upstream],
        new Map([
          [activityKey(url(1)), activity('conflicting')],
          [activityKey(url(2)), activity('conflicting')],
        ]),
      ),
    ).toBeUndefined();
  });

  it('does not duplicate an exact owner when the same session id is also listed', () => {
    const target = session(
      'down',
      [
        pr(2, {
          dependsOnPrs: [{ number: 1, url: url(1) }],
          activity: activity('conflicting'),
        }),
      ],
      { dependsOnSessionIds: ['up'] },
    );
    const upstream = session('up', [pr(1)]);
    expect(
      adviceFor(
        target,
        [target, upstream],
        new Map([
          [activityKey(url(1)), activity('conflicting')],
          [activityKey(url(2)), activity('conflicting')],
        ]),
      ),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      advice: 'check-upstream',
    });
  });

  it('suppresses merged or closed targets and treats inactive upstreams as clear', () => {
    const activities = new Map([
      [activityKey(url(1)), activity('conflicting')],
      [activityKey(url(2)), activity('conflicting')],
    ]);
    for (const state of ['merged', 'closed'] as const) {
      const target = session('down', [pr(2, { state })], {
        dependsOnSessionIds: ['up'],
      });
      expect(
        adviceFor(target, [target, session('up', [pr(1)])], activities),
      ).toBeUndefined();
    }
    for (const state of ['merged', 'closed'] as const) {
      const target = session('down', [pr(2)], {
        dependsOnSessionIds: ['up'],
      });
      const upstream = session('up', [pr(1, { state })]);
      expect(adviceFor(target, [target, upstream], activities)).toMatchObject({
        upstreamConflicts: [],
        upstreamUnknown: false,
        currentConflict: 'conflicting',
        advice: 'inspect-current',
      });
    }
  });
});
