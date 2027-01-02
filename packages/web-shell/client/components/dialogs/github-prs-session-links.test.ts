/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrActivity,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  findLinkedSessionsForPr,
  indexPrActivitiesFromLinks,
  indexPrActivitiesFromSessions,
  indexPrLinksFromSessions,
  indexPrSessionLinks,
  mergePrActivityMaps,
  mergePrSessionLinkMaps,
} from './github-prs-session-links';

const NEW_HEAD = 'a'.repeat(40);
const prUrl = (n: number) => `https://github.com/o/r/pull/${n}`;
const sessionSummary = (
  number: number,
  activity: DaemonSessionPrActivity,
  sessionId = 's2',
) => [
  {
    sessionId,
    workspaceCwd: '/repo',
    prs: [{ number, url: prUrl(number), state: 'open' as const, activity }],
  },
];

describe('github-prs-session-links', () => {
  it('indexes PR links by canonical URL, deduplicates sessions, and applies session titles', () => {
    const titles = new Map([['sess-11112222', 'Fix auth retry']]);
    const indexed = indexPrSessionLinks(
      [
        {
          url: 'https://GitHub.com/Org/Repo/pull/42/',
          sessionId: 'sess-11112222',
        },
        {
          url: 'https://github.com/org/repo/pull/42?x=1',
          sessionId: 'sess-11112222',
        },
        {
          url: 'https://github.com/org/repo/pull/42',
          sessionId: 'sess-333344445555',
        },
      ],
      titles,
    );

    const found = findLinkedSessionsForPr(
      indexed,
      'https://github.com/org/repo/pull/42',
    );
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({
      sessionId: 'sess-11112222',
      label: 'Fix auth retry',
    });
    expect(found[1]).toMatchObject({
      sessionId: 'sess-333344445555',
      label: 'sess-333',
    });
  });

  it('builds fallback links from session summaries and merges without duplicating sessionIds', () => {
    const primary = indexPrSessionLinks(
      [
        {
          url: 'https://github.com/o/r/pull/10',
          sessionId: 'sess-a',
        },
      ],
      new Map([['sess-a', 'Primary session']]),
    );
    const sessions: DaemonSessionSummary[] = [
      {
        sessionId: 'sess-a',
        workspaceCwd: '/repo',
        displayName: 'Primary session',
        prs: [
          {
            number: 10,
            url: 'https://github.com/o/r/pull/10',
            state: 'open',
          },
        ],
      },
      {
        sessionId: 'sess-b',
        workspaceCwd: '/repo',
        displayName: 'Secondary session',
        prs: [
          {
            number: 10,
            url: 'https://github.com/o/r/pull/10',
            state: 'open',
          },
          {
            number: 20,
            url: 'https://github.com/o/r/pull/20',
            state: 'merged',
          },
        ],
      },
    ];
    const fallback = indexPrLinksFromSessions(sessions);
    const merged = mergePrSessionLinkMaps(primary, fallback);

    expect(
      findLinkedSessionsForPr(merged, 'https://github.com/o/r/pull/10').map(
        (s) => s.sessionId,
      ),
    ).toEqual(['sess-a', 'sess-b']);
    expect(
      findLinkedSessionsForPr(merged, 'https://github.com/o/r/pull/20'),
    ).toEqual([
      expect.objectContaining({
        sessionId: 'sess-b',
        label: 'Secondary session',
      }),
    ]);
  });

  it('matches legacy binding URL spellings in session links and activity indexes', () => {
    for (const url of [
      `${prUrl(60)}/files`,
      `${prUrl(60)}.diff`,
      'http://github.com/o/r/pull/60',
    ]) {
      const sessions = [
        {
          sessionId: 's',
          workspaceCwd: '/repo',
          displayName: 'Legacy session',
          prs: [
            {
              number: 60,
              url,
              state: 'open' as const,
              activity: {
                observedAt: '2026-12-29T00:00:00.000Z',
                mergeable: 'conflicting' as const,
              },
            },
          ],
        },
      ];
      const links = indexPrLinksFromSessions(sessions);
      expect(findLinkedSessionsForPr(links, prUrl(60))).toEqual([
        { sessionId: 's', label: 'Legacy session' },
      ]);
      expect(
        indexPrActivitiesFromSessions(sessions).get(prUrl(60))?.mergeable,
      ).toBe('conflicting');
    }
  });

  it('indexes and merges PR activity maps by newest observedAt timestamp', () => {
    const activity = (observedAt: string, status: 'running' | 'failed') => ({
      observedAt,
      headSha: NEW_HEAD,
      verification: { status, headSha: NEW_HEAD, updatedAt: observedAt },
    });
    const fromLinks = indexPrActivitiesFromLinks([
      {
        url: prUrl(50),
        sessionId: 's1',
        activity: activity('2026-12-19T00:01:00Z', 'running'),
      },
    ]);
    const fromSessions = indexPrActivitiesFromSessions(
      sessionSummary(50, activity('2026-12-19T00:05:00Z', 'failed')),
    );
    expect(
      mergePrActivityMaps(fromLinks, fromSessions).get(prUrl(50))?.verification
        ?.status,
    ).toBe('failed');
  });

  it('merges defined fields on an equal observedAt timestamp tie so stripped pr-links entries never erase session verification or unresolved threads', () => {
    const sameTs = '2026-12-19T00:05:00Z';
    // Realistic legacy safePrLink shape: omits headSha, verification, unresolvedReviewThreads.
    const fromStrippedLinks = indexPrActivitiesFromLinks([
      {
        url: prUrl(51),
        sessionId: 's1',
        activity: {
          observedAt: sameTs,
          checks: 'passing',
          mergeable: 'mergeable',
        },
      },
    ]);
    const fromFullSessions = indexPrActivitiesFromSessions(
      sessionSummary(
        51,
        {
          observedAt: sameTs,
          headSha: NEW_HEAD,
          checks: 'passing',
          unresolvedReviewThreads: 2,
          verification: {
            status: 'failed',
            headSha: NEW_HEAD.slice(0, 7),
            updatedAt: sameTs,
          },
        },
        's1',
      ),
    );
    const expected = {
      observedAt: sameTs,
      headSha: NEW_HEAD,
      mergeable: 'mergeable',
      unresolvedReviewThreads: 2,
      verification: expect.objectContaining({ status: 'failed' }),
    };
    expect(
      mergePrActivityMaps(fromStrippedLinks, fromFullSessions).get(prUrl(51)),
    ).toMatchObject(expected);
    expect(
      mergePrActivityMaps(fromFullSessions, fromStrippedLinks).get(prUrl(51)),
    ).toMatchObject(expected);
  });

  it('ignores malformed links and session entries', () => {
    expect(
      indexPrSessionLinks([
        null as never,
        { url: 42, sessionId: 's' } as never,
      ]),
    ).toEqual(new Map());
    expect(
      indexPrActivitiesFromLinks([
        null as never,
        { url: 42, sessionId: 's' } as never,
        { url: prUrl(1), sessionId: 's', activity: 'bad' as never },
      ]),
    ).toEqual(new Map());
    expect(
      indexPrLinksFromSessions([
        null as never,
        {
          sessionId: 's',
          displayName: 42,
          prs: [null, { url: 42 }],
        } as never,
      ]),
    ).toEqual(new Map());
    expect(
      indexPrActivitiesFromSessions([
        null as never,
        {
          sessionId: 's',
          prs: [null, { url: 42, activity: {} }],
        } as never,
      ]),
    ).toEqual(new Map());
    expect(findLinkedSessionsForPr(new Map(), null as never)).toEqual([]);
  });

  it('skips activities with malformed nested fields', () => {
    const observedAt = '2026-12-29T00:00:00.000Z';
    expect(
      indexPrActivitiesFromLinks([
        {
          url: prUrl(1),
          sessionId: 'a',
          activity: {
            observedAt,
            unresolvedReviewThreadAuthors: 42 as never,
          },
        },
        {
          url: prUrl(1),
          sessionId: 'b',
          activity: {
            observedAt,
            approvedBy: 42 as never,
          },
        },
      ]),
    ).toEqual(new Map());
    expect(
      indexPrActivitiesFromSessions([
        {
          prs: [
            {
              number: 1,
              url: prUrl(1),
              activity: {
                observedAt,
                unresolvedReviewThreadAuthors: 42 as never,
              },
            } as never,
          ],
        },
      ]),
    ).toEqual(new Map());
    expect(
      mergePrActivityMaps(
        new Map([
          [
            prUrl(1),
            {
              observedAt,
              approvedBy: 42 as never,
            } as never,
          ],
        ]),
        new Map(),
      ),
    ).toEqual(new Map());
  });
});
