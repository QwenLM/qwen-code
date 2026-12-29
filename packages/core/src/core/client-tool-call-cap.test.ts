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

  return async (promptId: string, options?: SendMessageOptions) => {
    const events: ServerLlmStreamEvent[] = [];
    for await (const event of client.sendMessageStream(
      [{ text: promptId }],
      new AbortController().signal,
      promptId,
      options,
    )) {
      events.push(event);
    }
    return {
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
});
