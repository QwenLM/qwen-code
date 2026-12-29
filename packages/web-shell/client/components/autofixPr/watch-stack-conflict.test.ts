/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import { canonicalKey, normalizePrUrlKey } from '../../utils/autofixPrWatches';
import {
  STACK_WATCH_ACTIVITY_MAX_AGE_MS,
  deriveWatchStackConflictAdvice,
  indexStackActivity,
  type StackWatchPrInfo,
  type StackWatchSession,
} from './watch-stack-conflict';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const WORKSPACE = '/repo';

function prUrl(repo: string, number: number): string {
  return `https://github.com/acme/${repo}/pull/${number}`;
}

function activityKey(url: string): string {
  return canonicalKey(normalizePrUrlKey(url)!);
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

function activityMap(
  ...entries: Array<[string, DaemonSessionPrActivity]>
): ReadonlyMap<string, DaemonSessionPrActivity> {
  return new Map(entries.map(([url, value]) => [activityKey(url), value]));
}

function pr(
  number: number,
  over: Partial<StackWatchPrInfo> = {},
  repo = 'widgets',
): StackWatchPrInfo {
  return {
    number,
    url: prUrl(repo, number),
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
  return {
    sessionId,
    workspaceCwd: WORKSPACE,
    prs,
    ...over,
  };
}

function targetAdvice(
  target: StackWatchSession,
  sessions: readonly StackWatchSession[],
  activities: ReadonlyMap<string, DaemonSessionPrActivity>,
  targetUrl = target.prs![0]!.url,
  nowMs = NOW,
) {
  return deriveWatchStackConflictAdvice({
    target: {
      prUrl: targetUrl,
      sessionId: target.sessionId,
      workspaceCwd: target.workspaceCwd,
    },
    sessions,
    activityByCanonicalKey: activities,
    nowMs,
  });
}

describe('indexStackActivity', () => {
  it.each([
    [undefined, 'inspect-current', true],
    ['unknown', 'inspect-current', true],
    ['mergeable', 'inspect-current', false],
    ['conflicting', 'check-upstream', false],
  ] as const)(
    'uses the latest observation in the same workspace (%s)',
    (mergeable, advice, upstreamUnknown) => {
      const upstream = pr(1, {
        activity: activity('conflicting', {
          observedAt: observed(11 * 60_000),
        }),
      });
      const target = session(
        'down',
        [pr(2, { activity: activity('conflicting') })],
        {
          dependsOnSessionIds: ['up'],
        },
      );
      const sessions = [target, session('up', [upstream])];
      const link = {
        kind: 'binding' as const,
        sessionId: 'up',
        url: upstream.url,
      };
      const observations = indexStackActivity(sessions, [
        {
          key: activityKey(upstream.url),
          rows: [],
          links: [
            {
              ...link,
              cwd: WORKSPACE,
              activity: activity(mergeable, { observedAt: observed(1000) }),
            },
            { ...link, cwd: '/other', activity: activity('conflicting') },
          ],
        },
      ]);
      expect(
        targetAdvice(target, sessions, observations.get(WORKSPACE)!),
      ).toMatchObject({
        advice,
        upstreamUnknown,
        currentConflict: 'conflicting',
      });
    },
  );
});

describe('deriveWatchStackConflictAdvice', () => {
  it('separates known upstream and current conflicts without waiting', () => {
    const upstream = session('up', [pr(1)]);
    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up'],
    });
    const both = targetAdvice(
      target,
      [target, upstream],
      activityMap(
        [prUrl('widgets', 1), activity('conflicting')],
        [prUrl('widgets', 2), activity('conflicting')],
      ),
    );
    expect(both).toEqual({
      upstreamConflicts: [{ number: 1, url: prUrl('widgets', 1) }],
      upstreamUnknown: false,
      currentConflict: 'conflicting',
      advice: 'check-upstream',
    });

    expect(
      targetAdvice(
        target,
        [target, upstream],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 2), activity('mergeable')],
        ),
      ),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      currentConflict: 'clear',
      advice: 'check-upstream',
    });
    expect(
      targetAdvice(
        target,
        [target, upstream],
        activityMap(
          [prUrl('widgets', 1), activity('mergeable')],
          [prUrl('widgets', 2), activity('conflicting')],
        ),
      ),
    ).toMatchObject({
      upstreamConflicts: [],
      upstreamUnknown: false,
      currentConflict: 'conflicting',
      advice: 'inspect-current',
    });
    expect(
      targetAdvice(
        target,
        [target, upstream],
        activityMap(
          [prUrl('widgets', 1), activity('mergeable')],
          [prUrl('widgets', 2), activity('mergeable')],
        ),
      ),
    ).toBeUndefined();
  });

  it('uses exact same-session PR dependencies and rejects ambiguous multi-PR fallback', () => {
    const sibling = pr(9);
    const targetPr = pr(10, {
      dependsOnPrs: [{ number: 9, url: sibling.url }],
    });
    const multi = session('same', [targetPr, sibling, pr(11)]);
    const exact = targetAdvice(
      multi,
      [multi],
      activityMap(
        [sibling.url, activity('conflicting')],
        [targetPr.url, activity('mergeable')],
      ),
      targetPr.url,
    );
    expect(exact).toMatchObject({
      upstreamConflicts: [{ number: 9, url: sibling.url }],
      currentConflict: 'clear',
      advice: 'check-upstream',
    });

    const ambiguous = session('same', [pr(10), pr(11)], {
      dependsOnSessionIds: ['up'],
    });
    const upstream = session('up', [pr(1)]);
    expect(
      targetAdvice(
        ambiguous,
        [ambiguous, upstream],
        activityMap([upstream.prs![0]!.url, activity('conflicting')]),
      ),
    ).toBeUndefined();
  });

  it('filters review and verify roles and review sources on both sides', () => {
    const upstream = session('up', [pr(1)]);
    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up'],
    });
    const activities = activityMap(
      [prUrl('widgets', 1), activity('conflicting')],
      [prUrl('widgets', 2), activity('conflicting')],
    );
    for (const role of ['review', 'verify'] as const) {
      expect(
        targetAdvice(
          session('down', [pr(2, { role })], {
            dependsOnSessionIds: ['up'],
          }),
          [
            session('down', [pr(2, { role })], {
              dependsOnSessionIds: ['up'],
            }),
            upstream,
          ],
          activities,
        ),
      ).toBeUndefined();
    }
    expect(
      targetAdvice(
        session('down', [pr(2, { source: 'review' })], {
          dependsOnSessionIds: ['up'],
        }),
        [
          session('down', [pr(2, { source: 'review' })], {
            dependsOnSessionIds: ['up'],
          }),
          upstream,
        ],
        activities,
      ),
    ).toBeUndefined();
    for (const over of [
      { role: 'review' as const },
      { role: 'verify' as const },
      { source: 'review' as const },
      { source: undefined },
    ]) {
      const ignored = session('up', [pr(1, over)]);
      expect(
        targetAdvice(target, [target, ignored], activities),
      ).toBeUndefined();
    }
    expect(
      targetAdvice(
        session('down', [pr(2, { source: undefined })], {
          dependsOnSessionIds: ['up'],
        }),
        [
          session('down', [pr(2, { source: undefined })], {
            dependsOnSessionIds: ['up'],
          }),
          upstream,
        ],
        activities,
      ),
    ).toBeUndefined();
  });

  it('rejects cross-workspace and cross-repo coarse matches while honoring exact repo identity', () => {
    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up'],
    });
    const fresh = activityMap(
      [prUrl('widgets', 1), activity('conflicting')],
      [prUrl('widgets', 2), activity('conflicting')],
    );
    const otherWorkspace = session('up', [pr(1)], {
      workspaceCwd: '/elsewhere',
    });
    expect(
      targetAdvice(target, [target, otherWorkspace], fresh),
    ).toBeUndefined();
    const otherRepo = session('up', [pr(1, {}, 'other')]);
    expect(targetAdvice(target, [target, otherRepo], fresh)).toBeUndefined();

    const exactOtherRepo = session('up', [pr(1, {}, 'other')]);
    const exactTarget = session('down', [
      pr(2, {
        dependsOnPrs: [{ number: 1, url: prUrl('other', 1) }],
      }),
    ]);
    expect(
      targetAdvice(
        exactTarget,
        [exactTarget, exactOtherRepo],
        activityMap(
          [prUrl('other', 1), activity('conflicting')],
          [prUrl('widgets', 2), activity('mergeable')],
        ),
      ),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1, url: prUrl('other', 1) }],
      advice: 'check-upstream',
    });
  });

  it('requires fresh conflict states and does not infer from dirty or missing data', () => {
    const upstream = session('up', [pr(1)]);
    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up'],
    });
    const conflict = targetAdvice(
      target,
      [target, upstream],
      activityMap(
        [prUrl('widgets', 1), activity('conflicting')],
        [prUrl('widgets', 2), activity('mergeable')],
      ),
    );
    expect(conflict?.upstreamConflicts).toHaveLength(1);

    expect(
      targetAdvice(
        target,
        [target, upstream],
        activityMap(
          [
            prUrl('widgets', 1),
            activity('unknown', { mergeStateStatus: 'dirty' }),
          ],
          [prUrl('widgets', 2), activity('conflicting')],
        ),
      ),
    ).toMatchObject({
      upstreamConflicts: [],
      upstreamUnknown: true,
      currentConflict: 'conflicting',
      advice: 'inspect-current',
    });
    expect(
      targetAdvice(
        target,
        [target, upstream],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [
            prUrl('widgets', 2),
            activity('conflicting', {
              observedAt: observed(STACK_WATCH_ACTIVITY_MAX_AGE_MS + 1),
            }),
          ],
        ),
      ),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      upstreamUnknown: false,
      currentConflict: 'unknown',
      advice: 'check-upstream',
    });

    const stale = activityMap(
      [
        prUrl('widgets', 1),
        activity('conflicting', {
          observedAt: observed(STACK_WATCH_ACTIVITY_MAX_AGE_MS + 1),
        }),
      ],
      [prUrl('widgets', 2), activity('mergeable')],
    );
    expect(targetAdvice(target, [target, upstream], stale)).toBeUndefined();
    const atLimit = activityMap(
      [
        prUrl('widgets', 1),
        activity('conflicting', {
          observedAt: observed(STACK_WATCH_ACTIVITY_MAX_AGE_MS),
        }),
      ],
      [prUrl('widgets', 2), activity('mergeable')],
    );
    expect(
      targetAdvice(target, [target, upstream], atLimit)?.upstreamConflicts,
    ).toHaveLength(1);

    const missingStateUpstream = session('up', [pr(1, { state: undefined })]);
    const missingStateTarget = session('down', [pr(2, { state: undefined })], {
      dependsOnSessionIds: ['up'],
    });
    expect(
      targetAdvice(
        missingStateTarget,
        [missingStateTarget, missingStateUpstream],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 2), activity('conflicting')],
        ),
      ),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      currentConflict: 'conflicting',
      advice: 'check-upstream',
    });
  });

  it('suppresses mixed evidence with unresolved identities while surfacing stale known conflicts', () => {
    const upstream = session('up', [pr(1)]);
    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up', 'missing'],
    });
    expect(
      targetAdvice(
        target,
        [target, upstream],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 2), activity('mergeable')],
        ),
      ),
    ).toBeUndefined();

    const staleUpstream = session('other', [pr(3)]);
    const mixedTarget = session('down', [pr(2)], {
      dependsOnSessionIds: ['up', 'other'],
    });
    expect(
      targetAdvice(
        mixedTarget,
        [mixedTarget, upstream, staleUpstream],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 3), activity('unknown')],
          [prUrl('widgets', 2), activity('mergeable')],
        ),
      ),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      upstreamUnknown: true,
      advice: 'check-upstream',
    });
  });

  it('rejects ambiguous exact owners and self declarations without guessing', () => {
    const ref = pr(1);
    const targetPr = pr(2, {
      dependsOnPrs: [{ number: 1, url: ref.url }],
    });
    const target = session('down', [targetPr]);
    const owner = session('up', [ref]);
    const duplicateOwner = session('dup', [{ ...ref }]);
    const activities = activityMap(
      [ref.url, activity('conflicting')],
      [targetPr.url, activity('mergeable')],
    );
    expect(targetAdvice(target, [target, owner], activities)).toMatchObject({
      advice: 'check-upstream',
    });
    expect(
      targetAdvice(target, [target, owner, duplicateOwner], activities),
    ).toBeUndefined();
    const selfTarget = session('down', [
      pr(2, { dependsOnPrs: [{ number: 2, url: prUrl('widgets', 2) }] }),
    ]);
    expect(targetAdvice(selfTarget, [selfTarget], activities)).toBeUndefined();
    const wwwSelfTargetPr = pr(2, {
      url: 'https://www.github.com/acme/widgets/pull/2',
      dependsOnPrs: [{ number: 2, url: prUrl('widgets', 2) }],
    });
    const wwwSelfTarget = session('down', [wwwSelfTargetPr]);
    expect(
      targetAdvice(
        wwwSelfTarget,
        [wwwSelfTarget],
        activities,
        wwwSelfTargetPr.url,
      ),
    ).toBeUndefined();
  });

  it('suppresses malformed exact declarations and duplicate coarse owners', () => {
    const upstream = session('up', [pr(1)]);
    const targetPr = pr(2);
    const activities = activityMap(
      [prUrl('widgets', 1), activity('conflicting')],
      [targetPr.url, activity('conflicting')],
    );
    const malformedDependencies: ReadonlyArray<
      ReadonlyArray<{ number: number; url: string }>
    > = [
      [],
      [
        { number: 1, url: prUrl('widgets', 1) },
        { number: 3, url: prUrl('widgets', 3) },
      ],
      [{ number: 2, url: targetPr.url }],
      [{ number: 1, url: `${prUrl('widgets', 1)}?tab=files` }],
    ];
    for (const dependsOnPrs of malformedDependencies) {
      const target = session('down', [pr(2, { dependsOnPrs })], {
        dependsOnSessionIds: ['up'],
      });
      expect(
        targetAdvice(target, [target, upstream], activities),
      ).toBeUndefined();
    }

    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up'],
    });
    const duplicateOwner = session('dup', [pr(1)]);
    expect(
      targetAdvice(target, [target, upstream, duplicateOwner], activities),
    ).toBeUndefined();
    const selfOwner = session('up', [pr(2)]);
    expect(
      targetAdvice(target, [target, selfOwner], activities),
    ).toBeUndefined();
    for (const entries of [
      [pr(2), pr(2, { dependsOnPrs: [] })],
      [pr(2, { dependsOnPrs: [] }), pr(2)],
    ]) {
      const duplicateTarget = session('down', entries, {
        dependsOnSessionIds: ['up'],
      });
      expect(
        targetAdvice(duplicateTarget, [duplicateTarget, upstream], activities),
      ).toBeUndefined();
    }

    const filesTargetPr = pr(2, {
      url: `${prUrl('widgets', 2)}/files`,
    });
    const filesTarget = session('down', [filesTargetPr], {
      dependsOnSessionIds: ['up'],
    });
    expect(
      targetAdvice(
        filesTarget,
        [filesTarget, upstream],
        activities,
        filesTargetPr.url,
      ),
    ).toMatchObject({ advice: 'check-upstream' });

    const httpTargetPr = pr(2, {
      url: prUrl('widgets', 2).replace('https:', 'http:'),
      dependsOnPrs: [{ number: 1, url: prUrl('widgets', 1) }],
    });
    const httpOwner = pr(1, {
      url: prUrl('widgets', 1).replace('https:', 'http:'),
    });
    const httpTarget = session('down', [httpTargetPr]);
    const httpUpstream = session('up', [httpOwner]);
    expect(
      targetAdvice(
        httpTarget,
        [httpTarget, httpUpstream],
        activities,
        httpTargetPr.url,
      ),
    ).toMatchObject({ advice: 'check-upstream' });
  });
});
