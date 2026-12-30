/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrActivity,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { mergeActionSummary } from './merge-action-summary';
import { buildSessionActionQueue } from './session-action-queue';

const old = '2026-12-24T10:00:00Z';
const now = '2026-12-24T11:00:00Z';
const later = '2026-12-24T12:00:00Z';
const url = 'https://github.com/Team/Repo/pull/7';
const headSha = 'a'.repeat(40);

function summary(activity: DaemonSessionPrActivity): DaemonSessionSummary {
  return {
    sessionId: 's',
    updatedAt: old,
    prs: [
      { number: 7, url, state: 'open', activity: { headSha, ...activity } },
    ],
  };
}

describe('mergeActionSummary', () => {
  it.each(['failing', 'passing'] as const)(
    'keeps fresh %s CI despite a stale sidebar poll with equal session time',
    (checks) => {
      const scan = summary({ observedAt: now, checks });
      const sidebar = summary({
        observedAt: old,
        checks: checks === 'failing' ? 'passing' : 'failing',
      });
      const merged = mergeActionSummary(scan, sidebar);
      expect(merged.prs?.[0].activity?.checks).toBe(checks);
      expect(
        buildSessionActionQueue([merged]).map((item) => item.reasons),
      ).toEqual(checks === 'failing' ? [['ci']] : []);
    },
  );

  it.each(['merged', 'closed'] as const)(
    'keeps the %s veto against stale sidebar CI at equal session time',
    (state) => {
      const scan = {
        sessionId: 's',
        updatedAt: old,
        prs: [{ number: 7, url, state }],
      };
      const sidebar = summary({ observedAt: old, checks: 'failing' });
      expect(
        buildSessionActionQueue([sidebar]).map((item) => item.reasons),
      ).toEqual([['ci']]);
      const merged = mergeActionSummary(scan, sidebar);
      expect(merged.prs?.[0].state).toBe(state);
      expect(mergeActionSummary(scan, sidebar, 'incoming').prs?.[0].state).toBe(
        state,
      );
      expect(mergeActionSummary(scan, sidebar, 'server').prs?.[0].state).toBe(
        state === 'closed' ? 'open' : 'merged',
      );
      expect(
        mergeActionSummary(
          { ...scan, updatedAt: later },
          { ...sidebar, updatedAt: old },
          'server',
        ).prs?.[0].state,
      ).toBe(state === 'closed' ? 'open' : 'merged');
      expect(buildSessionActionQueue([merged])).toEqual([]);
      expect(mergeActionSummary(sidebar, scan).prs?.[0].state).toBe(state);
      expect(mergeActionSummary(scan, { ...sidebar, prs: [] }).prs).toEqual([]);
    },
  );

  it('takes incoming live and archive flags on ties, but never restores removed bindings', () => {
    const scan = summary({ observedAt: now, checks: 'failing' });
    const sidebar = {
      sessionId: 's',
      updatedAt: old,
      isArchived: true,
      isWaitingForPermission: true,
    };
    expect(mergeActionSummary(scan, sidebar)).toEqual({
      ...sidebar,
      prs: scan.prs,
    });
    expect(mergeActionSummary(sidebar, scan).prs).toEqual(scan.prs);
    const unlinked = { ...sidebar, updatedAt: later, prs: [] };
    expect(mergeActionSummary(unlinked, scan)).toEqual(unlinked);
    const replacement = {
      ...sidebar,
      prs: [{ number: 7, url: url.replace('Team', 'Other') }],
    };
    expect(mergeActionSummary(scan, replacement)).toEqual(replacement);
  });

  it('merges a later comment poll only for the same head, independently of session time', () => {
    const scan = {
      ...summary({
        observedAt: old,
        commentsObservedAt: later,
        unresolvedReviewThreads: 2,
      }),
      updatedAt: later,
    };
    const sidebar = summary({
      observedAt: now,
      checks: 'passing',
      commentsObservedAt: now,
      unresolvedReviewThreads: 0,
    });
    expect(mergeActionSummary(scan, sidebar).prs?.[0].activity).toMatchObject({
      observedAt: now,
      checks: 'passing',
      commentsObservedAt: later,
      unresolvedReviewThreads: 2,
    });
    const changed = summary({
      observedAt: now,
      headSha: 'b'.repeat(40),
      unresolvedReviewThreads: 0,
    });
    expect(mergeActionSummary(scan, changed).prs?.[0].activity).toMatchObject({
      headSha: 'b'.repeat(40),
      unresolvedReviewThreads: 0,
    });
  });
});
