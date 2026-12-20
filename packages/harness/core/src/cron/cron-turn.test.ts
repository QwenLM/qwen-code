/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryTurn } from '../core/query-turn.js';
import type { Terminal } from '../core/query-event.js';
import type {
  TurnRunStartInput,
  TurnRunEndInput,
  TurnStepResult,
} from '../core/turn-hooks.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';

import { QueryStatistics } from '../core/query-statistics.js';
import { CronFireRegistry } from './cron-fire-registry.js';
import { CronTurn } from './cron-turn.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const marker = '[Running scheduled task (fixture)]';
const input: Omit<TurnRunStartInput, 'turnId' | 'agentId'> = {
  taskId: 'query-task',
  promptText: 'hello',
  isSubagent: false,
  isWorkflow: false,
  isRemoteWorker: false,
  trigger: 'user_prompt',
};
const terminal: Terminal = {
  reason: 'end_turn',
  numTurns: 2,
  durationMs: 50,
  usage: {
    ...cloneUsage(),
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 7,
    cache_creation: {
      ephemeral_1h_input_tokens: 2,
      ephemeral_5m_input_tokens: 4,
    },
  },
};
const completion = {
  taskId: 'query-task',
  promptId: 'prompt',
  terminal,
  requestIndex: 5,
  model: 'final-model',
  statistics: {
    totalCredits: 4,
    totalOriginalCredits: 6,
  },
};

// 用真实注册链模拟宿主边界，业务测试不直接调用 Cron 的私有方法。
function lifecycle(getManager: ConstructorParameters<typeof CronTurn>[0]) {
  const module = new CronTurn(getManager).turnHookModule;
  const turn = new QueryTurn({
    turnId: 'turn',
    sessionId: 'session',
    signal: new AbortController().signal,
    modules: [module],
  });
  return {
    turn,
    turnHookModule: module,
    prepare: (input: Omit<TurnRunStartInput, 'turnId' | 'agentId'>) =>
      turn.runStart(input).trigger,
    modelRequestReturned: () =>
      turn.stepResult({ index: 0, model: 'model', outcome: 'complete' }),
    finish: (input: Omit<TurnRunEndInput, 'turnId' | 'agentId'>) =>
      turn.runEnd(input),
  };
}

function fixture() {
  const registry = new CronFireRegistry();
  const manager = {
    claimPendingFires: vi.fn((text: string) =>
      registry.claimPendingFires(text),
    ),
    markUserActivity: vi.fn(),
    markModelRequest: vi.fn((scheduled: boolean) =>
      registry.markModelRequest(scheduled),
    ),
    addTaskCredits: vi.fn().mockResolvedValue(undefined),
    addWakeupCredits: vi.fn(),
  };
  const getManager = vi.fn(() => manager);
  const cron = lifecycle(getManager);
  const { turn } = cron;
  const seed = (id = 'task', wakeup = false) =>
    registry.registerFire(
      {
        cron_task_kind: wakeup ? 'dynamic_wakeup' : 'interval_recurring',
        ...(wakeup ? {} : { cron_task_id: id }),
        cron_create_source: 'agent_tool',
        cron_persistence: 'session',
        cron_interval_class: 'every_n_minutes',
        cron_prompt_sentinel: 'none',
        prompt_length_bucket: 'm_lt_1000',
      },
      {
        cron_fire_id: id,
        cron_fire_seq: 1,
        cron_fire_total: 1,
        cron_lifetime_hours: 0,
      },
    );
  return { registry, manager, getManager, cron, turn, seed };
}

