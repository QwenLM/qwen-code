/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import type { PrGroup } from '../dialogs/PrLinkGroup';
import {
  STACK_ACTIVITY_HISTORY_LIMIT,
  STACK_WATCH_ACTIVITY_MAX_AGE_MS,
  deriveWatchStackConflictAdvice,
  indexStackActivity,
  mergeStackActivityHistory,
  selectStackConflictActivity,
  type StackWatchPrInfo,
  type StackWatchSession,
} from './watch-stack-conflict';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const WORKSPACE = '/repo';

function prUrl(repo: string, number: number): string {
  return `https://github.com/acme/${repo}/pull/${number}`;
}

function activityKey(url: string): string {
  return new URL(url).href.toLowerCase();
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
    ]) {
      const ignored = session('up', [pr(1, over)]);
      expect(
        targetAdvice(target, [target, ignored], activities),
      ).toBeUndefined();
    }
    const legacyUpstream = session('up', [pr(1, { source: undefined })]);
    expect(
      targetAdvice(target, [target, legacyUpstream], activities),
    ).toMatchObject({ advice: 'check-upstream' });
    const legacyTarget = session('down', [pr(2, { source: undefined })], {
      dependsOnSessionIds: ['up'],
    });
    expect(
      targetAdvice(legacyTarget, [legacyTarget, upstream], activities),
    ).toMatchObject({ advice: 'check-upstream' });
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
    const httpTarget = session('down', [httpTargetPr]);
    const httpUpstream = session('up', [upstream.prs![0]!]);
    expect(
      targetAdvice(
        httpTarget,
        [httpTarget, httpUpstream],
        activities,
        httpTargetPr.url,
      ),
    ).toBeUndefined();
  });

  it('enforces A4 ddc declaration and stored-owner URL boundaries', () => {
    const upstream = session('up', [pr(1)]);
    const activities = activityMap(
      [prUrl('widgets', 1), activity('conflicting')],
      [prUrl('widgets', 2), activity('conflicting')],
    );
    const canonicalTargetUrl = prUrl('widgets', 2);
    const badDeclaringUrls = [
      canonicalTargetUrl.replace('https:', 'http:'),
      canonicalTargetUrl.replace('github.com', 'GITHUB.COM'),
      `${canonicalTargetUrl}/`,
      `${canonicalTargetUrl}?tab=files`,
      `${canonicalTargetUrl}/files`,
      canonicalTargetUrl.replace('/pull/', '/pulls/'),
      canonicalTargetUrl.replace('/pull/2', '/pull/02'),
      `${canonicalTargetUrl}/not-a-pr-path`,
    ];
    for (const targetUrl of badDeclaringUrls) {
      const target = session('down', [
        pr(2, {
          url: targetUrl,
          dependsOnPrs: [{ number: 1, url: prUrl('widgets', 1) }],
        }),
      ]);
      expect(
        targetAdvice(target, [target, upstream], activities, targetUrl),
      ).toBeUndefined();
    }

    const malformedRefs: Array<unknown> = [
      { number: 1, url: prUrl('widgets', 1).replace('https:', 'http:') },
      {
        number: 1,
        url: prUrl('widgets', 1).replace('github.com', 'GITHUB.COM'),
      },
      { number: 1, url: `${prUrl('widgets', 1)}/` },
      { number: 1, url: `${prUrl('widgets', 1)}/files` },
      {
        number: 1,
        url: prUrl('widgets', 1).replace('/pull/1', '/pull/01'),
      },
      { number: 1, url: prUrl('widgets', 1), extra: true },
    ];
    for (const ref of malformedRefs) {
      const target = session('down', [
        pr(2, {
          dependsOnPrs: [ref] as unknown as NonNullable<
            StackWatchPrInfo['dependsOnPrs']
          >,
        }),
      ]);
      expect(
        targetAdvice(target, [target, upstream], activities),
      ).toBeUndefined();
    }

    const exactTarget = session('down', [
      pr(2, { dependsOnPrs: [{ number: 1, url: prUrl('widgets', 1) }] }),
    ]);
    for (const ownerUrl of [
      prUrl('widgets', 1).replace('https:', 'http:'),
      'https://github.com/acme/widgets/PULL/1/files',
      'https://github.com/acme/widgets/pull/1.DIFF',
      `${prUrl('widgets', 1)}/files`,
      `${prUrl('widgets', 1)}/?view=1`,
    ]) {
      const owner = session('up', [pr(1, { url: ownerUrl })]);
      expect(
        targetAdvice(
          exactTarget,
          [exactTarget, owner],
          activities,
          prUrl('widgets', 2),
        ),
      ).toMatchObject({ advice: 'check-upstream' });
    }
    const legacyOwner = session('up', [pr(1, { source: undefined })]);
    expect(
      targetAdvice(exactTarget, [exactTarget, legacyOwner], activities),
    ).toMatchObject({ advice: 'check-upstream' });
    const wwwOwner = session('up', [
      pr(1, {
        url: prUrl('widgets', 1).replace('github.com', 'www.github.com'),
      }),
    ]);
    expect(
      targetAdvice(exactTarget, [exactTarget, wwwOwner], activities),
    ).toBeUndefined();
    const malformedSuffixOwner = session('up', [
      pr(1, { url: `${prUrl('widgets', 1)}/not-a-pr-path` }),
    ]);
    expect(
      targetAdvice(
        exactTarget,
        [exactTarget, malformedSuffixOwner],
        activities,
      ),
    ).toBeUndefined();
  });

  it('matches A4 ddc session-level URL casing, repository variants and legacy counting', () => {
    const target = session('down', [pr(2)], {
      dependsOnSessionIds: ['up'],
    });
    const fresh = activityMap(
      [prUrl('widgets', 1), activity('conflicting')],
      [prUrl('widgets', 2), activity('conflicting')],
    );
    for (const ownerUrl of [
      `${prUrl('widgets', 1)}/files`,
      `${prUrl('widgets', 1)}/commits`,
      prUrl('widgets', 1).replace('https:', 'http:'),
    ]) {
      const owner = session('up', [pr(1, { url: ownerUrl })]);
      expect(targetAdvice(target, [target, owner], fresh)).toMatchObject({
        advice: 'check-upstream',
      });
    }
    for (const ownerUrl of [
      `${prUrl('widgets', 1)}.diff`,
      `${prUrl('widgets', 1)}/FILES`,
      prUrl('widgets', 1).replace('github.com', 'www.github.com'),
    ]) {
      const owner = session('up', [pr(1, { url: ownerUrl })]);
      expect(targetAdvice(target, [target, owner], fresh)).toBeUndefined();
    }

    const legacyAmbiguous = session('up', [
      pr(1),
      pr(2, { source: undefined }),
    ]);
    const target3 = session('down', [pr(3)], {
      dependsOnSessionIds: ['up'],
    });
    expect(
      targetAdvice(
        target3,
        [target3, legacyAmbiguous],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 2), activity('conflicting')],
          [prUrl('widgets', 3), activity('conflicting')],
        ),
      ),
    ).toBeUndefined();

    const singleParent = session('up', [pr(1)]);
    const malformedSecondTarget = session(
      'down',
      [
        pr(4),
        {
          number: 6,
          url: 'https://github.com/acme/widgets/issues/6',
          state: 'open',
          source: 'create',
        },
      ],
      { dependsOnSessionIds: ['up'] },
    );
    expect(
      targetAdvice(
        malformedSecondTarget,
        [malformedSecondTarget, singleParent],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 4), activity('conflicting')],
        ),
      ),
    ).toBeUndefined();

    const legacySecondTarget = session(
      'down',
      [pr(4), pr(5, { source: undefined })],
      { dependsOnSessionIds: ['up'] },
    );
    expect(
      targetAdvice(
        legacySecondTarget,
        [legacySecondTarget, singleParent],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 4), activity('conflicting')],
          [prUrl('widgets', 5), activity('conflicting')],
        ),
      ),
    ).toBeUndefined();
    const legacySingleTarget = session('down', [pr(4, { source: undefined })], {
      dependsOnSessionIds: ['up'],
    });
    expect(
      targetAdvice(
        legacySingleTarget,
        [legacySingleTarget, singleParent],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 4), activity('conflicting')],
        ),
      ),
    ).toMatchObject({ advice: 'check-upstream' });

    for (const malformedIds of ['up', 42, { up: true }] as unknown[]) {
      const malformed = session('down', [pr(4)], {
        dependsOnSessionIds: malformedIds as readonly string[],
      });
      expect(() =>
        targetAdvice(
          malformed,
          [malformed, singleParent],
          activityMap(
            [prUrl('widgets', 1), activity('conflicting')],
            [prUrl('widgets', 4), activity('conflicting')],
          ),
        ),
      ).not.toThrow();
      expect(
        targetAdvice(
          malformed,
          [malformed, singleParent],
          activityMap(
            [prUrl('widgets', 1), activity('conflicting')],
            [prUrl('widgets', 4), activity('conflicting')],
          ),
        ),
      ).toBeUndefined();
    }
    const mixedIds = session('down', [pr(4)], {
      dependsOnSessionIds: ['up', 123] as unknown as readonly string[],
    });
    expect(
      targetAdvice(
        mixedIds,
        [mixedIds, singleParent],
        activityMap(
          [prUrl('widgets', 1), activity('conflicting')],
          [prUrl('widgets', 4), activity('conflicting')],
        ),
      ),
    ).toMatchObject({ advice: 'check-upstream' });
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

  it('does not collide www and non-www PR activity by host folding', () => {
    const wwwUrl = (number: number) =>
      prUrl('widgets', number).replace('github.com', 'www.github.com');
    const targetUrl = wwwUrl(2);
    const target = session(
      'down',
      [
        pr(2, {
          url: targetUrl,
          activity: activity('conflicting', { observedAt: observed() }),
        }),
      ],
      { dependsOnSessionIds: ['up'] },
    );
    const wwwUpstream = session('up', [
      pr(1, {
        url: wwwUrl(1),
        activity: activity('mergeable', { observedAt: observed(60_000) }),
      }),
    ]);
    const githubRow = {
      key: activityKey(prUrl('widgets', 1)),
      workspaceCwd: WORKSPACE,
      watch: {
        pr: 1,
        url: prUrl('widgets', 1),
        repo: 'acme/widgets',
        host: 'github.com',
      },
      activity: activity('conflicting', { observedAt: observed() }),
    } as unknown as PrGroup['rows'][number];
    const observations = indexStackActivity(
      [target, wwwUpstream],
      [
        {
          key: githubRow.key,
          rows: [githubRow],
          links: [],
        },
      ],
    );
    expect(
      targetAdvice(
        target,
        [target, wwwUpstream],
        observations.get(WORKSPACE)!,
        targetUrl,
      ),
    ).toMatchObject({
      upstreamConflicts: [],
      upstreamUnknown: false,
      currentConflict: 'conflicting',
      advice: 'inspect-current',
    });
  });

  it('uses link activity history for old snapshots across checks-only refreshes', () => {
    const oldConflict = activity('conflicting', {
      observedAt: observed(60_000),
      headSha: 'a'.repeat(40),
    });
    const freshChecksSameHead = {
      observedAt: observed(),
      headSha: 'a'.repeat(40),
      checks: 'passing',
    } as DaemonSessionPrActivity;
    const upstreamPr = pr(1, { activity: oldConflict });
    const target = session(
      'down',
      [pr(2, { activity: activity('conflicting') })],
      { dependsOnSessionIds: ['up'] },
    );
    const sessions = [target, session('up', [upstreamPr])];
    const link = {
      kind: 'binding' as const,
      role: 'fix' as const,
      sessionId: 'up',
      url: upstreamPr.url,
      cwd: WORKSPACE,
    };
    const observations = indexStackActivity(sessions, [
      {
        key: activityKey(upstreamPr.url),
        rows: [],
        links: [
          {
            ...link,
            activity: { ...oldConflict, ...freshChecksSameHead },
            activityHistory: mergeStackActivityHistory([
              oldConflict,
              freshChecksSameHead,
            ]),
          },
          {
            ...link,
            cwd: WORKSPACE,
            activity: oldConflict,
          },
        ],
      },
    ]);
    expect(
      targetAdvice(target, sessions, observations.get(WORKSPACE)!),
    ).toMatchObject({
      upstreamConflicts: [{ number: 1 }],
      upstreamUnknown: false,
      advice: 'check-upstream',
    });
  });
});
