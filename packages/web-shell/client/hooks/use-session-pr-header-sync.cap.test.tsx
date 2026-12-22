/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SESSION_PR_SOURCE_AUTHORITY,
  mergeSessionSummary,
  SESSION_PR_LIST_LIMIT,
  SESSION_PR_SOURCE_AUTHORITY,
  sessionPrSourceAuthority,
} from './use-session-pr-header-sync';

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

  it('preserves higher provenance authority across status merges so a fresher review snapshot cannot demote a created binding before cap eviction', () => {
    const stampedPr = (
      number: number,
      observedAt: string,
      source?: DaemonSessionPrInfo['source'],
    ): DaemonSessionPrInfo => ({
      ...makePr(number, source),
      activity: { observedAt },
    });

    // Prev has create #1 at 06:00; /status delivers a newer 07:00 snapshot for
    // #1 tagged as `review` alongside 10 more reviews (overflow by 1). #1 must
    // keep `create` authority and survive while the oldest review (#2) is evicted.
    const prev = makeSummary('s1', [
      stampedPr(1, '2026-12-10T06:00:00.000Z', 'create'),
      ...Array.from({ length: 8 }, (_, index) =>
        stampedPr(2 + index, '2026-12-10T06:00:00.000Z', 'review'),
      ),
    ]);
    const status = makeSummary('s1', [
      stampedPr(1, '2026-12-10T07:00:00.000Z', 'review'),
      ...Array.from({ length: 10 }, (_, index) =>
        stampedPr(2 + index, '2026-12-10T07:00:00.000Z', 'review'),
      ),
    ]);
    const merged = mergeSessionSummary(prev, status, 'status');
    expect(merged.prs?.map((pr) => pr.number)).toEqual([
      1, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(merged.prs?.[0]?.source).toBe('create');

    // Conversely, an older `create` from /status upgrades a fresher `review`,
    // and an undefined provenance never erases or blocks an explicit `review`.
    const upgraded = mergeSessionSummary(
      makeSummary('s1', [stampedPr(1, '2026-12-10T07:00:00.000Z', 'review')]),
      makeSummary('s1', [stampedPr(1, '2026-12-10T06:00:00.000Z', 'create')]),
      'status',
    );
    expect(upgraded.prs?.[0]?.source).toBe('create');

    const undefinedDoesNotEraseReview = mergeSessionSummary(
      makeSummary('s1', [stampedPr(1, '2026-12-10T06:00:00.000Z', 'review')]),
      makeSummary('s1', [
        { ...stampedPr(1, '2026-12-10T07:00:00.000Z'), source: undefined },
      ]),
      'status',
    );
    expect(undefinedDoesNotEraseReview.prs?.[0]?.source).toBe('review');

    const undefinedDoesNotBlockReview = mergeSessionSummary(
      makeSummary('s1', [
        { ...stampedPr(1, '2026-12-10T07:00:00.000Z'), source: undefined },
      ]),
      makeSummary('s1', [stampedPr(1, '2026-12-10T06:00:00.000Z', 'review')]),
      'status',
    );
    expect(undefinedDoesNotBlockReview.prs?.[0]?.source).toBe('review');
  });

  it('keeps the cross-repository rebind /status carries when unseen rows overflow the cap', () => {
    // R2-2: prev holds #42 at repo-a plus #1..#8; /status rebinds #42 to repo-b
    // and adds three unseen numbers. The rebind consumes that /status entry, so
    // the merged binding must rank as carried and survive while the two oldest
    // unmatched prev rows are evicted.
    const repoPr = (
      repo: string,
      observedAt?: string,
    ): DaemonSessionPrInfo => ({
      ...makePr(42),
      url: `https://github.com/example/${repo}/pull/42`,
      ...(observedAt === undefined ? {} : { activity: { observedAt } }),
    });
    const eightRetained = Array.from({ length: 8 }, (_, index) =>
      makePr(1 + index),
    );
    const unseen = [makePr(10), makePr(11), makePr(12)];

    const rebound = mergeSessionSummary(
      makeSummary('s1', [
        repoPr('repo-a', '2026-12-10T06:00:00.000Z'),
        ...eightRetained,
      ]),
      makeSummary('s1', [
        repoPr('repo-b', '2026-12-10T07:00:00.000Z'),
        ...unseen,
      ]),
      'status',
    );
    expect(rebound.prs?.map((pr) => pr.number)).toEqual([
      42, 3, 4, 5, 6, 7, 8, 10, 11, 12,
    ]);
    expect(rebound.prs?.[0]?.url).toBe(
      'https://github.com/example/repo-b/pull/42',
    );

    // The unstamped catalog rebind keeps its own URL and is still carried by
    // /status, so the same overflow must not evict it either.
    const unstamped = mergeSessionSummary(
      makeSummary('s1', [repoPr('repo-a'), ...eightRetained]),
      makeSummary('s1', [repoPr('repo-b'), ...unseen]),
      'status',
    );
    expect(unstamped.prs?.map((pr) => pr.number)).toEqual([
      42, 3, 4, 5, 6, 7, 8, 10, 11, 12,
    ]);
    expect(unstamped.prs?.[0]?.url).toBe(
      'https://github.com/example/repo-a/pull/42',
    );
  });
});

function stripTsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function extractFunctionBody(source: string, signatureRe: RegExp): string {
  const match = signatureRe.exec(source);
  expect(match, `Missing function matching ${signatureRe}`).not.toBeNull();
  const openBrace = source.indexOf('{', match!.index + match![0].length);
  expect(openBrace, 'Missing opening brace for function').toBeGreaterThan(-1);
  let depth = 0;
  for (let i = openBrace; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openBrace + 1, i);
      }
    }
  }
  throw new Error('Unbalanced braces while extracting function body');
}

describe('core session-pr-service authority parity', () => {
  // Web Shell bundles for the browser and cannot import `@qwen-code/qwen-code-core`
  // (which pulls `node:fs`). Following `client/utils/goalCondition.test.ts`,
  // read the core authority source directly so silent drift fails loudly.
  const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const coreSource = stripTsComments(
    readFileSync(
      join(repoRoot, 'packages/core/src/services/session-pr-service.ts'),
      'utf8',
    ),
  );

  it('matches SESSION_PR_LIST_LIMIT in session-pr-service.ts', () => {
    const matches = [
      ...coreSource.matchAll(
        /^export const SESSION_PR_LIST_LIMIT\s*=\s*(\d+)\s*;/gm,
      ),
    ];
    expect(matches).toHaveLength(1);
    expect(Number(matches[0]![1])).toBe(SESSION_PR_LIST_LIMIT);
  });

  it('matches every provenance rank and default in sessionPrSourceAuthority', () => {
    const body = extractFunctionBody(
      coreSource,
      /^export function sessionPrSourceAuthority\b/m,
    );

    const totalCaseLabels = [...body.matchAll(/\bcase\b/g)].length;
    const caseMatches = [
      ...body.matchAll(/\bcase\s+['"]([^'"]+)['"]\s*:\s*return\s+(\d+)\s*;/g),
    ];
    expect(caseMatches.length).toBeGreaterThanOrEqual(3);
    expect(
      caseMatches,
      'Every case label in sessionPrSourceAuthority must be parsed',
    ).toHaveLength(totalCaseLabels);

    const coreRanks: Record<string, number> = {};
    for (const [, key, value] of caseMatches) {
      expect(Object.hasOwn(coreRanks, key!)).toBe(false);
      coreRanks[key!] = Number(value);
    }

    const totalDefaultLabels = [...body.matchAll(/\bdefault\s*:/g)].length;
    const defaultMatches = [
      ...body.matchAll(/\bdefault\s*:\s*return\s+(\d+)\s*;/g),
    ];
    expect(defaultMatches).toHaveLength(1);
    expect(totalDefaultLabels).toBe(1);
    const coreDefault = Number(defaultMatches[0]![1]);

    expect(SESSION_PR_SOURCE_AUTHORITY).toEqual(coreRanks);
    expect(DEFAULT_SESSION_PR_SOURCE_AUTHORITY).toBe(coreDefault);

    for (const [key, rank] of Object.entries(coreRanks)) {
      expect(
        sessionPrSourceAuthority(key as DaemonSessionPrInfo['source']),
      ).toBe(rank);
    }
    expect(sessionPrSourceAuthority(undefined)).toBe(coreDefault);
    expect(
      sessionPrSourceAuthority(
        'toString' as unknown as DaemonSessionPrInfo['source'],
      ),
    ).toBe(coreDefault);
  });
});