describe('Cron turn preparation', () => {
  it.each(['manager', 'claim', 'activity'] as const)(
    'preserves preparation failure from %s without replay',
    (source) => {
      const { cron, manager, getManager } = fixture();
      const failure = new Error(source);
      if (source === 'manager')
        getManager.mockImplementation(() => {
          throw failure;
        });
      else if (source === 'claim')
        manager.claimPendingFires.mockImplementation(() => {
          throw failure;
        });
      else
        manager.markUserActivity.mockImplementation(() => {
          throw failure;
        });
      expect(() => cron.prepare(input)).toThrow(failure);
      expect(getManager).toHaveBeenCalledTimes(source === 'activity' ? 2 : 1);
      expect(manager.claimPendingFires).toHaveBeenCalledTimes(
        source === 'manager' ? 0 : 1,
      );
    },
  );

  it('propagates settlement manager lookup failure before reporting or charging', () => {
    const { cron, seed, getManager, manager } = fixture();
    seed();
    cron.prepare({ ...input, promptText: marker });
    const failure = new Error('manager lookup');
    getManager.mockImplementation(() => {
      throw failure;
    });
    expect(() => cron.finish(completion)).toThrow(failure);

    expect(manager.addTaskCredits).not.toHaveBeenCalled();
  });

  it('does not claim or mark presence at turn.start or complete before preparation', async () => {
    const { cron, turn, seed, registry, manager, getManager } = fixture();
    seed();
    await turn.start(marker);
    await turn.complete('abort');
    cron.finish(completion);
    expect(registry.pendingFireCount()).toBe(1);
    expect(getManager).not.toHaveBeenCalled();
    expect(manager.markUserActivity).not.toHaveBeenCalled();
  });

  it.each([
    {
      scheduled: false,
      child: false,
      workflow: false,
      remote: false,
      trigger: 'user_prompt',
      presence: 1,
    },
    {
      scheduled: true,
      child: false,
      workflow: false,
      remote: false,
      trigger: 'scheduled',
      presence: 0,
    },
    {
      scheduled: true,
      child: true,
      workflow: true,
      remote: false,
      trigger: 'subagent',
      presence: 0,
    },
    {
      scheduled: true,
      child: false,
      workflow: true,
      remote: false,
      trigger: 'workflow',
      presence: 0,
    },
    {
      scheduled: false,
      child: false,
      workflow: true,
      remote: false,
      trigger: 'workflow',
      presence: 1,
    },
    {
      scheduled: false,
      child: false,
      workflow: false,
      remote: true,
      trigger: 'user_prompt',
      presence: 0,
    },
    {
      scheduled: false,
      child: true,
      workflow: false,
      remote: false,
      trigger: 'subagent',
      presence: 0,
    },
  ])(
    'preserves source and presence for %j',
    ({ scheduled, child, workflow, remote, trigger, presence }) => {
      const { cron, seed, manager } = fixture();
      if (scheduled) seed();
      expect(
        cron.prepare({
          ...input,
          promptText: marker,
          isSubagent: child,
          isWorkflow: workflow,
          isRemoteWorker: remote,
        }),
      ).toBe(trigger);
      expect(manager.markUserActivity).toHaveBeenCalledTimes(presence);
      cron.modelRequestReturned();
      expect(manager.markModelRequest).toHaveBeenCalledExactlyOnceWith(
        scheduled,
      );
    },
  );

  it('uses actual claims, not prompt markers or explicit source labels, for presence', () => {
    const { cron, manager } = fixture();
    expect(
      cron.prepare({ ...input, promptText: marker, trigger: 'scheduled' }),
    ).toBe('scheduled');
    cron.modelRequestReturned();
    expect(manager.markModelRequest).toHaveBeenCalledExactlyOnceWith(false);
    expect(manager.markUserActivity).toHaveBeenCalledOnce();
  });

  it('preserves unknown and continuation sources', () => {
    expect(fixture().cron.prepare({ ...input, trigger: undefined })).toBe(
      'unknown',
    );
    expect(fixture().cron.prepare({ ...input, trigger: 'continuation' })).toBe(
      'continuation',
    );
  });

  it('leaves unrelated and excess fires parked and isolates session registries', () => {
    const first = fixture();
    const second = fixture();
    first.seed('a');
    first.seed('b');
    second.seed('c');
    expect(second.cron.prepare(input)).toBe('user_prompt');
    expect(first.cron.prepare({ ...input, promptText: marker })).toBe(
      'scheduled',
    );
    expect(first.registry.pendingFireCount()).toBe(1);
    expect(second.registry.pendingFireCount()).toBe(1);
    first.cron.finish(completion);
  });

  it('prunes expired fires at preparation time rather than turn.start', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { cron, turn, seed, manager } = fixture();
    seed();
    await turn.start(marker);
    now += 3 * 60 * 60 * 1000;
    expect(cron.prepare({ ...input, promptText: marker })).toBe('user_prompt');
    expect(manager.markUserActivity).toHaveBeenCalledOnce();
  });
});

