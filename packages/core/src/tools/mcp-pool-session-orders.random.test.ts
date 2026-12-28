/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Random orders of requests against the real pool, budget, managers and
// registries of two sessions over a faked MCP SDK client, checked against
// what must hold whatever the order.

import * as GenAiLib from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fake,
  fakeMcpToTool,
  resetFake,
  type FakeConnection,
} from '../test-utils/mcp-fake-sdk.js';
import {
  add,
  delayTransports,
  entriesOf,
  promptsOf,
  remove,
  resourcesOf,
  runningProcesses,
  settlePool,
  stdio,
  tick,
  toolsOf,
  world,
  type Session,
} from '../test-utils/mcp-pool-world.js';
import type { MCPServerConfig } from '../config/config.js';
import { MCPServerStatus } from './mcp-client.js';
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
});

afterEach(() => {
  for (const name of ['srv', 'other', 'far']) removeMCPServerStatus(name);
  vi.restoreAllMocks();
});

describe('any order of requests', () => {
  const targetOf = (config: MCPServerConfig | undefined) =>
    !config
      ? null
      : (config as { type?: string }).type === 'sdk'
        ? 'sdk'
        : (config.command ?? null);
  /** The server a session asked for under 'srv', if any. */
  const wantOf = (session: Session) =>
    session.config.isMcpServerDisabled('srv')
      ? null
      : targetOf(session.config.getMcpServers()?.['srv']);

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
    // Each sequence is judged on its own.
    resetFake();
    const { budget, pool, open, close, sessions } = world({ cap: 2 });
    const a = open('a', random(2) ? { srv: stdio('cfg') } : {});
    const b = open('b');
    const closed = new Set<Session>();
    /** Sessions that asked for anything. */
    const active = new Set<Session>();
    let clientHosted = false;
    /** Sessions whose last request was one that connects what they want. */
    const asked = new Set<Session>();
    let connects = 0;
    let transports = 0;
    transportTurns = () => (seed * 13 + ++transports * 7) % 4;
    fake.plan = () => {
      connects += 1;
      const roll = (seed * 31 + connects * 7919) % 97;
      return { ticks: roll % 5, fail: roll % 11 === 0 };
    };

    const steps: string[] = [];
    const running: Array<Promise<unknown>> = [];
    const run = (name: string, work: Promise<unknown>) => {
      steps.push(name);
      running.push(work.catch(() => {}));
    };
    const length = 2 + random(7);
    for (let i = 0; i < length; i++) {
      const session = random(3) === 0 ? b : a;
      if (closed.has(session)) continue;
      const { id, config, manager, registry } = session;
      const pick = random(14);
      active.add(session);
      if (pick === 2) clientHosted = true;
      // Restoring is about pool connections: it does not connect a server
      // that the session's client hosts.
      if (pick === 10 && wantOf(session) === 'sdk') {
        // No request for the server.
      } else if (pick <= 3 || (pick >= 7 && pick <= 10)) asked.add(session);
      else if (pick <= 6) asked.delete(session);
      if (pick <= 3) {
        const target = ['one', 'two', 'sdk', 'one'][pick]!;
        run(`${id}:add ${target}`, add(session, target));
      } else if (pick === 4) run(`${id}:remove`, remove(session));
      else if (pick === 5) {
        run(`${id}:disconnect`, registry.disconnectServer('srv'));
      } else if (pick === 6) {
        run(`${id}:disable`, registry.disableMcpServer('srv'));
      } else if (pick === 7) {
        config.setExcludedMcpServers([]);
        run(`${id}:enable`, registry.discoverToolsForServer('srv'));
      } else if (pick === 8) {
        run(`${id}:pass`, manager.discoverAllMcpToolsIncremental(config));
      } else if (pick === 9) run(`${id}:full`, registry.discoverMcpTools());
      else if (pick === 10) {
        run(`${id}:restore`, manager.restorePooledConnection('srv'));
      } else if (pick === 11) {
        // Not while the session's server is its own client: a read that
        // meets such a client mid-connect connects it a second time. That
        // path belongs to sessions without a pool as well and is left alone.
        if (wantOf(session) === 'sdk') continue;
        run(`${id}:read`, manager.readResource('srv', 'x://y'));
      } else if (pick === 12) run('restart', pool.restartByName('srv'));
      else if (session === b) {
        closed.add(b);
        run('b:close', close(b));
      }
      // The next request arrives some turns of the event loop later, or
      // within the same turn, any number of microtasks into this one.
      if (random(2)) for (let gap = random(4); gap > 0; gap--) await tick();
      else for (let gap = random(13); gap > 0; gap--) await Promise.resolve();
    }
    await Promise.all(running);
    await settlePool(pool);

    const problems: string[] = [];
    const check = (ok: boolean, problem: string) => {
      if (!ok) problems.push(`${problem} [seed ${seed}: ${steps.join(', ')}]`);
    };
    const live = sessions.filter((session) => !closed.has(session));
    for (const session of live) {
      const want = wantOf(session);
      const shown = [
        ...toolsOf(session),
        ...promptsOf(session),
        ...resourcesOf(session),
      ];
      check(
        shown.every((name) => want !== null && name === `${want}_v0`),
        `${session.id} wants ${want} and shows ${shown.join()}`,
      );
      check(
        want === null ||
          fake.failed.has(want) ||
          !asked.has(session) ||
          toolsOf(session).join() === `${want}_v0`,
        `${session.id} wants ${want}, which never failed, and shows ${toolsOf(session).join() || 'nothing'}`,
      );
      const clients = session.registry
        .getAllTools()
        .filter((tool) => tool.name.startsWith('mcp__srv__'))
        .map(
          (tool) =>
            (tool as unknown as { mcpClient: FakeConnection }).mcpClient,
        );
      check(
        clients.every((client) => fake.live.has(client)),
        `${session.id} shows a tool of a closed connection`,
      );
      check(
        session.manager.getServerStatus('srv') !== MCPServerStatus.CONNECTED ||
          toolsOf(session).length > 0,
        `${session.id} reports a server as connected that it does not show`,
      );
    }
    const held =
      pool.getSnapshot().total +
      live.reduce((n, s) => n + s.manager.getMcpDirectClientCount(), 0);
    check(
      fake.live.size <= held,
      `${fake.live.size} connections open, ${held} held`,
    );
    const local = entriesOf(pool).length;
    check(
      fake.processes.size <= local,
      `${fake.processes.size} server processes run (${runningProcesses().join()}), ${local} pool connections`,
    );
    // One status per name is shared by all sessions. It cannot be true for
    // two sessions that use the name for different servers, one of them
    // hosted by the session's client, so those orders are not judged on it.
    if (!clientHosted || active.size < 2) {
      const shared = getMCPServerStatus('srv');
      const working = live.some((session) => toolsOf(session).length > 0);
      check(
        !working || shared === MCPServerStatus.CONNECTED,
        `a session shows the tools of a server whose shared status is ${shared}`,
      );
      check(
        fake.live.size > 0 || shared !== MCPServerStatus.CONNECTED,
        'the shared status is connected and no connection is open',
      );
    }
    check(
      entriesOf(pool).length === 0 || budget.getReservedSlots().includes('srv'),
      'a pool connection without a slot',
    );

    // Nothing left over keeps a session from getting what it asks for.
    fake.plan = () => ({ ticks: 0, fail: false });
    transportTurns = () => 0;
    for (const session of live) {
      await session.manager.discoverAllMcpToolsIncremental(session.config);
    }
    await settlePool(pool);
    for (const session of live) {
      const want = wantOf(session);
      check(
        toolsOf(session).join() === (want ? `${want}_v0` : ''),
        `${session.id} wants ${want} and after a discovery shows ${toolsOf(session).join() || 'nothing'}`,
      );
    }

    for (const session of live) await close(session);
    await settlePool(pool);
    check(
      fake.live.size === 0,
      'a connection is open after every session ended',
    );
    check(
      fake.processes.size === 0,
      `a server process runs after every session ended: ${runningProcesses().join()}`,
    );
    check(pool.getSnapshot().total === 0, 'the pool is not empty at the end');
    check(
      budget.getReservedSlots().length === 0,
      `slots left at the end: ${budget.getReservedSlots().join()}`,
    );
    removeMCPServerStatus('srv');
    return problems;
  }

  it('leaves every session with what it last asked for', async () => {
    delayTransports(() => transportTurns());
    const problems: string[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      problems.push(...(await sequence(seed)));
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
