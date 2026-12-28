/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// How sessions get a server back that they lost or could not reach, over the
// real pool, budget, managers and registries and a faked MCP SDK client.

import * as GenAiLib from '@google/genai';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import type { LlmClient } from '../core/client.js';
import { McpEventSubscriptions } from '../mcp/events/event-subscriptions.js';
import { MonitorRegistry } from '../services/monitorRegistry.js';
import {
  fake,
  fakeMcpToTool,
  holdConnect,
  resetFake,
  type FakeConnection,
} from '../test-utils/mcp-fake-sdk.js';
import {
  add,
  entriesOf,
  http,
  openTargets,
  remove,
  runningProcesses,
  sdk,
  settle,
  stdio,
  toolsOf,
  world,
  type Session,
} from '../test-utils/mcp-pool-world.js';
import { MCPServerStatus, type McpEventsConnection } from './mcp-client.js';
import { McpLoginRequiredError } from './mcp-errors.js';
import { connectionIdOf } from './mcp-pool-key.js';
import {
  addMCPStatusChangeListener,
  getMCPServerStatus,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
} from './mcp-status.js';

vi.mock('@modelcontextprotocol/client', async (importOriginal) =>
  (await import('../test-utils/mcp-fake-sdk.js')).fakeClientModule(
    importOriginal,
  ),
);
vi.mock('@modelcontextprotocol/client/stdio', async () =>
  (await import('../test-utils/mcp-fake-sdk.js')).fakeStdioModule(),
);
vi.mock('../mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({ getCredentials: async () => null })),
}));
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mcpToTool: vi.fn(),
}));

const DELAY = 5;
/** Longer than any test waits: only what does not wait for a timer happens. */
const NEVER = 60_000;
const refused = () => new McpLoginRequiredError('sign in first');

/** Long enough for several attempts. */
const later = async () => {
  await new Promise((resolve) => setTimeout(resolve, 6 * DELAY));
  await settle();
};
const eventually = (expected: () => void) =>
  vi.waitFor(expected, { timeout: 5_000 });
const discover = (session: Session) =>
  session.manager.discoverAllMcpToolsIncremental(session.config);
/** Sessions that are connected to `server` under the name `srv`. */
const connected = async (
  { open }: ReturnType<typeof world>,
  server: MCPServerConfig,
  ids = ['a', 'b'],
) => {
  const sessions = ids.map((id) => open(id, { srv: server }));
  await Promise.all(sessions.map(discover));
  return sessions;
};
const drop = (target: string, how: 'fails' | 'closes' = 'fails') => {
  for (const connection of [...fake.live]) {
    if (connection.target !== target) continue;
    if (how === 'fails') connection.drop?.(false);
    else connection.hangUp?.();
  }
};
const unreachable = new Map<string, boolean | Error>();
const down = (target: string, error: boolean | Error = true) => {
  unreachable.set(target, error);
  drop(target);
};
const up = (target: string) => unreachable.delete(target);

beforeEach(() => {
  resetFake();
  unreachable.clear();
  fake.plan = (target) => ({
    ticks: 0,
    fail: unreachable.get(target) ?? false,
  });
  vi.mocked(GenAiLib.mcpToTool).mockImplementation(
    fakeMcpToTool as unknown as typeof GenAiLib.mcpToTool,
  );
  // The probe for a login of a server that could not be reached.
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch failed'));
});

afterEach(() => {
  for (const name of ['srv', 'other']) removeMCPServerStatus(name);
  vi.restoreAllMocks();
});

