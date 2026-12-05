/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildCronTaskMetadata,
  buildWakeupMetadata,
  classifyCronInterval,
  cronIntervalSeconds,
  cronTtlDays,
  detectPromptSentinel,
} from './cron-telemetry.js';
import type { CronTask } from './cron-tasks.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function task(overrides: Partial<CronTask> = {}): CronTask {
  return {
    id: 'a3f9c210',
    cron: '*/5 * * * *',
    prompt: 'check the deploy',
    createdAt: Date.UTC(2026, 7, 1),
    recurring: true,
    ...overrides,
  };
}

describe('classifyCronInterval', () => {
  it.each([
    ['*/5 * * * *', 'every_n_minutes'],
    ['30 * * * *', 'hourly_at_minute'],
    ['0 */3 * * *', 'every_n_hours'],
    ['30 14 * * *', 'daily_at'],
    ['0 9 * * 1', 'weekly_on'],
    ['0 9 * * 1-5', 'weekdays'],
  ])('buckets %s as %s', (expression, expected) => {
    expect(classifyCronInterval(expression)).toBe(expected);
  });

  it.each([
    ['0 0 1 * *', 'a day-of-month restriction'],
    ['0 0 * 2 *', 'a month restriction'],
    ['*/5 */2 * * *', 'two step fields'],
    ['bogus', 'a malformed expression'],
  ])('falls back to custom for %s (%s)', (expression) => {
    expect(classifyCronInterval(expression)).toBe('custom');
  });
});

describe('cronIntervalSeconds', () => {
  const from = Date.UTC(2026, 7, 1, 10, 0, 0);

  it('measures the gap between the next two fires', () => {
    expect(cronIntervalSeconds('*/5 * * * *', from)).toBe(300);
    expect(cronIntervalSeconds('30 * * * *', from)).toBe(3600);
    expect(cronIntervalSeconds('0 9 * * *', from)).toBe(86_400);
  });

  it('reports the gap the user experiences for an uneven step', () => {
    // */7 gives 7-minute gaps until the hour rolls over, where it is 4.
    expect(cronIntervalSeconds('*/7 * * * *', from)).toBe(420);
  });

  it('returns undefined for an expression it cannot parse', () => {
    expect(cronIntervalSeconds('bogus', from)).toBeUndefined();
  });
});

describe('cronTtlDays', () => {
  it('has no lifespan for a one-shot, which never ages out', () => {
    expect(cronTtlDays(task({ recurring: false }))).toBeUndefined();
  });

  it('reports -1 for a permanent task', () => {
    expect(cronTtlDays(task({ permanent: true }))).toBe(-1);
  });

  it('reports the explicit expiry in days', () => {
    const createdAt = Date.UTC(2026, 7, 1);
    expect(
      cronTtlDays(task({ createdAt, expiresAt: createdAt + 30 * MS_PER_DAY })),
    ).toBe(30);
  });

  it('falls back to the global default', () => {
    expect(cronTtlDays(task())).toBe(7);
  });
});

describe('detectPromptSentinel', () => {
  it.each([
    ['<<loop.md-dynamic>>', 'loop_md_dynamic'],
    ['<<loop.md>>', 'loop_md'],
    ['<<autonomous-loop-dynamic>>', 'autonomous_loop_dynamic'],
    ['<<autonomous-loop>>', 'autonomous_loop'],
    ['plain prompt', 'none'],
  ])('reads %s as %s', (prompt, expected) => {
    expect(detectPromptSentinel(prompt)).toBe(expected);
  });

  it('does not let the base sentinel shadow its dynamic form', () => {
    expect(detectPromptSentinel('run <<loop.md-dynamic>> now')).toBe(
      'loop_md_dynamic',
    );
  });
});

describe('buildCronTaskMetadata', () => {
  const now = Date.UTC(2026, 7, 2, 10, 0, 0);

  it('describes a recurring session task', () => {
    expect(buildCronTaskMetadata(task({ durable: false }), 'agent_tool', { now })).toEqual({
      cron_task_id: 'a3f9c210',
      cron_task_kind: 'interval_recurring',
      cron_create_source: 'agent_tool',
      cron_persistence: 'session',
      cron_ttl_days: 7,
      cron_expression: '*/5 * * * *',
      cron_interval_class: 'every_n_minutes',
      cron_interval_seconds: 300,
      cron_prompt_sentinel: 'none',
      prompt_length_bucket: 'xs_lt_50',
      workdir: undefined,
    });
  });

  it('treats a task read back from disk as file-backed', () => {
    // readCronTasks never restores `durable`, so undefined must not be read as
    // session-only.
    expect(
      buildCronTaskMetadata(task({ durable: undefined }), 'agent_tool', { now })
        .cron_persistence,
    ).toBe('file');
  });

  it('prefers the origin the task recorded over the fallback', () => {
    expect(
      buildCronTaskMetadata(task({ createdBy: 'loop_command' }), 'unknown', {
        now,
      }).cron_create_source,
    ).toBe('loop_command');
  });

  it('uses the fallback when the task predates the origin field', () => {
    expect(
      buildCronTaskMetadata(task(), 'unknown', { now }).cron_create_source,
    ).toBe('unknown');
  });

  it('omits the task id when creation was rejected before one was minted', () => {
    const { id: _id, ...withoutId } = task();
    expect(
      buildCronTaskMetadata(withoutId, 'agent_tool', { now }).cron_task_id,
    ).toBeUndefined();
  });
});

describe('buildWakeupMetadata', () => {
  it('reports the delay as the interval and dynamic as the shape', () => {
    expect(
      buildWakeupMetadata({
        wakeupId: 'w1',
        prompt: '<<loop.md-dynamic>>',
        delayMs: 1_800_000,
        createSource: 'loop_command',
      }),
    ).toEqual({
      cron_task_id: 'w1',
      cron_task_kind: 'dynamic_wakeup',
      cron_create_source: 'loop_command',
      cron_persistence: 'session',
      cron_interval_class: 'dynamic',
      cron_interval_seconds: 1800,
      cron_prompt_sentinel: 'loop_md_dynamic',
      prompt_length_bucket: 'xs_lt_50',
      workdir: undefined,
    });
  });

  it('carries no cron expression, since the model picks each delay', () => {
    expect(
      buildWakeupMetadata({
        wakeupId: 'w1',
        prompt: 'tick',
        delayMs: 60_000,
        createSource: 'loop_command',
      }),
    ).not.toHaveProperty('cron_expression');
  });
});
