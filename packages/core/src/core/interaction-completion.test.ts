/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { createInteractionCompletion } from './interaction-completion.js';
import type { Turn } from './turn.js';

type Options = Parameters<typeof createInteractionCompletion>[0];

it.each([
  ['STOP', true],
  ['MAX_TOKENS', true],
  ['MAX_TOKENS', false],
] as const)(
  'captures the answer on %s with deferral enabled=%s',
  (finishReason, defer) => {
    const owner = {} as NonNullable<ReturnType<Options['getInteractionOwner']>>;
    const writeToSpan = vi.fn();
    const endInteractionSpan = vi.fn();
    const completion = createInteractionCompletion({
      promptId: 'foreground',
      hostOwnsInteraction: false,
      getInteractionOwner: () => owner,
      agentOutput: { writeToSpan },
      endInteractionSpan,
      getActiveInteractionSpan: () => owner,
      ...(defer && { deferTruncated: true }),
      clearStart: vi.fn(),
      hasStructuredOutputContract: () => false,
      hasStructuredOutputSchema: () => false,
    });

    completion.completeTurnInteraction({ finishReason } as Turn);

    expect(writeToSpan).toHaveBeenCalledExactlyOnceWith(owner);
    if (!defer || finishReason === 'STOP') {
      expect(endInteractionSpan).toHaveBeenCalledExactlyOnceWith('ok', {
        promptId: 'foreground',
      });
    } else {
      expect(endInteractionSpan).not.toHaveBeenCalled();
    }
  },
);

it.each(['structured', 'replaced', 'hosted', 'continuation'] as const)(
  'does not overwrite deferred output for a %s interaction',
  (mode) => {
    const owner = {} as NonNullable<ReturnType<Options['getInteractionOwner']>>;
    const writeToSpan = vi.fn();
    const endInteractionSpan = vi.fn();
    const completion = createInteractionCompletion({
      promptId: 'foreground',
      hostOwnsInteraction: mode === 'hosted',
      getInteractionOwner: () => owner,
      agentOutput: { writeToSpan },
      endInteractionSpan,
      getActiveInteractionSpan: () => (mode === 'replaced' ? undefined : owner),
      deferTruncated: true,
      clearStart: vi.fn(),
      hasStructuredOutputContract: () => mode === 'structured',
      hasStructuredOutputSchema: () => mode === 'structured',
    });
    completion.completeTurnInteraction(
      { finishReason: 'MAX_TOKENS' } as Turn,
      'ok',
      mode === 'continuation' ? 'continuation' : 'local',
    );
    expect(completion.isDeferred()).toBe(true);
    expect(writeToSpan).not.toHaveBeenCalled();
    expect(endInteractionSpan).not.toHaveBeenCalled();
  },
);