describe('a server whose connection is lost', () => {
  it.each(['fails', 'closes'] as const)(
    'comes back in every session when a shared process %s',
    async (how) => {
      const w = world({ reconnectDelayMs: DELAY });
      const [a, b] = await connected(w, stdio('one'));

      drop('one', how);
      expect([toolsOf(a!), toolsOf(b!)]).toEqual([[], []]);
      expect(getMCPServerStatus('srv')).toBe(MCPServerStatus.DISCONNECTED);
      await later();

      expect([toolsOf(a!), toolsOf(b!)]).toEqual([['one_v0'], ['one_v0']]);
      expect(getMCPServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
      expect(fake.connects).toEqual(['one', 'one']);
      expect(fake.closes).toEqual(['one']);
      expect(runningProcesses()).toEqual(['one']);
      const tool = a!.registry
        .getAllTools()
        .find((t) => t.name.includes('one'));
      const result = await tool!
        .build({})
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
    },
  );

  it('comes back after an outage, with one connection per session', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a, b] = await connected(w, http('far'));

    down('far');
    await eventually(() => expect(fake.connects.length).toBeGreaterThan(4));
    expect(openTargets()).toEqual([]);
    up('far');
    await eventually(() =>
      expect([toolsOf(a!), toolsOf(b!)]).toEqual([['far_v0'], ['far_v0']]),
    );
    expect(openTargets()).toEqual(['far', 'far']);
    const reached = fake.connects.length;
    await later();
    expect(fake.connects).toHaveLength(reached);
  });

  it.each<[string, () => Promise<void>]>([
    ['fails', () => Promise.reject(new Error('no chat'))],
    ['hangs', () => new Promise(() => {})],
  ])(
    'is announced to the model of every session, also if that %s',
    async (_, end) => {
      const w = world({ reconnectDelayMs: DELAY });
      const sessions = await connected(w, http('far'));
      const seen: string[][] = [];
      for (const session of sessions) {
        vi.spyOn(session.config, 'getLlmClient').mockReturnValue({
          setTools: () => {
            seen.push(toolsOf(session));
            return end();
          },
        } as unknown as LlmClient);
      }

      down('far');
      await later();
      expect(seen).toEqual([]);
      up('far');
      await eventually(() => expect(seen).toEqual([['far_v0'], ['far_v0']]));
      const { length } = fake.connects;
      await later();

      expect(fake.connects).toHaveLength(length);
      expect(seen).toHaveLength(2);

      drop('far');
      await eventually(() => expect(seen).toHaveLength(4));
    },
  );

  it('is not hurried when it drops every session right after connecting', async () => {
    const w = world({ reconnectDelayMs: 100 });
    await connected(w, http('far'));
    const acquire = w.pool.acquire.bind(w.pool);
    vi.spyOn(w.pool, 'acquire').mockImplementation(async (...args) => {
      const lease = await acquire(...args);
      const own = lease.client.getDirectClient() as unknown as FakeConnection;
      setImmediate(() => own.drop?.(false));
      return lease;
    });
    fake.plan = () => ({ ticks: 5, fail: false });
    try {
      drop('far');
      await new Promise((resolve) => setTimeout(resolve, 250));

      // Both sessions once at first, and once after each delay.
      expect(fake.connects.length).toBeGreaterThan(2);
      expect(fake.connects.length).toBeLessThanOrEqual(6);
    } finally {
      await w.pool.drainAll({ force: true });
    }
  });

  it('comes back with the filters the session has by then', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const config = { ...http('far') } as MCPServerConfig;
    const [a, b] = await connected(w, config);
    down('far');
    vi.spyOn(a!.config, 'getMcpServers').mockReturnValue({
      srv: { ...config, excludeTools: ['far_v0'] } as MCPServerConfig,
    });
    up('far');
    await later();

    expect([toolsOf(a!), toolsOf(b!)]).toEqual([[], ['far_v0']]);
    expect(a!.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
  });

  it('is tried again when its process ends while it lists its tools', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a, b] = await connected(w, stdio('one'));

    fake.hangsUp.add('one');
    drop('one');

    await eventually(() =>
      expect(fake.connects).toEqual(['one', 'one', 'one']),
    );
    await later();
    expect([toolsOf(a!), toolsOf(b!)]).toEqual([['one_v0'], ['one_v0']]);
    expect(runningProcesses()).toEqual(['one']);
  });

  it('is given up when a process does not start three times', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a] = await connected(w, stdio('one'));

    down('one');
    await eventually(() => expect(fake.connects).toHaveLength(1 + 3));

    up('one');
    await later();
    expect(toolsOf(a!)).toEqual([]);
    await a!.manager.restorePooledConnection('srv');
    expect(toolsOf(a!)).toEqual(['one_v0']);
  });

  it('comes back however often someone reconnected it by hand', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a] = await connected(w, stdio('one'), ['a']);

    for (let i = 0; i < 4; i++) {
      drop('one');
      await a!.manager.restorePooledConnection('srv');
      expect(toolsOf(a!)).toEqual(['one_v0']);
      await later();
    }
    drop('one');
    await later();

    expect(toolsOf(a!)).toEqual(['one_v0']);
  });

  it.each([true, false])(
    'answers a restart by hand during an attempt with its result (%s)',
    async (works) => {
      const w = world({ reconnectDelayMs: DELAY });
      const [a, b] = await connected(w, http('far'));
      const attempt = holdConnect('far');
      drop('far');
      await eventually(() => expect(fake.connects).toHaveLength(3));

      let results: unknown;
      void w.pool.restartByName('srv').then((all) => (results = all));
      await settle();
      expect(results).toBeUndefined();
      if (works) attempt.open();
      else attempt.fail();
      await eventually(() => expect(results).toBeDefined());

      expect(results).toEqual([
        expect.objectContaining(
          works
            ? { restarted: true }
            : {
                restarted: false,
                reason: expect.stringContaining('far is down'),
              },
        ),
      ]);
      await eventually(() =>
        expect([toolsOf(a!), toolsOf(b!)]).toEqual([['far_v0'], ['far_v0']]),
      );
      expect(openTargets()).toEqual(['far', 'far']);
    },
  );

  it('is tried again after a restart by hand that failed', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a, b] = await connected(w, stdio('one'));

    const restart = holdConnect('one');
    const restarted = w.pool.restartByName('srv');
    await settle();
    restart.fail();
    expect((await restarted)[0]!.restarted).toBe(false);
    await later();

    expect([toolsOf(a!), toolsOf(b!)]).toEqual([['one_v0'], ['one_v0']]);
  });
});

