/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { CronTaskMetadata } from './cron-event.js';
import { CronFireRegistry } from './cron-fire-registry.js';

/** The prefix `cronManager.ts` stamps on every fired prompt. */
const SCHEDULED_PROMPT =
  '[Running scheduled task (Aug 6, 3:00 PM)]\ndo the thing';

const metadata: CronTaskMetadata = {
  cron_task_id: 'a3f9c210',
  cron_task_kind: 'interval_recurring',
  cron_create_source: 'agent_tool',
  cron_persistence: 'session',
  cron_interval_class: 'every_n_minutes',
  cron_prompt_sentinel: 'none',
  prompt_length_bucket: 's_lt_200',
};

function fire(id: string) {
  return {
    cron_fire_id: id,
    cron_fire_seq: 1,
    cron_fire_total: 1,
    cron_lifetime_hours: 1,
  };
}

describe('cron fire registry', () => {
  let registry: CronFireRegistry;

  beforeEach(() => {
    registry = new CronFireRegistry();
  });

  describe('fire registry', () => {
    it('claims a parked fire when the prompt is a scheduled one', () => {
      registry.registerFire(metadata, fire('f1'));

      const claimed = registry.claimPendingFires(SCHEDULED_PROMPT);

      expect(claimed).toHaveLength(1);
      expect(claimed[0].fire.cron_fire_id).toBe('f1');
      expect(claimed[0].meta.cron_task_id).toBe('a3f9c210');
      expect(registry.pendingFireCount()).toBe(0);
    });

    it('leaves the fire parked for a prompt the user typed', () => {
      registry.registerFire(metadata, fire('f1'));

      expect(registry.claimPendingFires('fix the failing test')).toEqual([]);
      expect(registry.pendingFireCount()).toBe(1);
    });

    it('claims one fire per marker the merged prompt carries', () => {
      registry.registerFire(metadata, fire('f1'));
      registry.registerFire(metadata, fire('f2'));
      registry.registerFire(metadata, fire('f3'));

      // What the queue processor produces when it drains three notifications:
      // dequeueAllMatching + prompts.join('\n'), so three markers, one turn.
      const merged = [
        SCHEDULED_PROMPT,
        SCHEDULED_PROMPT,
        SCHEDULED_PROMPT,
      ].join('\n');
      const claimed = registry.claimPendingFires(merged);

      expect(claimed.map((c) => c.fire.cron_fire_id)).toEqual([
        'f1',
        'f2',
        'f3',
      ]);
    });

    /**
     * A fire that landed after the queue drained belongs to the next turn. If it
     * were swept into this one, this run's cron_batch_size would be inflated and
     * the next run would report no fires at all — and cron_batch_size is what
     * every credit aggregation divides by.
     */
    it('leaves fires the prompt does not carry parked for the next turn', () => {
      registry.registerFire(metadata, fire('f1'));
      registry.registerFire(metadata, fire('f2'));

      const claimed = registry.claimPendingFires(SCHEDULED_PROMPT);

      expect(claimed.map((c) => c.fire.cron_fire_id)).toEqual(['f1']);
      expect(registry.pendingFireCount()).toBe(1);
      expect(
        registry
          .claimPendingFires(SCHEDULED_PROMPT)
          .map((c) => c.fire.cron_fire_id),
      ).toEqual(['f2']);
    });

    it('claims no more than are parked when the prompt carries more markers', () => {
      registry.registerFire(metadata, fire('f1'));

      const merged = [SCHEDULED_PROMPT, SCHEDULED_PROMPT].join('\n');
      expect(registry.claimPendingFires(merged)).toHaveLength(1);
    });

    it('claims only once, so a later turn does not re-report the same fire', () => {
      registry.registerFire(metadata, fire('f1'));

      expect(registry.claimPendingFires(SCHEDULED_PROMPT)).toHaveLength(1);
      expect(registry.claimPendingFires(SCHEDULED_PROMPT)).toEqual([]);
    });

    it('drops the oldest fire past the cap instead of growing unbounded', () => {
      for (let i = 0; i < 40; i++) {
        registry.registerFire(metadata, fire(`f${i}`));
      }

      expect(registry.pendingFireCount()).toBe(32);

      // Enough markers to drain the whole registry, so the assertion is about the
      // cap rather than about how many the prompt happened to carry.
      const claimed = registry.claimPendingFires(
        Array(40).fill(SCHEDULED_PROMPT).join('\n'),
      );

      expect(claimed).toHaveLength(32);
      expect(claimed[0].fire.cron_fire_id).toBe('f8');
    });

    /**
     * The reason this class exists rather than the old module-level array: two
     * sessions in one process must not be able to claim each other's fires.
     */
    it('never hands one session the fire another session parked', () => {
      const other = new CronFireRegistry();
      registry.registerFire(metadata, fire('mine'));

      expect(other.claimPendingFires(SCHEDULED_PROMPT)).toEqual([]);
      expect(
        registry
          .claimPendingFires(SCHEDULED_PROMPT)
          .map((c) => c.fire.cron_fire_id),
      ).toEqual(['mine']);
    });
  });

  describe('model-request clock', () => {
    it('reports no keys before the first request', () => {
      // An empty object rather than nulls, so a caller spreading it adds nothing and
      // the JSON stays absent instead of carrying a placeholder.
      expect(registry.getLastRequestGap(60_000)).toEqual({});
    });

    it('measures the gap the prompt cache actually saw', () => {
      registry.markModelRequest(false, 10_000);

      expect(registry.getLastRequestGap(70_000)).toEqual({
        cron_ms_since_last_request: 60_000,
        cron_last_request_was_scheduled: false,
      });
    });

    it('remembers that the previous request was a scheduled one', () => {
      registry.markModelRequest(true, 10_000);

      expect(registry.getLastRequestGap(11_000)).toEqual({
        cron_ms_since_last_request: 1_000,
        cron_last_request_was_scheduled: true,
      });
    });

    it('is refreshed by every request, which is why a long interval can still hit', () => {
      // The whole point of the field: a fire 30 minutes after the previous fire can
      // report a one-second gap, because something else asked in between.
      registry.markModelRequest(true, 0);
      registry.markModelRequest(false, 1_799_000);

      expect(registry.getLastRequestGap(1_800_000)).toEqual({
        cron_ms_since_last_request: 1_000,
        cron_last_request_was_scheduled: false,
      });
    });

    it('never reports a negative gap', () => {
      registry.markModelRequest(false, 10_000);

      expect(registry.getLastRequestGap(9_000).cron_ms_since_last_request).toBe(
        0,
      );
    });

    /**
     * Two sessions have two prompt caches, keyed by two different prefixes. One
     * shared clock would report the gap since either of them asked, which is not
     * the gap this session's cache saw.
     */
    it('keeps one session cache warm without touching another', () => {
      const other = new CronFireRegistry();
      registry.markModelRequest(true, 10_000);

      expect(other.getLastRequestGap(70_000)).toEqual({});
      expect(registry.getLastRequestGap(70_000)).toEqual({
        cron_ms_since_last_request: 60_000,
        cron_last_request_was_scheduled: true,
      });
    });

    // "Requests must not count as presence" is asserted in cronManager.test.ts,
    // which owns both clocks and can therefore drive one and read the other. The
    // registry knows nothing about presence, so there is nothing left to assert
    // from this side.
  });
});
