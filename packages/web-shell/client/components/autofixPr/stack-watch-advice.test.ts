/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { deriveStackWatchAdvice } from './stack-watch-advice';

const open = {
  upstreamSessionId: 'a',
  state: 'blocked',
  reason: 'open',
} as const;
const unknown = {
  upstreamSessionId: 'a',
  state: 'unknown',
  reason: 'ambiguous-pr',
} as const;
const merged = {
  upstreamSessionId: 'a',
  state: 'satisfied',
  reason: 'merged',
} as const;
const closed = {
  upstreamSessionId: 'a',
  state: 'blocked',
  reason: 'closed',
} as const;
const mixed = {
  state: 'blocked',
  edges: [unknown, open, merged, closed],
} as const;

describe('deriveStackWatchAdvice', () => {
  it.each([
    ['none', 'none', false, 'none'],
    ['self', 'none', true, 'none'],
    ['self', 'confirmed-inherited', true, 'none'],
    ['self', 'independent', true, 'none'],
    ['self', 'unattributed', true, 'none'],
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
          dependencies: mixed,
          conflictEdge: open,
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
    ['missing edge', mixed, undefined],
    ['unknown edge', mixed, unknown],
    ['closed edge', mixed, closed],
    ['merged edge', mixed, merged],
    ['different snapshot', mixed, { ...open }],
    ['missing summary', undefined, open],
    ['unknown summary', { state: 'unknown', edges: [unknown] }, open],
    [
      'unknown summary with open edge',
      { state: 'unknown', edges: [open] },
      open,
    ],
    ['satisfied summary', { state: 'satisfied', edges: [merged] }, open],
    [
      'satisfied summary with open edge',
      { state: 'satisfied', edges: [open] },
      open,
    ],
  ] as const)('does not defer: %s', (_, dependencies, conflictEdge) => {
    expect(
      deriveStackWatchAdvice({
        dependencies,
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
