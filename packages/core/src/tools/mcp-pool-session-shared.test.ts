/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// What all sessions of a workspace share, over the real pool, budget,
// managers and registries and a faked MCP SDK client: the status of a server
// name and the limit on servers.

import * as GenAiLib from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fake,
  fakeMcpToTool,
  holdConnect,
  resetFake,
} from '../test-utils/mcp-fake-sdk.js';
import {
  add,
  http,
  openTargets,
  remove,
  sdk,
  settle,
  stdio,
  toolsOf,
  world,
} from '../test-utils/mcp-pool-world.js';
import { MCPServerStatus } from './mcp-client.js';
import { McpBudgetWouldExceedError } from './mcp-client-manager.js';
import {
  addMCPStatusChangeListener,
  getMCPServerLastError,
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

describe('the status every session shares', () => {
  const shared = (server = 'srv') => getMCPServerStatus(server);

  it('follows the connection in use when one that was given up closes late', async () => {
    const { open } = world();
    const a = open('a');
    const old = holdConnect('old');
    a.manager.addRuntimeMcpServer('srv', http('old'), 'client').catch(() => {});
    await settle();
    await a.manager.addRuntimeMcpServer('srv', http('new'), 'client');
    expect(shared()).toBe(MCPServerStatus.CONNECTED);

    old.open();
    await settle();

    expect(toolsOf(a)).toEqual(['new_v0']);
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    expect(shared()).toBe(MCPServerStatus.CONNECTED);
  });

  it('follows the connection in use when the one that was given up fails late', async () => {
    const { open } = world();
    const a = open('a');
    const old = holdConnect('old');
    a.manager.addRuntimeMcpServer('srv', http('old'), 'client').catch(() => {});
    await settle();
    await a.registry.disableMcpServer('srv');
    a.config.setExcludedMcpServers([]);
    await a.manager.addRuntimeMcpServer('srv', http('new'), 'client');

    old.fail();
    await settle();

    expect(shared()).toBe(MCPServerStatus.CONNECTED);
  });

  it.each(['shared', 'own'])(
    'stays connected for a session that uses a server (%s connection) another session gives up',
    async (kind) => {
      const { open } = world();
      const [a, b] = [open('a'), open('b')];
      const server = (target: string) =>
        kind === 'shared' ? stdio(target) : http(target);
      await a.manager.addRuntimeMcpServer('srv', server('one'), 'client');
      await b.manager.addRuntimeMcpServer('srv', server('one'), 'client');

      await remove(b);
      await settle();
      expect(shared()).toBe(MCPServerStatus.CONNECTED);

      await b.manager.addRuntimeMcpServer('srv', server('one'), 'client');
      await b.registry.disableMcpServer('srv');
      await settle();
      expect(toolsOf(a)).toEqual(['one_v0']);
      expect(shared()).toBe(MCPServerStatus.CONNECTED);
    },
  );

  it('follows the client of a session whose pool connection closes after it moved on', async () => {
    const { open } = world({ drainDelayMs: 5 });
    const a = open('a');
    await add(a, 'one');
    await add(a, 'sdk');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settle();

    expect(openTargets()).toEqual(['sdk']);
    expect(shared()).toBe(MCPServerStatus.CONNECTED);
  });

  it('follows the pool connection of a session that moved on from a client of its own', async () => {
    const { open } = world();
    const a = open('a');
    await add(a, 'sdk');
    await add(a, 'one');
    await settle();

    expect(openTargets()).toEqual(['one']);
    expect(shared()).toBe(MCPServerStatus.CONNECTED);
  });

  /** `a` is connected to `one`, `b` connects to `two` until told to go on. */
  async function connecting(kind: string) {
    const { pool, open } = world();
    const [a, b] = [open('a'), open('b')];
    const server = (target: string) =>
      kind === 'shared' ? stdio(target) : http(target);
    await a.manager.addRuntimeMcpServer('srv', server('one'), 'client');
    const connect = holdConnect('two');
    const added = b.manager.addRuntimeMcpServer('srv', server('two'), 'client');
    added.catch(() => {});
    await settle();
    return { pool, a, b, connect, added };
  }

  it.each(['shared', 'own'])(
    'follows all connections while another session connects (%s connection)',
    async (kind) => {
      const { a, connect, added } = await connecting(kind);
      expect(shared()).toBe(MCPServerStatus.CONNECTED);

      await remove(a);
      expect(shared()).toBe(MCPServerStatus.CONNECTING);

      connect.open();
      await added;
      expect(shared()).toBe(MCPServerStatus.CONNECTED);
    },
  );

  it.each(['shared', 'own'])(
    'stays connected when another session fails to connect (%s connection)',
    async (kind) => {
      const { connect, added } = await connecting(kind);
      connect.fail();
      await expect(added).rejects.toThrow('two is down');

      expect(shared()).toBe(MCPServerStatus.CONNECTED);
    },
  );

  it.each(['shared', 'own'])(
    'is gone, with the reason, when the only connect fails (%s connection)',
    async (kind) => {
      const { open } = world();
      const a = open('a', {
        srv: kind === 'shared' ? stdio('one') : http('one'),
      });
      const connect = holdConnect('one');
      const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
      await settle();
      expect(shared()).toBe(MCPServerStatus.CONNECTING);

      connect.fail();
      await pass;

      expect(shared()).toBe(MCPServerStatus.DISCONNECTED);
      expect(getMCPServerLastError('srv')).toContain('one is down');
    },
  );

  it.each([
    ['reconnects', 'shared'],
    ['reconnects', 'own'],
    ['fails to reconnect', 'shared'],
    ['fails to reconnect', 'own'],
  ])(
    'stays connected while another connection %s (%s connection)',
    async (outcome, kind) => {
      const { pool, a, connect, added } = await connecting(kind);
      connect.open();
      await added;
      const seen: Array<MCPServerStatus | undefined> = [];
      const listener = (_: string, status?: MCPServerStatus) =>
        seen.push(status);
      addMCPStatusChangeListener(listener);
      const again = holdConnect('two');
      const restarting = pool.restartByName('srv', { entryIndex: 1 });
      await settle();
      expect(fake.connects.at(-1)).toBe('two');
      if (outcome === 'reconnects') again.open();
      else again.fail();
      await expect(restarting).resolves.toMatchObject([
        { restarted: outcome === 'reconnects' },
      ]);
      await settle();
      removeMCPStatusChangeListener(listener);

      expect(new Set(seen)).toEqual(new Set([MCPServerStatus.CONNECTED]));
      await remove(a);
      expect(shared()).toBe(
        outcome === 'reconnects'
          ? MCPServerStatus.CONNECTED
          : MCPServerStatus.DISCONNECTED,
      );
    },
  );

  it('is gone when the last session gave the server up', async () => {
    const { open } = world();
    const a = open('a');
    await add(a, 'one');
    await remove(a);
    await settle();

    expect(shared()).toBe(MCPServerStatus.DISCONNECTED);
  });
});

describe('the slot of a client-hosted server', () => {
  it('is free while the server is disabled, and taken again when it is enabled', async () => {
    const { budget, open } = world({ cap: 2 });
    const [a, b] = [open('a'), open('b')];
    await add(a, 'sdk');
    await add(b, 'sdk');
    await b.registry.disableMcpServer('srv');
    expect(budget.getReservedSlots()).toEqual(['srv']);

    await remove(a);
    expect(budget.getReservedSlots()).toEqual([]);

    b.config.setExcludedMcpServers([]);
    await b.registry.discoverToolsForServer('srv');
    expect(toolsOf(b)).toEqual(['sdk_v0']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
  });

  it('is free after a disconnect', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    await add(a, 'sdk');
    await a.registry.disconnectServer('srv');

    expect(budget.getReservedSlots()).toEqual([]);
    await expect(add(a, 'sdk', 'other')).resolves.toMatchObject({
      name: 'other',
    });
  });

  it('is not given to a server that is enabled when the limit is full', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    await add(a, 'sdk');
    await a.registry.disableMcpServer('srv');
    await add(a, 'sdk', 'other');

    a.config.setExcludedMcpServers([]);
    await a.registry.discoverToolsForServer('srv');

    expect(toolsOf(a)).toEqual([]);
    expect(toolsOf(a, 'other')).toEqual(['sdk_v0']);
    expect(budget.getReservedSlots()).toEqual(['other']);
    expect(openTargets()).toEqual(['sdk']);
    expect(budget.getRefusedServerNames()).toEqual(['srv']);
    await expect(a.manager.readResource('srv', 'x://y')).rejects.toBeInstanceOf(
      McpBudgetWouldExceedError,
    );
    expect(openTargets()).toEqual(['sdk']);
  });

  it('counts every session that has the server, also one that inherited it', async () => {
    const { budget, open } = world({ cap: 1 });
    const [a, b] = [open('a'), open('b')];
    await add(a, 'sdk');
    b.config.addRuntimeMcpServer('srv', sdk());
    await b.registry.discoverMcpTools();
    expect(toolsOf(b)).toEqual(['sdk_v0']);

    await remove(a);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    await b.registry.disableMcpServer('srv');
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('stays with a session whose server is down but can still reconnect', async () => {
    const { budget, open } = world({ cap: 1 });
    const [a, b, c] = [open('a'), open('b'), open('c')];
    await add(a, 'sdk');
    await add(b, 'sdk');
    await b.registry.disableMcpServer('srv');
    b.config.setExcludedMcpServers([]);
    holdConnect('sdk').fail();
    await b.registry.discoverToolsForServer('srv');
    expect(toolsOf(b)).toEqual([]);

    await remove(a);
    await expect(add(c, 'sdk', 'other')).rejects.toBeInstanceOf(
      McpBudgetWouldExceedError,
    );
    await b.manager.readResource('srv', 'x://y');

    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(openTargets()).toEqual(['sdk']);
  });
});
