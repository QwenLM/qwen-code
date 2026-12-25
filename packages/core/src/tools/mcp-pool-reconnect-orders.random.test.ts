/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Random orders of server failures and requests against the real pool, budget,
// managers and registries of three sessions over a faked MCP SDK client.
// Whatever the order, a session gets back the server it wants once that works
// again, and never one it does not want.

import * as GenAiLib from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import {
  fake,
  fakeMcpToTool,
  resetFake,
  type FakeConnection,
} from '../test-utils/mcp-fake-sdk.js';
import {
  add,
  delayTransports,
  http,
  remove,
  settle,
  settlePool,
  stdio,
  tick,
  toolsOf,
  world,
  type Session,
} from '../test-utils/mcp-pool-world.js';
import { MCPServerStatus } from './mcp-client.js';
import { McpLoginRequiredError } from './mcp-errors.js';
import { getMCPServerStatus, removeMCPServerStatus } from './mcp-status.js';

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

beforeEach(() => {
  resetFake();
  vi.mocked(GenAiLib.mcpToTool).mockImplementation(
    fakeMcpToTool as unknown as typeof GenAiLib.mcpToTool,
  );
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch failed'));
});

afterEach(() => {
  removeMCPServerStatus('srv');
  vi.restoreAllMocks();
});

const TARGETS = ['one', 'two', 'far'];
const targetOf = (config: MCPServerConfig) =>
  config.command ?? new URL(config.httpUrl!).pathname.slice(1);
/** The server a session wants under 'srv', if any. */
const wantOf = ({ config }: Session) => {
  const server = config.getMcpServers()?.['srv'];
  return server && !config.isMcpServerDisabled('srv') ? targetOf(server) : null;
};

let transportTurns = () => 0;

