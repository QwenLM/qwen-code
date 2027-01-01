/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT,
  SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH,
  SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
  SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT,
  readSessionPrsDetailed,
  sameSessionPrActivity,
  updateSessionPrStates,
  upsertSessionPr,
  type SessionPrActivity,
} from './session-pr-service.js';

const tempDirs: string[] = [];

async function makeSidecarPath(): Promise<string> {
  const dir = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-session-pr-approvers-'),
  );
  tempDirs.push(dir);
  return path.join(dir, 'session-1.pr.json');
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe('session-pr-service approvedBy activity fields', () => {
  const baseActivity: SessionPrActivity = {
    observedAt: '2026-12-11T02:41:50.303Z',
    commentsObservedAt: '2026-12-11T02:41:50.303Z',
    reviewDecision: 'approved',
    approvedBy: ['yiliang114', 'qwen-code-review-bot'],
    approvedByTotal: 6,
  };

  it('round-trips valid approvedBy and approvedByTotal through sidecar persistence', async () => {
    const filePath = await makeSidecarPath();
    await upsertSessionPr(filePath, {
      number: 19877,
      url: 'https://github.com/QwenLM/qwen-code/pull/19877',
      state: 'open',
      source: 'create',
    });

    const updated = await updateSessionPrStates(
      filePath,
      new Map([
        [
          19877,
          {
            url: 'https://github.com/QwenLM/qwen-code/pull/19877',
            state: 'open',
            activity: baseActivity,
          },
        ],
      ]),
    );
    expect(updated).toBe(1);

    const read = await readSessionPrsDetailed(filePath);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected ok read');
    expect(read.prs[0]?.activity).toEqual(baseActivity);
  });

  it('drops malformed activity on read when approvedBy or approvedByTotal violates schema bounds', async () => {
    const invalidActivities: Array<Record<string, unknown>> = [
      {
        ...baseActivity,
        approvedBy: Array.from(
          { length: SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT + 1 },
          (_, i) => `user-${i + 1}`,
        ),
      },
      { ...baseActivity, approvedBy: [''] },
      {
        ...baseActivity,
        approvedBy: [
          'x'.repeat(SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH + 1),
        ],
      },
      { ...baseActivity, approvedBy: ['bad\nlogin'] },
      { ...baseActivity, approvedBy: 'yiliang114' },
      { ...baseActivity, approvedByTotal: 0 },
      { ...baseActivity, approvedByTotal: -1 },
      { ...baseActivity, approvedByTotal: 1.5 },
      { ...baseActivity, approvedByTotal: 10_001 },
    ];

    for (const badActivity of invalidActivities) {
      const filePath = await makeSidecarPath();
      await fsp.writeFile(
        filePath,
        JSON.stringify({
          prs: [
            {
              number: 19877,
              url: 'https://github.com/QwenLM/qwen-code/pull/19877',
              createdAt: '2026-12-10T14:51:18.202Z',
              state: 'open',
              activity: badActivity,
            },
          ],
        }),
      );
      const read = await readSessionPrsDetailed(filePath);
      expect(read.status).toBe('ok');
      if (read.status !== 'ok') throw new Error('expected ok read');
      expect(read.prs).toHaveLength(1);
      expect(read.prs[0]?.activity).toBeUndefined();
      expect(read.droppedSnapshots?.[0]?.fields).toContain('activity');
    }
  });

  it('detects approvedBy and approvedByTotal differences in sameSessionPrActivity', () => {
    expect(sameSessionPrActivity(baseActivity, { ...baseActivity })).toBe(true);
    expect(
      sameSessionPrActivity(baseActivity, {
        ...baseActivity,
        approvedBy: ['qwen-code-review-bot', 'yiliang114'],
      }),
    ).toBe(false);
    expect(
      sameSessionPrActivity(baseActivity, {
        ...baseActivity,
        approvedBy: ['yiliang114'],
      }),
    ).toBe(false);
    expect(
      sameSessionPrActivity(baseActivity, {
        ...baseActivity,
        approvedByTotal: 7,
      }),
    ).toBe(false);
  });

  it('round-trips and validates changesRequestedBy and unresolvedReviewThreadAuthors fields', async () => {
    const richActivity: SessionPrActivity = {
      observedAt: '2026-12-21T02:41:50.303Z',
      commentsObservedAt: '2026-12-21T02:41:50.303Z',
      reviewDecision: 'changes_requested',
      changesRequestedBy: ['qwen-code-review-bot', 'alice'],
      changesRequestedByTotal: 6,
      unresolvedReviewThreads: 13,
      unresolvedReviewThreadAuthors: [
        { author: 'qwen-code-review-bot', count: 11 },
        { author: 'alice', count: 2 },
      ],
      unresolvedReviewThreadAuthorsTotal: 6,
    };
    const filePath = await makeSidecarPath();
    await upsertSessionPr(filePath, {
      number: 20556,
      url: 'https://github.com/QwenLM/qwen-code/pull/20556',
      state: 'open',
      source: 'create',
    });
    expect(
      await updateSessionPrStates(
        filePath,
        new Map([
          [
            20556,
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/20556',
              state: 'open',
              activity: richActivity,
            },
          ],
        ]),
      ),
    ).toBe(1);

    const read = await readSessionPrsDetailed(filePath);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected ok read');
    expect(read.prs[0]?.activity).toEqual(richActivity);

    const invalidActivities: Array<Record<string, unknown>> = [
      {
        ...richActivity,
        changesRequestedBy: Array.from(
          { length: SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT + 1 },
          (_, i) => `user-${i + 1}`,
        ),
      },
      { ...richActivity, changesRequestedBy: ['bad\nlogin'] },
      { ...richActivity, changesRequestedByTotal: 0 },
      { ...richActivity, unresolvedReviewThreadAuthors: [] },
      {
        ...richActivity,
        unresolvedReviewThreadAuthors: Array.from(
          { length: SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT + 1 },
          (_, i) => ({ author: `user-${i + 1}`, count: 1 }),
        ),
      },
      {
        ...richActivity,
        unresolvedReviewThreadAuthors: [{ author: '', count: 1 }],
      },
      {
        ...richActivity,
        unresolvedReviewThreadAuthors: [{ author: 'alice', count: 0 }],
      },
      {
        ...richActivity,
        unresolvedReviewThreadAuthors: [{ author: 'alice', count: 1.5 }],
      },
      {
        ...richActivity,
        unresolvedReviewThreadAuthors: [
          { author: 'alice', count: 1, extra: true },
        ],
      },
      {
        observedAt: richActivity.observedAt,
        unresolvedReviewThreadAuthors: [{ author: 'alice', count: 1 }],
      },
      {
        observedAt: richActivity.observedAt,
        unresolvedReviewThreadAuthorsTotal: 6,
      },
      { ...richActivity, unresolvedReviewThreadAuthorsTotal: 0 },
    ];
    for (const badActivity of invalidActivities) {
      const badPath = await makeSidecarPath();
      await fsp.writeFile(
        badPath,
        JSON.stringify({
          prs: [
            {
              number: 20556,
              url: 'https://github.com/QwenLM/qwen-code/pull/20556',
              createdAt: '2026-12-20T00:00:00.000Z',
              state: 'open',
              activity: badActivity,
            },
          ],
        }),
      );
      const badRead = await readSessionPrsDetailed(badPath);
      expect(badRead.status).toBe('ok');
      if (badRead.status !== 'ok') throw new Error('expected ok read');
      expect(badRead.prs[0]?.activity).toBeUndefined();
    }

    expect(sameSessionPrActivity(richActivity, { ...richActivity })).toBe(true);
    expect(
      sameSessionPrActivity(richActivity, {
        ...richActivity,
        changesRequestedBy: ['alice'],
      }),
    ).toBe(false);
    expect(
      sameSessionPrActivity(
        { observedAt: richActivity.observedAt },
        { observedAt: richActivity.observedAt, changesRequestedBy: [] },
      ),
    ).toBe(false);
    expect(
      sameSessionPrActivity(richActivity, {
        ...richActivity,
        changesRequestedByTotal: 7,
      }),
    ).toBe(false);
    expect(
      sameSessionPrActivity(richActivity, {
        ...richActivity,
        unresolvedReviewThreadAuthors: [
          { author: 'qwen-code-review-bot', count: 12 },
          { author: 'alice', count: 2 },
        ],
      }),
    ).toBe(false);
    expect(
      sameSessionPrActivity(richActivity, {
        ...richActivity,
        unresolvedReviewThreadAuthorsTotal: 7,
      }),
    ).toBe(false);
  });
});
