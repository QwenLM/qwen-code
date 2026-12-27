/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { AcpChannel } from './channel.js';
import {
  raceChannelUnavailable,
  terminateChannel,
} from './channel-transport.js';
import { ProcessRegistry } from './process-registry.js';
import {
  collectedAfterGc,
  makeBridge,
  makeChannel,
  nativeRaceRetainsValues,
  WS_A,
} from '../internal/testUtils.js';
import { SessionAttachmentStore } from '../session/sessionAttachments.js';
import { BridgeChannelClosedError, BridgeTimeoutError } from '../status.js';
import { WorkspaceDrainingError } from '../bridgeErrors.js';

// Runs a few operations in a frame of its own, so nothing but the returned
// WeakRef points at the first result once it returns. The first operation is
// the one that builds the channel's memoised signal.
async function finishOperations(channel: AcpChannel): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let call = 0; call < 3; call++) {
    const result = { call };
    expect(
      await raceChannelUnavailable(
        channel,
        Promise.resolve(result),
        'during test',
      ),
    ).toBe(result);
    first ??= new WeakRef(result);
  }
  return first!;
}

describe('channel transport', () => {
  it('finishes teardown of a Windows channel that exited before termination', async () => {
    const handle = makeChannel();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const child = new EventEmitter() as ChildProcess;
      const tracked = new ProcessRegistry().reserve().attach(child, {
        ownsProcessTree: true,
      });
      const channel = {
        ...handle.channel,
        kill: () => tracked.terminate(),
        killSync: vi.fn(),
      };
      child.emit('spawn');
      child.emit('exit', 0, null);

      await expect(
        terminateChannel(channel, 1000, 'test'),
      ).resolves.toBeUndefined();
      await tracked.registryReleased;
      expect(channel.killSync).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      await handle.channel.kill();
    }
  });

  it('races every operation against a single reaction on channel.exited', async () => {
    const handle = makeChannel();
    const exited: AcpChannel['exited'] = new Promise(() => {});
    const then = exited.then.bind(exited);
    let reactions = 0;
    exited.then = ((...args: Parameters<typeof then>) => {
      reactions += 1;
      return then(...args);
    }) as typeof exited.then;
    const channel: AcpChannel = { ...handle.channel, exited };
    try {
      for (const value of [1, 2, 3]) {
        await expect(
          raceChannelUnavailable(
            channel,
            Promise.resolve(value),
            'during test',
          ),
        ).resolves.toBe(value);
      }
      expect(reactions).toBe(1);
    } finally {
      await handle.channel.kill();
    }
  });

  it('leaves each settled operation collectable while the channel stays open', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const handle = makeChannel();
    try {
      const finished = await finishOperations(handle.channel);
      expect(await collectedAfterGc(finished)).toBe(true);
    } finally {
      await handle.channel.kill();
    }
  });

  it('labels each closed-channel rejection with its own operation', async () => {
    const handle = makeChannel();
    handle.crash();
    const pending = () => new Promise<never>(() => {});
    try {
      const load = raceChannelUnavailable(
        handle.channel,
        pending(),
        'during session/load',
      );
      const cleanup = raceChannelUnavailable(
        handle.channel,
        pending(),
        'during branchSession cleanup',
      );
      await expect(load).rejects.toBeInstanceOf(BridgeChannelClosedError);
      await expect(load).rejects.toMatchObject({
        context: 'during session/load',
      });
      await expect(cleanup).rejects.toMatchObject({
        context: 'during branchSession cleanup',
      });
    } finally {
      await handle.channel.kill();
    }
  });

  it('forces a hanging teardown at the configured deadline and retries it on the next shutdown', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const cleanup = handle.channel.kill;
    let release!: () => void;
    const killing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const kill = vi.fn(() => killing);
    const killSync = vi.fn();
    handle.channel = { ...handle.channel, kill, killSync };
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 40,
    });

    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const shutdown = bridge.shutdown();
      const result = shutdown.catch((error: unknown) => error);
      expect(kill).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(39);
      expect(killSync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      const error = await result;
      expect(error).toBeInstanceOf(BridgeTimeoutError);
      expect(error).toMatchObject({
        label: 'bridge shutdown teardown',
        timeoutMs: 40,
      });
      expect(killSync).toHaveBeenCalledOnce();
      // A channel-only failure is not cached: the next shutdown retries the
      // teardown, and callers joining it share that attempt.
      const retry = bridge.shutdown();
      expect(retry).not.toBe(shutdown);
      expect(bridge.shutdown()).toBe(retry);
      expect(kill).toHaveBeenCalledTimes(2);
      const settled = vi.fn();
      void retry.then(settled, settled);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).not.toHaveBeenCalled();
      release();
      await expect(retry).resolves.toBeUndefined();
      await expect(bridge.closeSession(sessionId)).rejects.toBeInstanceOf(
        WorkspaceDrainingError,
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      await cleanup();
      vi.useRealTimers();
    }
  });

  it.each(['reject', 'throw'])(
    'preserves both failures across a shutdown retry (%s)',
    async (failureMode) => {
      const handle = makeChannel();
      const cleanup = handle.channel.kill;
      const firstKillFailure = new Error('graceful teardown failed');
      const firstForceFailure = new Error('forced teardown failed');
      const retryKillFailure = new Error('graceful teardown failed on retry');
      const retryForceFailure = new Error('forced teardown failed on retry');
      // Each attempt runs kill and then killSync, so only killSync advances it.
      let attempt = 0;
      const kill = vi.fn(() => {
        const failure = attempt === 0 ? firstKillFailure : retryKillFailure;
        if (failureMode === 'throw') throw failure;
        return Promise.reject(failure);
      });
      const killSync = vi.fn(() => {
        throw attempt++ === 0 ? firstForceFailure : retryForceFailure;
      });
      handle.channel = { ...handle.channel, kill, killSync };
      const bridge = makeBridge({ channelFactory: async () => handle.channel });

      try {
        await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const error = await bridge
          .shutdown()
          .catch((reason: unknown) => reason);
        expect(kill).toHaveBeenCalledOnce();
        expect(killSync).toHaveBeenCalledOnce();
        const label = 'ACP channel teardown failed (bridge shutdown)';
        expect(error).toBeInstanceOf(AggregateError);
        expect(error).toMatchObject({
          message: label,
          errors: [firstKillFailure, firstForceFailure],
        });
        // Both stages fail again, each with its own failure: the retried
        // shutdown reports that attempt's failures.
        const retryError = await bridge
          .shutdown()
          .catch((reason: unknown) => reason);
        expect(retryError).not.toBe(error);
        expect(retryError).toBeInstanceOf(AggregateError);
        expect(retryError).toMatchObject({
          message: label,
          errors: [retryKillFailure, retryForceFailure],
        });
        expect(kill).toHaveBeenCalledTimes(2);
        expect(killSync).toHaveBeenCalledTimes(2);
      } finally {
        await cleanup();
      }
    },
  );

  it('replays a shutdown failure that session cleanup caused instead of retrying it', async () => {
    const handle = makeChannel();
    const failure = new Error('attachment cleanup EACCES');
    const close = vi
      .spyOn(SessionAttachmentStore.prototype, 'close')
      .mockRejectedValue(failure);
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = bridge.shutdown();
      await expect(first).rejects.toBe(failure);
      // Session cleanup cannot be replayed: with nothing left to close, the
      // next shutdowns replay the failure instead of running the teardown again.
      expect(bridge.shutdown()).toBe(first);
      await expect(bridge.shutdown()).rejects.toBe(failure);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
    }
  });

  it('replays a shutdown failure that both the channel and session cleanup caused', async () => {
    const handle = makeChannel();
    const channelFailure = new Error('raw exit was not confirmed');
    const cleanupFailure = new Error('attachment cleanup EACCES');
    const shutdownFailure = {
      message: 'ACP bridge shutdown failed',
      errors: [channelFailure, cleanupFailure],
    };
    const kill = vi.fn().mockRejectedValue(channelFailure);
    handle.channel = { ...handle.channel, kill };
    const close = vi
      .spyOn(SessionAttachmentStore.prototype, 'close')
      .mockRejectedValue(cleanupFailure);
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = bridge.shutdown();
      await expect(first).rejects.toMatchObject(shutdownFailure);
      // A failed session cleanup rules out a retry even when the channel
      // teardown failed too: the failure is replayed and the kill is not re-run.
      expect(bridge.shutdown()).toBe(first);
      await expect(bridge.shutdown()).rejects.toMatchObject(shutdownFailure);
      expect(kill).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
    }
  });

  it('maps rejected transport failure to channel-closed before process exit', async () => {
    let rejectTransport!: (error: Error) => void;
    const transportFailed = new Promise<unknown>((_resolve, reject) => {
      rejectTransport = reject;
    });
    let startPrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      startPrompt = resolve;
    });
    let finishPrompt!: (result: { stopReason: 'end_turn' }) => void;
    const promptResult = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      finishPrompt = resolve;
    });
    const handle = makeChannel({
      promptImpl: () => {
        startPrompt();
        return promptResult;
      },
    });
    handle.channel = { ...handle.channel, transportFailed };
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const exited = vi.fn();
    void handle.channel.exited.then(exited);

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const result = bridge
        .sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'wait for transport failure' }],
        })
        .catch((error: unknown) => error);
      await promptStarted;
      rejectTransport(new Error('raw transport failure'));

      const error = await result;
      expect(error).toBeInstanceOf(BridgeChannelClosedError);
      expect(error).toMatchObject({
        context: `mid-request (session ${session.sessionId})`,
      });
      expect(exited).not.toHaveBeenCalled();
      expect(handle.killed).toBe(false);
    } finally {
      finishPrompt({ stopReason: 'end_turn' });
      await bridge.shutdown();
    }
  });
});
