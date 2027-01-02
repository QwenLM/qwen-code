/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonEvent } from '../../src/daemon/types.js';
import { agentTools } from '../../src/daemon-mcp/serve-bridge/tools/agent.js';
import {
  interruptPromptCollector,
  startEventStream,
  stopEventStream,
} from '../../src/daemon-mcp/serve-bridge/sse.js';
import type { BridgeState } from '../../src/daemon-mcp/serve-bridge/types.js';

afterEach(() => vi.restoreAllMocks());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function textFrame(text: string, meta?: Record<string, unknown>): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    promptId: 'own-prompt',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        ...(meta ? { _meta: meta } : {}),
      },
    },
  };
}

function terminal(promptId = 'own-prompt'): DaemonEvent {
  return {
    v: 1,
    type: 'turn_complete',
    promptId,
    data: { promptId, stopReason: 'max_tokens' },
  };
}

function start(
  options: {
    blocking?: boolean;
    legacyMode?:
      | 'rounds'
      | 'silent'
      | 'cancel'
      | 'attributed'
      | 'eof'
      | 'error'
      | 'live'
      | 'disconnect'
      | 'cleanup';
    legacyAnswer?:
      | 'plain'
      | 'combined'
      | 'partial'
      | 'empty'
      | 'interleaved'
      | 'delegate-only';
    trailer?: 'goal' | 'attribution';
    foreignTerminal?: boolean;
    acceptAfterTerminal?: boolean;
    endAfterTerminal?: boolean;
    endBeforeTerminal?: boolean;
    turnError?: boolean;
    closeBeforeAcceptance?: boolean;
    holdConnection?: boolean;
    maxPendingPromptsPerSession?: number;
  } = {},
) {
  const middle = deferred();
  const tail = deferred();
  const terminalEmitted = deferred();
  const connection = deferred();
  const fetch = vi.fn(async () => {
    if (options.acceptAfterTerminal) {
      await terminalEmitted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (options.blocking) {
      const cancelled =
        options.legacyMode === 'cancel' &&
        options.acceptAfterTerminal &&
        options.legacyAnswer === 'combined';
      return Response.json({
        stopReason: cancelled ? 'cancelled' : 'end_turn',
      });
    }
    return new Response(
      JSON.stringify({ promptId: 'own-prompt', lastEventId: 0 }),
      { status: 202, headers: { 'content-type': 'application/json' } },
    );
  });
  const client = new DaemonClient({
    baseUrl: 'http://127.0.0.1:4170',
    fetch,
    maxPendingPromptsPerSession: options.maxPendingPromptsPerSession,
  });
  const state: BridgeState = {
    client,
    daemonUrl: 'http://127.0.0.1:4170',
    token: undefined,
    defaultSessionId: 'session',
    workspaceCwd: undefined,
    eventStreams: new Map(),
    allowGlobalScope: false,
  };
  vi.spyOn(client, 'subscribeEvents').mockImplementation(
    async function* (_sessionId, opts) {
      if (options.holdConnection) await connection.promise;
      if (options.closeBeforeAcceptance || opts?.signal?.aborted) return;
      opts?.onSseStreamAccepted?.('stream');
      while (!state.eventStreams.get('session')?.activeCollector) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (options.blocking) {
        if (options.legacyMode === 'silent') {
          middle.resolve();
          await tail.promise;
          return;
        }
        if (
          options.legacyMode === 'disconnect' ||
          options.legacyMode === 'cleanup' ||
          options.legacyMode === 'eof' ||
          options.legacyMode === 'error' ||
          options.legacyMode === 'live' ||
          options.legacyMode === 'rounds' ||
          options.legacyMode === 'cancel'
        ) {
          const meta = { usage: { output: 2 } };
          if (
            options.legacyAnswer === 'interleaved' ||
            options.legacyAnswer === 'delegate-only'
          ) {
            if (options.legacyAnswer === 'interleaved')
              yield textFrame('round one');
            yield textFrame('subagent text', { parentToolCallId: 'child' });
            yield textFrame('', meta);
          } else if (options.legacyAnswer === 'combined') {
            yield textFrame('round one', meta);
          } else {
            if (options.legacyAnswer !== 'empty') yield textFrame('round one');
            if (options.legacyAnswer !== 'partial') yield textFrame('', meta);
          }
          if (options.trailer === 'goal') {
            yield textFrame('', { goalStatus: { active: false } });
          } else if (options.trailer === 'attribution') {
            yield textFrame('', { parentToolCallId: 'child' });
          }
          middle.resolve();
          if (options.legacyMode === 'cancel') await tail.promise;
          if (options.legacyMode === 'disconnect') {
            terminalEmitted.resolve();
            throw new Error('controlled SSE disconnect');
          }
          if (options.legacyMode === 'cleanup') {
            stopEventStream(state, 'session');
          } else if (options.legacyMode === 'error') {
            yield {
              v: 1,
              type: 'session_update',
              data: { update: { sessionUpdate: 'error' } },
            };
          } else if (options.legacyMode !== 'eof') {
            yield textFrame('final answer');
          }
          if (options.legacyMode === 'live') {
            terminalEmitted.resolve();
            await tail.promise;
          }
        } else if (options.legacyMode === 'attributed') {
          yield textFrame('subagent text', {
            parentToolCallId: 'child',
            subagentType: 'review',
          });
          yield textFrame('main answer');
        } else {
          yield textFrame('completed answer', { usage: { output: 2 } });
        }
        terminalEmitted.resolve();
        return;
      }
      if (options.foreignTerminal) {
        yield terminal('other-prompt');
        yield { ...textFrame('other answer'), promptId: 'other-prompt' };
      }
      yield textFrame('round one');
      yield textFrame('', { usage: { input: 1, output: 2 } });
      middle.resolve();
      await tail.promise;
      if (options.endBeforeTerminal) {
        terminalEmitted.resolve();
        return;
      }
      yield textFrame('final answer');
      yield options.turnError
        ? {
            v: 1,
            type: 'turn_error',
            data: {
              promptId: 'own-prompt',
              message: 'controlled turn failure',
            },
          }
        : terminal();
      terminalEmitted.resolve();
      if (options.endAfterTerminal) return;
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) resolve();
        else
          opts?.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
    },
  );
  const reserve = vi.spyOn(client, 'reservePromptSlot');
  startEventStream(state, 'session');
  let settled = false;
  const result = agentTools(state)
    .find((entry) => entry.name === 'prompt')!
    .handler({ prompt: 'test' }, undefined)
    .then((value: unknown) => {
      settled = true;
      return value as { content: Array<{ text: string }>; isError?: boolean };
    });
  return {
    state,
    reserve,
    middle,
    tail,
    connection,
    fetch,
    result,
    settled: () => settled,
  };
}