describe('Cron turn settlement', () => {
  it.each([
    'end_turn',
    'abort',
    'error',
    'max_turns',
    'repeated_tool_call_denied',
  ] as const)(
    'reports authoritative statistics and splits credits for terminal=%s',
    (reason) => {
      const { cron, seed, manager } = fixture();
      seed('task');
      seed('wakeup', true);
      cron.prepare({ ...input, promptText: `${marker}\n${marker}` });
      cron.finish({ ...completion, terminal: { ...terminal, reason } });

      expect(manager.addTaskCredits).toHaveBeenCalledExactlyOnceWith('task', 2);
      expect(manager.addWakeupCredits).toHaveBeenCalledExactlyOnceWith(2);
    },
  );

  it.each([0, -1])(
    'reports but does not charge non-positive credits=%s',
    (totalCredits) => {
      const { cron, seed, manager } = fixture();
      seed();
      cron.prepare({ ...input, promptText: marker });
      cron.finish({
        ...completion,
        requestIndex: 0,
        statistics: { ...completion.statistics, totalCredits },
      });

      expect(manager.addTaskCredits).not.toHaveBeenCalled();
    },
  );

  it('does not settle at turn.complete and charges synchronously at the run.end hook boundary', async () => {
    const { cron, turn, seed, manager } = fixture();
    seed('wakeup', true);
    await turn.start(marker);
    cron.prepare({ ...input, promptText: marker });
    turn.recordTerminal(terminal);

    cron.finish(completion);
    expect(manager.addWakeupCredits).toHaveBeenCalledExactlyOnceWith(4);

    await turn.complete('end_turn');
    expect(manager.addWakeupCredits).toHaveBeenCalledOnce();
  });

  it('无遥测采集器时仍结算 Cron 费用', () => {
    const { cron, seed, manager } = fixture();
    seed();
    seed('wakeup', true);
    cron.prepare({ ...input, promptText: `${marker}\n${marker}` });

    expect(() => cron.finish(completion)).not.toThrow();

    expect(manager.addTaskCredits).toHaveBeenCalledExactlyOnceWith('task', 2);
    expect(manager.addWakeupCredits).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('does not wait for asynchronous accounting and suppresses its rejection', async () => {
    const { cron, seed, manager } = fixture();
    seed();
    seed('wakeup', true);
    let reject!: (reason: Error) => void;
    manager.addTaskCredits.mockReturnValue(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    cron.prepare({ ...input, promptText: `${marker}\n${marker}` });
    expect(cron.finish(completion)).toBeUndefined();
    expect(manager.addWakeupCredits).toHaveBeenCalledExactlyOnceWith(2);
    reject(new Error('store failed'));
    await Promise.resolve();
  });

  it('works with no execution Config and does not emit scheduled rows', async () => {
    const cron = lifecycle(() => undefined);
    expect(cron.prepare(input)).toBe('user_prompt');
    const turn = new QueryTurn({
      turnId: 'turn',
      sessionId: 'session',
      signal: new AbortController().signal,
      modules: [cron.turnHookModule],
    });
    const result: TurnStepResult = {
      turnId: 'turn',
      index: 0,
      answer: '',
      toolUses: [],
      stopReason: null,
      usage: null,
    };
    const stream = turn.step(
      { model: 'model', messageCount: 1 },
      async function* () {
        yield {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: '正文' },
          },
        };
        return result;
      },
    );
    await stream.next();
    expect((await stream.next()).value).toBe(result);
    cron.finish(completion);
  });

  it('uses the query statistics snapshot from real step accumulation', async () => {
    const { cron, seed, manager } = fixture();
    seed();
    const statistics = new QueryStatistics();
    const turn = new QueryTurn({
      turnId: 'turn',
      sessionId: 'session',
      signal: new AbortController().signal,
      modules: [statistics.turnHookModule, cron.turnHookModule],
    });
    cron.prepare({ ...input, promptText: marker });
    const stream = turn.step(
      { model: 'model', messageCount: 1 },
      async function* () {
        yield {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: '正文' },
          },
        };
        return {
          turnId: 'turn',
          index: 0,
          answer: '',
          toolUses: [],
          stopReason: 'end_turn',
          usage: {
            ...cloneUsage(),
            model: 'model',
            credits: 3,
            original_credits: 5,
            cache_read_input_tokens: 8,
          },
        };
      },
    );
    await stream.next();
    await stream.next();
    cron.modelRequestReturned();
    expect(manager.markModelRequest).toHaveBeenCalledExactlyOnceWith(true);
    cron.finish({ ...completion, statistics: statistics.snapshot() });
    expect(manager.addTaskCredits).toHaveBeenCalledExactlyOnceWith('task', 3);
  });
});
