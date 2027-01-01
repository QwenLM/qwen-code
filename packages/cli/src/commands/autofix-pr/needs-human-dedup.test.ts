/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildNeedsHumanPruneContext,
  deduplicateNeedsHuman,
  extractNeedsHumanCheckName,
  mergeNeedsHuman,
  needsHumanKey,
  pruneNeedsHuman,
  pruneNeedsHumanIfChanged,
  type PrLikeForNeedsHuman,
} from './needs-human-dedup.js';
import type { NeedsHumanItem } from './state.js';

const SHA1 = '1111111111111111111111111111111111111111';
const SHA2 = '2222222222222222222222222222222222222222';
const SHA3 = '3333333333333333333333333333333333333333';

describe('needsHumanKey & extractNeedsHumanCheckName', () => {
  it('extracts stable thread, comment, review, discussion, and check-attempt keys', () => {
    expect(
      needsHumanKey(
        'PRRT_kwDOPB-92c7CqOVI: reviewer asked whether to drop legacy flag',
      ),
    ).toBe('thread:PRRT_kwDOPB-92c7CqOVI');
    expect(
      needsHumanKey(
        'Waiting on owner decision for thread PRRT_kwDOPB-92c7CqOVI',
      ),
    ).toBe('thread:PRRT_kwDOPB-92c7CqOVI');

    expect(needsHumanKey('PRRC_101: confirm API shape')).toBe(
      'comment:PRRC_101',
    );
    expect(needsHumanKey('IC_9: design question')).toBe('comment:IC_9');
    expect(needsHumanKey('PRR_55: approve exception')).toBe('review:PRR_55');
    expect(
      needsHumanKey('https://github.com/o/r/pull/1#discussion_r987654: decide'),
    ).toBe('discussion:987654');

    // Distinct check attempts stay distinct while SHAs normalize out.
    expect(needsHumanKey(`e2e@${SHA1}@#100000: timed out`)).toBe(
      'check-attempt:e2e@#100000',
    );
    expect(needsHumanKey(`e2e@${SHA1}@#100001: timed out again`)).toBe(
      'check-attempt:e2e@#100001',
    );
    expect(
      needsHumanKey(
        `Unit Tests (Linux, shard 1/2)@${SHA1}@#42: failed after 3 pushes`,
      ),
    ).toBe('check-attempt:unit tests (linux, shard 1/2)@#42');

    // Prose before the key must not swallow the prefix into the check name.
    expect(needsHumanKey(`Re-run requested: build@${SHA1}@2 still red`)).toBe(
      needsHumanKey(`build@${SHA2}@2: job failed`),
    );
    expect(
      extractNeedsHumanCheckName(`Re-run requested: build@${SHA1}@2 still red`),
    ).toBe('build');
  });

  it('normalizes volatile 40-hex SHAs and whitespace in fallback text keys while keeping distinct items separate', () => {
    expect(needsHumanKey(`Build failed on ${SHA1}   twice`)).toBe(
      needsHumanKey(`build failed on ${SHA2} twice`),
    );
    expect(needsHumanKey('item 0')).not.toBe(needsHumanKey('item 1'));
  });

  it('extracts check names with parentheses/slashes and known-check prefixes', () => {
    expect(
      extractNeedsHumanCheckName(
        `Unit Tests (Linux, shard 1/2)@${SHA1}@#42: failed`,
      ),
    ).toBe('unit tests (linux, shard 1/2)');
    const known = new Set(['lint & static', 'test', 'lint: eslint', 'build']);
    expect(
      extractNeedsHumanCheckName('Lint & Static: runner image issue', known),
    ).toBe('lint & static');
    expect(
      extractNeedsHumanCheckName(`lint: eslint@${SHA1}@1 failed`, known),
    ).toBe('lint: eslint');
    expect(
      extractNeedsHumanCheckName(
        `Re-run requested: lint: eslint@${SHA1}@1`,
        known,
      ),
    ).toBe('lint: eslint');
    expect(
      extractNeedsHumanCheckName('lint: eslint: runner image issue', known),
    ).toBe('lint: eslint');
    // Word-boundary guard: `mybuild` must not match known check `build`.
    expect(extractNeedsHumanCheckName(`mybuild@${SHA1}@1 failed`, known)).toBe(
      'mybuild',
    );
    expect(
      extractNeedsHumanCheckName('Waiting on `Test` after re-run', known),
    ).toBe('test');
    expect(extractNeedsHumanCheckName('Decision: keep flag', known)).toBeNull();
  });
});

