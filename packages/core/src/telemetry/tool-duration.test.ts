/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncResource } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import {
  FinalizedToolApiTiming,
  PROMPT_HOOK_ID,
  PermissionNotificationTiming,
  recordPromptHookTiming,
  runWithToolApiTiming,
  type ToolTimeRange,
} from './tool-duration.js';
import { ToolNames } from '../tools/tool-names.js';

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
        recordPromptHookTiming(sessionId, {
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

  it('clips late API measurements to the finished call and counts the union', () => {
    const timing = new PermissionNotificationTiming();
    timing.finishTool(ToolNames.SHELL, [10, 120], [], undefined);
    expect(timing.recordRange([100, 160], owner)).toMatchObject({
      overlapMs: 20,
      attributedDeltaMs: 90,
    });
    expect(timing.recordRange([30, 180], owner)).toMatchObject({
      overlapMs: 70,
      attributedDeltaMs: -70,
    });
    expect(timing.recordRange([70, 190], owner)).toBeUndefined();
  });

  it('shares a queued call’s interval union across independent notifications', () => {
    const tool = new FinalizedToolApiTiming(
      ToolNames.READ_FILE,
      [0, 160],
      [[30, 50]],
      20,
    );
    const first = new PermissionNotificationTiming();
    const second = new PermissionNotificationTiming();
    first.trackTool(tool, 100);
    second.trackTool(tool, 100);

    expect(first.recordRange([65, 300], owner)).toMatchObject({
      overlapMs: 35,
      attributedDeltaMs: -35,
    });
    expect(second.recordRange([40, 290], owner)).toMatchObject({
      overlapMs: 15,
      attributedDeltaMs: -15,
    });
    expect(second.recordRange([55, 99], owner)).toBeUndefined();
  });
});
