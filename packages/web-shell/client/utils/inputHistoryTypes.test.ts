/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expectTypeOf, it } from 'vitest';
import type {
  InputHistoryItem as CoreInputHistoryItem,
  InputHistoryMatchSection as CoreInputHistoryMatchSection,
  RankedInputHistoryMatch as CoreRankedInputHistoryMatch,
  RankInputHistoryOptions as CoreRankInputHistoryOptions,
} from '@qwen-code/qwen-code-core/utils/input-history.js';
import type {
  InputHistoryItem,
  InputHistoryMatchSection,
  RankedInputHistoryMatch,
  RankInputHistoryOptions,
} from './inputHistoryTypes';

describe('inputHistoryTypes', () => {
  it('stays structurally identical to @qwen-code/qwen-code-core input-history types', () => {
    expectTypeOf<InputHistoryItem>().toEqualTypeOf<CoreInputHistoryItem>();
    expectTypeOf<InputHistoryMatchSection>().toEqualTypeOf<CoreInputHistoryMatchSection>();
    expectTypeOf<RankedInputHistoryMatch>().toEqualTypeOf<CoreRankedInputHistoryMatch>();
    expectTypeOf<RankInputHistoryOptions>().toEqualTypeOf<CoreRankInputHistoryOptions>();
  });
});
