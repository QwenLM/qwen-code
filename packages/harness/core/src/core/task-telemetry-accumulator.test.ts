/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { queryFactRecorder as activeTelemetry } from '../test-utils/query-fact-recorder.js';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_NAMES } from '../telemetry/eventNames.js';
import {
  buildTaskEndedAttributes,
  type TaskEndedReportParams,
} from './task-event.js';

vi.mock('./task-event.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./task-event.js')>();
  return {
    ...actual,
    buildTaskEndedAttributes: vi.fn(actual.buildTaskEndedAttributes),
  };
});
beforeEach(() => {
  vi.clearAllMocks();
});
import {
  TaskTelemetryAccumulator,
  countUserSteerCommands,
} from './task-telemetry-accumulator.js';
import type { TurnStepResult, TurnStepStream } from './turn-hooks.js';
import type { ModelRequestRunnerEvent } from '../model-request/types.js';
import { QueryTurn } from './query-turn.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { QueuedCommand } from '../services/messageQueueManager.js';
import type { ToolResultBlock } from './tool-result.js';
import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';

describe('countUserSteerCommands', () => {
  it('counts only plain human prompt commands', () => {
    const commands = [
      { commandMode: 'prompt' },
      { commandMode: 'task-notification' },
      { commandMode: 'prompt', origin: { kind: 'human' } },
      { commandMode: 'bash' },
      { commandMode: 'orphaned-permission' },
    ] as unknown as QueuedCommand[];
    expect(countUserSteerCommands(commands)).toBe(2);
  });

  it('returns zero for empty or notification-only batches', () => {
    expect(countUserSteerCommands([])).toBe(0);
    expect(
      countUserSteerCommands([
        { commandMode: 'task-notification' },
      ] as unknown as QueuedCommand[]),
    ).toBe(0);
  });

  it('excludes synthetic and non-steering prompt commands', () => {
    const commands = [
      // Teammate/peer message with meta flag.
      { commandMode: 'prompt', isMeta: true },
      // Cross-session peer message with a peer origin.
      { commandMode: 'prompt', origin: { kind: 'peer', from: 'uds:peer' } },
      // SDK injection explicitly not steering.
      { commandMode: 'prompt', shouldQuery: false },
      // Plain human steer.
      { commandMode: 'prompt', origin: { kind: 'human' } },
      // Remote/headless path without an origin stamp.
      { commandMode: 'prompt' },
    ] as unknown as QueuedCommand[];
    expect(countUserSteerCommands(commands)).toBe(2);
  });
});

describe('TaskTelemetryAccumulator', () => {
  const tools: ModelToolUseBlock[] = [
    { type: 'tool_use', id: 'edit', name: 'Edit', input: {} },
  ];
  const denial = (kind: ToolResultBlock['toolDenialKind']) => ({
    type: 'tool_result' as const,
    tool_use_id: 'edit',
    content: '',
    is_error: true,
    toolDenialKind: kind,
  });

  it('accumulates human steering, permission denials and successful model-proposed lines', () => {
    const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
    telemetry.recordCommands([
      { commandMode: 'prompt' },
      { commandMode: 'prompt', isMeta: true },
    ] as QueuedCommand[]);
    const edit: ToolResultBlock = {
      type: 'tool_result',
      tool_use_id: 'edit',
      content: '',
      is_error: false,
      diffStat: {
        model_added_lines: 3,
        model_removed_lines: 1,
        model_added_chars: 30,
        model_removed_chars: 10,
        user_added_lines: 100,
        user_removed_lines: 100,
        user_added_chars: 100,
        user_removed_chars: 100,
      },
    };
    telemetry.recordToolResults(tools, [
      edit,
      { ...edit, is_error: true },
      denial('user-rejected'),
      denial('permission-rule'),
    ]);
    telemetry.recordToolResults(tools, [edit]);
    expect(telemetry.taskFields()).toEqual({
      total_credits: 0,
      total_original_credits: 0,
      steer_count: 1,
      lines_added: 6,
      lines_removed: 2,
      denied_tool_names: ['Edit'],
    });
    expect(telemetry.toolErrorCount).toBe(3);
    telemetry.taskFields().denied_tool_names.length = 0;
    expect(telemetry.taskFields().denied_tool_names).toEqual(['Edit']);
  });

  it.each([
    'user-rejected',
    'permission-rule',
    'automode-blocked',
    'interrupted',
    'cancelled',
    'automode-unavailable',
    'automode-parsing-error',
  ] as const)(
    'classifies %s without treating system failures as denials',
    (kind) => {
      const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
      telemetry.recordToolResults(tools, [denial(kind)]);
      expect(telemetry.taskFields().denied_tool_names).toEqual(
        ['user-rejected', 'permission-rule', 'automode-blocked'].includes(kind)
          ? ['Edit']
          : [],
      );
    },
  );

});

