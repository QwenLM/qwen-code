/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { deriveStackWatchAdvice } from './stack-watch-advice';

describe('deriveStackWatchAdvice', () => {
  it.each([
    ['self', 'confirmed-inherited', true, 'none'],
    ['upstream', 'confirmed-inherited', true, 'wait-for-root'],
    ['upstream', 'independent', true, 'inspect'],
    ['upstream', 'unattributed', true, 'inspect'],
    ['upstream', 'none', true, 'none'],
    ['none', 'confirmed-inherited', false, 'inspect'],
    ['none', 'unattributed', false, 'inspect'],
    ['none', 'none', false, 'none'],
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
});