describe('a server that is down when a session starts', () => {
  it('is connected once a remote server answers', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    down('far');
    const [a] = await connected(w, http('far'), ['a']);
    expect(toolsOf(a!)).toEqual([]);

    up('far');
    await later();

    expect(toolsOf(a!)).toEqual(['far_v0']);
  });

  it('is not tried again when the connection needs a login', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    down('far', refused());
    const [a] = await connected(w, http('far'), ['a']);
    up('far');
    await later();

    expect(fake.connects).toEqual(['far']);
    expect(toolsOf(a!)).toEqual([]);
  });

  it('is not tried again when it is a command that does not start', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    down('one');
    const [a] = await connected(w, stdio('one'), ['a']);
    up('one');
    await later();

    expect(fake.connects).toEqual(['one']);
    expect(toolsOf(a!)).toEqual([]);
  });

  it('is connected later when a failed add at runtime had replaced it', async () => {
    const { open } = world({ reconnectDelayMs: DELAY });
    const a = open('a', { srv: http('far') });
    await discover(a);
    down('one');
    unreachable.set('far', true);

    await expect(add(a, 'one')).rejects.toThrow();
    await later();
    expect(toolsOf(a)).toEqual([]);
    up('far');

    await eventually(() => expect(toolsOf(a)).toEqual(['far_v0']));
    expect(openTargets()).toEqual(['far']);
  });

  it('is not tried again when it was added at runtime and rolled back', async () => {
    const { open } = world({ reconnectDelayMs: DELAY });
    const a = open('a');
    down('far');
    await expect(
      a.manager.addRuntimeMcpServer('srv', http('far'), 'client'),
    ).rejects.toThrow();
    up('far');
    await later();

    expect(fake.connects).toEqual(['far']);
  });
});

