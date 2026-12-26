/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  markRequestDispatched,
  observeRequestDispatch,
} from '@qwen-code/qwen-code-core/core/loggingContentGenerator/request-dispatch.js';
import { observeFirstLlmRequestDispatch } from './llm-dispatch-notifier.js';

describe('observeFirstLlmRequestDispatch', () => {
  it('emits one notification on the first chained request dispatch and ignores repeats', async () => {
    const extNotification = vi.fn(async () => {});
    const innerCalls: number[] = [];

    const result = await observeFirstLlmRequestDispatch(
      { extNotification },
      'sess-1',
      'bp-1',
      async () => {
        await observeRequestDispatch(
          () => innerCalls.push(1),
          async () => {
            markRequestDispatched();
            markRequestDispatched();
          },
        );
        return 'ok';
      },
    );

    expect(result).toBe('ok');
    expect(innerCalls).toEqual([1, 1]);
    expect(extNotification).toHaveBeenCalledTimes(1);
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.llmRequestDispatched,
      expect.objectContaining({
        sessionId: 'sess-1',
        promptId: 'bp-1',
        dispatchedAtMs: expect.any(Number),
      }),
    );
  });

  it('skips notifications when promptId is absent and swallows notification failures', async () => {
    const throwingClient = {
      extNotification: vi.fn(() => Promise.reject(new Error('ipc closed'))),
    };

    await observeFirstLlmRequestDispatch(
      throwingClient,
      'sess-1',
      undefined,
      async () => {
        markRequestDispatched();
      },
    );
    expect(throwingClient.extNotification).not.toHaveBeenCalled();

    const syncThrow = {
      extNotification: vi.fn(() => {
        throw new Error('sync boom');
      }),
    };
    await expect(
      observeFirstLlmRequestDispatch(syncThrow, 'sess-1', 'bp-2', async () => {
        markRequestDispatched();
        return 'survived';
      }),
    ).resolves.toBe('survived');
    expect(syncThrow.extNotification).toHaveBeenCalledTimes(1);
  });
});
