/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';
import type { DwsImMessage } from './dws-client.js';
import { DwsEventProcessError } from './dws-event-stream.js';
import { DWS_EVENT_STABLE_RESET_MS } from './dws-protocol.js';
import {
  ManagedDwsAdapter,
  type ManagedDwsAdapterDeps,
} from './managed-dws-adapter.js';

function makeDwsMessage(overrides: Partial<DwsImMessage> = {}): DwsImMessage {
  return {
    type: 'user_im_message_receive_o2o_all',
    eventId: 'evt-1',
    messageId: 'msg-1',
    conversationId: 'cid-1',
    content: 'hello dws',
    senderId: 'ding-alice',
    senderName: 'Alice',
    ...overrides,
  };
}

describe('ManagedDwsAdapter reconnect backoff', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'dws-reconnect-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'dws-reconnect-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function setup(
    options: {
      reconnectBaseDelayMs?: number;
      reconnectMaxDelayMs?: number;
      now?: () => number;
    } = {},
  ) {
    const admitted: ManagedInboundEvent[] = [];
    const logs: string[] = [];
    let push: ((msg: DwsImMessage) => void) | undefined;
    let pushError: ((err: Error) => void) | undefined;
    let closeCurrentStream: (() => void) | undefined;
    let subscribeCount = 0;

    const plane: ManagedChannelControlPlane = {
      destinationKey: 'cp|t1|work|a1|w1|.',
      register: async () => {},
      disconnect: async () => {},
      submitInbound: async (event) => {
        admitted.push(event);
        return {
          inputId: `in-${event.platformEventId}`,
          sessionId: 'sess-1',
          replayed: false,
        };
      },
      claimDeliveries: async () => [],
      receipt: async () => ({ state: 'delivered' }),
    };

    const deps: ManagedDwsAdapterDeps = {
      createClient: () => ({
        assertCompatible: async () => {},
        assertAuthenticated: async () => ({
          profile: 'corp-a',
          selfSenderIds: ['ding-self'],
        }),
        subscribeToIm: async (_source, onMessage, onError) => {
          subscribeCount += 1;
          push = (msg) => {
            void onMessage(msg);
          };
          pushError = onError;
          let resolveClosed!: () => void;
          const closed = new Promise<void>((resolve) => {
            resolveClosed = resolve;
          });
          closeCurrentStream = () => resolveClosed();
          return {
            stop: () => {
              resolveClosed();
            },
            closed,
          };
        },
      }),
      sendMessage: async () => {},
      lock: async () => async () => {},
      now: options.now ?? (() => 1_700_000_000_000),
      log: (line) => logs.push(line),
      reconnectBaseDelayMs: options.reconnectBaseDelayMs,
      reconnectMaxDelayMs: options.reconnectMaxDelayMs,
    };

    const adapter = new ManagedDwsAdapter({
      name: 'work',
      cwd,
      config: {
        type: 'dws',
        profile: 'corp-a',
        allowedUsers: ['ding-alice'],
      },
      controlPlane: plane,
      deps,
      pollLoop: false,
    });

    return {
      adapter,
      admitted,
      logs,
      push: (m: DwsImMessage) => push!(m),
      pushError: (e: Error) => pushError!(e),
      closeStream: () => closeCurrentStream!(),
      getSubscribeCount: () => subscribeCount,
    };
  }

  it('reconnects direct event stream with backoff after disconnect and clears timer on disconnect()', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, admitted, push, closeStream, getSubscribeCount } = setup(
        { reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200 },
      );
      await adapter.connect();
      expect(getSubscribeCount()).toBe(1);

      // Unexpected stream closure schedules reconnect
      closeStream();
      await vi.advanceTimersByTimeAsync(60);
      expect(getSubscribeCount()).toBe(2);

      // New messages arrive on the reconnected stream
      push(makeDwsMessage({ eventId: 'after-reconnect', content: 'back' }));
      await adapter.tick();
      expect(admitted.map((e) => e.platformEventId)).toEqual([
        'dws:after-reconnect',
      ]);

      // Close again, then disconnect() before backoff fires -> timer cancelled
      closeStream();
      await Promise.resolve();
      await adapter.disconnect();
      await vi.advanceTimersByTimeAsync(500);
      expect(getSubscribeCount()).toBe(2);

      // Non-retryable stream error does not reconnect
      const second = setup({
        reconnectBaseDelayMs: 50,
        reconnectMaxDelayMs: 200,
      });
      await second.adapter.connect();
      second.pushError(new DwsEventProcessError('denied', false));
      second.closeStream();
      await vi.advanceTimersByTimeAsync(500);
      expect(second.getSubscribeCount()).toBe(1);
      await second.adapter.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('grows reconnect backoff exponentially when subscriptions exit right after ready without delivering a message, and resets after a message', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_700_000_000_000;
      const ctx = setup({
        reconnectBaseDelayMs: 8,
        reconnectMaxDelayMs: 64,
        now: () => clock,
      });
      await ctx.adapter.connect();
      expect(ctx.getSubscribeCount()).toBe(1);

      const delays: number[] = [];
      const extractLastDelay = () => {
        const line = [...ctx.logs]
          .reverse()
          .find((l) => l.includes('reconnecting in '));
        const match = line?.match(/reconnecting in (\d+)ms/);
        return match ? Number(match[1]) : -1;
      };

      // Four immediate ready -> exit cycles without messages: 8, 16, 32, 64 ms
      for (const expectedDelay of [8, 16, 32, 64]) {
        ctx.closeStream();
        await Promise.resolve();
        delays.push(extractLastDelay());
        clock += expectedDelay;
        await vi.advanceTimersByTimeAsync(expectedDelay);
      }
      expect(delays).toEqual([8, 16, 32, 64]);
      expect(ctx.getSubscribeCount()).toBe(5);

      // Receive one message -> backoff resets to 8 ms on next disconnect
      ctx.push(makeDwsMessage({ eventId: 'e-healthy', content: 'ok' }));
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(8);

      await ctx.adapter.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors the server retryAfterMs floor and resets backoff after a stable stream close', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_700_000_000_000;
      const ctx = setup({
        reconnectBaseDelayMs: 8,
        reconnectMaxDelayMs: 64,
        now: () => clock,
      });
      await ctx.adapter.connect();
      const extractLastDelay = () => {
        const line = [...ctx.logs]
          .reverse()
          .find((l) => l.includes('reconnecting in '));
        const match = line?.match(/reconnecting in (\d+)ms/);
        return match ? Number(match[1]) : -1;
      };

      // Server-supplied retry hint raises the floor above the 8 ms base.
      ctx.pushError(new DwsEventProcessError('rate limited', true, 40));
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(40);
      clock += 40;
      await vi.advanceTimersByTimeAsync(40);
      expect(ctx.getSubscribeCount()).toBe(2);

      // Immediate close again doubles from the base (attempt 1): 8 * 2 = 16 ms.
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(16);
      clock += 16;
      await vi.advanceTimersByTimeAsync(16);
      expect(ctx.getSubscribeCount()).toBe(3);

      // A stream that stayed up for DWS_EVENT_STABLE_RESET_MS resets backoff to 8 ms.
      clock += DWS_EVENT_STABLE_RESET_MS;
      ctx.closeStream();
      await Promise.resolve();
      expect(extractLastDelay()).toBe(8);

      await ctx.adapter.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});