it.each([false, true])(
  'waits for its persistent stream terminal after intermediate metadata (foreign terminal: %s)',
  async (foreignTerminal) => {
    const run = start({ foreignTerminal });
    try {
      await run.middle.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run.settled()).toBe(false);
      run.tail.resolve();
      const result = await run.result;
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        response: 'round onefinal answer',
        stop_reason: 'max_tokens',
      });
    } finally {
      run.tail.resolve();
      await run.result;
      stopEventStream(run.state, 'session');
    }
  },
);

it('keeps a matching terminal received before the 202 response', async () => {
  const run = start({ acceptAfterTerminal: true });
  try {
    await run.middle.promise;
    run.tail.resolve();
    const result = await run.result;
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      response: 'round onefinal answer',
      stop_reason: 'max_tokens',
    });
  } finally {
    run.tail.resolve();
    await run.result;
    stopEventStream(run.state, 'session');
  }
});

it.each([false, true])(
  'preserves stream closure ordering before the 202 response (completed: %s)',
  async (completed) => {
    const run = start({
      acceptAfterTerminal: true,
      endAfterTerminal: completed,
      endBeforeTerminal: !completed,
    });
    try {
      await run.middle.promise;
      run.tail.resolve();
      const result = await run.result;
      const payload = JSON.parse(result.content[0]!.text);
      if (completed) {
        expect(result.isError).not.toBe(true);
        expect(payload).toMatchObject({
          response: 'round onefinal answer',
          stop_reason: 'max_tokens',
        });
      } else {
        expect(result.isError).toBe(true);
        expect(payload).toMatchObject({
          response: 'round one',
          stop_reason: 'interrupted',
        });
      }
    } finally {
      run.tail.resolve();
      await run.result;
      stopEventStream(run.state, 'session');
    }
  },
);