describe('unified task reporting', () => {
  const ended: TaskEndedReportParams = {
    task_id: 'task',
    prompt_id: 'prompt',
    terminal_reason: 'abort',
    business_state_final: 'abort',
    is_subagent: false,
    loop_iteration_count: 0,
    tool_call_count: 0,
    tool_call_unique_count: 0,
    duration_sec: 0,
    total_input_tokens: 0,
    total_output_tokens: 0,
    total_cache_read_tokens: 0,
    total_cache_write_tokens: 0,
    model_request_count: 0,
    thought_count: 0,
    loop_detected: false,
    retry_count: 0,
    hit_max_turns: false,
    compaction_count: 0,
    approval_count: 0,
    approval_rejected_count: 0,
  };

  it('reports accumulated fields through the existing task end reporter', () => {
    const config = {} as never;
    const previous = new TaskTelemetryAccumulator(config, 'session');
    previous.recordCommands([{ commandMode: 'prompt' }] as QueuedCommand[]);
    // A disabled/dropped report must still advance the in-memory transcript join.

    previous.reportTaskEnded('user_prompt', ended);
    expect(buildTaskEndedAttributes).toHaveBeenCalledWith({
      ...ended,
      total_credits: 0,
      total_original_credits: 0,
      steer_count: 1,
      lines_added: 0,
      lines_removed: 0,
      denied_tool_names: [],
    });
    const next = new TaskTelemetryAccumulator(config, 'session');
    next.reportInputPrompt({
      task_id: 'next',
      previous_task_id: 'task',
      prompt_id: 'next-prompt',
      user_message_id: 'message',
      prompt_index: 2,
      prompt_length: 10,
      is_negative: false,
      is_keep_going: false,
      is_wakeup: false,
      classifier_version: 'test',
    });
    expect(activeTelemetry.record).toHaveBeenCalledWith(
      EVENT_NAMES.INPUT_PROMPT,
      expect.objectContaining({
        task_id: 'next',
        previous_task_id: 'task',
        previous_turn_terminal_reason: 'abort',
        previous_turn_had_denial: false,
      }),
    );
    expect(next.taskFields().steer_count).toBe(0);
    expect(next.toolErrorCount).toBe(0);
  });

  it('不依赖执行 Config 上报任务结束且不传 attributes', () => {
    const telemetry = new TaskTelemetryAccumulator(undefined, 'query-session');
    telemetry.reportTaskEnded('subagent', ended);
    expect(buildTaskEndedAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        task_id: 'task',
        terminal_reason: 'abort',
      }),
    );
    telemetry.reportInputPrompt({
      task_id: 'next',
      previous_task_id: 'task',
      prompt_id: 'next-prompt',
      user_message_id: 'message',
      prompt_index: 2,
      prompt_length: 10,
      is_negative: false,
      is_keep_going: false,
      is_wakeup: false,
      classifier_version: 'test',
    });
    expect(
      vi
        .mocked(activeTelemetry.record)
        .mock.calls.filter(
          ([eventName]) => eventName === EVENT_NAMES.INPUT_PROMPT,
        ),
    ).toHaveLength(0);
  });

  it.each(['scheduled', 'continuation', 'workflow', 'subagent'] as const)(
    'does not record %s reporting as a human terminal',
    (trigger) => {
      const telemetry = new TaskTelemetryAccumulator({} as never, 'session');
      telemetry.reportTaskEnded(trigger, ended);
      expect(telemetry.previousTurnFields('task')).toEqual({});
    },
  );
});

