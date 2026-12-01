/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncResource } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import {
  PROMPT_HOOK_ID,
  recordToolApiTiming,
  runWithToolApiTiming,
  type ToolTimeRange,
} from './tool-duration.js';

describe('tool API timing', () => {
  const owner = { prompt_id: 'turn', call_id: 'tool-call' };

  it.each(['fulfillment', 'rejection'] as const)(
    'stops recording from detached work after %s',
    async (outcome) => {
      const sessionId = 'session';
      const finishedRanges: ToolTimeRange[] = [];
      const activeRanges: ToolTimeRange[] = [];
      const failure = new Error('tool failed');
      const record = () =>
        recordToolApiTiming(sessionId, {
          prompt_id: PROMPT_HOOK_ID,
          duration_ms: 5,
        });
      let recordFromFinishedScope: (() => void) | undefined;

      const run = runWithToolApiTiming(
        sessionId,
        finishedRanges,
        owner,
        async () => {
          record();
          recordFromFinishedScope = AsyncResource.bind(record);
          if (outcome === 'rejection') throw failure;
          return 'done';
        },
      );
      if (outcome === 'rejection') await expect(run).rejects.toBe(failure);
      else await expect(run).resolves.toBe('done');

      await runWithToolApiTiming(sessionId, activeRanges, owner, async () => {
        expect(recordFromFinishedScope).toBeDefined();
        recordFromFinishedScope?.();
        record();
      });

      expect(finishedRanges).toHaveLength(1);
      expect(activeRanges).toHaveLength(1);
    },
  );
});
