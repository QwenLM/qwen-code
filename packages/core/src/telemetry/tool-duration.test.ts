/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncResource } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import {
  PROMPT_HOOK_ID,
  recordToolHookApiTiming,
  runWithToolHookApiTiming,
  type ToolTimeRange,
} from './tool-duration.js';

describe('tool hook API timing', () => {
  it.each(['fulfillment', 'rejection'] as const)(
    'stops recording from detached work after %s',
    async (outcome) => {
      const sessionId = 'session';
      const finishedRanges: ToolTimeRange[] = [];
      const activeRanges: ToolTimeRange[] = [];
      const failure = new Error('tool failed');
      const record = () =>
        recordToolHookApiTiming(sessionId, {
          prompt_id: PROMPT_HOOK_ID,
          duration_ms: 5,
        });
      let recordFromFinishedScope: (() => void) | undefined;

      const run = runWithToolHookApiTiming(
        sessionId,
        finishedRanges,
        async () => {
          record();
          recordFromFinishedScope = AsyncResource.bind(record);
          if (outcome === 'rejection') throw failure;
          return 'done';
        },
      );
      if (outcome === 'rejection') await expect(run).rejects.toBe(failure);
      else await expect(run).resolves.toBe('done');

      await runWithToolHookApiTiming(sessionId, activeRanges, async () => {
        expect(recordFromFinishedScope).toBeDefined();
        recordFromFinishedScope?.();
        record();
      });

      expect(finishedRanges).toHaveLength(1);
      expect(activeRanges).toHaveLength(1);
    },
  );
});
