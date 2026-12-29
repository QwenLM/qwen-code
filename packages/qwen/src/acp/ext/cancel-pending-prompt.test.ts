/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PROMPT_CANCEL_REASON_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { describe, expect, it, vi } from 'vitest';
import {
  handleCancelPendingPrompt,
  type ActivePromptHandle,
  type CancelPendingPromptHost,
} from './cancel-pending-prompt.js';

const ID = '11111111-1111-4111-8111-11111111111a';

describe('handleCancelPendingPrompt', () => {
  it('returns cancelled: false when no prompt is active', async () => {
    const cancel = vi.fn(async () => {});
    const host: CancelPendingPromptHost = {
      isLive: (id) => id === ID,
      getActivePrompts: () => [],
      cancel,
    };
    expect(
      await handleCancelPendingPrompt({ sessionId: ID.toUpperCase() }, host),
    ).toEqual({ cancelled: false });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('cancels active prompts, passes user cancel reason, and waits for settlement', async () => {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const markCancelled = vi.fn();
    const prompt: ActivePromptHandle = { settled, markCancelled };
    const cancel = vi.fn(async () => {});
    const host: CancelPendingPromptHost = {
      isLive: (id) => id === ID,
      getActivePrompts: () => [prompt],
      cancel,
    };

    let done = false;
    const pending = handleCancelPendingPrompt(
      { sessionId: ID, _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'user' } },
      host,
    ).then((res) => {
      done = true;
      return res;
    });

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(ID));
    expect(markCancelled).toHaveBeenCalledWith(expect.any(Number), 'user');
    expect(done).toBe(false);

    settle();
    await expect(pending).resolves.toEqual({ cancelled: true });
  });

  it.each([
    [{}],
    [{ sessionId: '' }],
    [{ sessionId: '22222222-2222-4222-8222-222222222222' }],
  ])('rejects invalid params %j', async (params) => {
    const host: CancelPendingPromptHost = {
      isLive: (id) => id === ID,
      getActivePrompts: () => [],
      cancel: vi.fn(async () => {}),
    };
    await expect(handleCancelPendingPrompt(params, host)).rejects.toMatchObject(
      { code: -32602 },
    );
  });
});
