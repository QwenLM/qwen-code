/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  detectPrTransitions,
  observeWorkspacePrBindings,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import { readPrWatchState, type PrWatchIdentity } from './pr-watch-store.js';

const IDENTITY: PrWatchIdentity = {
  host: 'github.com',
  repo: 'QwenLM/qwen-code',
  number: 19877,
};
const T0 = '2026-12-11T02:00:00.000Z';
const T1 = '2026-12-11T02:05:00.000Z';
const T2 = '2026-12-11T02:10:00.000Z';

function baseObservation(
  overrides: Partial<PrWatchObservation> = {},
): PrWatchObservation {
  return {
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    reviewDecision: 'approved',
    latestComment: null,
    unresolvedReviewThreads: 0,
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe('pr-watch-observation approvedBy persistence', () => {
  it('sanitizes, deduplicates, caps approvedBy at 5, and sets approvedByTotal only when distinct approvers exceed 5', () => {
    const deduped = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        approvedBy: ['yiliang114', 'YILIANG114', '  ', 'qwen\u202e-bot\n'],
      }),
      T0,
      new Set(),
    );
    expect(deduped.state.approvedBy).toEqual(['yiliang114', 'qwen-bot']);
    expect(deduped.state.approvedByTotal).toBeUndefined();

    const overflow = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        approvedBy: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'],
      }),
      T0,
      new Set(),
    );
    expect(overflow.state.approvedBy).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
    expect(overflow.state.approvedByTotal).toBe(7);
  });

  it('preserves previous approvedBy when unobserved and clears it when an observation reports []', () => {
    const first = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        approvedBy: ['yiliang114', 'u2', 'u3', 'u4', 'u5', 'u6'],
      }),
      T0,
      new Set(),
    );
    expect(first.state.approvedBy).toEqual([
      'yiliang114',
      'u2',
      'u3',
      'u4',
      'u5',
    ]);
    expect(first.state.approvedByTotal).toBe(6);

    const preserved = detectPrTransitions(
      IDENTITY,
      first.state,
      baseObservation({
        latestComment: undefined,
        unresolvedReviewThreads: undefined,
        approvedBy: undefined,
      }),
      T1,
      new Set(),
    );
    expect(preserved.state.approvedBy).toEqual(first.state.approvedBy);
    expect(preserved.state.approvedByTotal).toBe(6);

    const cleared = detectPrTransitions(
      IDENTITY,
      preserved.state,
      baseObservation({
        reviewDecision: 'review_required',
        approvedBy: [],
      }),
      T2,
      new Set(),
    );
    // `[]` is the persisted "nobody approved": a projection must be able to
    // tell it from "never learned", which keeps an older snapshot's approvers.
    expect(cleared.state.approvedBy).toEqual([]);
    expect(cleared.state.approvedByTotal).toBeUndefined();

    // A later unobserved read carries the known-empty list instead of
    // dropping back to "never learned".
    const carriedEmpty = detectPrTransitions(
      IDENTITY,
      cleared.state,
      baseObservation({
        latestComment: undefined,
        unresolvedReviewThreads: undefined,
        approvedBy: undefined,
      }),
      T2,
      new Set(),
    );
    expect(carriedEmpty.state.approvedBy).toEqual([]);
    expect(carriedEmpty.state.approvedByTotal).toBeUndefined();
  });

  it('forwards approvedBy from viewCommentActivity into persisted watch state', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-approvers-'),
    );
    tempDirs.push(watchDir);

    const result = await observeWorkspacePrBindings(
      [
        {
          sessionId: 'session-1',
          workspaceCwd: watchDir,
          prs: [
            {
              number: 19877,
              url: 'https://github.com/QwenLM/qwen-code/pull/19877',
              state: 'open',
            },
          ],
        },
      ],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        eventsForHost: () => new Set(),
        viewPullRequest: async () => ({
          kind: 'ok',
          view: {
            url: 'https://github.com/QwenLM/qwen-code/pull/19877',
            title: 'Test PR',
            state: 'open',
            headSha: 'a'.repeat(40),
            checks: 'passing',
            reviewDecision: 'approved',
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => ({
          kind: 'ok',
          unresolvedReviewThreads: 0,
          approvedBy: ['yiliang114', 'qwen-code-review-bot'],
        }),
        now: () => Date.parse(T0),
      },
    );

    expect(result.observed).toBe(1);
    const stored = await readPrWatchState(watchDir, IDENTITY);
    expect(stored.kind).toBe('state');
    if (stored.kind !== 'state') throw new Error('expected watch state');
    expect(stored.state.approvedBy).toEqual([
      'yiliang114',
      'qwen-code-review-bot',
    ]);
  });
});
