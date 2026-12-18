/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  consumeCronCreateOrigin,
  markCronCreateOrigin,
  resetCronRunTrackerForTest,
} from './cron-create-origin.js';

/**
 * Only the `/loop` origin marker is left in this module, so only it is tested
 * here. The parked-fire registry and the prompt-cache clock moved to
 * `cron/cron-fire-registry.ts` and are covered by `cron-fire-registry.test.ts`;
 * the fire counter and the presence clock moved to `CronManager` and are covered
 * by `cron/cronManager.test.ts`.
 */
describe('cron run tracker', () => {
  beforeEach(() => {
    resetCronRunTrackerForTest();
  });

  describe('create origin marker', () => {
    it('falls back to agent_tool when nothing marked the call', () => {
      expect(consumeCronCreateOrigin('s1')).toBe('agent_tool');
    });

    it('attributes the first scheduling call after /loop to the command', () => {
      markCronCreateOrigin('s1', 'loop_command', 1_000);

      expect(consumeCronCreateOrigin('s1', 2_000)).toBe('loop_command');
    });

    it('does not label a second call in the same window', () => {
      markCronCreateOrigin('s1', 'loop_command', 1_000);

      expect(consumeCronCreateOrigin('s1', 2_000)).toBe('loop_command');
      expect(consumeCronCreateOrigin('s1', 3_000)).toBe('agent_tool');
    });

    it('expires the marker so an unrelated later call is not mislabelled', () => {
      markCronCreateOrigin('s1', 'loop_command', 0);

      expect(consumeCronCreateOrigin('s1', 11 * 60 * 1000)).toBe('agent_tool');
    });

    /**
     * The reason the marker is keyed at all. `/loop` in session A and an
     * unrelated CronCreate in session B land inside the same ten-minute window
     * more often than not, and a single slot hands B the label A asked for.
     */
    it('does not let one session consume another session marker', () => {
      markCronCreateOrigin('s1', 'loop_command', 1_000);

      expect(consumeCronCreateOrigin('s2', 2_000)).toBe('agent_tool');
      expect(consumeCronCreateOrigin('s1', 3_000)).toBe('loop_command');
    });

    it('drops an expired marker so entries do not accumulate per session', () => {
      markCronCreateOrigin('s1', 'loop_command', 0);
      // Any later mark prunes what has aged out, which is what keeps the map
      // bounded by live sessions rather than by every session ever seen.
      markCronCreateOrigin('s2', 'loop_command', 11 * 60 * 1000);

      expect(consumeCronCreateOrigin('s1', 12 * 60 * 1000)).toBe('agent_tool');
      expect(consumeCronCreateOrigin('s2', 12 * 60 * 1000)).toBe('loop_command');
    });
  });
});
