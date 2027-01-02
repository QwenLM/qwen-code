/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../i18n';
import {
  dispatchAutoApprovalNotice,
  shouldShowAutoApprovalNotice,
} from './auto-approval-notice';

it.each(WEB_SHELL_LANGUAGES)(
  'does not recommend cycling modes or a fixed exit command in the Auto notice in %s',
  (language) => {
    const notice = getTranslator(language)('mode.auto.notice');
    expect(notice).toContain('Auto');
    if (language !== 'en') {
      expect(notice).not.toBe(getTranslator('en')('mode.auto.notice'));
    }
    expect(notice).not.toMatch(/Shift\+Tab|\/approval-mode/i);
  },
);

describe('dispatchAutoApprovalNotice', () => {
  it('dispatches a notice that does not clear the active response', () => {
    const dispatch = vi.fn();
    dispatchAutoApprovalNotice(dispatch, 'Auto mode enabled.');
    const [actions] = dispatch.mock.calls[0];
    expect(actions).toEqual([
      expect.objectContaining({
        type: 'status',
        text: 'Auto mode enabled.',
        clearActiveText: false,
      }),
    ]);
    expect(actions[0].promptId).toMatch(/^local-command:/);
  });
});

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
