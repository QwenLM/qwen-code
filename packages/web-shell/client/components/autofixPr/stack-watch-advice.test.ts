/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { deriveStackWatchAdvice } from './stack-watch-advice';

describe('deriveStackWatchAdvice', () => {
  it.each([
    ['none', 'none', false, 'none'],
    ['self', 'confirmed-inherited', true, 'none'],
    ['upstream', 'confirmed-inherited', true, 'wait-for-root'],
    ['upstream', 'independent', true, 'inspect'],
    ['upstream', 'unattributed', true, 'inspect'],
    ['upstream', 'none', true, 'none'],
    ['none', 'confirmed-inherited', false, 'inspect'],
    ['none', 'unattributed', false, 'inspect'],
  ] as const)(
    'root conflict: %s, member: %s',
    (
      confirmedRootConflict,
      memberConflict,
      checkRootFirst,
      memberConflictAdvice,
    ) => {
      for (const upstreamUpdated of [false, true]) {
        const facts = Object.freeze({
          conflictEdge: { state: 'blocked', reason: 'open' } as const,
          confirmedRootConflict,
          memberConflict,
          upstreamUpdated,
        });
        expect(deriveStackWatchAdvice(facts)).toStrictEqual({
          checkRootFirst,
          memberConflictAdvice,
          recheckInOriginalSession: upstreamUpdated,
        });
      }
    },
  );

  it.each([
    undefined,
    { state: 'unknown', reason: 'ambiguous-pr' },
    { state: 'blocked', reason: 'closed' },
    { state: 'satisfied', reason: 'merged' },
  ] as const)('does not defer on an ineligible edge: %j', (conflictEdge) => {
    expect(
      deriveStackWatchAdvice({
        conflictEdge,
        confirmedRootConflict: 'upstream',
        memberConflict: 'confirmed-inherited',
        upstreamUpdated: true,
      }),
    ).toStrictEqual({
      checkRootFirst: true,
      memberConflictAdvice: 'inspect',
      recheckInOriginalSession: true,
    });
  });
});
