/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryTurn } from '../core/query-turn.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { runLogger } from '../utils/runLogger.js';
import { CronTurn } from './cron-turn.js';
import { TaskTelemetryAccumulator } from '../core/task-telemetry-accumulator.js';
import { QueryStatistics } from '../core/query-statistics.js';
import type { TurnStepResult, TurnStepStream } from '../core/turn-hooks.js';
import type { ModelRequestRunnerEvent } from '../model-request/types.js';
import { CronFireRegistry } from './cron-fire-registry.js';

afterEach(() => vi.restoreAllMocks());

const event: ModelRequestRunnerEvent = {
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: '正文' },
  },
};

function summary(index = 0): TurnStepResult {
  return {
    turnId: 'turn',
    index,
    answer: '',
    toolUses: [],
    stopReason: 'end_turn',
    usage: null,
  };
}

function fixture({
  registry = new CronFireRegistry(),
  scheduled = false,
  isSubagent = false,
} = {}) {
  const markModelRequest = vi.fn((value: boolean) =>
    registry.markModelRequest(value),
  );
  if (scheduled) {
    registry.registerFire(
      {
        cron_task_kind: 'dynamic_wakeup',
        cron_create_source: 'agent_tool',
        cron_persistence: 'session',
        cron_interval_class: 'every_n_minutes',
        cron_prompt_sentinel: 'none',
        prompt_length_bucket: 'm_lt_1000',
      },
      {
        cron_fire_id: 'clock-fixture',
        cron_fire_seq: 1,
        cron_fire_total: 1,
        cron_lifetime_hours: 0,
      },
    );
  }
  const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
  const statistics = new QueryStatistics();
  const cronTurn = new CronTurn(() => ({
    markModelRequest,
    markUserActivity: vi.fn(),
    claimPendingFires: (text) => registry.claimPendingFires(text),
    addTaskCredits: vi.fn().mockResolvedValue(undefined),
    addWakeupCredits: vi.fn(),
  }));
  const controller = new AbortController();
  const turn = new QueryTurn({
    turnId: 'turn',
    sessionId: 'session',
    signal: controller.signal,
    isSubagent,
    agentId: isSubagent ? 'child' : undefined,
    modules: [
      statistics.turnHookModule,
      telemetry.turnHookModule,
      cronTurn.turnHookModule,
    ],
  });
  turn.runStart({
    taskId: 'task',
    promptText: scheduled ? '[Running scheduled task (clock fixture)]' : '',
    isSubagent,
    isWorkflow: false,
    isRemoteWorker: false,
  });
  return {
    registry,
    cronTurn,
    telemetry,
    statistics,
    markModelRequest,
    controller,
    async *step(core: () => TurnStepStream): TurnStepStream {
      const result = yield* turn.step(
        { model: 'model', messageCount: 1 },
        core,
      );
      turn.stepResult({ index: 0, model: 'model', outcome: 'complete' });
      return result;
    },
  };
}

