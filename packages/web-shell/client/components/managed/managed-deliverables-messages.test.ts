/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import {
  MANAGED_DELIVERABLES_MESSAGES_EN,
  MANAGED_DELIVERABLES_MESSAGES_JA,
  MANAGED_DELIVERABLES_MESSAGES_ZH,
} from './managed-deliverables-messages';
import * as transcriptStub from './managed-deliverables-messages.transcript-stub';

describe('managed deliverables messages', () => {
  it('reach the app through the main dictionary, in both eager languages', () => {
    expect(getTranslator('en')('managed.deliverables.turnHistory')).toBe(
      'Turn History',
    );
    expect(getTranslator('zh-CN')('managed.deliverables.turnHistory')).toBe(
      '轮次历史',
    );
    expect(
      getTranslator('en')('managed.deliverables.groupDeliverables', {
        count: 2,
      }),
    ).toBe('Deliverables (2)');
    expect(
      getTranslator('zh-CN')('managed.deliverables.groupDeliverables', {
        count: 2,
      }),
    ).toBe('交付产物 (2)');
  });

  it('hold only deliverable keys, translated one for one', () => {
    const en = Object.keys(MANAGED_DELIVERABLES_MESSAGES_EN);
    expect(en.length).toBeGreaterThan(0);
    expect(en.every((key) => key.startsWith('managed.deliverables.'))).toBe(
      true,
    );
    expect(Object.keys(MANAGED_DELIVERABLES_MESSAGES_ZH).sort()).toEqual(
      [...en].sort(),
    );
    expect(Object.keys(MANAGED_DELIVERABLES_MESSAGES_JA).sort()).toEqual(
      [...en].sort(),
    );
  });

  it('are replaced by a stub of the same shape in the transcript build', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual([
      'MANAGED_DELIVERABLES_MESSAGES_EN',
      'MANAGED_DELIVERABLES_MESSAGES_JA',
      'MANAGED_DELIVERABLES_MESSAGES_ZH',
    ]);
    expect(transcriptStub.MANAGED_DELIVERABLES_MESSAGES_EN).toEqual({});
    expect(transcriptStub.MANAGED_DELIVERABLES_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.MANAGED_DELIVERABLES_MESSAGES_JA).toEqual({});
  });
});
