/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShellExecutionService } from '@qwen-code/qwen-code-core';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';
import { SHELL_COMMAND_TIMEOUT_MS } from '../../bridgeTypes.js';
import type { BridgeEvent } from '../../eventBus.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function result(output = '') {
  return {
    rawOutput: Buffer.from(output),
    output,
    exitCode: 0 as number | null,
    signal: null,
    error: null,
    aborted: false,
    pid: 123,
    executionMethod: 'none' as const,
  };
}

function collectEvents(
  bridge: ReturnType<typeof makeBridge>,
  sessionId: string,
  abort: AbortController,
) {
  const events: BridgeEvent[] = [];
  const iterator = bridge
    .subscribeEvents(sessionId, { signal: abort.signal })
    [Symbol.asyncIterator]();
  const done = (async () => {
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        events.push(next.value);
      }
    } catch {
      // Aborting the subscription ends the async iterator.
    }
  })();
  return { events, done };
}

describe('executeShellCommand timedOut flag', () => {
  it('publishes timedOut true when the bridge timeout aborts the shell', async () => {
    vi.useFakeTimers();
    let finish!: (value: ReturnType<typeof result>) => void;
    const resultPromise = new Promise<ReturnType<typeof result>>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(ShellExecutionService, 'execute').mockImplementation(
      async (_command, _cwd, _onEvent, signal) => {
        signal?.addEventListener(
          'abort',
          () =>
            finish({
              ...result(),
              exitCode: null,
              aborted: true,
            }),
          { once: true },
        );
        return { pid: 123, result: resultPromise };
      },
    );
    const handle = makeChannel();
    const bridge = makeBridge({
      sessionShellCommandEnabled: true,
      channelFactory: async () => handle.channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const { events, done } = collectEvents(bridge, session.sessionId, abort);

    const pending = bridge.executeShellCommand(
      session.sessionId,
      'sleep 100',
      undefined,
      { clientId: session.clientId },
    );
    await vi.advanceTimersByTimeAsync(SHELL_COMMAND_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: true,
    });

    abort.abort();
    await done;
    const commandEvent = events.find(
      (event) => event.type === 'user_shell_command',
    );
    const resultEvent = events.find(
      (event) => event.type === 'user_shell_result',
    );
    expect(commandEvent?.data).toMatchObject({
      command: 'sleep 100',
      executionId: expect.any(String),
    });
    expect(resultEvent?.data).toMatchObject({
      exitCode: null,
      aborted: true,
      timedOut: true,
      executionId: (commandEvent?.data as { executionId: string }).executionId,
    });
    await bridge.shutdown();
  });

  it('publishes timedOut false for a normal completion', async () => {
    let finish!: (value: ReturnType<typeof result>) => void;
    const resultPromise = new Promise<ReturnType<typeof result>>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(ShellExecutionService, 'execute').mockImplementation(
      async (_command, _cwd, onEvent) => {
        onEvent?.({ type: 'data', chunk: 'ok\n' });
        return { pid: 123, result: resultPromise };
      },
    );
    const handle = makeChannel();
    const bridge = makeBridge({
      sessionShellCommandEnabled: true,
      channelFactory: async () => handle.channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const { events, done } = collectEvents(bridge, session.sessionId, abort);

    const pending = bridge.executeShellCommand(
      session.sessionId,
      'echo ok',
      undefined,
      { clientId: session.clientId, shellExecutionId: 'client-exec-1' },
    );
    finish(result('ok\n'));
    await expect(pending).resolves.toEqual({
      exitCode: 0,
      output: 'ok\n',
      aborted: false,
      timedOut: false,
    });

    abort.abort();
    await done;
    const commandEvent = events.find(
      (event) => event.type === 'user_shell_command',
    );
    const executionId = (commandEvent?.data as { executionId: string })
      .executionId;
    expect(commandEvent?.data).toMatchObject({
      command: 'echo ok',
      executionId: 'client-exec-1',
    });
    expect(
      events.find((event) => event.type === 'session_update')?.data,
    ).toMatchObject({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'shell_output',
        output: 'ok\n',
        _meta: { source: 'user-shell', executionId },
      },
    });
    expect(
      events.find((event) => event.type === 'user_shell_result')?.data,
    ).toMatchObject({
      exitCode: 0,
      aborted: false,
      timedOut: false,
      executionId,
    });
    await bridge.shutdown();
  });

  it('publishes an error result with the failed execution identity', async () => {
    let rejectA!: (error: Error) => void;
    const resultA = new Promise<never>((_resolve, reject) => {
      rejectA = reject;
    });
    let finishB!: (value: ReturnType<typeof result>) => void;
    const resultB = new Promise<ReturnType<typeof result>>((resolve) => {
      finishB = resolve;
    });
    const executeSpy = vi
      .spyOn(ShellExecutionService, 'execute')
      .mockImplementation(async (command) => ({
        pid: command === 'fail' ? 124 : 125,
        result: command === 'fail' ? resultA : resultB,
      }));
    const handle = makeChannel();
    const bridge = makeBridge({
      sessionShellCommandEnabled: true,
      channelFactory: async () => handle.channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const eventsAbort = new AbortController();
    const { events, done } = collectEvents(
      bridge,
      session.sessionId,
      eventsAbort,
    );

    const pendingA = bridge.executeShellCommand(
      session.sessionId,
      'fail',
      undefined,
      { clientId: session.clientId, shellExecutionId: 'exec-A' },
    );
    const pendingB = bridge.executeShellCommand(
      session.sessionId,
      'stay',
      undefined,
      { clientId: session.clientId, shellExecutionId: 'exec-B' },
    );
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(2));
    rejectA(new Error('spawn failed'));
    await expect(pendingA).rejects.toThrow('spawn failed');
    const resultEvents = () =>
      events.filter((event) => event.type === 'user_shell_result');
    await vi.waitFor(() => expect(resultEvents()).toHaveLength(1));
    expect(resultEvents()[0]?.data).toMatchObject({
      executionId: 'exec-A',
      error: 'spawn failed',
      exitCode: null,
      aborted: false,
      timedOut: false,
    });

    finishB(result('ok\n'));
    await expect(pendingB).resolves.toEqual({
      exitCode: 0,
      output: 'ok\n',
      aborted: false,
      timedOut: false,
    });
    eventsAbort.abort();
    await done;
    expect(resultEvents()).toHaveLength(2);
    expect(resultEvents()[1]?.data).toMatchObject({
      executionId: 'exec-B',
      exitCode: 0,
      timedOut: false,
    });
    await bridge.shutdown();
  });

  it('publishes timedOut false when the caller aborts the running command', async () => {
    let finish!: (value: ReturnType<typeof result>) => void;
    const resultPromise = new Promise<ReturnType<typeof result>>((resolve) => {
      finish = resolve;
    });
    let execSignal: AbortSignal | undefined;
    vi.spyOn(ShellExecutionService, 'execute').mockImplementation(
      async (_command, _cwd, _onEvent, signal) => {
        execSignal = signal;
        signal?.addEventListener(
          'abort',
          () =>
            finish({
              ...result(),
              exitCode: null,
              aborted: true,
            }),
          { once: true },
        );
        return { pid: 123, result: resultPromise };
      },
    );
    const handle = makeChannel();
    const bridge = makeBridge({
      sessionShellCommandEnabled: true,
      channelFactory: async () => handle.channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const eventsAbort = new AbortController();
    const { events, done } = collectEvents(
      bridge,
      session.sessionId,
      eventsAbort,
    );
    const caller = new AbortController();

    const pending = bridge.executeShellCommand(
      session.sessionId,
      'sleep 100',
      caller.signal,
      { clientId: session.clientId },
    );
    await vi.waitFor(() => expect(execSignal).toBeDefined());
    caller.abort();
    await expect(pending).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });

    eventsAbort.abort();
    await done;
    const commandEvent = events.find(
      (event) => event.type === 'user_shell_command',
    );
    const executionId = (commandEvent?.data as { executionId: string })
      .executionId;
    expect(
      events.find((event) => event.type === 'user_shell_result')?.data,
    ).toMatchObject({
      exitCode: null,
      aborted: true,
      timedOut: false,
      executionId,
    });
    await bridge.shutdown();
  });
});
