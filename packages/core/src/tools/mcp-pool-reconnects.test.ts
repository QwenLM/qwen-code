/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  InsufficientScopeError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import {
  McpOAuthReauthRequiredError,
  McpOAuthRefreshUnavailableError,
} from '../mcp/silent-oauth-client-provider.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { BudgetExhaustedError } from './mcp-client-manager.js';
import { SETTLED_AFTER_MS } from './mcp-pool-reconnects.js';
import { McpTransportPool } from './mcp-transport-pool.js';

const HTTP = { httpUrl: 'http://127.0.0.1:1/mcp' } as MCPServerConfig;
const STDIO = { command: 'node' } as MCPServerConfig;

const down = () => Promise.reject(new Error('fetch failed: ECONNREFUSED'));

/** A session whose attempts are recorded as seconds since the test started. */
function session(restore: () => Promise<boolean>) {
  const start = Date.now();
  const at: number[] = [];
  return {
    at,
    restore: () => {
      at.push((Date.now() - start) / 1000);
      return restore();
    },
  };
}

describe('McpTransportPool reconnects', () => {
  let pool: McpTransportPool;

  beforeEach(() => {
    vi.useFakeTimers();
    pool = new McpTransportPool({} as Config, {
      workspaceContext: {} as WorkspaceContext,
      debugMode: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tries a remote server without a limit, at most 30 s apart', async () => {
    const { at, restore } = session(down);
    pool.reconnectLater('srv', HTTP, {}, restore);

    await vi.advanceTimersByTimeAsync(121_000);
    expect(at).toEqual([1, 3, 7, 15, 31, 61, 91, 121]);

    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(at).toHaveLength(8 + 120);
  });

  it.each([
    ['a timeout for unpooled-401', new Error('spawn for srv::unpooled-401')],
    ['a timeout for unpooled-403', new Error('spawn for srv::unpooled-403')],
    ['a timeout for status401', new Error('spawn for status401::unpooled-1')],
    [
      'an unavailable login service',
      new McpOAuthRefreshUnavailableError('srv'),
    ],
  ])('retries %s', async (_, error) => {
    const restore = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(true);
    pool.reconnectLater('srv', HTTP, {}, restore);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it('tries a stdio server three times', async () => {
    const { at, restore } = session(down);
    pool.reconnectLater('srv', STDIO, {}, restore);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(at).toEqual([5, 10, 15]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets one session try while the server is down, and the others follow at once', async () => {
    let up = false;
    const sessions = [1, 2, 3].map(() =>
      session(() => (up ? Promise.resolve(true) : down())),
    );
    for (const { restore } of sessions) {
      pool.reconnectLater('srv', HTTP, {}, restore);
    }

    await vi.advanceTimersByTimeAsync(3_000);
    expect(sessions.map(({ at }) => at)).toEqual([[1], [3], []]);

    up = true;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sessions.map(({ at }) => at)).toEqual([[1, 7], [3, 7], [7]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a session with a longer discovery timeout a turn', async () => {
    const short = session(() => Promise.reject(new Error('Timed out')));
    const long = session(() => Promise.resolve(true));
    pool.reconnectLater(
      'srv',
      { ...HTTP, discoveryTimeoutMs: 100 },
      {},
      short.restore,
    );
    pool.reconnectLater('srv', HTTP, {}, long.restore);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(long.at).toEqual([3]);
    expect(short.at).toEqual([1, 3]);
  });

  it.each([
    [503, 403],
    [403, 503],
  ])('stops after concurrent HTTP %i and %i failures', async (a, b) => {
    pool.reconnectLater('srv', HTTP, {}, async () => true);
    for (const status of [a, b]) {
      pool.reconnectLater('srv', HTTP, {}, async () => {
        throw new Error(`HTTP ${status}`);
      });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps trying for a session that failed after another one succeeded', async () => {
    const first = session(() => Promise.resolve(true));
    const replies = [down, () => Promise.resolve(true)];
    const second = session(() => replies.shift()!());
    pool.reconnectLater('srv', HTTP, {}, first.restore);
    pool.reconnectLater('srv', HTTP, {}, second.restore);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(first.at).toEqual([1]);
    expect(second.at).toEqual([1, 3]);
  });

  it('asks the next session when one no longer wants the server', async () => {
    const gone = session(() => Promise.resolve(false));
    const other = session(down);
    pool.reconnectLater('srv', HTTP, {}, gone.restore);
    pool.reconnectLater('srv', HTTP, {}, other.restore);

    await vi.advanceTimersByTimeAsync(3_000);

    expect(gone.at).toEqual([1]);
    expect(other.at).toEqual([1, 3]);
  });

  it('asks a session once, however often it reported the loss', async () => {
    const owner = {};
    const { at, restore } = session(() => Promise.resolve(true));
    pool.reconnectLater('srv', HTTP, owner, restore);
    pool.reconnectLater('srv', HTTP, owner, restore);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(at).toEqual([1]);
  });

  it('keeps servers and configurations apart', async () => {
    const one = session(down);
    const two = session(down);
    pool.reconnectLater('srv', HTTP, {}, one.restore);
    pool.reconnectLater('srv', { ...HTTP, timeout: 1 }, {}, two.restore);

    await vi.advanceTimersByTimeAsync(1_000);

    expect([one.at, two.at]).toEqual([[1], [1]]);
  });

  it.each([
    ['a 401', new Error('Error POSTing to endpoint (HTTP 401)')],
    ['a 403', new Error('Error POSTing to endpoint (HTTP 403)')],
    ['a status without a message', Object.assign(new Error(), { status: 403 })],
    ['an SSE error', Object.assign(new Error(), { code: 401 })],
    [
      'an HTTP error of the MCP client',
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'refused', {
        status: 401,
      }),
    ],
    [
      'missing access rights',
      new InsufficientScopeError({ requiredScope: 'read' }),
    ],
    ['a login that cannot be renewed', new McpOAuthReauthRequiredError('srv')],
    ['a missing login', new UnauthorizedError()],
    ['a budget refusal', new BudgetExhaustedError('srv', 1, 1)],
  ])('stops at %s', async (_, error) => {
    const first = session(() => Promise.reject(error));
    const second = session(down);
    pool.reconnectLater('srv', HTTP, {}, first.restore);
    pool.reconnectLater('srv', HTTP, {}, second.restore);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(first.at).toEqual([1]);
    expect(second.at).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('when a restored connection is lost again', () => {
    /** Reconnects, then loses the connection `upFor` ms after each success. */
    function flapping(cfg: MCPServerConfig, upFor: number, connectMs = 0) {
      const owner = {};
      const flapper = session(async () => {
        if (connectMs) await new Promise((r) => setTimeout(r, connectMs));
        setTimeout(lose, upFor);
        return true;
      });
      const lose = () =>
        pool.reconnectLater('srv', cfg, owner, flapper.restore);
      lose();
      return flapper.at;
    }

    it('stops a stdio server that dies after every start', async () => {
      const at = flapping(STDIO, 1_500);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(at).toEqual([5, 11.5, 18]);
    });

    it('does not count the time a slow server needs to start', async () => {
      const at = flapping(STDIO, 1_500, SETTLED_AFTER_MS);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(at).toHaveLength(3);
    });

    it('starts a new count once the connection has lasted', async () => {
      const at = flapping(HTTP, SETTLED_AFTER_MS);
      await vi.advanceTimersByTimeAsync(95_000);
      expect(at).toEqual([1, 32, 63, 94]);
    });
  });

  it('forgets a session that closes, and stops when none is left', async () => {
    const [a, b] = [{}, {}];
    const first = session(down);
    const second = session(down);
    pool.reconnectLater('srv', HTTP, a, first.restore);
    pool.reconnectLater('srv', HTTP, b, second.restore);
    await vi.advanceTimersByTimeAsync(1_000);

    pool.cancelReconnects(a);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(first.at).toEqual([1]);
    expect(second.at).toEqual([3]);

    pool.cancelReconnects(b);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels one server of a session and keeps the others', async () => {
    const owner = {};
    const one = session(down);
    const two = session(down);
    pool.reconnectLater('one', HTTP, owner, one.restore);
    pool.reconnectLater('two', HTTP, owner, two.restore);

    pool.cancelReconnects(owner, 'one');
    await vi.advanceTimersByTimeAsync(1_000);

    expect([one.at, two.at]).toEqual([[], [1]]);
  });

  it('stops for good when the pool shuts down, also during an attempt', async () => {
    let fail!: (error: Error) => void;
    const running = session(
      () => new Promise<boolean>((_, reject) => (fail = reject)),
    );
    const waiting = session(down);
    pool.reconnectLater('running', HTTP, {}, running.restore);
    await vi.advanceTimersByTimeAsync(1_000);
    pool.reconnectLater('waiting', HTTP, {}, waiting.restore);

    await pool.drainAll({ force: true });
    fail(new Error('Connection closed'));
    pool.reconnectLater('late', HTTP, {}, waiting.restore);
    await vi.advanceTimersByTimeAsync(600_000);

    expect(running.at).toEqual([1]);
    expect(waiting.at).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