describe('mergeNeedsHuman & deduplicateNeedsHuman', () => {
  it('collapses 6 consecutive rounds of the same PRRT_ thread across different SHAs into 1 updated row', () => {
    let items: NeedsHumanItem[] = [];
    for (let round = 1; round <= 6; round += 1) {
      const sha = String(round).repeat(40);
      const at = `2026-12-15T0${round}:00:00Z`;
      const merged = mergeNeedsHuman(
        items,
        [`PRRT_kwDOPB-92c7CqOVI: still awaiting owner call (round ${round})`],
        sha,
        at,
      );
      items = merged.items;
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual({
        sha,
        at,
        text: `PRRT_kwDOPB-92c7CqOVI: still awaiting owner call (round ${round})`,
      });
      expect(merged.added).toBe(round === 1 ? 1 : 0);
      expect(merged.updated).toBe(round === 1 ? 0 : 1);
    }
  });

  it('self-heals pre-existing legacy duplicates and preserves exact (sha, text) no-ops', () => {
    const legacyBloated: NeedsHumanItem[] = [
      { sha: SHA1, at: '2026-12-15T01:00:00Z', text: 'PRRT_abc: v1' },
      { sha: SHA2, at: '2026-12-15T02:00:00Z', text: 'PRRT_abc: v2' },
      { sha: SHA3, at: '2026-12-15T03:00:00Z', text: 'PRRT_abc: v3' },
    ];
    expect(deduplicateNeedsHuman(legacyBloated)).toEqual([
      { sha: SHA3, at: '2026-12-15T03:00:00Z', text: 'PRRT_abc: v3' },
    ]);

    const first = mergeNeedsHuman(
      [],
      ['PRRC_101: keep API?'],
      SHA1,
      '2026-12-15T01:00:00Z',
    );
    const repeat = mergeNeedsHuman(
      first.items,
      ['PRRC_101: keep API?'],
      SHA1,
      '2026-12-15T09:00:00Z',
    );
    expect(repeat.changed).toBe(false);
    expect(repeat.added).toBe(0);
    expect(repeat.updated).toBe(0);
    // Exact (sha, text) repeat must not bump `at`.
    expect(repeat.items).toEqual(first.items);
  });
});