it('reports the matching turn error after intermediate usage', async () => {
  const run = start({ turnError: true });
  try {
    await run.middle.promise;
    run.tail.resolve();
    const result = await run.result;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('controlled turn failure');
  } finally {
    run.tail.resolve();
    await run.result;
    stopEventStream(run.state, 'session');
  }
});

it('waits for the persistent subscription to be accepted before admitting a prompt', async () => {
  const run = start({ holdConnection: true });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(run.fetch).not.toHaveBeenCalled();
    run.connection.resolve();
    await run.middle.promise;
    run.tail.resolve();
    expect((await run.result).isError).not.toBe(true);
  } finally {
    run.connection.resolve();
    run.tail.resolve();
    await run.result;
    stopEventStream(run.state, 'session');
  }
});

async function expectBlockingReply(
  run: ReturnType<typeof start>,
  response: string,
  interrupted: boolean,
) {
  const result = await run.result;
  const payload = JSON.parse(result.content[0]!.text);
  if (interrupted) {
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      response,
      stop_reason: 'interrupted',
      warning: expect.stringContaining('closed'),
    });
  } else {
    expect(result.isError).not.toBe(true);
    expect(payload).toMatchObject({ response, stop_reason: 'end_turn' });
    expect(payload).not.toHaveProperty('warning');
  }
}

it('marks a blocking answer interrupted when EOF precedes the HTTP reply', async () => {
  const run = start({ blocking: true, acceptAfterTerminal: true });
  try {
    await expectBlockingReply(run, 'completed answer', true);
  } finally {
    stopEventStream(run.state, 'session');
  }
});

it.each([false, true])(
  'keeps legacy text across usage (buffered: %s)',
  async (acceptAfterTerminal) => {
    const run = start({
      blocking: true,
      legacyMode: 'rounds',
      acceptAfterTerminal,
    });
    try {
      await expectBlockingReply(
        run,
        'round onefinal answer',
        acceptAfterTerminal,
      );
    } finally {
      stopEventStream(run.state, 'session');
    }
  },
);

it.each([true, false])(
  'retains the main answer after attributed text (buffered: %s)',
  async (acceptAfterTerminal) => {
    const run = start({
      blocking: true,
      legacyMode: 'attributed',
      acceptAfterTerminal,
    });
    try {
      await expectBlockingReply(
        run,
        'subagent textmain answer',
        acceptAfterTerminal,
      );
    } finally {
      stopEventStream(run.state, 'session');
    }
  },
);

it.each(['eof', 'error', 'disconnect', 'cleanup', 'cancel'] as const)(
  'orders legacy %s against the blocking HTTP response for both usage shapes',
  async (legacyMode) => {
    for (const acceptAfterTerminal of [true, false]) {
      for (const legacyAnswer of ['plain', 'combined'] as const) {
        const run = start({
          blocking: true,
          legacyMode,
          legacyAnswer,
          acceptAfterTerminal,
        });
        try {
          if (legacyMode === 'cancel') {
            const cancel = vi
              .spyOn(run.state.client, 'cancel')
              .mockResolvedValue(undefined);
            await run.middle.promise;
            await agentTools(run.state)
              .find((entry) => entry.name === 'prompt_cancel')!
              .handler({}, undefined);
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(cancel).toHaveBeenCalledWith('session');
            run.tail.resolve();
          }
          await expectBlockingReply(
            run,
            legacyMode === 'cancel' && !acceptAfterTerminal
              ? 'round onefinal answer'
              : 'round one',
            acceptAfterTerminal,
          );
        } finally {
          run.tail.resolve();
          stopEventStream(run.state, 'session');
        }
      }
    }
  },
);

