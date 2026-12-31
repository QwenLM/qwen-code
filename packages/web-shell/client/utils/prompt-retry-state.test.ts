/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  settlesCancelledPrompt,
  type CancelledPromptTakeBack,
} from './prompt-retry-state.js';

function takeBack(patch: Partial<CancelledPromptTakeBack> = {}) {
  return {
    promptId: undefined,
    clientId: 'client-1',
    ...patch,
  } as unknown as CancelledPromptTakeBack;
}

describe('settlesCancelledPrompt', () => {
  it('ignores queued prompt settlements even when the client matches', () => {
    expect(
      settlesCancelledPrompt(
        {
          promptId: 'queued-1',
          originatorClientId: 'client-1',
          queued: true,
        },
        takeBack(),
      ),
    ).toBe(false);
    expect(
      settlesCancelledPrompt(
        { promptId: 'queued-1', queued: true },
        takeBack({ promptId: 'queued-1' }),
      ),
    ).toBe(false);
  });

  it('matches the cancelled prompt by id or by client before admission', () => {
    expect(
      settlesCancelledPrompt(
        { promptId: 'active-1', originatorClientId: 'client-1' },
        takeBack(),
      ),
    ).toBe(true);
    expect(
      settlesCancelledPrompt(
        { promptId: 'active-2', originatorClientId: 'client-2' },
        takeBack(),
      ),
    ).toBe(false);
    expect(
      settlesCancelledPrompt(
        { promptId: 'active-1', originatorClientId: 'client-2' },
        takeBack({ promptId: 'active-1' }),
      ),
    ).toBe(true);
  });
});
