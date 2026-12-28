/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Tool calls that fail in every way while sessions add, change, disable and
// restart their server, over the real pool, managers and registries and a
// faked MCP SDK client. Seeded, so a failing order can be run again.

import * as GenAiLib from '@google/genai';
import { ProtocolError } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fake,
  fakeMcpToTool,
  resetFake,
  type FakeConnection,
} from '../test-utils/mcp-fake-sdk.js';
import {
  http,
  remove,
  settlePool,
  stdio,
  tick,
  world,
  type Session,
} from '../test-utils/mcp-pool-world.js';
import type { MCPServerConfig } from '../config/config.js';
import { removeMCPServerStatus } from './mcp-status.js';
import { DiscoveredMCPTool } from './mcp-tool.js';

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
  vi.mocked(GenAiLib.mcpToTool).mockImplementation(
    fakeMcpToTool as unknown as typeof GenAiLib.mcpToTool,
  );
});

afterEach(() => {
  removeMCPServerStatus('srv');
  vi.restoreAllMocks();
});

type Outcome =
  | 'answers'
  | 'refuses'
  | 'drops'
  | 'drops quietly'
  | 'drops, seen late';
const OUTCOMES: Outcome[] = [
  'answers',
  'refuses',
  'drops',
  'drops',
  'drops quietly',
  'drops, seen late',
];

/** The connection behind the tool a session has for `srv`, if any. */
const toolOf = (session: Session) =>
  session.registry
    .getAllTools()
    .find(
      (tool): tool is DiscoveredMCPTool =>
        tool instanceof DiscoveredMCPTool && tool.serverName === 'srv',
    );
const connectionOf = (tool: DiscoveredMCPTool) =>
  (tool as unknown as { mcpClient: FakeConnection }).mcpClient;