it.each(['goal', 'attribution'] as const)(
  'retains a blocking answer across trailing %s metadata',
  async (trailer) => {
    for (const acceptAfterTerminal of [true, false]) {
      const run = start({
        blocking: true,
        legacyMode: 'eof',
        acceptAfterTerminal,
        trailer,
      });
      try {
        await expectBlockingReply(run, 'round one', acceptAfterTerminal);
      } finally {
        stopEventStream(run.state, 'session');
      }
    }
  },
);

it('drains queued blocking text while a late daemon cancellation is pending', async () => {
  const run = start({ blocking: true, legacyMode: 'cancel' });
  const ack = deferred();
  const cancel = vi
    .spyOn(run.state.client, 'cancel')
    .mockReturnValue(ack.promise);
  try {
    await run.middle.promise;
    const pending = agentTools(run.state)
      .find((entry) => entry.name === 'prompt_cancel')!
      .handler({}, undefined);
    run.tail.resolve();
    const result = await run.result;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('session');
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      stop_reason: 'end_turn',
      response: 'round onefinal answer',
    });
    ack.resolve();
    await pending;
  } finally {
    ack.resolve();
    run.tail.resolve();
    stopEventStream(run.state, 'session');
  }
});

it.each(['eof', 'error'] as const)(
  'interrupts an unfinished legacy reply on %s',
  async (legacyMode) => {
    for (const acceptAfterTerminal of [true, false]) {
      for (const legacyAnswer of ['partial', 'empty'] as const) {
        const run = start({
          blocking: true,
          legacyMode,
          legacyAnswer,
          acceptAfterTerminal,
        });
        try {
          const result = await run.result;
          expect(result.isError).toBe(true);
          expect(JSON.parse(result.content[0]!.text)).toMatchObject({
            response:
              legacyAnswer === 'partial' ? 'round one' : '(no text received)',
            stop_reason: 'interrupted',
          });
        } finally {
          stopEventStream(run.state, 'session');
        }
      }
    }
  },
);

it.each(['eof', 'cleanup'] as const)(
  'remembers main text across an attributed chunk before usage on %s',
  async (legacyMode) => {
    for (const legacyAnswer of ['interleaved', 'delegate-only'] as const) {
      const run = start({ blocking: true, legacyMode, legacyAnswer });
      try {
        await expectBlockingReply(
          run,
          legacyAnswer === 'interleaved'
            ? 'round onesubagent text'
            : 'subagent text',
          legacyAnswer === 'delegate-only',
        );
      } finally {
        stopEventStream(run.state, 'session');
      }
    }
  },
);

it('preserves the blocking answer during a late cancel on a live stream', async () => {
  const run = start({ blocking: true, legacyMode: 'live' });
  try {
    await run.middle.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.spyOn(run.state.client, 'cancel').mockResolvedValue(undefined);
    await agentTools(run.state)
      .find((entry) => entry.name === 'prompt_cancel')!
      .handler({}, undefined);
    const result = await run.result;
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0]!.text).response).toBe(
      'round onefinal answer',
    );
  } finally {
    run.tail.resolve();
    stopEventStream(run.state, 'session');
  }
});