describe('a session that waits for a server', () => {
  const ends: Array<[string, (session: Session) => unknown]> = [
    ['disables it', (s) => s.registry.disableMcpServer('srv')],
    ['signs out of it', (s) => s.registry.disconnectServer('srv')],
    ['stops', (s) => s.manager.stop()],
    [
      'no longer has it configured',
      (s) => {
        vi.spyOn(s.config, 'getMcpServers').mockReturnValue({});
        return discover(s);
      },
    ],
    [
      'is no longer trusted',
      (s) => vi.spyOn(s.config, 'isTrustedFolder').mockReturnValue(false),
    ],
    [
      'has to approve it again',
      (s) => {
        vi.spyOn(s.config, 'isMcpServerPendingApproval').mockReturnValue(true);
      },
    ],
  ];

  it.each(ends)('does not get it back when it %s', async (_, end) => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a, b] = await connected(w, http('far'));
    down('far');
    // A request that fails meanwhile must not leave a second wait behind.
    await discover(a!);
    await end(a!);
    const waiting = vi.spyOn(w.pool, 'acquire');
    up('far');
    await later();

    expect([toolsOf(a!), toolsOf(b!)]).toEqual([[], ['far_v0']]);
    expect(openTargets()).toEqual(['far']);
    expect(waiting.mock.calls.map((call) => call[2])).toEqual(['b']);
  });

  it.each(ends)(
    'does not get it back when it %s during an attempt',
    async (_, end) => {
      const w = world({ reconnectDelayMs: DELAY });
      const [a] = await connected(w, http('far'), ['a']);
      const attempt = holdConnect('far');
      drop('far');
      await later();
      expect(fake.connects).toEqual(['far', 'far']);

      await end(a!);
      attempt.open();
      await later();

      expect(toolsOf(a!)).toEqual([]);
      expect(openTargets()).toEqual([]);
      expect(fake.connects).toEqual(['far', 'far']);
    },
  );

  it.each(ends.slice(0, 4))(
    'does not start to wait when it %s before the first connect fails',
    async (_, end) => {
      const { open } = world({ reconnectDelayMs: DELAY });
      const a = open('a', { srv: http('far') });
      const first = holdConnect('far');
      const discovered = discover(a);
      await settle();

      const ended = end(a);
      first.fail();
      await Promise.all([ended, discovered]);
      await later();

      expect(fake.connects).toEqual(['far']);
      expect(toolsOf(a)).toEqual([]);
    },
  );

  it.each<[string, (session: Session) => Promise<unknown>, string[]]>([
    ['signs out', (s) => s.registry.disconnectServer('srv'), []],
    [
      'gets it by another request',
      (s) => {
        up('far');
        return s.manager.restorePooledConnection('srv');
      },
      ['far_v0'],
    ],
    [
      'asks for another server',
      (s) => s.manager.addRuntimeMcpServer('srv', http('new'), 'client'),
      ['new_v0'],
    ],
    [
      'waits for another server',
      async (s) => {
        const slow = holdConnect('new');
        void s.manager.addRuntimeMcpServer('srv', http('new'), 'client');
        setTimeout(slow.open, 4 * DELAY);
      },
      ['new_v0'],
    ],
  ])(
    'stops waiting when it %s while a login is probed',
    async (_, end, tools) => {
      const { open, pool } = world({ reconnectDelayMs: NEVER });
      const waits = vi.spyOn(pool, 'reconnectLater');
      const a = open('a', { srv: http('far') });
      let answer!: () => void;
      vi.mocked(globalThis.fetch).mockImplementation(
        () =>
          new Promise((_, reject) => {
            answer = () => reject(new Error('fetch failed'));
          }),
      );
      down('far');
      const discovered = discover(a);
      await settle();

      await end(a);
      answer();
      await discovered;
      up('far');
      await later();

      await eventually(() => expect(toolsOf(a)).toEqual(tools));
      expect(waits).toHaveBeenCalledTimes(1);
      expect(waits.mock.results[0]?.value).toMatchObject({ waiting: false });
    },
  );

  it('gets it back when it is enabled again during the attempt it gave up', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a] = await connected(w, http('far'), ['a']);
    const attempt = holdConnect('far');
    drop('far');
    await later();

    await a!.registry.disableMcpServer('srv');
    a!.config.setExcludedMcpServers([]);
    await a!.registry.discoverToolsForServer('srv');
    attempt.open();
    await later();

    expect(toolsOf(a!)).toEqual(['far_v0']);
    expect(openTargets()).toEqual(['far']);
  });

  it.each([
    ['another server', http('new'), ['new_v0'], ['new']],
    ['a server of its client', sdk(), ['sdk_v0'], ['sdk']],
  ])(
    'keeps %s that takes the name, before and during an attempt',
    async (_, server, tools, targets) => {
      for (const during of [false, true]) {
        const w = world({ reconnectDelayMs: DELAY });
        const [a] = await connected(w, http('far'), ['a']);
        const attempt = during ? holdConnect('far') : undefined;
        if (during) drop('far');
        else down('far');
        if (during) await later();

        await a!.manager.addRuntimeMcpServer('srv', server, 'client');
        attempt?.open();
        up('far');
        await later();

        expect(toolsOf(a!)).toEqual(tools);
        expect(openTargets()).toEqual(targets);
        await w.close(a!);
        await w.pool.drainAll({ force: true });
        resetFake();
      }
    },
  );

  it('gets it back once when a runtime server is added again meanwhile', async () => {
    const { open } = world({ reconnectDelayMs: DELAY });
    const a = open('a');
    await add(a, 'one');
    const attempt = holdConnect('one');
    drop('one');
    await later();

    const added = add(a, 'one');
    await settle();
    attempt.open();
    await added;
    await later();

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(fake.connects).toEqual(['one', 'one']);
    await remove(a);
    await later();
    expect(openTargets()).toEqual([]);
    expect(fake.connects).toEqual(['one', 'one']);
  });

  it('goes on waiting when a reconnect by hand fails', async () => {
    const w = world({ reconnectDelayMs: 100 });
    const waits = vi.spyOn(w.pool, 'reconnectLater');
    const [a] = await connected(w, http('far'), ['a']);
    down('far');
    await expect(a!.manager.restorePooledConnection('srv')).rejects.toThrow();
    expect(waits.mock.results[0]?.value).toMatchObject({ waiting: true });
    await discover(a!);
    expect(waits).toHaveBeenCalledTimes(1);
    expect(fake.connects).toHaveLength(3);
    up('far');

    await eventually(() => expect(toolsOf(a!)).toEqual(['far_v0']));
    expect(openTargets()).toEqual(['far']);
  });

  it('stops waiting when a reconnect by hand works', async () => {
    const w = world({ reconnectDelayMs: NEVER });
    const waits = vi.spyOn(w.pool, 'reconnectLater');
    const [a] = await connected(w, stdio('one'), ['a']);
    drop('one');
    const [wait] = waits.mock.results;
    expect(wait?.value).toMatchObject({ waiting: true });
    await a!.manager.restorePooledConnection('srv');

    expect(wait?.value).toMatchObject({ waiting: false });
    expect(toolsOf(a!)).toEqual(['one_v0']);
    expect(fake.connects).toEqual(['one', 'one']);
  });

  it.each([
    ['a new session', 'c'],
    ['another registry in the same session', 'a'],
  ])('follows at once when the server is connected for %s', async (_, id) => {
    const w = world({ reconnectDelayMs: NEVER });
    const [a, b] = await connected(w, http('far'));
    down('far');
    up('far');
    await later();
    expect(openTargets()).toEqual([]);

    const [c] = await connected(w, http('far'), [id]);
    await later();

    expect([a!, b!, c!].map((s) => toolsOf(s))).toEqual([
      ['far_v0'],
      ['far_v0'],
      ['far_v0'],
    ]);
    expect(fake.connects).toHaveLength(5);
    await w.pool.drainAll({ force: true });
  });

  it('follows a successful per-entry restart of another session', async () => {
    const w = world({ reconnectDelayMs: NEVER });
    const [a, b] = await connected(w, http('far'));
    const [lost] = fake.live;
    lost!.drop?.(false);
    expect(toolsOf(a!)).toEqual([]);
    expect(toolsOf(b!)).toEqual(['far_v0']);

    const [{ entryIndex }] = entriesOf(w.pool);
    await w.pool.restartByName('srv', { entryIndex });

    await eventually(() => expect(toolsOf(a!)).toEqual(['far_v0']));
    expect(fake.connects).toHaveLength(4);
    await w.pool.drainAll({ force: true });
  });

  it('resumes events before a slow automatic connection completes', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const config = { ...http('far'), discoveryTimeoutMs: NEVER };
    const [, follower] = await connected(w, config);
    const monitor = new MonitorRegistry();
    const connectionId = connectionIdOf('srv', config);
    let loseStream!: () => void;
    const lostStream = new Promise<void>((resolve) => (loseStream = resolve));
    let stopStream!: () => void;
    const stoppedStream = new Promise<void>(
      (resolve) => (stopStream = resolve),
    );
    const subscribe = vi.fn(async (_request: { cursor?: string }) => {
      const initial = subscribe.mock.calls.length === 1;
      return {
        cursor: 'last-event',
        cancel: async () => stopStream(),
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (initial) {
                await lostStream;
                throw new SdkError(
                  SdkErrorCode.ConnectionClosed,
                  'Connection closed',
                );
              }
              await stoppedStream;
              return { done: true, value: undefined };
            },
          };
        },
      };
    });
    const subscriptions = new McpEventSubscriptions({
      monitors: monitor,
      outputFile: () => 'unused',
      hasServer: () => true,
      serverConfigId: () => connectionId,
      eventsClient: (name) =>
        follower!.manager.getServerStatus(name) === MCPServerStatus.CONNECTED
          ? {
              client: {
                supported: true,
                subscribe,
              } as unknown as McpEventsConnection['client'],
              connectionId,
              connected: true,
            }
          : undefined,
      onServerStatus: (listener) => {
        addMCPStatusChangeListener(listener);
        return () => removeMCPStatusChangeListener(listener);
      },
    });
    const id = await subscriptions.subscribe(
      { server: 'srv', event: 'changed', connectionId, description: 'Changes' },
      new AbortController().signal,
    );
    const slow = holdConnect('far');
    try {
      drop('far');
      loseStream();
      await eventually(() => expect(fake.connects).toHaveLength(3));

      await discover(w.open('new', { srv: config }));

      await eventually(() =>
        expect(subscribe.mock.calls[1]?.[0]).toMatchObject({
          cursor: 'last-event',
        }),
      );
      expect(monitor.get(id)?.status).toBe('running');
      expect(toolsOf(follower!)).toEqual(['far_v0']);
      expect(openTargets()).toEqual(['far', 'far']);
    } finally {
      slow.open();
      await monitor.abortAll({ notify: false });
      await w.pool.drainAll({ force: true });
    }
  });
});

