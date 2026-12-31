/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ProtocolError,
  type McpSubscription,
} from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LISTEN_FIRST_WAIT_MS,
  LISTEN_MAX_WAIT_MS,
  LISTEN_SETTLED_STREAM_MS,
  McpListenKeeper,
} from './mcp-listen-keeper.js';

type CloseReason = 'local' | 'graceful' | 'remote';

function stream() {
  let end!: (reason: CloseReason) => void;
  const closed = new Promise<CloseReason>((resolve) => {
    end = resolve;
  });
  const subscription = {
    honoredFilter: { toolsListChanged: true },
    closed,
    close: vi.fn(async () => end('local')),
  };
  return {
    subscription: subscription as McpSubscription,
    end,
    ...subscription,
  };
}

function setup() {
  const first = stream();
  const listen = vi.fn<(...args: unknown[]) => Promise<McpSubscription>>();
  let connected = true;
  const host = {
    isConnected: () => connected,
    reopened: vi.fn(),
    refused: vi.fn(),
    lost: vi.fn(),
  };
  const keeper = new McpListenKeeper(
    { listen },
    first.subscription,
    5_000,
    host,
  );
  return {
    first,
    listen,
    host,
    keeper,
    disconnect: () => {
      connected = false;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('McpListenKeeper', () => {
  it.each<CloseReason>(['remote', 'graceful'])(
    'reopens a stream the server ended (%s) with its filter, then reports it',
    async (reason) => {
      const { first, listen, host } = setup();
      listen.mockResolvedValueOnce(stream().subscription);

      first.end(reason);
      await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS - 1);
      expect(listen).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(listen).toHaveBeenCalledWith(
        { toolsListChanged: true },
        { timeout: 5_000 },
      );
      expect(host.reopened).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps reopening the streams it opened, waiting longer each time', async () => {
    const { first, listen, host } = setup();
    const second = stream();
    listen
      .mockResolvedValueOnce(second.subscription)
      .mockResolvedValueOnce(stream().subscription);

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);
    second.end('remote');
    await vi.advanceTimersByTimeAsync(2 * LISTEN_FIRST_WAIT_MS - 1);
    expect(listen).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(listen).toHaveBeenCalledTimes(2);
    expect(host.reopened).toHaveBeenCalledTimes(2);
  });

  it('caps the wait for a server that ends every stream at once', async () => {
    const { first, listen } = setup();
    let end = first.end;
    listen.mockImplementation(async () => {
      const next = stream();
      end = next.end;
      return next.subscription;
    });

    const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (const [i, wait] of waits.entries()) {
      end('remote');
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(listen).toHaveBeenCalledTimes(i);
      await vi.advanceTimersByTimeAsync(1);
      expect(listen).toHaveBeenCalledTimes(i + 1);
    }
  });

  it('starts the waits over after a stream stayed open', async () => {
    const { first, listen } = setup();
    const second = stream();
    listen
      .mockResolvedValueOnce(second.subscription)
      .mockResolvedValueOnce(stream().subscription);

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);
    await vi.advanceTimersByTimeAsync(LISTEN_SETTLED_STREAM_MS);
    second.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);

    expect(listen).toHaveBeenCalledTimes(2);
  });

  it('stops when the server refuses a new stream', async () => {
    const { first, listen, host } = setup();
    const refusal = new ProtocolError(-32603, 'listen streams are off');
    listen.mockRejectedValueOnce(refusal);

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_MAX_WAIT_MS * 3);

    expect(listen).toHaveBeenCalledTimes(1);
    expect(host.refused).toHaveBeenCalledWith(refusal);
    expect(host.lost).not.toHaveBeenCalled();
  });

  it('reports the connection lost after three failed attempts in a row', async () => {
    const { first, listen, host } = setup();
    const errors = [1, 2, 3].map((n) => new TypeError(`fetch failed ${n}`));
    for (const error of errors) listen.mockRejectedValueOnce(error);

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);
    await vi.advanceTimersByTimeAsync(2 * LISTEN_FIRST_WAIT_MS);
    expect(host.lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4 * LISTEN_FIRST_WAIT_MS);

    expect(host.lost).toHaveBeenCalledWith(errors[2]);
    await vi.advanceTimersByTimeAsync(LISTEN_MAX_WAIT_MS * 3);
    expect(listen).toHaveBeenCalledTimes(3);
  });

  it('counts only consecutive failures', async () => {
    const { first, listen, host } = setup();
    const second = stream();
    listen
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(second.subscription)
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new TypeError('fetch failed'));

    // Attempts at 1s, 3s and 7s; the stream then ends at once, so the next
    // waits are 8s and 16s.
    first.end('remote');
    await vi.advanceTimersByTimeAsync(7 * LISTEN_FIRST_WAIT_MS);
    expect(host.reopened).toHaveBeenCalledTimes(1);
    second.end('remote');
    await vi.advanceTimersByTimeAsync(24 * LISTEN_FIRST_WAIT_MS);

    expect(listen).toHaveBeenCalledTimes(5);
    expect(host.lost).not.toHaveBeenCalled();
  });

  it('does nothing while the connection is down', async () => {
    const { first, listen, host, disconnect } = setup();
    listen.mockRejectedValue(new TypeError('fetch failed'));

    disconnect();
    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_MAX_WAIT_MS);

    expect(listen).not.toHaveBeenCalled();
    expect(host.lost).not.toHaveBeenCalled();
  });

  it('ignores a failure that lands after the connection went down', async () => {
    const { first, listen, host, disconnect } = setup();
    let fail!: (error: Error) => void;
    listen.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);
    disconnect();
    fail(new ProtocolError(-32603, 'refused'));
    await vi.advanceTimersByTimeAsync(LISTEN_MAX_WAIT_MS);

    expect(host.refused).not.toHaveBeenCalled();
    expect(host.lost).not.toHaveBeenCalled();
  });

  it('ignores the original stream closing after stop()', async () => {
    const { first, listen, keeper, host } = setup();
    const connected = vi.spyOn(host, 'isConnected');
    keeper.stop();
    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);

    expect(connected).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it('ignores a refusal arriving after stop() while still connected', async () => {
    const { first, listen, keeper, host } = setup();
    listen.mockImplementationOnce(async () => {
      keeper.stop();
      throw new ProtocolError(-32603, 'refused');
    });
    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_MAX_WAIT_MS);

    expect(listen).toHaveBeenCalledOnce();
    expect(host.refused).not.toHaveBeenCalled();
    expect(host.lost).not.toHaveBeenCalled();
  });

  it('stop() cancels a pending reopen', async () => {
    const { first, listen, keeper } = setup();

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS / 2);
    keeper.stop();
    await vi.advanceTimersByTimeAsync(LISTEN_MAX_WAIT_MS);

    expect(listen).not.toHaveBeenCalled();
  });

  it('stop() closes a stream that opens afterwards, and nothing is reported', async () => {
    const { first, listen, host, keeper } = setup();
    const late = stream();
    let open!: (subscription: McpSubscription) => void;
    listen.mockReturnValueOnce(
      new Promise((resolve) => {
        open = resolve;
      }),
    );

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);
    keeper.stop();
    open(late.subscription);
    await vi.advanceTimersByTimeAsync(0);

    expect(late.close).toHaveBeenCalled();
    expect(host.reopened).not.toHaveBeenCalled();
  });

  it("stop() closes the keeper's own stream but leaves the SDK's", async () => {
    const { first, listen, keeper } = setup();
    const second = stream();
    listen.mockResolvedValueOnce(second.subscription);

    first.end('remote');
    await vi.advanceTimersByTimeAsync(LISTEN_FIRST_WAIT_MS);
    keeper.stop();

    expect(second.close).toHaveBeenCalled();
    expect(first.close).not.toHaveBeenCalled();
  });
});
