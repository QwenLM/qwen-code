/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { ToolLifecycleReporter } = await import('./tool-lifecycle-telemetry.js');

const config = {
  getSessionId: () => 'session-1',
  getActiveModel: () => 'model-1',
  getModel: () => 'model-fallback',
  isInteractive: () => false,
  getAcpMode: () => false,
} as never;

describe('tool lifecycle telemetry', () => {
  it('observes current elapsed duration without finalizing, mutating or emitting', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(25);
    try {
      const reporter = new ToolLifecycleReporter({
        config,
        toolCallId: 'snapshot',
        toolName: 'Agent',
      });
      const observed = reporter.snapshotAt(125);
      expect(observed.outcome).toMatchObject({
        status: 'pending',
        total_duration_ms: 100,
      });
      observed.outcome.status = 'failed';
      expect(reporter.snapshot().outcome).toMatchObject({
        status: 'pending',
        total_duration_ms: 0,
      });
      expect(reporter.flush('history_appended', { is_error: false })).toBe(
        true,
      );
    } finally {
      clock.mockRestore();
    }
  });
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([6.5 * 3600_000, -8 * 3600_000])(
    'measures elapsed stages independently of a %s ms wall-clock jump',
    (jump) => {
      let elapsed = 0;
      const clock = vi
        .spyOn(performance, 'now')
        .mockImplementation(() => elapsed);
      const wall = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      try {
        const reporter = new ToolLifecycleReporter({
          config,
          toolCallId: 'clock',
          toolName: 'Bash',
        });
        reporter.recordQueueEntered({ aheadCount: 1, runningCount: 1 });
        wall.mockReturnValue(1_800_000_000_000 + jump);
        elapsed = 25;
        reporter.recordQueueStarted();
        reporter.executionStarted();
        elapsed = 145;
        reporter.executionFinished('success');
        elapsed = 150;
        reporter.flush('history_appended', { is_error: false });
        expect(reporter.snapshot()).toMatchObject({
          queue: { wait_ms: 25 },
          execution: {
            duration_ms: 120,
            start_time_ms: 1_800_000_000_000 + jump,
            end_time_ms: 1_800_000_000_000 + jump,
          },
          outcome: { total_duration_ms: 150 },
        });
      } finally {
        clock.mockRestore();
        wall.mockRestore();
      }
    },
  );

  it('measures cancelled queue wait with the monotonic clock', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const reporter = new ToolLifecycleReporter({
        config,
        toolCallId: 'cancel-clock',
        toolName: 'Bash',
      });
      reporter.recordQueueEntered({ aheadCount: 1, runningCount: 1 });
      clock.mockReturnValue(50);
      reporter.recordQueueCancelled();
      reporter.flush('abnormal_cleanup');
      expect(reporter.snapshot()).toMatchObject({
        queue: { status: 'cancelled', wait_ms: 50 },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('emits one complete lifecycle and keeps only the first causal error', () => {
    const reporter = new ToolLifecycleReporter({
      config,
      toolCallId: 'call-1',
      toolName: 'Bash',
    });
    reporter.recordToolCheck('success');
    reporter.recordRepeat({ isRepeat: false, repeatCount: 0, blocked: false });
    reporter.recordQueueEntered({ aheadCount: 2, runningCount: 1 });
    reporter.recordQueueStarted();
    reporter.recordValidation('failed', 4, 'tool.validation.params.invalid');
    reporter.recordResultPipeline('projection', 'failed');

    expect(
      reporter.flush('history_appended', {
        is_error: true,
      }),
    ).toBe(true);
    expect(reporter.flush('abnormal_cleanup')).toBe(false);

    const lifecycle = reporter.snapshot();
    expect(lifecycle).toMatchObject({
      schema_version: 1,
      identity: {
        session_id: 'session-1',
        tool_call_id: 'call-1',
        tool_name: 'Bash',
      },
      repeat: { is_repeat: false, repeat_count: 0, blocked: false },
      queue: {
        status: 'completed',
        queued: true,
        ahead_count: 2,
        running_count: 1,
      },
      validation: { status: 'failed', duration_ms: 4 },
      result_pipeline: { projection: 'failed' },
      outcome: {
        status: 'failed',
        terminal_point: 'validation',
        error_type: 'tool.validation.params.invalid',
      },
      flush: { trigger: 'history_appended' },
    });
    expect(JSON.stringify(lifecycle).match(/"error_type"/g)).toHaveLength(1);
  });

  it.each([true, false, undefined])(
    'preserves the concurrency decision %s without guessing unknown calls',
    (concurrencySafe) => {
      const reporter = new ToolLifecycleReporter({
        config,
        toolCallId: 'concurrency-call',
        toolName: 'Read',
      });
      reporter.recordQueueEntered({
        aheadCount: 0,
        runningCount: 0,
        concurrencySafe,
      });
      reporter.flush('abnormal_cleanup');
      const lifecycle = reporter.snapshot() as {
        queue: { concurrency_safe?: boolean };
      };
      if (concurrencySafe === undefined) {
        expect(lifecycle.queue).not.toHaveProperty('concurrency_safe');
      } else {
        expect(lifecycle.queue.concurrency_safe).toBe(concurrencySafe);
      }
    },
  );

  it.each([true, false])(
    'fills deferred queue concurrency %s without resetting wait or counts',
    (concurrencySafe) => {
      const clock = vi.spyOn(performance, 'now');
      try {
        clock.mockReturnValue(1000);
        const reporter = new ToolLifecycleReporter({
          config,
          toolCallId: 'deferred-call',
          toolName: 'Read',
        });
        reporter.recordQueueEntered({
          aheadCount: 2,
          runningCount: 1,
          forcedQueue: true,
        });
        clock.mockReturnValue(1500);
        reporter.recordQueueEntered({
          aheadCount: 0,
          runningCount: 0,
          concurrencySafe,
        });
        reporter.recordQueueEntered({
          aheadCount: 0,
          runningCount: 0,
          concurrencySafe: !concurrencySafe,
        });
        reporter.recordQueueStarted();
        reporter.flush('history_appended');
        expect(reporter.snapshot()).toMatchObject({
          queue: {
            concurrency_safe: concurrencySafe,
            ahead_count: 2,
            running_count: 1,
            wait_ms: 500,
            queued: true,
          },
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(['success', 'failed', 'cancelled'] as const)(
    'records execution timestamps for %s and keeps the first boundaries',
    (status) => {
      const clock = vi.spyOn(Date, 'now');
      const monotonic = vi
        .spyOn(performance, 'now')
        .mockImplementation(() => Date.now());
      try {
        clock.mockReturnValue(1000);
        const reporter = new ToolLifecycleReporter({
          config,
          toolCallId: 'timing-call',
          toolName: 'Read',
        });
        clock.mockReturnValue(2000);
        reporter.executionStarted();
        clock.mockReturnValue(2100);
        reporter.executionStarted();
        clock.mockReturnValue(2300);
        reporter.executionFinished(status);
        clock.mockReturnValue(2500);
        reporter.executionFinished(status);
        reporter.flush('history_appended');
        expect(reporter.snapshot()).toMatchObject({
          execution: {
            status,
            start_time_ms: 2000,
            end_time_ms: 2300,
            duration_ms: 300,
          },
        });
      } finally {
        monotonic.mockRestore();
        clock.mockRestore();
      }
    },
  );

  it('does not fabricate execution timestamps when execution never started', () => {
    const reporter = new ToolLifecycleReporter({
      config,
      toolCallId: 'not-started',
      toolName: 'Read',
    });
    reporter.executionFinished('cancelled');
    reporter.flush('abnormal_cleanup');
    const lifecycle = reporter.snapshot();
    expect(lifecycle.execution).not.toHaveProperty('start_time_ms');
    expect(lifecycle.execution).not.toHaveProperty('end_time_ms');
  });

  it('embeds the existing permission JSON and bounds tool-owned fields', () => {
    const reporter = new ToolLifecycleReporter({
      config,
      toolCallId: 'call-2',
      toolName: 'Read File',
    });
    const permission = {
      task_id: 'task-1',
      tool_call_id: 'call-2',
      permission_check_seq: 1,
      permission_check_source: 'initial' as const,
      tool_name: 'Read File',
      tool_origin: 'builtin',
      permission_final_verdict: 'allow',
      permission_decided_by: 'rule',
      permission_total_latency_ms: 2,
      permission_stage_count: 1,
      permission_stages_json: [{ stage: 'rule', verdict: 'allow', ms: 2 }],
    };
    reporter.recordPermission(permission);
    reporter.appendValidation({
      file_count: 2,
      status: 'must_be_dropped',
      nested: { secret: true },
    } as never);
    reporter.appendExecution({ bytes: 42, cache_hit: true });
    reporter.executionStarted();
    reporter.executionFinished('success');
    reporter.flush('history_appended', { is_error: false });

    const lifecycle = reporter.snapshot() as {
      permission: unknown;
      validation: { custom: Record<string, Record<string, unknown>> };
      execution: { custom: Record<string, Record<string, unknown>> };
      outcome: { status: string; error_type?: string };
    };
    expect(lifecycle.permission).toEqual(permission);
    expect(lifecycle.validation.custom['read_file']).toEqual({ file_count: 2 });
    expect(lifecycle.execution.custom['read_file']).toEqual({
      bytes: 42,
      cache_hit: true,
    });
    expect(lifecycle.outcome).toMatchObject({ status: 'success' });
    expect(lifecycle.outcome.error_type).toBeUndefined();
  });

  it('flushes abnormal cleanup once and preserves an earlier causal error', () => {
    const reporter = new ToolLifecycleReporter({
      config,
      toolCallId: 'call-3',
      toolName: 'Write',
    });
    reporter.recordValidation('failed', 1);
    reporter.fail(
      'tool.lifecycle.abnormal_cleanup.failed',
      'failed',
      'abnormal_cleanup',
    );

    expect(reporter.flush('abnormal_cleanup')).toBe(true);
    expect(reporter.flush('abnormal_cleanup')).toBe(false);

    const lifecycle = reporter.snapshot() as {
      outcome: { error_type?: string; terminal_point: string };
      flush: { trigger: string };
    };
    expect(lifecycle.outcome).toMatchObject({
      error_type: 'tool.validation.params.invalid',
      terminal_point: 'validation',
    });
    expect(lifecycle.flush.trigger).toBe('abnormal_cleanup');
  });
});