describe('a server that refuses access', () => {
  it('does not queue another attempt after one entry is refused by the same Reconnect', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const sessions = await connected(w, http('far'), ['a', 'b', 'c']);
    const early = holdConnect('far');
    const late = holdConnect('far');
    const last = holdConnect('far');
    const restart = w.pool.restartByName('srv');
    try {
      await eventually(() => expect(fake.connects).toHaveLength(6));
      unreachable.set('far', refused());
      early.open();
      await eventually(() => expect(entriesOf(w.pool)).toHaveLength(2));
      up('far');
      late.fail();
      await later();
      last.fail();
      await later();

      expect(fake.connects).toHaveLength(6);
      expect(sessions.map((s) => toolsOf(s))).toEqual([[], [], []]);
    } finally {
      last.fail();
      await restart;
      await w.pool.drainAll({ force: true });
    }
  });

  it('keeps a refusal in effect through the remaining discovery of a manual Reconnect', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a, b] = await connected(w, http('far'));
    drop('far');
    const finish = w.pool.beginManualReconnect('srv');
    try {
      unreachable.set('far', refused());
      await discover(a!);
      unreachable.set('far', true);
      await discover(b!);
    } finally {
      finish();
    }
    up('far');
    await later();

    expect(fake.connects).toHaveLength(4);
    expect([toolsOf(a!), toolsOf(b!)]).toEqual([[], []]);
    await discover(b!);
    expect(toolsOf(b!)).toEqual(['far_v0']);
    await w.pool.drainAll({ force: true });
  });
  it('is not asked again until someone reconnects it', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a, b] = await connected(w, http('far'));
    down('far', refused());
    await later();
    expect(fake.connects).toHaveLength(2 + 1);
    // A new session asks for itself, once.
    const [c] = await connected(w, http('far'), ['c']);
    await later();
    expect(fake.connects).toHaveLength(2 + 1 + 1);

    up('far');
    await later();
    expect(openTargets()).toEqual([]);
    for (const session of [a!, b!, c!]) {
      await session.registry.discoverToolsForServer('srv');
    }
    expect([a!, b!, c!].map((s) => toolsOf(s))).toEqual([
      ['far_v0'],
      ['far_v0'],
      ['far_v0'],
    ]);
  });

  it('is connected again automatically when it is lost after that', async () => {
    const w = world({ reconnectDelayMs: DELAY });
    const [a] = await connected(w, http('far'), ['a']);
    down('far', refused());
    await later();
    up('far');
    await a!.registry.discoverToolsForServer('srv');

    drop('far');
    await later();

    expect(toolsOf(a!)).toEqual(['far_v0']);
  });
});

describe('the limit on servers', () => {
  it('ends the attempts when another server took the place', async () => {
    const w = world({ cap: 1, reconnectDelayMs: 4 * DELAY });
    const [a] = await connected(w, stdio('one'), ['a']);
    drop('one');
    await add(a!, 'two', 'other');
    await later();
    await later();

    expect(toolsOf(a!)).toEqual([]);
    expect(toolsOf(a!, 'other')).toEqual(['two_v0']);
    expect(fake.connects).toEqual(['one', 'two']);
  });
});

it('nothing is tried again after every session closed, or the pool', async () => {
  const w = world({ reconnectDelayMs: DELAY });
  const [a, b] = await connected(w, http('far'));
  down('far');
  await w.close(a!);
  await w.close(b!);
  up('far');
  await later();
  expect(fake.connects).toHaveLength(2);

  const v = world({ reconnectDelayMs: DELAY });
  await connected(v, http('far'), ['c']);
  drop('far');
  await v.pool.drainAll({ force: true });
  await later();
  expect(fake.connects).toHaveLength(3);
});
