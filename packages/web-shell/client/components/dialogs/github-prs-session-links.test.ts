/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  findLinkedSessionsForPr,
  indexPrActivitiesFromLinks,
  indexPrActivitiesFromSessions,
  indexPrLinksFromSessions,
  indexPrSessionLinks,
  mergePrActivityMaps,
  mergePrSessionLinkMaps,
} from './github-prs-session-links';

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

  it('indexes and merges PR activity maps by newest observedAt timestamp', () => {
    const fromLinks = indexPrActivitiesFromLinks([
      {
        url: 'https://github.com/o/r/pull/50',
        sessionId: 's1',
        activity: {
          observedAt: '2026-12-19T00:01:00Z',
          headSha: 'a'.repeat(40),
          verification: {
            status: 'running',
            headSha: 'a'.repeat(40),
            updatedAt: '2026-12-19T00:01:00Z',
          },
        },
      },
    ]);
    const fromSessions = indexPrActivitiesFromSessions([
      {
        sessionId: 's2',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 50,
            url: 'https://github.com/o/r/pull/50',
            state: 'open',
            activity: {
              observedAt: '2026-12-19T00:05:00Z',
              headSha: 'a'.repeat(40),
              verification: {
                status: 'failed',
                headSha: 'a'.repeat(40),
                updatedAt: '2026-12-19T00:05:00Z',
              },
            },
          },
        ],
      },
    ]);
    const merged = mergePrActivityMaps(fromLinks, fromSessions);
    expect(
      merged.get('https://github.com/o/r/pull/50')?.verification?.status,
    ).toBe('failed');
  });
});