describe('task statistics hook', () => {
  function modelUsage(fields: Record<string, unknown>) {
    return { ...cloneUsage(), ...fields, model: 'model' };
  }

  function step(
    telemetry: TaskTelemetryAccumulator,
    core: () => TurnStepStream,
    signal = new AbortController().signal,
  ): TurnStepStream {
    return new QueryTurn({
      turnId: 'turn',
      sessionId: 'session',
      signal,
      modules: [telemetry.turnHookModule],
    }).step({ model: 'model', messageCount: 1 }, core);
  }

  function thinkingEvent(): ModelRequestRunnerEvent {
    return {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: '思考' },
      },
    };
  }

  function textEvent(): ModelRequestRunnerEvent {
    return {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: '正文' },
      },
    };
  }

  function retryEvent(): ModelRequestRunnerEvent {
    return {
      type: 'system',
      subtype: 'api_retry',
      uuid: 'retry',
      timestamp: '2026-10-27T00:00:00.000Z',
      level: 'info',
      content: '重试',
    };
  }

  function summary(overrides: Partial<TurnStepResult> = {}): TurnStepResult {
    return {
      turnId: 'turn',
      index: 0,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn',
      usage: null,
      ...overrides,
    };
  }

  async function drain(stream: TurnStepStream) {
    const events: ModelRequestRunnerEvent[] = [];
    let item = await stream.next();
    while (!item.done) {
      events.push(item.value);
      item = await stream.next();
    }
    return { events, result: item.value };
  }

  it('settles TTFT from the first consumed stream event after consumer processing', async () => {
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
    try {
      const stream = step(telemetry, async function* () {
        now = 1_020;
        yield retryEvent();
        now = 1_050;
        yield thinkingEvent();
        now = 1_400;
        yield textEvent();
        now = 1_600;
        return summary();
      });
      await stream.next();
      await stream.next();
      expect(telemetry.firstTtftMs).toBeUndefined();
      // The consumer resumes after displaying the thought, before any text.
      now = 1_075;
      await stream.next();
      await stream.next();
      expect(telemetry.firstTtftMs).toBe(75);
      expect(telemetry.ttftSumMs).toBe(75);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['failure', 'cancelled-result', 'return', 'throw'] as const)(
    'preserves TTFT settlement on %s after consumed stream events',
    async (ending) => {
      let now = 1_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
      const controller = new AbortController();
      const failure = new Error('model read failed');
      const closed = vi.fn();
      try {
        const stream = step(
          telemetry,
          async function* () {
            try {
              now = 1_025;
              yield thinkingEvent();
              now = 1_100;
              yield textEvent();
              now = 1_300;
              if (ending === 'failure') throw failure;
              controller.abort();
              return summary({ usage: modelUsage({ credits: 2 }) });
            } finally {
              closed();
            }
          },
          controller.signal,
        );
        await stream.next();
        await stream.next();
        if (ending === 'return') await stream.return(undefined as never);
        else if (ending === 'throw')
          await expect(stream.throw(failure)).rejects.toBe(failure);
        else if (ending === 'failure')
          await expect(stream.next()).rejects.toBe(failure);
        else expect((await stream.next()).done).toBe(true);
        const settled = ending === 'failure' || ending === 'cancelled-result';
        expect(telemetry.firstTtftMs).toBe(settled ? 25 : undefined);
        expect(telemetry.ttftSumMs).toBe(settled ? 25 : 0);
        expect(closed).toHaveBeenCalledOnce();
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(['complete', 'failure', 'cancelled', 'close-first-event'] as const)(
    'does not invent TTFT without a consumed stream event on %s',
    async (ending) => {
      const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
      const controller = new AbortController();
      const failure = new Error('failed before streaming');
      const core = vi.fn(async function* (): TurnStepStream {
        if (ending === 'close-first-event') yield textEvent();
        if (ending === 'failure') throw failure;
        return summary();
      });
      const stream = step(telemetry, core, controller.signal);
      if (ending === 'cancelled') {
        controller.abort();
        await expect(stream.next()).rejects.toThrow();
        expect(core).not.toHaveBeenCalled();
      } else if (ending === 'failure')
        await expect(stream.next()).rejects.toBe(failure);
      else if (ending === 'close-first-event') {
        await stream.next();
        await stream.return(undefined as never);
      } else await drain(stream);
      expect(telemetry.firstTtftMs).toBeUndefined();
      expect(telemetry.ttftSumMs).toBe(0);
    },
  );

  it('retains a zero first TTFT across steps and isolates turn statistics', async () => {
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const first = new TaskTelemetryAccumulator(undefined, 'session');
    const second = new TaskTelemetryAccumulator(undefined, 'session');
    try {
      for (const delay of [0, 25]) {
        await drain(
          step(first, async function* () {
            now += delay;
            yield textEvent();
            return summary();
          }),
        );
      }
      expect(first.firstTtftMs).toBe(0);
      expect(first.ttftSumMs).toBe(25);
      expect(second.firstTtftMs).toBeUndefined();
      await drain(
        step(second, async function* () {
          now += 40;
          yield thinkingEvent();
          return summary();
        }),
      );
      expect(second.firstTtftMs).toBe(40);
      expect(first.ttftSumMs).toBe(25);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([undefined, 0, 7])(
    'keeps the first available cache usage (%s), including missing and zero tokens',
    async (cacheRead) => {
      const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
      await drain(
        step(telemetry, async function* () {
          yield* [];
          return summary();
        }),
      );
      expect(telemetry.firstRequestCacheReadTokens).toBeUndefined();
      for (const tokens of [cacheRead, 99]) {
        const usage = { ...cloneUsage(), model: 'model' };
        if (tokens === undefined)
          Reflect.deleteProperty(usage, 'cache_read_input_tokens');
        else usage.cache_read_input_tokens = tokens;
        await drain(
          step(telemetry, async function* () {
            yield* [];
            return summary({ usage });
          }),
        );
      }
      expect(telemetry.firstRequestCacheReadTokens).toBe(cacheRead ?? 0);
    },
  );

  it('accumulates thinking usage and requested tools across steps without requiring tool execution', async () => {
    const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
    for (const thinking of [
      { thinking_tokens: 3 },
      { thoughts_token_count: 4 },
      { completion_tokens_details: { reasoning_tokens: 5 } },
    ]) {
      await drain(
        step(telemetry, async function* () {
          yield* [];
          return summary({
            usage: { ...cloneUsage(), ...thinking, model: 'model' },
            toolUses: [
              { name: 'Read', input: {} },
              { name: 'mcp__server__search', input: {} },
            ],
          });
        }),
      );
    }
    // Tool requests are independent of whether the provider supplied usage.
    await drain(
      step(telemetry, async function* () {
        yield* [];
        return summary({ toolUses: [{ name: 'Read', input: {} }] });
      }),
    );
    expect(telemetry.totalThinkingTokens).toBe(12);
    expect(telemetry.toolCallCount).toBe(7);
    expect([...telemetry.toolNames]).toEqual(['Read', 'mcp__server__search']);
    expect(telemetry.toolErrorCount).toBe(0);
    const other = new TaskTelemetryAccumulator(undefined, 'session');
    expect(other.totalThinkingTokens).toBe(0);
    expect(other.toolNames.size).toBe(0);
    expect(other.firstRequestCacheReadTokens).toBeUndefined();
  });

  it.each(['complete', 'failure', 'close', 'throw'] as const)(
    'preserves consumed stream counts and cleanup on %s',
    async (ending) => {
      const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
      const events: ModelRequestRunnerEvent[] = [
        thinkingEvent(),
        retryEvent(),
        thinkingEvent(),
        textEvent(),
      ];
      const closed = vi.fn();
      const error = new Error('stream failed');
      const stream = step(telemetry, async function* () {
        try {
          yield* events;
          if (ending === 'failure') throw error;
          return summary({
            usage: modelUsage({ thinking_tokens: 9, credits: 2 }),
          });
        } finally {
          closed();
        }
      });
      for (const event of events)
        expect((await stream.next()).value).toBe(event);
      if (ending === 'close') await stream.return(undefined as never);
      else if (ending === 'throw')
        await expect(stream.throw(error)).rejects.toBe(error);
      else if (ending === 'failure')
        await expect(stream.next()).rejects.toBe(error);
      else expect((await stream.next()).done).toBe(true);
      expect(telemetry.thoughtCount).toBe(2);
      expect(telemetry.retryCount).toBe(1);
      expect(telemetry.totalThinkingTokens).toBe(ending === 'complete' ? 9 : 0);
      expect(telemetry.taskFields().total_credits).toBe(
        ending === 'complete' ? 2 : 0,
      );
      expect(closed).toHaveBeenCalledOnce();
    },
  );

  it('does not count an event when the consumer closes at its yield', async () => {
    const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
    const stream = step(telemetry, async function* () {
      yield thinkingEvent();
      return summary();
    });
    await stream.next();
    await stream.return(undefined as never);
    expect(telemetry.thoughtCount).toBe(0);
  });

  it('records returned interrupted snapshots after cancellation', async () => {
    const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
    const controller = new AbortController();
    const result = summary({
      usage: modelUsage({ cache_read_input_tokens: 8, thinking_tokens: 3 }),
      toolUses: [{ name: 'Read', input: {} }],
    });
    const output = await drain(
      step(
        telemetry,
        async function* () {
          yield thinkingEvent();
          controller.abort();
          return result;
        },
        controller.signal,
      ),
    );
    expect(output.result).toEqual(result);
    expect(telemetry.firstRequestCacheReadTokens).toBe(8);
    expect(telemetry.totalThinkingTokens).toBe(3);
    expect(telemetry.toolCallCount).toBe(1);
    expect(telemetry.thoughtCount).toBe(1);
  });

  async function recordStep(telemetry: TaskTelemetryAccumulator) {
    await drain(
      step(telemetry, async function* () {
        yield textEvent();
        return summary({
          usage: modelUsage({
            credits: 4,
            original_credits: 6,
            cache_read_input_tokens: 7,
          }),
        });
      }),
    );
  }

  it('keeps accumulating task fields across steps', async () => {
    const telemetry = new TaskTelemetryAccumulator(undefined, 'session');
    await recordStep(telemetry);
    expect(telemetry.taskFields().total_credits).toBe(4);
    expect(telemetry.firstRequestCacheReadTokens).toBe(7);
    await recordStep(telemetry);
    expect(telemetry.taskFields().total_credits).toBe(8);
    expect(telemetry.taskFields().total_original_credits).toBe(12);
    expect(telemetry.firstRequestCacheReadTokens).toBe(7);
  });
});
