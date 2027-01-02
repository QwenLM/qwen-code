/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFakeConfig } from '../test-utils/config.js';
import { LoopType } from '../telemetry/types.js';
import { SendMessageType, type SendMessageOptions } from './client.js';
import { LlmChat } from './llm-chat.js';
import { LlmEventType, Turn, type ServerLlmStreamEvent } from './turn.js';

let cwd: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (cwd) {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
    cwd = undefined;
  }
});

async function setup(maxToolCallsPerTurn?: number) {
  cwd = await mkdtemp(join(tmpdir(), 'tool-call-cap-test-'));
  const config = makeFakeConfig({
    cwd,
    targetDir: cwd,
    usageStatisticsEnabled: false,
    chatRecording: false,
    fileCheckpointingEnabled: false,
    disableAllHooks: true,
    skipNextSpeakerCheck: true,
    maxToolCallsPerTurn,
  });
  const client = config.getLlmClient();
  client['chat'] = new LlmChat(config);

  return async (
    promptId: string,
    options?: SendMessageOptions,
    message: Parameters<typeof client.sendMessageStream>[0] = [
      { text: promptId },
    ],
  ) => {
    const events: ServerLlmStreamEvent[] = [];
    for await (const event of client.sendMessageStream(
      message,
      new AbortController().signal,
      promptId,
      options,
    )) {
      events.push(event);
    }
    return {
      events,
      calls: events.filter(
        (event) => event.type === LlmEventType.ToolCallRequest,
      ),
      stop: events.find((event) => event.type === LlmEventType.LoopDetected)
        ?.value,
    };
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function* toolRequests(turn: Turn, prefix: string, count: number) {
  for (let i = 0; i < count; i++) {
    const call = {
      callId: `${prefix}-${i}`,
      name: 'read_file',
      args: {},
      isClientInitiated: false,
      prompt_id: prefix,
    };
    turn.pendingToolCalls.push(call);
    yield { type: LlmEventType.ToolCallRequest, value: call } as const;
  }
}

describe('LlmClient per-turn tool-call cap', () => {
  it('keeps the default foreground limit when a side question starts during a response', async () => {
    const send = await setup();
    const foregroundPaused = deferred();
    const sideStarted = deferred();
    const foregroundDone = deferred();
    vi.spyOn(Turn.prototype, 'run')
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'foreground', 950);
        foregroundPaused.resolve();
        await sideStarted.promise;
        yield* toolRequests(this, 'foreground-later', 70);
      })
      .mockImplementationOnce(async function* () {
        sideStarted.resolve();
        await foregroundDone.promise;
        yield { type: LlmEventType.Content, value: 'side answer' };
      });

    const foreground = send('foreground').finally(foregroundDone.resolve);
    await foregroundPaused.promise;
    const side = send('side', {
      type: SendMessageType.UserQuery,
      isConcurrentSideQuery: true,
    });
    const [foregroundResult, sideResult] = await Promise.all([
      foreground,
      side,
    ]);

    expect(foregroundResult.calls).toHaveLength(1000);
    expect(foregroundResult.stop).toMatchObject({
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      toolCallCount: 1001,
      toolCallLimit: 1000,
    });
    expect(sideResult.stop).toBeUndefined();
  });

  it('keeps counts and retries separate on unflagged tool-result continuations', async () => {
    const send = await setup(3);
    const finished = {
      type: LlmEventType.Finished,
      value: { reason: undefined, usageMetadata: undefined },
    } as const;
    vi.spyOn(Turn.prototype, 'run')
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'foreground', 2);
        yield finished;
      })
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'side', 1);
        yield finished;
      })
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'side-retried', 1);
        this.pendingToolCalls.length = 0;
        yield { type: LlmEventType.Retry };
        yield* toolRequests(this, 'side-final', 2);
        yield finished;
      })
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'foreground-final', 2);
      });

    await send('foreground');
    await send('side', {
      type: SendMessageType.UserQuery,
      isConcurrentSideQuery: true,
    });
    const continuation = { type: SendMessageType.ToolResult };
    const side = await send('side', continuation);
    const foreground = await send('foreground', continuation);

    expect(side.calls).toHaveLength(3);
    expect(side.stop).toBeUndefined();
    expect(foreground.calls).toHaveLength(1);
    expect(foreground.stop).toMatchObject({
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      toolCallCount: 4,
    });
  });

  it('appends one soft budget reminder per threshold after functionResponses', async () => {
    const send = await setup(10);
    const finished = {
      type: LlmEventType.Finished,
      value: { reason: undefined, usageMetadata: undefined },
    } as const;
    const runSpy = vi
      .spyOn(Turn.prototype, 'run')
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'first-batch', 8);
        yield finished;
      })
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'second-batch', 1);
        yield finished;
      })
      .mockImplementationOnce(async function* () {
        yield finished;
      });

    await send('budget-prompt');
    const toolResult = { type: SendMessageType.ToolResult };
    const functionResponse = (id: string) =>
      ({
        functionResponse: {
          id,
          name: 'read_file',
          response: { output: 'ok' },
        },
      }) as const;

    await send('budget-prompt', toolResult, [
      functionResponse('first-batch-0'),
    ]);
    await send('budget-prompt', toolResult, [
      functionResponse('second-batch-0'),
    ]);

    const secondRequest = runSpy.mock.calls[1]?.[1] as Array<
      Record<string, unknown>
    >;
    const thirdRequest = runSpy.mock.calls[2]?.[1] as Array<
      Record<string, unknown>
    >;
    expect(secondRequest.some((part) => 'functionResponse' in part)).toBe(true);
    expect(secondRequest.at(-1)).toMatchObject({
      text: expect.stringContaining('8 / 10 used (2 remaining)'),
    });
    expect(JSON.stringify(secondRequest.at(-1))).toContain('<system-reminder>');
    expect(thirdRequest.at(-1)).toMatchObject({
      text: expect.stringContaining('9 / 10 used (1 remaining)'),
    });
  });

  it('runs one tool-free wind-down turn when the cap trips and emits the graceful stop', async () => {
    const send = await setup(2);
    const runSpy = vi
      .spyOn(Turn.prototype, 'run')
      .mockImplementationOnce(async function* (this: Turn) {
        yield* toolRequests(this, 'cap', 3);
      })
      .mockImplementationOnce(async function* () {
        yield { type: LlmEventType.Content, value: 'Handoff summary.' };
        yield {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: undefined },
        };
      });

    const result = await send('cap-prompt');

    expect(runSpy).toHaveBeenCalledTimes(2);
    const windDownRequest = runSpy.mock.calls[1]?.[1] as Array<{
      text?: string;
    }>;
    expect(windDownRequest).toHaveLength(1);
    expect(windDownRequest[0]?.text).toContain('Do not call any tools.');
    expect(runSpy.mock.calls[1]?.[4]).toMatchObject({
      requestConfig: { tools: [], toolConfig: undefined },
      throwErrors: true,
      turnToolCallWindDown: true,
    });
    expect(result.calls).toHaveLength(2);
    expect(
      result.events
        .filter((event) => event.type === LlmEventType.Content)
        .map((event) => (event as { value: string }).value),
    ).toEqual(['Handoff summary.']);
    expect(result.stop).toMatchObject({
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      toolCallCount: 3,
      toolCallLimit: 2,
      turnToolCallCapWindDown: true,
    });
  });

  it.each(['empty', 'tool-attempt', 'error'] as const)(
    'falls back to the exact cap stop when wind-down returns %s',
    async (failure) => {
      const send = await setup(1);
      const finished = {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: undefined },
      } as const;
      const runSpy = vi
        .spyOn(Turn.prototype, 'run')
        .mockImplementationOnce(async function* (this: Turn) {
          yield* toolRequests(this, 'cap', 2);
        });
      if (failure === 'empty') {
        runSpy.mockImplementationOnce(async function* () {
          yield { type: LlmEventType.Content, value: '   ' };
          yield finished;
        });
      } else if (failure === 'tool-attempt') {
        runSpy.mockImplementationOnce(async function* (this: Turn) {
          yield { type: LlmEventType.Content, value: 'Partial summary. ' };
          yield* toolRequests(this, 'rogue', 1);
        });
      } else {
        runSpy.mockImplementationOnce(async function* () {
          yield* (async function* () {})();
          throw new Error('wind-down request failed');
        });
      }

      const result = await send('fallback-prompt');

      expect(runSpy).toHaveBeenCalledTimes(2);
      expect(result.calls).toHaveLength(1);
      expect(
        result.events.some((event) => event.type === LlmEventType.Content),
      ).toBe(false);
      expect(result.stop).toMatchObject({
        loopType: LoopType.TURN_TOOL_CALL_CAP,
        toolCallCount: 2,
        toolCallLimit: 1,
      });
      expect(result.stop).not.toHaveProperty('turnToolCallCapWindDown');
    },
  );

  it.each(['retry', 'side-query'] as const)(
    'does not attempt wind-down on a %s request',
    async (kind) => {
      const send = await setup(1);
      const runSpy = vi
        .spyOn(Turn.prototype, 'run')
        .mockImplementationOnce(async function* (this: Turn) {
          yield* toolRequests(this, 'cap', 2);
        });

      const result = await send(
        'guarded-prompt',
        kind === 'retry'
          ? { type: SendMessageType.Retry }
          : { type: SendMessageType.UserQuery, isConcurrentSideQuery: true },
      );

      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(result.stop).toMatchObject({
        loopType: LoopType.TURN_TOOL_CALL_CAP,
        toolCallCount: 2,
        toolCallLimit: 1,
      });
      expect(result.stop).not.toHaveProperty('turnToolCallCapWindDown');
    },
  );
});
