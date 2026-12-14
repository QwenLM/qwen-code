/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShellExecutionService } from '@qwen-code/qwen-code-core';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type { BridgeEvent } from './eventBus.js';

const SHELL_COMMAND_TIMEOUT_MS = 120_000;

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
    });

    abort.abort();
    await done;
    expect(
      events.find((event) => event.type === 'user_shell_result')?.data,
    ).toMatchObject({
      exitCode: null,
      aborted: true,
      timedOut: true,
      executionId: expect.any(String),
    });
    await bridge.shutdown();
  });

  it('publishes timedOut false for a normal completion', async () => {
    let finish!: (value: ReturnType<typeof result>) => void;
    const resultPromise = new Promise<ReturnType<typeof result>>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(ShellExecutionService, 'execute').mockImplementation(async () => ({
      pid: 123,
      result: resultPromise,
    }));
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
      { clientId: session.clientId },
    );
    finish(result('ok\n'));
    await pending;

    abort.abort();
    await done;
    expect(
      events.find((event) => event.type === 'user_shell_result')?.data,
    ).toMatchObject({
      exitCode: 0,
      aborted: false,
      timedOut: false,
    });
    await bridge.shutdown();
  });
});
