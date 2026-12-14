/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createSubSessionLauncher } from './create-sub-session.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

describe('first-turn sub-session task status', () => {
  it.each([
    {
      stopReason: 'max_tokens',
      outputTruncated: true as const,
      status: 'completed',
    },
    { stopReason: 'max_tokens', outputTruncated: undefined, status: 'failed' },
    {
      stopReason: 'cancelled',
      outputTruncated: undefined,
      status: 'cancelled',
    },
  ])(
    'records $stopReason with truncation $outputTruncated as $status',
    async ({ stopReason, outputTruncated, status }) => {
      const fake = makeFakeBridge({
        events: (promptId) => [
          chunk('Partial answer'),
          turnComplete(promptId, stopReason, outputTruncated),
        ],
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: '/tmp/ws',
      });

      try {
        const result = await launcher.launch({
          prompt: 'research it',
          completion: 'first-turn',
          callerSessionId: 'parent-1',
        });
        expect(result).toMatchObject({ result: 'Partial answer', stopReason });
        await vi.waitFor(() =>
          expect(launcher.listOutgoing('parent-1')).toEqual([
            expect.objectContaining({ sessionId: result.sessionId, status }),
          ]),
        );
      } finally {
        launcher.stop();
      }
    },
  );
});