describe('telemetry and Cron lifecycle hooks', () => {
  it.each([false, true])(
    'stamps result time with scheduled=%s and forwards native values',
    async (scheduled) => {
      let now = 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const { step, registry, markModelRequest } = fixture({ scheduled });
      const result = summary();
      const stream = step(async function* () {
        now = 1_050;
        yield event;
        now = 1_600;
        return result;
      });
      expect((await stream.next()).value).toBe(event);
      expect(markModelRequest).not.toHaveBeenCalled();
      expect(await stream.next()).toEqual({ done: true, value: result });
      expect(markModelRequest).toHaveBeenCalledExactlyOnceWith(scheduled);
      expect(registry.getLastRequestGap(1_650)).toEqual({
        cron_ms_since_last_request: 50,
        cron_last_request_was_scheduled: scheduled,
      });
    },
  );

  describe('statistics and clock settlement', () => {
    it.each(['result', 'interrupted', 'failure', 'return', 'throw'] as const)(
      'preserves clock and TTFT settlement for %s after streaming',
      async (ending) => {
        let now = 1_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const { step, registry, markModelRequest, controller, telemetry } =
          fixture({ scheduled: true });
        registry.markModelRequest(false, 100);
        const failure = new Error('model read failed');
        const closed = vi.fn();
        const result = summary();
        const stream = step(async function* () {
          try {
            now = 1_025;
            yield event;
            now = 1_100;
            yield event;
            now = 1_300;
            if (ending === 'failure') throw failure;
            if (ending === 'interrupted') controller.abort();
            return result;
          } finally {
            closed();
          }
        });
        await stream.next();
        await stream.next();
        if (ending === 'return') await stream.return(undefined as never);
        else if (ending === 'throw')
          await expect(stream.throw(failure)).rejects.toBe(failure);
        else if (ending === 'failure')
          await expect(stream.next()).rejects.toBe(failure);
        else expect((await stream.next()).value).toBe(result);
        const returned = ending === 'result' || ending === 'interrupted';
        expect(markModelRequest).toHaveBeenCalledTimes(returned ? 1 : 0);
        expect(registry.getLastRequestGap(1_400)).toEqual({
          cron_ms_since_last_request: returned ? 100 : 1_300,
          cron_last_request_was_scheduled: returned,
        });
        expect(closed).toHaveBeenCalledOnce();
        {
          expect(telemetry.firstTtftMs).toBe(
            returned || ending === 'failure' ? 25 : undefined,
          );
          expect(telemetry.ttftSumMs).toBe(
            returned || ending === 'failure' ? 25 : 0,
          );
        }
      },
    );
  });

  it.each(['result', 'failure', 'cancelled', 'close-first-event'] as const)(
    'handles %s without a consumed stream event',
    async (ending) => {
      const { step, markModelRequest, controller } = fixture();
      const failure = new Error('failed before streaming');
      const core = vi.fn(async function* (): TurnStepStream {
        if (ending === 'close-first-event') yield event;
        if (ending === 'failure') throw failure;
        return summary();
      });
      const stream = step(core);
      if (ending === 'cancelled') {
        controller.abort();
        await expect(stream.next()).rejects.toThrow();
        expect(core).not.toHaveBeenCalled();
      } else if (ending === 'failure') {
        await expect(stream.next()).rejects.toBe(failure);
      } else if (ending === 'close-first-event') {
        await stream.next();
        await stream.return(undefined as never);
      } else {
        await stream.next();
      }
      expect(markModelRequest).toHaveBeenCalledTimes(
        ending === 'result' ? 1 : 0,
      );
    },
  );

  it('settles statistics once before the explicit Cron clock call on every step', async () => {
    const { step, telemetry, statistics, markModelRequest } = fixture();
    const totals: number[] = [];
    const firstTtfts: Array<number | undefined> = [];
    markModelRequest.mockImplementation(() => {
      totals.push(statistics.snapshot().totalCredits);
      firstTtfts.push(telemetry.firstTtftMs);
    });
    for (const credits of [2, 3]) {
      const result = {
        ...summary(),
        usage: { ...cloneUsage(), model: 'model', credits },
      };
      const stream = step(async function* () {
        yield event;
        return result;
      });
      await stream.next();
      expect((await stream.next()).value).toBe(result);
    }
    expect(totals).toEqual([2, 5]);
    expect(firstTtfts).toEqual([expect.any(Number), expect.any(Number)]);
    expect(statistics.snapshot().totalCredits).toBe(5);
    expect(markModelRequest).toHaveBeenCalledTimes(2);
  });

  it('preserves the result and settled statistics when the Cron clock throws', async () => {
    const { step, statistics, markModelRequest } = fixture();
    const failure = new Error('clock unavailable');
    const warning = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    markModelRequest.mockImplementation(() => {
      throw failure;
    });
    const result = {
      ...summary(),
      usage: { ...cloneUsage(), model: 'model', credits: 2 },
    };
    const core = vi.fn(async function* () {
      yield event;
      return result;
    });
    const stream = step(core);
    await stream.next();
    expect((await stream.next()).value).toBe(result);
    expect(statistics.snapshot().totalCredits).toBe(2);
    expect(markModelRequest).toHaveBeenCalledOnce();
    expect(core).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(
      '[CronTurn] Failed to update Cron request clock',
      failure,
    );
  });

  it('shares the clock across turns in one session and isolates other sessions', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const first = fixture({ scheduled: true });
    const nextTurn = fixture({ registry: first.registry });
    const otherSession = fixture({ scheduled: true });
    for (const index of [0, 1]) {
      const stream = first.step(async function* () {
        yield event;
        return summary(index);
      });
      await stream.next();
      await stream.next();
      now += 100;
    }
    expect(first.markModelRequest).toHaveBeenCalledTimes(2);
    expect(nextTurn.registry.getLastRequestGap()).toEqual({
      cron_ms_since_last_request: 100,
      cron_last_request_was_scheduled: true,
    });
    expect(otherSession.registry.getLastRequestGap()).toEqual({});
    const stream = nextTurn.step(async function* () {
      yield event;
      return summary();
    });
    await stream.next();
    await stream.next();
    expect(first.registry.getLastRequestGap()).toEqual({
      cron_ms_since_last_request: 0,
      cron_last_request_was_scheduled: false,
    });
    expect(otherSession.registry.getLastRequestGap()).toEqual({});
  });

  it('stamps child turns without a turn.start hook', async () => {
    const { step, markModelRequest } = fixture({ isSubagent: true });
    const stream = step(async function* () {
      yield event;
      return summary();
    });
    await stream.next();
    await stream.next();
    expect(markModelRequest).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('forwards results when no session manager is available', async () => {
    const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
    const cronTurn = new CronTurn(() => undefined);
    const result = summary();
    const turn = new QueryTurn({
      turnId: 'turn',
      sessionId: 'session',
      signal: new AbortController().signal,
      modules: [telemetry.turnHookModule, cronTurn.turnHookModule],
    });
    const stream = turn.step(
      { model: 'model', messageCount: 1 },
      async function* () {
        yield event;
        return result;
      },
    );
    expect((await stream.next()).value).toBe(event);
    expect((await stream.next()).value).toBe(result);
    expect(() =>
      turn.stepResult({ index: 0, model: 'model', outcome: 'complete' }),
    ).not.toThrow();
  });
});
