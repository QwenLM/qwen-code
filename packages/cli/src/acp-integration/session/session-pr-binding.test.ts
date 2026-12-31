/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  mockClient,
  mockConfig,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('ACP Session PR binding callback forwarding (R1-7)', () => {
  setupSessionTests();

  it('forwards action: unbind on unbind notifications and omits action on bind notifications', () => {
    const setCallback = vi.mocked(
      mockConfig.getSessionService().setSessionPrBoundCallback,
    );
    expect(setCallback).toHaveBeenCalledTimes(1);
    const registered = setCallback.mock.calls[0]?.[0];
    expect(registered).toBeTypeOf('function');

    registered!('sess-1', {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
    });
    expect(mockClient.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/pr-binding',
      {
        v: 1,
        sessionId: 'sess-1',
        pr: {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
        },
      },
    );
    const bindPayload = vi
      .mocked(mockClient.extNotification)
      .mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect('action' in bindPayload).toBe(false);

    registered!('sess-1', {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      action: 'unbind',
    });
    expect(mockClient.extNotification).toHaveBeenLastCalledWith(
      'qwen/notify/session/pr-binding',
      {
        v: 1,
        sessionId: 'sess-1',
        pr: {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
        },
        action: 'unbind',
      },
    );
  });
});
