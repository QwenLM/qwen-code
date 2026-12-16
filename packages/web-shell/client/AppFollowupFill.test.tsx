// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { flush, mockFollowup, renderApp, testState } from './test/app-fixture';

describe('App follow-up fill', () => {
  it('fills an empty composer and clears the list without sending', async () => {
    mockFollowup.followupSuggestions = ['Compare costs'];
    testState.prompt = '';
    const { container } = renderApp();
    await flush();
    const fill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-fill]',
    );
    expect(fill).not.toBeNull();
    await act(async () => {
      fill!.click();
      await flush();
    });
    expect(testState.prompt).toBe('Compare costs');
    expect(mockFollowup.clear).toHaveBeenCalled();
  });
});