const totals = { calls: 0, repeated: 0, reconnects: 0 };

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
  const { pool, open, close } = world({ cap: 1 });
  const server = (target: string, more: Partial<MCPServerConfig> = {}) =>
    ({
      ...(seed % 2 ? stdio(target) : http(target)),
      ...more,
    }) as MCPServerConfig;
  // Only `a` trusts the server, so only its calls may be repeated.
  const a = open('a', { srv: server('one', { trust: true }) });
  const b = open('b', { srv: server('one') });
  const live = [a, b];
  for (const session of live) await session.registry.discoverMcpTools();

  const steps: string[] = [];
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(`${problem} [seed ${seed}: ${steps.join(', ')}]`);
  };

  const calls: Array<{
    session: Session;
    tool: string;
    outcome: Outcome;
    ticks: number;
    sent: number;
    /** The server's reply arrived, so the call must not be sent again. */
    replied?: boolean;
  }> = [];
  /** The server a session asks for under 'srv', if any. */
  const wantOf = ({ config }: Session) => {
    const wanted = config.getMcpServers()?.['srv'];
    if (!wanted || config.isMcpServerDisabled('srv')) return undefined;
    return {
      target: wanted.command ?? new URL(wanted.httpUrl!).pathname.slice(1),
      excluded: wanted.excludeTools !== undefined,
    };
  };
  fake.call = async (connection, args, lost) => {
    const call = calls[args['id'] as number]!;
    const { session, tool, outcome } = call;
    call.sent += 1;
    if (call.sent > 1) {
      totals.repeated += 1;
      const registered = session.registry.getTool(tool);
      check(
        session === a && !call.replied && call.sent <= 4,
        `${session.id} repeats a call it must not repeat`,
      );
      check(
        wantOf(session)?.target === connection.target &&
          !wantOf(session)?.excluded &&
          registered instanceof DiscoveredMCPTool &&
          connectionOf(registered) === connection,
        `${session.id} repeats a call of a tool it does not have any more`,
      );
    }
    const { sent } = call;
    const { opened } = connection;
    const late = outcome === 'drops, seen late';
    const turns = async (n: number) => {
      for (let i = n; i > 0; i--) await tick();
    };
    await (late ? turns(call.ticks) : Promise.race([turns(call.ticks), lost]));
    // Another call or a request ended the connection in the meantime.
    if (!fake.live.has(connection) || connection.opened !== opened) {
      if (late) await turns(6);
      return lost;
    }
    if (outcome === 'answers' || outcome === 'refuses') call.replied = true;
    if (outcome === 'answers' || (sent > 1 && outcome !== 'refuses')) return;
    if (outcome === 'refuses') {
      throw new ProtocolError(
        -32001,
        seed % 4 < 2 ? 'Browser session expired' : 'No such document',
      );
    }
    connection.drop!(outcome === 'drops quietly');
    if (late) await turns(6);
    return lost;
  };

  const restart = pool.restartByName.bind(pool);
  vi.spyOn(pool, 'restartByName').mockImplementation((name, options) => {
    totals.reconnects += 1;
    const works = [...pool['entries'].values()].some(
      (entry) =>
        entry.entryIndex === options?.entryIndex &&
        !entry.restarting &&
        fake.live.has(
          entry.client.getDirectClient() as unknown as FakeConnection,
        ),
    );
    check(!works, 'a call reconnects a connection that works');
    return restart(name, options);
  });

  const call = async (session: Session) => {
    const tool = toolOf(session);
    if (!tool) return;
    const id = calls.length;
    const outcome = OUTCOMES[random(OUTCOMES.length)]!;
    steps.push(`${session.id}:call ${id} ${outcome}`);
    totals.calls += 1;
    calls.push({
      session,
      tool: tool.name,
      outcome,
      ticks: random(4),
      sent: 0,
    });
    // A call can wait for a confirmation first, while the server changes.
    const invocation = tool.build({ id });
    for (let wait = random(4); wait > 0; wait--) await tick();
    await invocation.execute(new AbortController().signal);
  };

  const running: Array<Promise<unknown>> = [];
  const run = (name: string, work: Promise<unknown>) => {
    if (name) steps.push(name);
    running.push(work.catch(() => {}));
  };
  const length = 3 + random(8);
  for (let i = 0; i < length; i++) {
    const session = live[random(3) === 0 ? 1 : 0]!;
    const { id, config, manager, registry } = session;
    const trust = session === a ? { trust: true } : {};
    const pick = random(16);
    if (pick <= 7) run('', call(session));
    else if (pick === 8) {
      const target = ['one', 'two'][random(2)]!;
      run(
        `${id}:add ${target}`,
        manager.addRuntimeMcpServer('srv', server(target, trust), 'client'),
      );
    } else if (pick === 9) {
      const excludeTools = ['one_v0', 'two_v0'];
      config.setMcpServers({ srv: server('one', { ...trust, excludeTools }) });
      steps.push(`${id}:exclude`);
      if (random(2)) run('', manager.discoverAllMcpToolsIncremental(config));
    } else if (pick === 10) {
      config.setMcpServers({ srv: server('one', trust) });
      run(`${id}:include`, manager.discoverAllMcpToolsIncremental(config));
    } else if (pick === 11) run(`${id}:remove`, remove(session));
    else if (pick === 12) {
      run(`${id}:disable`, registry.disableMcpServer('srv'));
    } else if (pick === 13) {
      config.setExcludedMcpServers([]);
      run(`${id}:enable`, registry.discoverToolsForServer('srv'));
    } else if (pick === 14) {
      run(`${id}:pass`, manager.discoverAllMcpToolsIncremental(config));
    } else run('restart', restart('srv'));
    if (random(2)) for (let gap = random(4); gap > 0; gap--) await tick();
    else for (let gap = random(13); gap > 0; gap--) await Promise.resolve();
  }
  await Promise.all(running);
  await settlePool(pool);

  for (const session of live) {
    const tool = toolOf(session);
    check(
      !tool || tool.serverToolName === `${wantOf(session)?.target}_v0`,
      `${session.id} wants ${wantOf(session)?.target} and has ${tool?.serverToolName}`,
    );
  }
  check(
    fake.live.size <= pool.getSnapshot().total,
    `${fake.live.size} connections open, ${pool.getSnapshot().total} held`,
  );

  // Whatever happened, a server that is up can be used again: by the next
  // call but one if only its connection was lost, and after a discovery pass.
  const callAgain = async (session: Session) => {
    const tool = toolOf(session);
    if (!tool) return true;
    const id = calls.length;
    calls.push({
      session,
      tool: tool.name,
      outcome: 'answers',
      ticks: 0,
      sent: 0,
    });
    return tool
      .build({ id })
      .execute(new AbortController().signal)
      .then(
        () => true,
        () => false,
      );
  };
  for (const session of live) {
    await callAgain(session);
    check(await callAgain(session), `${session.id} cannot call after a repair`);
  }
  for (const session of live) {
    await session.manager.discoverAllMcpToolsIncremental(session.config);
  }
  await settlePool(pool);
  for (const session of live) {
    const wanted = wantOf(session)?.excluded === false;
    check(
      (toolOf(session) !== undefined) === wanted,
      `${session.id} ${wanted ? 'misses' : 'still has'} the tool at the end`,
    );
    await callAgain(session);
    check(await callAgain(session), `${session.id} cannot call at the end`);
  }

  for (const session of live) await close(session);
  await settlePool(pool);
  check(fake.live.size === 0, 'a connection is open after every session ended');
  check(fake.processes.size === 0, 'a process runs after every session ended');
  removeMCPServerStatus('srv');
  return problems;
}

describe('calls that fail while the server changes', () => {
  it('repair only what they lost and repeat only what they may', async () => {
    const problems: string[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      problems.push(...(await sequence(seed)));
    }

    expect(problems).toEqual([]);
    // The orders above do reach the paths under test.
    expect(totals.reconnects).toBeGreaterThan(50);
    expect(totals.repeated).toBeGreaterThan(50);
  }, 120_000);
});
