/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  InsufficientScopeError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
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
import { McpLoginRequiredError } from './mcp-errors.js';
import { defaultPoolEntryOptions } from './mcp-pool-entry.js';
import type { ConnectionId } from './mcp-pool-events.js';
import { McpPoolReconnects, SETTLED_AFTER_MS } from './mcp-pool-reconnects.js';
import { McpTransportPool } from './mcp-transport-pool.js';

const warnReconnect = vi.hoisted(() => vi.fn());
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return tag === 'McpPool:Reconnects'
        ? { ...logger, warn: warnReconnect }
        : logger;
    },
  };
});

const ID = 'srv::1' as ConnectionId;
const HTTP = defaultPoolEntryOptions('http');
const STDIO = defaultPoolEntryOptions('stdio');
const REFUSED = new Error('refused');

const down = () => Promise.reject(new Error('fetch failed: ECONNREFUSED'));

let reconnects: McpPoolReconnects;
let start: number;
const now = () => (Date.now() - start) / 1000;

/** A session that records when it was asked to connect, in seconds. */
function session(connect: (owner?: object) => Promise<void>) {
  const at: number[] = [];
  return {
    at,
    connect: (owner?: object) => {
      at.push(now());
      return connect(owner);
    },
  };
}
const up = async (owner?: object) => reconnects.connected(ID, owner);
const wait = (
  connect: (owner?: object) => Promise<void>,
  sessionId = 's',
  backoff = HTTP,
) => {
  const owner = {};
  return reconnects.add(ID, backoff, sessionId, () => connect(owner), owner);
};