async function sequence(seed: number): Promise<string[]> {
  let state = (seed * 2654435761) >>> 0 || 1;
  const random = (n: number) => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % n;
  };
  resetFake();
  const { budget, pool, open, close, sessions } = world({
    reconnectDelayMs: random(3),
    reconnectAttempts: Infinity,
  });
  const own = random(2) ? stdio('one') : http('far');
  const main = targetOf(own);
  const [a, b] = [open('a', { srv: own }), open('b', { srv: own })];
  // The third session does anything; the others only want their server.
  const c = open('c', random(2) ? { srv: own } : {});
  const unreachable = new Map<string, true | Error>();
  let connects = 0;
  let transports = 0;
  transportTurns = () => (seed * 13 + ++transports * 7) % 4;
  fake.plan = (target) => {
    const roll = (seed * 31 + ++connects * 7919) % 97;
    return {
      ticks: roll % 5,
      fail: unreachable.get(target) ?? roll % 13 === 0,
    };
  };
  const recover = () => {
    unreachable.clear();
    fake.forbidden.clear();
  };
  const pass = (session: Session) =>
    session.manager.discoverAllMcpToolsIncremental(session.config);

  const steps: string[] = [];
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(`${problem} [seed ${seed}: ${steps.join(', ')}]`);
  };
  const running: Array<Promise<unknown>> = [];
  const run = (name: string, work: Promise<unknown> | void) => {
    steps.push(name);
    running.push(Promise.resolve(work).catch(() => {}));
  };
  const showsWant = (session: Session) =>
    toolsOf(session).join() ===
    (wantOf(session) ? `${wantOf(session)}_v0` : '');
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 300 && !condition(); i++) await settle();
    return condition();
  };
  /** Whether attempts to connect come to an end. */
  const quiet = async () => {
    for (let i = 0; i < 50; i++) {
      const { length } = fake.connects;
      await settle();
      if (fake.connects.length === length) return true;
    }
    return false;
  };

  const serverStep = async () => {
    // What happens to a server reaches this side as an event of its own.
    await tick();
    const target = TARGETS[random(3)]!;
    const pick = random(9);
    if (pick <= 2) {
      const open = [...fake.live].filter((one) => one.target === target);
      const lost = random(2) ? open : open.slice(0, 1);
      const error = random(2) === 0;
      for (const connection of lost) {
        // An error on a connection that is still listing may be a request
        // that is repeated; only its end tells that the connection is lost.
        if (error && connection.listed?.size === 3) connection.drop?.(false);
        else connection.hangUp?.();
      }
      run(`${error ? 'drop' : 'hang up'} ${lost.length} of ${target}`);
    } else if (pick === 3) {
      fake.hangsUp.add(target);
      run(`${target} hangs up while listing`);
    } else if (pick === 4) {
      unreachable.set(target, true);
      run(`${target} down`);
    } else if (pick === 5 && random(3) === 0) {
      if (random(2)) unreachable.set(target, new McpLoginRequiredError('no'));
      else fake.forbidden.add(target);
      run(`${target} refuses`);
    } else if (pick <= 6) {
      recover();
      run('all up');
    } else if (pick === 7) run('restart', pool.restartByName('srv'));
    else {
      const session = random(2) ? a : b;
      run(
        `${session.id}:restore`,
        session.manager.restorePooledConnection('srv'),
      );
    }
  };
  let closed = false;
  // Signing out leaves the server in the configuration.
  let signedOut = false;
  const requestStep = () => {
    if (closed) return;
    const pick = random(9);
    signedOut = pick === 4 || (signedOut && pick === 8);
    if (pick <= 1) {
      run(`c:add ${TARGETS[pick]}`, add(c, TARGETS[pick]!));
    } else if (pick === 2) run('c:remove', remove(c));
    else if (pick === 3) run('c:disable', c.registry.disableMcpServer('srv'));
    else if (pick === 4) {
      run('c:sign out', c.registry.disconnectServer('srv'));
    } else if (pick === 5) {
      c.config.setExcludedMcpServers([]);
      run('c:enable', c.registry.discoverToolsForServer('srv'));
    } else if (pick === 6) run('c:pass', pass(c));
    else if (pick === 7)
      run('c:restore', c.manager.restorePooledConnection('srv'));
    else if (random(3) === 0) {
      closed = true;
      run('c:close', close(c));
    }
  };

  // Every session starts while servers may be down already.
  if (random(3) === 0) unreachable.set(TARGETS[random(3)]!, true);
  for (const session of sessions) run(`${session.id}:start`, pass(session));
  for (let i = 4 + random(9); i > 0; i--) {
    if (random(2)) await serverStep();
    else requestStep();
    if (random(2)) for (let gap = random(8); gap > 0; gap--) await tick();
    else for (let gap = random(13); gap > 0; gap--) await Promise.resolve();
    if (random(4) === 0) await settle();
  }
  recover();
  // A refusal ends the attempts on purpose.
  const refused = steps.includes(`${main} refuses`);
  await Promise.all(running);
  steps.push('recovered');

  // The first connect of a local server is not repeated, so whoever has none
  // by now asks once more. From here on nobody has to ask.
  const live = closed ? [a, b] : [a, b, c];
  await settlePool(pool);
  if (main === 'far' && !refused) {
    for (const session of [a, b]) {
      check(
        await until(() => showsWant(session)),
        `${session.id} did not get its server`,
      );
    }
  }
  fake.plan = () => ({ ticks: random(4), fail: false });
  fake.hangsUp.clear();
  // Asking during an attempt from before joins it, and fails with it.
  await settlePool(pool);
  signedOut = false;
  for (const session of live) await pass(session);
  for (const session of live) {
    check(
      await until(() => showsWant(session)),
      `${session.id} wants ${wantOf(session)} and has ${toolsOf(session)}`,
    );
  }

  // Now failures that end by themselves, with the third session interfering.
  fake.plan = (target) => ({
    ticks: random(4),
    fail: unreachable.get(target) ?? random(9) === 0,
  });
  for (let i = 3 + random(9); i > 0; i--) {
    const pick = random(4);
    if (pick === 0) requestStep();
    else await serverStep();
    fake.forbidden.clear();
    for (const [target, error] of unreachable) {
      if (error !== true) unreachable.delete(target);
    }
    if (random(2)) for (let gap = random(8); gap > 0; gap--) await tick();
    if (random(4) === 0) await settle();
  }
  await Promise.all(running);
  recover();
  steps.push('recovered');
  for (const session of [a, b]) {
    check(
      await until(() => showsWant(session)),
      `${session.id} did not get its server back, it has ${toolsOf(session)}`,
    );
  }
  // The third session may still be on its way to another server.
  check(await quiet(), 'attempts go on with nothing lost');
  await settlePool(pool);
  const status = getMCPServerStatus('srv');

  if (!closed) {
    check(
      toolsOf(c).every((tool) => !signedOut && tool === `${wantOf(c)}_v0`),
      `c wants ${signedOut ? null : wantOf(c)} and shows ${toolsOf(c)}`,
    );
  }
  const alive = closed ? [a, b] : [a, b, c];
  for (const session of alive) {
    const clients = session.registry
      .getAllTools()
      .map(
        (tool) => (tool as unknown as { mcpClient: FakeConnection }).mcpClient,
      );
    check(
      clients.every((client) => fake.live.has(client)),
      `${session.id} shows a tool of a closed connection`,
    );
  }
  check(status === MCPServerStatus.CONNECTED, `the shared status is ${status}`);
  check(
    fake.live.size === pool.getSnapshot().total,
    `${fake.live.size} connections open, ${pool.getSnapshot().total} held`,
  );

  // Whoever leaves while servers are down leaves nothing behind.
  for (const target of TARGETS) unreachable.set(target, true);
  for (const connection of [...fake.live]) connection.drop?.(false);
  await settle();
  for (const session of alive) await close(session);
  recover();
  await settlePool(pool);
  const { length } = fake.connects;
  await settle();
  check(fake.connects.length === length, 'attempts go on without a session');
  check(
    fake.live.size + fake.processes.size + pool.getSnapshot().total === 0,
    'connections are left at the end',
  );
  check(
    budget.getReservedSlots().length === 0,
    `slots left at the end: ${budget.getReservedSlots()}`,
  );
  removeMCPServerStatus('srv');
  return problems;
}

describe('any order of failures and requests', () => {
  it('ends with every session on the server it wants', async () => {
    delayTransports(() => transportTurns());
    const problems: string[] = [];
    for (let seed = 1; seed <= 100; seed++) {
      problems.push(...(await sequence(seed)));
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
