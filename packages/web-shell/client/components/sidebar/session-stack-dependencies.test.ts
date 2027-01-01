/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { evaluateStackDependencies } from './session-stack-dependencies';

function pr(number: number, state?: DaemonSessionPrInfo['state']) {
  return {
    number,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state,
  };
}

const landed = { upstreamSessionId: 'a', candidates: [pr(1, 'merged')] };
const missing = { upstreamSessionId: 'b', candidates: [] };

describe('evaluateStackDependencies', () => {
  it('does not claim success without any edges', () => {
    expect(evaluateStackDependencies([])).toBeUndefined();
  });

  it('requires both parents to have landed, without base or mergeability data', () => {
    const second = { upstreamSessionId: 'b', candidates: [pr(2, 'merged')] };
    expect(evaluateStackDependencies([second, landed])).toEqual({
      state: 'satisfied',
      edges: [
        { ...second, state: 'satisfied', reason: 'merged' },
        { ...landed, state: 'satisfied', reason: 'merged' },
      ],
    });
  });

  it.each(['open', 'closed'] as const)('blocks on a second %s PR', (state) => {
    const other = { upstreamSessionId: 'b', candidates: [pr(2, state)] };
    expect(evaluateStackDependencies([landed, other])).toMatchObject({
      state: 'blocked',
      edges: [{ state: 'satisfied' }, { state: 'blocked', reason: state }],
    });
  });

  it.each([
    { candidates: [], reason: 'missing-pr' },
    { candidates: [pr(2)], reason: 'missing-state' },
    { candidates: [pr(2, 'merged'), pr(3, 'open')], reason: 'ambiguous-pr' },
    { candidates: [pr(2, 'merged'), pr(3, 'merged')], reason: 'ambiguous-pr' },
  ])(
    'preserves an unresolved second edge: $reason',
    ({ candidates, reason }) => {
      const other = { upstreamSessionId: 'b', candidates };
      expect(evaluateStackDependencies([landed, other])).toMatchObject({
        state: 'unknown',
        edges: [{ state: 'satisfied' }, { ...other, state: 'unknown', reason }],
      });
    },
  );

  it.each(['review', 'verify'] as const)(
    'ignores a %s role without source before counting delivery candidates',
    (role) => {
      const ignored = { ...pr(2, 'merged'), role };
      const other = { ...missing, candidates: [ignored] };
      expect(evaluateStackDependencies([landed, other])).toMatchObject({
        state: 'unknown',
        edges: [
          { state: 'satisfied' },
          { state: 'unknown', reason: 'missing-pr' },
        ],
      });
      const mixed = { ...missing, candidates: [ignored, pr(3, 'open')] };
      expect(evaluateStackDependencies([mixed])).toMatchObject({
        state: 'blocked',
        edges: [{ state: 'blocked', reason: 'open' }],
      });
    },
  );

  it('keeps separate edges for the same session and ignores reviews', () => {
    const review = { ...pr(3, 'merged'), source: 'review' as const };
    const blocked = {
      upstreamSessionId: 'a',
      candidates: [review, pr(2, 'open')],
    };
    const unknown = { ...missing, candidates: [review] };
    expect(evaluateStackDependencies([blocked, unknown, landed])).toMatchObject(
      {
        state: 'blocked',
        edges: [
          { state: 'blocked', reason: 'open' },
          { state: 'unknown', reason: 'missing-pr' },
          { state: 'satisfied', reason: 'merged' },
        ],
      },
    );
    expect(evaluateStackDependencies([landed, unknown, blocked])?.state).toBe(
      'blocked',
    );
  });
});