beforeEach(() => {
  vi.useFakeTimers();
  start = Date.now();
  reconnects = new McpPoolReconnects((error) => error === REFUSED);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('McpPoolReconnects', () => {
  it('tries a remote server without a limit, at most 30 s apart', async () => {
    const { at, connect } = session(down);
    const pending = wait(connect);

    await vi.advanceTimersByTimeAsync(121_000);
    expect(at).toEqual([1, 3, 7, 15, 31, 61, 91, 121]);

    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(at).toHaveLength(8 + 120);
    expect(pending.waiting).toBe(true);
  });

  it('tries a local server three times', async () => {
    const { at, connect } = session(down);
    const pending = wait(connect, 's', STDIO);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(at).toEqual([5, 10, 15]);
    expect(pending.waiting).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops trying a local server when a late connection fails during its last timed attempt', async () => {
    warnReconnect.mockClear();
    const recovering = session(async (owner) => {
      if (now() < 11) return down();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await up(owner);
    });
    wait(recovering.connect, 'recovering', STDIO);
    await vi.advanceTimersByTimeAsync(11_000);

    reconnects.connected(ID);
    const late = session(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      await down();
    });
    const latePending = wait(late.connect, 'late', STDIO);
    await vi.advanceTimersByTimeAsync(1_000);

    const leader = session(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await down();
    });
    const leaderPending = wait(leader.connect, 'leader', STDIO);
    const other = session(down);
    const otherPending = wait(other.connect, 'other', STDIO);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(recovering.at).toEqual([5, 10, 11]);
    expect(late.at).toEqual([12]);
    expect(leader.at).toEqual([17]);
    expect(other.at).toEqual([]);
    expect(latePending.waiting).toBe(false);
    expect(leaderPending.waiting).toBe(false);
    expect(otherPending.waiting).toBe(false);
    expect(warnReconnect.mock.calls).toEqual([
      [`Gave up on ${ID} after 3 attempts.`],
    ]);
  });

  it('lets one session try while the server is down, and the others follow at once', async () => {
    let isUp = false;
    const sessions = [1, 2, 3].map(() =>
      session((id) => (isUp ? up(id) : down())),
    );
    for (const { connect } of sessions) wait(connect);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(sessions.map(({ at }) => at)).toEqual([[1], [3], []]);

    isUp = true;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sessions.map(({ at }) => at)).toEqual([[1, 7], [3, 7], [7]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let one slow follower hold up the others', async () => {
    const slow = session(() => new Promise(() => {}));
    const other = session(up);
    wait(up);
    wait(slow.connect);
    wait(other.connect);

    await vi.advanceTimersByTimeAsync(1_000);

    expect([slow.at, other.at]).toEqual([[1], [1]]);
  });

  it('keeps trying for a session that failed after another one succeeded', async () => {
    const first = session(up);
    const replies = [down, up];
    const second = session((id) => replies.shift()!(id));
    wait(first.connect);
    wait(second.connect);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(first.at).toEqual([1]);
    expect(second.at).toEqual([1, 3]);
  });

  it('makes one attempt at a time, whoever joins meanwhile', async () => {
    const slow = session(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('timed out')), 20_000);
        }),
    );
    const joining = session(down);
    wait(slow.connect);
    await vi.advanceTimersByTimeAsync(2_000);
    wait(joining.connect);

    await vi.advanceTimersByTimeAsync(20_000);
    expect([slow.at, joining.at]).toEqual([[1], []]);
    await vi.advanceTimersByTimeAsync(25_000);
    expect([slow.at, joining.at]).toEqual([[1, 23], [47]]);
  });

  it('asks the next session when one no longer wants the server', async () => {
    const gone = session(async () => {});
    const other = session(down);
    const pending = wait(gone.connect);
    wait(other.connect);

    await vi.advanceTimersByTimeAsync(3_000);

    expect(gone.at).toEqual([1]);
    expect(pending.waiting).toBe(false);
    expect(other.at).toEqual([1, 3]);
  });

  it('keeps connection identities apart', async () => {
    const one = session(down);
    const two = session(down);
    wait(one.connect);
    await vi.advanceTimersByTimeAsync(500);
    reconnects.add('srv::2' as ConnectionId, HTTP, 's', two.connect);

    await vi.advanceTimersByTimeAsync(1_000);

    expect([one.at, two.at]).toEqual([[1], [1.5]]);
  });

  describe('when a session connects by itself', () => {
    it('brings the waiting sessions along at once', async () => {
      let isUp = false;
      const waiting = session((id) => (isUp ? up(id) : down()));
      wait(waiting.connect);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(waiting.at).toEqual([1, 3, 7, 15, 31]);

      isUp = true;
      reconnects.connected(ID);
      await vi.advanceTimersByTimeAsync(0);

      expect(waiting.at).toEqual([1, 3, 7, 15, 31, 40]);
    });

    it('brings them along after an attempt that was failing meanwhile', async () => {
      let fail!: (error: Error) => void;
      const replies = [
        () => new Promise<void>((_, reject) => (fail = reject)),
        up,
      ];
      const waiting = session((id) => replies.shift()!(id));
      wait(waiting.connect);
      await vi.advanceTimersByTimeAsync(1_000);

      reconnects.connected(ID);
      fail(new Error('timed out'));
      await vi.advanceTimersByTimeAsync(0);

      expect(waiting.at).toEqual([1, 1]);
    });

    it('asks a waiting session once, however long that takes', async () => {
      const slow = session(async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 40_000));
        await up(id);
      });
      wait(slow.connect);

      reconnects.connected(ID);
      reconnects.connected(ID);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(slow.at).toEqual([0]);
    });

    it('does not ask the session that connected', async () => {
      const own = session(up);
      const owner = {};
      reconnects.add(ID, HTTP, 's', own.connect, owner);

      reconnects.connected(ID, owner);
      await vi.advanceTimersByTimeAsync(0);

      expect(own.at).toEqual([]);
    });

    it('brings along a session that joins while another one follows', async () => {
      const at: Record<string, number> = {};
      const slowly = (name: string) => async (owner?: object) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        at[name] = now();
        await up(owner);
      };
      wait(slowly('leads'));
      wait(slowly('follows'));
      await vi.advanceTimersByTimeAsync(1_150);
      expect(at).toEqual({ leads: 1.1 });
      wait(slowly('joins'));

      await vi.advanceTimersByTimeAsync(60_000);

      expect(at).toEqual({ leads: 1.1, follows: 1.2, joins: 1.3 });
    });

    it('keeps a failed follower on schedule while a late follower connects', async () => {
      const replies = [down, up];
      const retrying = session((owner) => replies.shift()!(owner));
      wait(up);
      wait(async (owner) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await up(owner);
      });
      wait(retrying.connect);
      await vi.advanceTimersByTimeAsync(1_100);

      const late = wait(async (owner) => {
        await new Promise((resolve) => setTimeout(resolve, 35_000));
        await up(owner);
      });
      await vi.advanceTimersByTimeAsync(2_100);

      expect(retrying.at).toEqual([1, 3.2]);
      expect(late.waiting).toBe(true);
      await vi.advanceTimersByTimeAsync(35_000);
      expect(late.waiting).toBe(false);
    });

    it.each([true, false])(
      'lets an earlier follower reconnect when the late attempt ends (success: %s)',
      async (lateSucceeds) => {
        let available = false;
        const retrying = session((owner) => (available ? up(owner) : down()));
        wait(up);
        wait(async (owner) => {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          await up(owner);
        });
        const pending = wait(retrying.connect);
        await vi.advanceTimersByTimeAsync(2_000);

        wait(async (owner) => {
          await new Promise((resolve) => setTimeout(resolve, 18_000));
          available = true;
          await (lateSucceeds ? up(owner) : down());
        });
        await vi.advanceTimersByTimeAsync(19_000);

        expect(retrying.at).toEqual([1, 5, 9, 17, 21]);
        expect(pending.waiting).toBe(false);
      },
    );

    it('lets an earlier follower retry when the late attempt fails during another timed attempt', async () => {
      let available = false;
      const retrying = session((owner) => (available ? up(owner) : down()));
      const leader = session(async () => {
        if (now() === 9) await new Promise(() => {});
        await down();
      });
      wait(up);
      wait(async (owner) => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        await up(owner);
      });
      const pending = wait(retrying.connect);
      wait(leader.connect);
      await vi.advanceTimersByTimeAsync(2_000);

      wait(async () => {
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        available = true;
        await down();
      });
      await vi.advanceTimersByTimeAsync(8_000);

      expect(retrying.at).toEqual([1, 5, 10]);
      expect(leader.at).toEqual([1, 9]);
      expect(pending.waiting).toBe(false);
    });

    it.each([
      [1_000, false, [1, 5, 9, 17, 21], 21],
      [2_000, true, [1, 5, 9, 17], 21],
      [5_000, false, [1, 5, 9, 17, 22], 22],
    ] as const)(
      'lets the late follower reconnect when the timed attempt takes %i ms (success: %s)',
      async (duration, succeeds, leaderAttempts, followerRetryAt) => {
        let available = false;
        const retrying = session(async (owner) => {
          if (now() === 17) {
            await new Promise((resolve) => setTimeout(resolve, duration));
            return succeeds ? up(owner) : down();
          }
          return available ? up(owner) : down();
        });
        wait(up);
        wait(async (owner) => {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          await up(owner);
        });
        const pending = wait(retrying.connect);
        await vi.advanceTimersByTimeAsync(2_000);

        const late = session(async (owner) => {
          if (available) return up(owner);
          await new Promise((resolve) => setTimeout(resolve, 18_000));
          available = true;
          await down();
        });
        const latePending = wait(late.connect);
        await vi.advanceTimersByTimeAsync(20_000);

        expect(retrying.at).toEqual(leaderAttempts);
        expect(late.at).toEqual([3, followerRetryAt]);
        expect(pending.waiting).toBe(false);
        expect(latePending.waiting).toBe(false);
      },
    );

    it.each([
      [0, 9_000],
      [4_000, 10_001],
    ])(
      'keeps the next scheduled retry when an immediate attempt takes %i ms to fail',
      async (failureDelay, retryAt) => {
        const retrying = session(async (owner) => {
          if (now() === 6) {
            if (failureDelay)
              await new Promise((resolve) => setTimeout(resolve, failureDelay));
            return down();
          }
          return now() >= 6.5 ? up(owner) : down();
        });
        wait(up);
        wait(async (owner) => {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          await up(owner);
        });
        const pending = wait(retrying.connect);
        await vi.advanceTimersByTimeAsync(2_000);

        wait(async (owner) => {
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          await up(owner);
        });
        await vi.advanceTimersByTimeAsync(retryAt - 2_000);

        expect(retrying.at).toEqual([1, 5, 6, retryAt / 1000]);
        expect(pending.waiting).toBe(false);
      },
    );

    it('brings along a late session again after the next loss', async () => {
      const owners = [{}, {}, {}];
      for (const from of [0, 10]) {
        const at: number[] = [];
        const lose = (owner: object) =>
          reconnects.add(
            ID,
            STDIO,
            's',
            async () => {
              await new Promise((resolve) => setTimeout(resolve, 100));
              at.push(now());
              await up(owner);
            },
            owner,
          );
        lose(owners[0]!);
        lose(owners[1]!);
        await vi.advanceTimersByTimeAsync(5_150);
        lose(owners[2]!);
        await vi.advanceTimersByTimeAsync(4_850);

        expect(at).toEqual([from + 5.1, from + 5.2, from + 5.3]);
        // Connects by itself while nobody waits.
        reconnects.connected(ID, owners[2]);
      }
    });

    it.each([
      // Its turn is two seconds after the last follower ended.
      ['waits for its turn when another follower connects', false, [1, 4]],
      ['follows again when a session connects by itself', true, [1, 1.5, 4]],
    ])('a session that failed to follow %s', async (_, byItself, at) => {
      const failing = session(down);
      wait(up);
      wait(failing.connect);
      wait(async (owner) => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await up(owner);
      });
      await vi.advanceTimersByTimeAsync(1_500);

      if (byItself) reconnects.connected(ID, {});
      await vi.advanceTimersByTimeAsync(3_000);

      expect(failing.at).toEqual(at);
    });

    it('does not repeat an attempt at once because others in it succeeded', async () => {
      const failing = session(down);
      wait(up);
      wait(failing.connect);
      wait(up);

      await vi.advanceTimersByTimeAsync(2_900);

      expect(failing.at).toEqual([1]);
    });

    it.each([false, true])(
      'lets other waiters follow independently of a slow leader (started: %s)',
      async (started) => {
        let finish!: () => void;
        const slow = session(
          () => new Promise<void>((resolve) => (finish = resolve)),
        );
        const other = session(up);
        wait(slow.connect);
        wait(other.connect);
        if (started) await vi.advanceTimersByTimeAsync(1_000);

        reconnects.connected(ID);
        await vi.advanceTimersByTimeAsync(0);

        expect(slow.at).toEqual([started ? 1 : 0]);
        expect(other.at).toEqual([started ? 1 : 0]);
        finish();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(slow.at).toHaveLength(1);
        expect(other.at).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });

  it.each([
    ['the first', [REFUSED]],
    ['a later', [undefined, REFUSED]],
    ['one of several', [undefined, new Error('503'), REFUSED]],
    [
      'one of several, in another order',
      [undefined, REFUSED, new Error('503')],
    ],
  ])('ends for all sessions when %s is refused', async (_, results) => {
    const sessions = results.map((error) =>
      session((id) => (error ? Promise.reject(error) : up(id))),
    );
    const pending = sessions.map(({ connect }) => wait(connect));

    await vi.advanceTimersByTimeAsync(600_000);

    expect(sessions.map(({ at }) => at)).toEqual(results.map(() => [1]));
    expect(pending.every(({ waiting }) => !waiting)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('when a connection is lost again', () => {
    /** Reconnects, then loses the connection `upFor` ms after each success. */
    function flapping(backoff: typeof HTTP, upFor: number, connectMs = 0) {
      const flapper = session(async (id) => {
        if (connectMs) await new Promise((r) => setTimeout(r, connectMs));
        await up(id);
        setTimeout(lose, upFor);
      });
      const lose = () => wait(flapper.connect, 's', backoff);
      lose();
      return flapper.at;
    }

    it('stops for a local server that dies after every start', async () => {
      const at = flapping(STDIO, 1_500);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(at).toEqual([5, 11.5, 18]);
    });

    it.each([
      [2, 8],
      [3, 12],
    ])(
      'keeps its distance to a server that drops %i sessions in turn',
      async (count, asked) => {
        const at: number[] = [];
        for (const owner of Array.from({ length: count }, () => ({}))) {
          const lose = () =>
            reconnects.add(
              ID,
              HTTP,
              's',
              async () => {
                at.push(now());
                await new Promise((resolve) => setTimeout(resolve, 10));
                await up(owner);
                setTimeout(lose, 1);
              },
              owner,
            );
          lose();
        }

        await vi.advanceTimersByTimeAsync(20_000);

        // Every session, after 1, 2, 4 and 8 seconds.
        expect(at).toHaveLength(asked);
      },
    );

    it('does not count the time a slow server needs to start', async () => {
      const at = flapping(STDIO, 1_500, SETTLED_AFTER_MS);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(at).toHaveLength(3);
    });

    it.each([
      ['remote', HTTP, 1, 95_000],
      ['local', STDIO, 5, 180_000],
    ])(
      'starts a new count once a %s connection has lasted',
      async (_, backoff, delay, time) => {
        const at = flapping(backoff, SETTLED_AFTER_MS);
        await vi.advanceTimersByTimeAsync(time);
        expect(at.length).toBeGreaterThan(3);
        expect(at.slice(0, 4)).toEqual(
          [0, 1, 2, 3].map((n) => delay + n * (30 + delay)),
        );
      },
    );
  });

  describe('sessions that leave', () => {
    it('are not asked again, and the last one ends the attempts', async () => {
      const [first, second, third] = [1, 2, 3].map(() => session(down));
      const pending = wait(first!.connect, 'a');
      wait(second!.connect, 'b');
      wait(third!.connect, 'b');
      await vi.advanceTimersByTimeAsync(1_000);

      pending.cancel();
      expect(pending.waiting).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect([first!.at, second!.at]).toEqual([[1], [3]]);

      reconnects.releaseSession('b');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(third!.at).toEqual([]);
    });

    it('do not take the later wait of the same session with them', async () => {
      let end!: () => void;
      const old = wait(
        () => new Promise<void>((resolve) => (end = resolve)),
        's',
        STDIO,
      );
      await vi.advanceTimersByTimeAsync(5_000);

      old.cancel();
      const again = session(down);
      const pending = wait(again.connect, 's', STDIO);
      end();
      old.cancel();
      expect(pending.waiting).toBe(true);
      await vi.advanceTimersByTimeAsync(600_000);

      // The running attempt goes on with it, and counts.
      expect(again.at).toEqual([5, 10, 15]);
    });
  });

  it.each([
    ['stopped', () => reconnects.stop()],
    ['refused elsewhere', () => reconnects.cancel(ID)],
  ])('leaves no timer when it is %s', (_, end) => {
    const pending = wait(down);
    end();
    expect(pending.waiting).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['succeeds', 'fails'])(
    'stops for good, also when an attempt %s afterwards',
    async (how) => {
      let end!: () => void;
      const running = session(
        () =>
          new Promise<void>((resolve, reject) => {
            end = () => {
              reconnects.connected(ID);
              if (how === 'succeeds') resolve();
              else reject(new Error('Connection closed'));
            };
          }),
      );
      const waiting = session(up);
      wait(running.connect);
      wait(waiting.connect);
      await vi.advanceTimersByTimeAsync(1_000);

      reconnects.stop();
      end();
      const late = wait(waiting.connect);
      await vi.advanceTimersByTimeAsync(600_000);

      expect(running.at).toEqual([1]);
      expect(waiting.at).toEqual([]);
      expect(late.waiting).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe('McpTransportPool.reconnectLater', () => {
  const http = { httpUrl: 'http://127.0.0.1:1/mcp' } as MCPServerConfig;
  let pool: McpTransportPool;

  beforeEach(() => {
    pool = new McpTransportPool({} as Config, {
      workspaceContext: {} as WorkspaceContext,
      debugMode: false,
    });
  });

  it.each([
    ['HTTP', http, [1, 3, 7, 15, 31]],
    ['SSE', { url: 'http://127.0.0.1:1/sse' }, [1, 3, 7, 15, 31]],
    ['HTTP with a command', { ...http, command: 'node' }, [1, 3, 7, 15, 31]],
    ['stdio', { command: 'node' }, [5, 10, 15]],
    // The command is what is started for this one.
    ['stdio with tcp', { command: 'node', tcp: 'localhost:9' }, [5, 10, 15]],
  ])('uses the delays of %s', async (_, config, delays) => {
    const { at, connect } = session(down);
    pool.reconnectLater(ID, config as MCPServerConfig, 's', connect);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(at).toEqual(delays);
  });

  it.each([
    [
      'an HTTP 401',
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'refused', {
        status: 401,
      }),
    ],
    [
      'an HTTP 403',
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'refused', {
        status: 403,
      }),
    ],
    [
      'an SSE stream that is refused',
      new SseError(401, 'Non-200 status code (401)', {} as never),
    ],
    [
      'an SSE request that is refused',
      new Error('Error POSTing to endpoint (HTTP 403): no'),
    ],
    [
      'missing access rights',
      new InsufficientScopeError({ requiredScope: 'read' }),
    ],
    ['a login that cannot be renewed', new McpOAuthReauthRequiredError('srv')],
    ['a missing login', new McpLoginRequiredError('sign in')],
    ['a missing token', new UnauthorizedError()],
    ['a full budget', new BudgetExhaustedError('srv', 1, 1)],
  ])('ends at %s', async (_, error) => {
    const { at, connect } = session(() => Promise.reject(error));
    pool.reconnectLater(ID, http, 's', connect);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(at).toEqual([1]);
  });

  it.each([
    ['a timeout of connection 401', new Error('spawn for srv::unpooled-401')],
    ['a timeout of connection 403', new Error('spawn for srv::unpooled-403')],
    ['a server named after a status', new Error('HTTP 401 server: timed out')],
    [
      'an authorization server that is down',
      new McpOAuthRefreshUnavailableError('srv'),
    ],
    [
      'an HTTP 503',
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, '403', {
        status: 503,
      }),
    ],
  ])('goes on after %s', async (_, error) => {
    const { at, connect } = session(() => Promise.reject(error));
    pool.reconnectLater(ID, http, 's', connect);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(at).toEqual([1, 3]);
  });

  it('ends for a session that is released and when the pool shuts down', async () => {
    const released = session(down);
    const other = session(down);
    pool.reconnectLater(ID, http, 'released', released.connect);
    pool.reconnectLater(ID, http, 'other', other.connect);

    pool.releaseSession('released');
    await vi.advanceTimersByTimeAsync(1_000);
    expect([released.at, other.at]).toEqual([[], [1]]);

    await pool.drainAll({ force: true });
    pool.reconnectLater(ID, http, 'late', released.connect);
    await vi.advanceTimersByTimeAsync(600_000);
    expect([released.at, other.at]).toEqual([[], [1]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
