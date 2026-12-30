/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { shouldShowAutoApprovalNotice } from './auto-approval-notice';

describe('shouldShowAutoApprovalNotice', () => {
  it.each([
    ['default', 'auto', false, true],
    ['auto-edit', 'auto', false, true],
    [undefined, 'auto', false, true],
    ['auto', 'auto', false, false],
    ['default', 'auto', true, false],
    ['default', 'yolo', false, false],
  ])(
    'returns %s for %s -> %s with plan=%s',
    (previousMode, nextMode, planMode, expected) => {
      expect(
        shouldShowAutoApprovalNotice(previousMode, nextMode, planMode),
      ).toBe(expected);
    },
  );
});