it.each(['silent', 'cancel'] as const)(
  'keeps a legacy cancellation during %s collection',
  async (legacyMode) => {
    const run = start({
      blocking: true,
      legacyMode,
      legacyAnswer: 'partial',
      acceptAfterTerminal: legacyMode === 'cancel',
    });
    try {
      vi.spyOn(run.state.client, 'cancel').mockResolvedValue(undefined);
      await run.middle.promise;
      await agentTools(run.state)
        .find((entry) => entry.name === 'prompt_cancel')!
        .handler({}, undefined);
      run.tail.resolve();
      const result = await run.result;
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text).stop_reason).toBe(
        'interrupted',
      );
    } finally {
      run.tail.resolve();
      stopEventStream(run.state, 'session');
    }
  },
);

it('times out when a legacy response receives no collection signal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = start({ blocking: true, legacyMode: 'silent' });
  try {
    const cancel = vi
      .spyOn(run.state.client, 'cancel')
      .mockResolvedValue(undefined);
    await run.middle.promise;
    await vi.advanceTimersByTimeAsync(30000);
    const result = await run.result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).stop_reason).toBe('timeout');
    expect(cancel).toHaveBeenCalledWith('session');
  } finally {
    vi.useRealTimers();
    run.tail.resolve();
    stopEventStream(run.state, 'session');
  }
});

it('rejects a concurrent prompt and keeps the first cancellable before SSE acceptance', async () => {
  const run = start({ holdConnection: true });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = await agentTools(run.state)
      .find((entry) => entry.name === 'prompt')!
      .handler({ prompt: 'second turn' }, undefined);
    expect(second.isError).toBe(true);
    expect(second.content[0]!.text).toContain(
      'Another prompt is already in progress',
    );
    await agentTools(run.state)
      .find((entry) => entry.name === 'prompt_cancel')!
      .handler({}, undefined);
    const result = await run.result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).stop_reason).toBe('interrupted');
    expect(run.fetch).not.toHaveBeenCalled();
  } finally {
    stopEventStream(run.state, 'session');
    run.connection.resolve();
    run.tail.resolve();
  }
});

it.each(['abort', 'close'])(
  'rejects a prompt when the stream ends before acceptance (%s)',
  async (mode) => {
    const run = start({
      holdConnection: true,
      closeBeforeAcceptance: mode === 'close',
    });
    const stream = run.state.eventStreams.get('session')!;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run.fetch).not.toHaveBeenCalled();
      if (mode === 'abort') stopEventStream(run.state, 'session');
      run.connection.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run.fetch).not.toHaveBeenCalled();
      expect(run.settled()).toBe(true);
      const result = await run.result;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(
        'SSE stream closed before the prompt could start.',
      );
    } finally {
      run.connection.resolve();
      run.tail.resolve();
      if (stream.activeCollector)
        interruptPromptCollector(stream.activeCollector);
      await run.result;
      stopEventStream(run.state, 'session');
    }
  },
);

it.each([false, true])(
  'releases the prompt slot before another turn on the same session (failed: %s)',
  async (turnError) => {
    const run = start({ turnError, maxPendingPromptsPerSession: 1 });
    try {
      await run.middle.promise;
      run.tail.resolve();
      const first = await run.result;
      expect(run.reserve).toHaveBeenCalledTimes(1);
      expect(first.isError === true).toBe(turnError);
      const nextPrompt = vi
        .spyOn(run.state.client, 'promptNonBlocking')
        .mockRejectedValueOnce(new Error('second prompt reached the daemon'));
      const second = await agentTools(run.state)
        .find((entry) => entry.name === 'prompt')!
        .handler({ prompt: 'second turn' }, undefined);
      expect(run.reserve).toHaveBeenCalledTimes(2);
      expect(nextPrompt).toHaveBeenCalledOnce();
      expect(second.isError).toBe(true);
      expect(second.content[0]!.text).toContain(
        'second prompt reached the daemon',
      );
    } finally {
      run.tail.resolve();
      await run.result;
      stopEventStream(run.state, 'session');
    }
  },
);