describe('pruneNeedsHuman & pruneNeedsHumanIfChanged', () => {
  function basePr(
    overrides: Partial<PrLikeForNeedsHuman> = {},
  ): PrLikeForNeedsHuman {
    return {
      headRefOid: SHA2,
      mergeable: 'MERGEABLE',
      commits: {
        nodes: [
          {
            commit: {
              oid: SHA2,
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: [],
                },
              },
              status: null,
            },
          },
        ],
      },
      reviewThreads: { nodes: [] },
      ...overrides,
    };
  }

  it('prunes resolved review threads (PRRT_, PRRC_, discussion_r) while keeping unresolved threads across pushes', () => {
    const pr = basePr({
      reviewThreads: {
        nodes: [
          {
            id: 'PRRT_resolved',
            isResolved: true,
            comments: { nodes: [{ id: 'PRRC_resolved', databaseId: 501 }] },
          },
          {
            id: 'PRRT_open',
            isResolved: false,
            comments: { nodes: [{ id: 'PRRC_open', databaseId: 502 }] },
          },
          {
            id: 'PRRT_just_resolved',
            isResolved: false,
            comments: { nodes: [{ id: 'PRRC_just', databaseId: 503 }] },
          },
        ],
      },
    });
    const ctx = buildNeedsHumanPruneContext(
      pr,
      { lastKnownHeadSha: SHA2, pushedShas: [SHA2] },
      ['PRRT_just_resolved'],
    );
    const items: NeedsHumanItem[] = [
      { sha: SHA1, at: 't1', text: 'PRRT_resolved: done' },
      { sha: SHA1, at: 't2', text: 'PRRC_resolved: done' },
      { sha: SHA1, at: 't3', text: 'See #discussion_r501: done' },
      { sha: SHA1, at: 't4', text: 'PRRT_just_resolved: resolved by reply' },
      { sha: SHA1, at: 't5', text: 'PRRT_open: still waiting' },
      { sha: SHA1, at: 't6', text: 'PRRC_open: still waiting' },
    ];
    expect(pruneNeedsHuman(items, ctx).map((i) => i.text)).toEqual([
      'PRRT_open: still waiting',
      'PRRC_open: still waiting',
    ]);

    // Same-head resolution (no push advanced headSha): resolved thread must still prune.
    const sameHeadCtx = buildNeedsHumanPruneContext(pr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [],
    });
    const sameHeadItems: NeedsHumanItem[] = [
      { sha: SHA2, at: 't1', text: 'PRRT_resolved: resolved on same head' },
      { sha: SHA2, at: 't2', text: 'PRRT_open: remains open on same head' },
    ];
    expect(
      pruneNeedsHuman(sameHeadItems, sameHeadCtx).map((i) => i.text),
    ).toEqual(['PRRT_open: remains open on same head']);
  });

  it('prunes check items when the latest non-skipped attempt is green, and keeps failing or skipped-only checks', () => {
    const pr = basePr({
      commits: {
        nodes: [
          {
            commit: {
              oid: SHA2,
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    // Older failed attempt superseded by newer SUCCESS attempt.
                    {
                      __typename: 'CheckRun',
                      name: 'Unit Tests (Linux, shard 1/2)',
                      status: 'COMPLETED',
                      conclusion: 'FAILURE',
                      databaseId: 100,
                    },
                    {
                      __typename: 'CheckRun',
                      name: 'Unit Tests (Linux, shard 1/2)',
                      status: 'COMPLETED',
                      conclusion: 'SUCCESS',
                      databaseId: 200,
                    },
                    // Failed check followed only by SKIPPED must remain active!
                    {
                      __typename: 'CheckRun',
                      name: 'Lint & Static',
                      status: 'COMPLETED',
                      conclusion: 'FAILURE',
                      databaseId: 300,
                    },
                    {
                      __typename: 'CheckRun',
                      name: 'Lint & Static',
                      status: 'COMPLETED',
                      conclusion: 'SKIPPED',
                      databaseId: 301,
                    },
                  ],
                },
              },
              status: null,
            },
          },
        ],
      },
    });
    const ctx = buildNeedsHumanPruneContext(pr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [],
    });
    const items: NeedsHumanItem[] = [
      {
        sha: SHA2,
        at: 't1',
        text: `Unit Tests (Linux, shard 1/2)@${SHA2}@#100: failed`,
      },
      { sha: SHA2, at: 't2', text: 'Lint & Static: still broken' },
    ];
    expect(pruneNeedsHuman(items, ctx).map((i) => i.text)).toEqual([
      'Lint & Static: still broken',
    ]);
  });

  it('does not prune check items when checks were not fetched or are lagging/truncated', () => {
    const checkFreePr = basePr({ commits: { nodes: [] } });
    const ctx = buildNeedsHumanPruneContext(checkFreePr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [],
    });
    expect(ctx.checksLoaded).toBe(false);
    const items: NeedsHumanItem[] = [
      { sha: SHA2, at: 't1', text: `e2e@${SHA2}@#100: timed out` },
    ];
    expect(pruneNeedsHuman(items, ctx)).toEqual(items);

    // API head lags the watch's known head (even with branchHead lookup null):
    // stale head's green check must not prune a current-head needsHuman item.
    const staleHeadPr = basePr({
      headRefOid: SHA1,
      commits: {
        nodes: [
          {
            commit: {
              oid: SHA1,
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      __typename: 'CheckRun',
                      name: 'e2e',
                      status: 'COMPLETED',
                      conclusion: 'SUCCESS',
                      databaseId: 300,
                    },
                  ],
                },
              },
              status: null,
            },
          },
        ],
      },
    });
    const staleCtx = buildNeedsHumanPruneContext(staleHeadPr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [SHA2],
    });
    expect(staleCtx.checksLoaded).toBe(false);
    expect(pruneNeedsHuman(items, staleCtx)).toEqual(items);

    // Lagging PR also preserves conflict and check items.
    const laggingResult = pruneNeedsHumanIfChanged(
      {
        ...basePr({ headRefOid: SHA1, mergeable: 'MERGEABLE' }),
        state: 'OPEN',
      },
      {
        lastKnownHeadSha: SHA2,
        pushedShas: [SHA2],
        needsHuman: [
          { sha: SHA2, at: 't1', text: 'conflict: resolve merge with main' },
        ],
      },
      SHA2,
    );
    expect(laggingResult).toBeNull();
  });

  it('prunes resolved merge conflicts and items superseded by a newer pushed fix head', () => {
    const ctx = buildNeedsHumanPruneContext(
      basePr({ mergeable: 'MERGEABLE' }),
      {
        lastKnownHeadSha: SHA2,
        pushedShas: [SHA2],
      },
    );
    const items: NeedsHumanItem[] = [
      { sha: SHA2, at: 't1', text: 'conflict: resolve the merge with main' },
      { sha: SHA1, at: 't2', text: 'IC_9: old head blocker now addressed' },
      { sha: SHA2, at: 't3', text: 'IC_10: current head blocker stays' },
    ];
    expect(pruneNeedsHuman(items, ctx).map((i) => i.text)).toEqual([
      'IC_10: current head blocker stays',
    ]);
  });

  it('keeps a PRRT_ item whose thread is absent because reviewThreads page 1 is truncated', () => {
    const truncatedPr = basePr({
      reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] },
    });
    const ctx = buildNeedsHumanPruneContext(truncatedPr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [SHA2],
    });
    expect(ctx.threadsLoaded).toBe(false);
    const items: NeedsHumanItem[] = [
      { sha: SHA1, at: 't1', text: 'PRRT_offpage: still awaiting owner call' },
    ];
    expect(pruneNeedsHuman(items, ctx)).toEqual(items);
  });

  it('prunes completed-but-neutral checks (CANCELLED/ACTION_REQUIRED/STALE) on a superseded head', () => {
    for (const conclusion of ['CANCELLED', 'ACTION_REQUIRED', 'STALE']) {
      const pr = basePr({
        commits: {
          nodes: [
            {
              commit: {
                oid: SHA2,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'build',
                        status: 'COMPLETED',
                        conclusion,
                        databaseId: 500,
                      },
                    ],
                  },
                },
                status: null,
              },
            },
          ],
        },
      });
      const ctx = buildNeedsHumanPruneContext(pr, {
        lastKnownHeadSha: SHA2,
        pushedShas: [SHA2],
      });
      const items: NeedsHumanItem[] = [
        { sha: SHA1, at: 't1', text: `build@${SHA1}@#123: failed` },
      ];
      expect(pruneNeedsHuman(items, ctx)).toEqual([]);
    }

    // On the current head a neutral completed check is neither green nor
    // active, so it is not pruned until superseded; a green one prunes now.
    const sameHeadNeutral = buildNeedsHumanPruneContext(
      basePr({
        commits: {
          nodes: [
            {
              commit: {
                oid: SHA2,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'build',
                        status: 'COMPLETED',
                        conclusion: 'CANCELLED',
                        databaseId: 501,
                      },
                    ],
                  },
                },
                status: null,
              },
            },
          ],
        },
      }),
      { lastKnownHeadSha: SHA2, pushedShas: [] },
    );
    const sameHeadItem: NeedsHumanItem[] = [
      { sha: SHA2, at: 't1', text: `build@${SHA2}@#123: failed` },
    ];
    expect(pruneNeedsHuman(sameHeadItem, sameHeadNeutral)).toEqual(
      sameHeadItem,
    );
    const sameHeadGreen = buildNeedsHumanPruneContext(
      basePr({
        commits: {
          nodes: [
            {
              commit: {
                oid: SHA2,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'build',
                        status: 'COMPLETED',
                        conclusion: 'SUCCESS',
                        databaseId: 502,
                      },
                    ],
                  },
                },
                status: null,
              },
            },
          ],
        },
      }),
      { lastKnownHeadSha: SHA2, pushedShas: [] },
    );
    expect(pruneNeedsHuman(sameHeadItem, sameHeadGreen)).toEqual([]);
  });

  it('keeps check-linked items at reply time when checks were not fetched', () => {
    const pr = basePr({ commits: { nodes: [] } });
    const ctx = buildNeedsHumanPruneContext(pr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [SHA2],
    });
    expect(ctx.checksLoaded).toBe(false);
    const items: NeedsHumanItem[] = [
      { sha: SHA1, at: 't1', text: `e2e@${SHA1}@#100: flaky, needs a human` },
      { sha: SHA1, at: 't2', text: 'IC_9: unlinked old head item' },
    ];
    expect(pruneNeedsHuman(items, ctx).map((i) => i.text)).toEqual([
      `e2e@${SHA1}@#100: flaky, needs a human`,
    ]);
  });

  it('matches hyphenated merge-conflict phrases when PR is mergeable', () => {
    const ctx = buildNeedsHumanPruneContext(
      basePr({ mergeable: 'MERGEABLE' }),
      { lastKnownHeadSha: SHA2, pushedShas: [] },
    );
    const items: NeedsHumanItem[] = [
      {
        sha: SHA2,
        at: 't1',
        text: 'Merge-conflict markers left in src/a.ts',
      },
    ];
    expect(pruneNeedsHuman(items, ctx)).toEqual([]);
  });

  it('keeps a failing colon-named check escalation across pushes and prunes it once green', () => {
    const failingPr = basePr({
      commits: {
        nodes: [
          {
            commit: {
              oid: SHA2,
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      __typename: 'CheckRun',
                      name: 'lint: eslint',
                      status: 'COMPLETED',
                      conclusion: 'FAILURE',
                      databaseId: 601,
                    },
                  ],
                },
              },
              status: null,
            },
          },
        ],
      },
    });
    const failingCtx = buildNeedsHumanPruneContext(failingPr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [SHA2],
    });
    const items: NeedsHumanItem[] = [
      { sha: SHA1, at: 't1', text: `lint: eslint@${SHA1}@1 failed` },
    ];
    expect(pruneNeedsHuman(items, failingCtx)).toEqual(items);

    const passingPr = basePr({
      commits: {
        nodes: [
          {
            commit: {
              oid: SHA2,
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      __typename: 'CheckRun',
                      name: 'lint: eslint',
                      status: 'COMPLETED',
                      conclusion: 'SUCCESS',
                      databaseId: 602,
                    },
                  ],
                },
              },
              status: null,
            },
          },
        ],
      },
    });
    const passingCtx = buildNeedsHumanPruneContext(passingPr, {
      lastKnownHeadSha: SHA2,
      pushedShas: [SHA2],
    });
    expect(pruneNeedsHuman(items, passingCtx)).toEqual([]);
  });
});
