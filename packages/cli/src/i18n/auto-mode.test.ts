/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { getCurrentLanguage, setLanguageAsync } from './index.js';
import { localizeAutoModeMessage } from './auto-mode.js';

it('localizes AUTO guidance without losing diagnostics from older peers', async () => {
  const previous = getCurrentLanguage();
  try {
    await setLanguageAsync('zh');
    expect(
      localizeAutoModeMessage({
        reason: 'classifier_unavailable',
        message:
          "Auto Mode couldn't classify this action (timeout). Review it manually.",
        detail: 'timeout',
        inPlan: true,
      }),
    ).toBe('自动模式无法判断此操作是否安全 (timeout)。请手动审核。');
    const message =
      'Auto mode reached its session denial limit (timeout). Review it manually.';
    expect(
      localizeAutoModeMessage({
        reason: 'total_denial',
        message,
        detail: 'timeout',
      }),
    ).toBe('自动模式在本次会话中的拒绝次数已达上限 (timeout)。请手动审核。');
    expect(localizeAutoModeMessage({ reason: 'total_denial', message })).toBe(
      message,
    );
  } finally {
    await setLanguageAsync(previous);
  }
});
