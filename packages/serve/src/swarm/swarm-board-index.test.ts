/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  SWARM_INDEX_CITATION_ALPHA,
  SWARM_INDEX_DECAY_FACTOR,
  SwarmBoardIndex,
  tokenizeBoardText,
  type SwarmIndexedPost,
} from './swarm-board-index.js';

function makePost(
  seq: number,
  text: string,
  overrides: Partial<SwarmIndexedPost> = {},
): SwarmIndexedPost {
  return {
    seq,
    ts: 1_700_000_000_000 + seq * 1_000,
    agent: overrides.agent ?? 'worker-1',
    text,
    refs: overrides.refs ?? [],
    ...overrides,
  };
}

describe('SwarmBoardIndex', () => {
  it('enforces strict Rel > 0 gate so heavily cited irrelevant posts never rank', () => {
    const index = new SwarmBoardIndex();
    index.addPost(
      makePost(1, 'Database schema migration completed for billing'),
    );
    // Heavily cite post #1 across 8 subsequent posts.
    for (let seq = 2; seq <= 9; seq += 1) {
      index.addPost(
        makePost(seq, `Follow-up note acknowledging billing schema #1`, {
          refs: [1],
        }),
      );
    }

    expect(index.getCitationWeight(1)).toBeGreaterThan(0.8);
    expect(index.search('websocket heartbeat reconnect')).toEqual([]);
    // Searching for "worker" must not falsely match posts solely via agent name.
    expect(index.search('worker')).toEqual([]);
  });

  it('matches single-document corpus with positive BM25 IDF', () => {
    const index = new SwarmBoardIndex();
    index.addPost(makePost(1, 'Auth token refresh failed with 401'));

    const results = index.search('refresh token');
    expect(results).toHaveLength(1);
    expect(results[0]!.post.seq).toBe(1);
    expect(results[0]!.bm25).toBeGreaterThan(0);
    expect(results[0]!.score).toBeCloseTo(1.0, 6);
  });

  it('computes decaying peer-citation weights accurately and ignores invalid/duplicate refs', () => {
    const index = new SwarmBoardIndex();
    index.addPost(makePost(1, 'Root cause in auth middleware'));
    expect(index.getCitationWeight(1)).toBe(0);

    // Duplicate refs in one post, self-ref, and forward ref should not inflate weight.
    index.addPost(
      makePost(2, 'Confirmed #1 #1 (ignoring #2 and #99)', {
        refs: [1, 1, 2, 99],
      }),
    );
    const wAfter1 = SWARM_INDEX_CITATION_ALPHA; // 0.3
    expect(index.getCitationWeight(1)).toBeCloseTo(wAfter1, 10);

    index.addPost(makePost(3, 'Second citation of #1', { refs: [1] }));
    const wAfter2 = wAfter1 + SWARM_INDEX_CITATION_ALPHA * (1 - wAfter1); // 0.51
    expect(index.getCitationWeight(1)).toBeCloseTo(wAfter2, 10);

    index.addPost(makePost(4, 'Unrelated note without citations'));
    expect(index.getCitationWeight(1)).toBeCloseTo(wAfter2, 10);

    // 5th post triggers global *= 0.98 decay.
    index.addPost(makePost(5, 'Fifth post triggers periodic decay'));
    const wAfterDecay5 = wAfter2 * SWARM_INDEX_DECAY_FACTOR;
    expect(index.getCitationWeight(1)).toBeCloseTo(wAfterDecay5, 10);

    // Posts 6..10 trigger a second *= 0.98 decay at post #10.
    for (let seq = 6; seq <= 10; seq += 1) {
      index.addPost(makePost(seq, `Progress update ${seq}`));
    }
    expect(index.getCitationWeight(1)).toBeCloseTo(
      wAfterDecay5 * SWARM_INDEX_DECAY_FACTOR,
      10,
    );
  });

  it('scores results with s_m + bm25 / maxBm25 so peer-cited relevant posts outrank uncited peers', () => {
    const index = new SwarmBoardIndex();
    index.addPost(makePost(1, 'Cache invalidation bug in worker pool'));
    index.addPost(makePost(2, 'Cache invalidation bug in worker pool'));
    index.addPost(makePost(3, 'Verified reproduction of #1', { refs: [1] }));

    const results = index.search('cache invalidation worker pool');
    expect(results.map((r) => r.post.seq)).toEqual([1, 2]);
    expect(results[0]!.bm25).toBeCloseTo(results[1]!.bm25, 10);
    expect(results[0]!.citationWeight).toBeCloseTo(0.3, 10);
    expect(results[1]!.citationWeight).toBe(0);
    expect(results[0]!.score).toBeCloseTo(1.3, 10);
    expect(results[1]!.score).toBeCloseTo(1.0, 10);
  });

  it('tracks referencedBy reverse links and caps to the 8 most recent citing seqs', () => {
    const index = new SwarmBoardIndex();
    index.addPost(makePost(1, 'Canonical API contract specification'));

    for (let seq = 2; seq <= 13; seq += 1) {
      index.addPost(makePost(seq, `Implemented against #1`, { refs: [1] }));
    }

    expect(index.getReferencedBy(1)).toEqual([6, 7, 8, 9, 10, 11, 12, 13]);
    const results = index.search('canonical api contract');
    expect(results).toHaveLength(1);
    expect(results[0]!.referencedBy).toEqual([6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it('filters by messageTypes and respects topK cap', () => {
    const index = new SwarmBoardIndex();
    index.addPost(makePost(1, 'Auth failure in login flow'));
    index.addPost(
      makePost(2, 'Auth failure reproduced in login flow', {
        messageType: 'fail',
        scope: 'auth',
        basis: 'vitest login.test.ts:42',
      }),
    );
    index.addPost(
      makePost(3, 'Auth flow uses cookie session tokens', {
        messageType: 'fact',
        scope: 'auth',
        basis: 'auth-middleware.ts:18',
      }),
    );
    index.addPost(
      makePost(4, 'Auth patch applied for login flow', {
        messageType: 'patch_summary',
        scope: 'auth',
      }),
    );

    const failsOnly = index.search('auth login', { messageTypes: ['fail'] });
    expect(failsOnly.map((r) => r.post.seq)).toEqual([2]);

    const evidenceOnly = index.search('auth', {
      messageTypes: ['fact', 'fail'],
    });
    expect(evidenceOnly.map((r) => r.post.seq).sort((a, b) => a - b)).toEqual([
      2, 3,
    ]);

    const top1 = index.search('auth', { topK: 1 });
    expect(top1).toHaveLength(1);
    expect(index.search('auth', { topK: 0 })).toEqual([]);
  });

  it('handles idempotent addPost, out-of-order hydration, prototype keys, and CJK tokens', () => {
    const index = SwarmBoardIndex.fromPosts([
      makePost(2, '引用 #1 处理 constructor __proto__ toString 缓存失效', {
        refs: [1],
      }),
      makePost(1, '修复 constructor __proto__ 缓存失效问题'),
    ]);

    // Re-adding existing seq is a no-op.
    index.addPost(makePost(2, 'Duplicate #2', { refs: [1] }));
    expect(index.size).toBe(2);
    expect(index.getReferencedBy(1)).toEqual([2]);
    expect(index.getCitationWeight(1)).toBeCloseTo(0.3, 10);

    const protoHits = index.search('constructor __proto__');
    expect(protoHits.map((r) => r.post.seq)).toEqual([1, 2]);

    const cjkHits = index.search('缓存失效');
    expect(cjkHits.length).toBe(2);
    expect(cjkHits[0]!.post.seq).toBe(1);
    expect(tokenizeBoardText('缓存失效')).toContain('缓存');
  });
});
