/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { mergeSessionSummary } from './use-session-pr-header-sync';

function makeSummary(
  sessionId: string,
  prs: DaemonSessionPrInfo[],
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/repo/demo',
    displayName: `Session ${sessionId}`,
    updatedAt: '2026-12-10T06:00:00.000Z',
    clientCount: 1,
    prs,
  };
}

function makePr(
  number: number,
  source?: DaemonSessionPrInfo['source'],
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'open',
    ...(source === undefined ? {} : { source }),
  };
}

describe('mergeSessionSummary under-cap overflow eviction', () => {
  it('evicts prev entries absent from /status before retained ones even without provenance metadata', () => {
    // Catalog holds 9 bindings; daemon evicted #207 and gained #900/#901 so
    // /status carries 10. Without source metadata, dropping the unmatched #207
    // first keeps retained #100 at the head instead of slicing it off.
    const prev = makeSummary('s1', [
      makePr(100),
      ...Array.from({ length: 8 }, (_, index) => makePr(200 + index)),
    ]);
    const status = makeSummary('s1', [
      makePr(100),
      ...Array.from({ length: 7 }, (_, index) => makePr(200 + index)),
      makePr(900),
      makePr(901),
    ]);
    const merged = mergeSessionSummary(prev, status, 'status');
    expect(merged.prs?.map((pr) => pr.number)).toEqual([
      100, 200, 201, 202, 203, 204, 205, 206, 900, 901,
    ]);
  });

  it('keeps the session create binding when /status evicts a review PR under the 10-binding cap', () => {
    // R7-1 scenario: 9 catalog bindings (create #1 + review #5..#12), daemon
    // evicts review #5 and returns [#1, #6..#14]. The merged result must retain
    // #1 and drop the evicted #5.
    const prev = makeSummary('s1', [
      makePr(1, 'create'),
      ...Array.from({ length: 8 }, (_, index) => makePr(5 + index, 'review')),
    ]);
    const status = makeSummary('s1', [
      makePr(1, 'create'),
      ...Array.from({ length: 9 }, (_, index) => makePr(6 + index, 'review')),
    ]);
    const merged = mergeSessionSummary(prev, status, 'status');
    expect(merged.prs?.map((pr) => pr.number)).toEqual([
      1, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(merged.prs?.[0]?.source).toBe('create');
  });

  it('evicts lowest provenance authority first among unmatched prev bindings when unseen /status rows overflow', () => {
    // Extended R2-6 overflow: #1 is `create`, #2..#9 are `review`, and 3 unseen
    // /status rows push the merge to 12. The two oldest review entries (#2, #3)
    // must be evicted while #1 survives.
    const prev = makeSummary('s1', [
      makePr(1, 'create'),
      ...Array.from({ length: 8 }, (_, index) => makePr(2 + index, 'review')),
    ]);
    const status = makeSummary('s1', [makePr(10), makePr(11), makePr(12)]);
    const merged = mergeSessionSummary(prev, status, 'status');
    expect(merged.prs?.map((pr) => pr.number)).toEqual([
      1, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(merged.prs?.[0]?.source).toBe('create');
  });

  it('ranks provenance authority strictly as worktree > create > absent > review, then oldest position', () => {
    // Place higher-authority entries earlier than lower-authority ones so
    // positional slicing would drop the wrong tier first at every step.
    const prev = makeSummary('s1', [
      makePr(1, 'worktree'),
      makePr(2, 'create'),
      makePr(3),
      makePr(4, 'review'),
      makePr(5, 'worktree'),
      makePr(6, 'worktree'),
      makePr(7, 'worktree'),
      makePr(8, 'worktree'),
      makePr(9, 'worktree'),
    ]);

    // Overflow by 1 drops review (#4) first.
    expect(
      mergeSessionSummary(
        prev,
        makeSummary('s1', [makePr(20), makePr(21)]),
        'status',
      ).prs?.map((pr) => pr.number),
    ).toEqual([1, 2, 3, 5, 6, 7, 8, 9, 20, 21]);

    // Overflow by 2 drops review (#4) and absent (#3), keeping create (#2).
    expect(
      mergeSessionSummary(
        prev,
        makeSummary('s1', [makePr(20), makePr(21), makePr(22)]),
        'status',
      ).prs?.map((pr) => pr.number),
    ).toEqual([1, 2, 5, 6, 7, 8, 9, 20, 21, 22]);

    // Overflow by 3 drops review (#4), absent (#3), and create (#2), keeping worktree (#1).
    expect(
      mergeSessionSummary(
        prev,
        makeSummary('s1', [makePr(20), makePr(21), makePr(22), makePr(23)]),
        'status',
      ).prs?.map((pr) => pr.number),
    ).toEqual([1, 5, 6, 7, 8, 9, 20, 21, 22, 23]);

    // When /status itself overflows with all entries retained (`inStatus: true`),
    // authority ranking still protects create (#1) over the oldest review (#2).
    const allInStatus = mergeSessionSummary(
      makeSummary('s1', [
        makePr(1, 'create'),
        ...Array.from({ length: 8 }, (_, index) => makePr(2 + index, 'review')),
      ]),
      makeSummary('s1', [
        makePr(1, 'create'),
        ...Array.from({ length: 10 }, (_, index) =>
          makePr(2 + index, 'review'),
        ),
      ]),
      'status',
    );
    expect(allInStatus.prs?.map((pr) => pr.number)).toEqual([
      1, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
  });
});
