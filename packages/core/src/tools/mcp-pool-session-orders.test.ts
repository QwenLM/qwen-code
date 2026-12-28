/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The real pool, budget, managers and registries of several sessions over a
// faked MCP SDK client: what a session shows and can call must follow what
// it last asked for, in whatever order connection attempts finish.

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
  delayTransports,
  entriesOf,
  http,
  openTargets,
  promptsOf,
  remove,
  resourcesOf,
  runningProcesses,
  settle,
  settlePool,
  stdio,
  toolsOf,
  world,
} from '../test-utils/mcp-pool-world.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import {
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
} from './mcp-client-manager.js';
import {
  addMCPStatusChangeListener,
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

describe('a connection attempt that finishes after the session moved on', () => {
  it('registers nothing after the server was disconnected', async () => {
    const { budget, pool, open } = world();
    const a = open('a');
    const connect = holdConnect('one');
    const added = add(a, 'one');
    await settle();

    await a.registry.disconnectServer('srv');
    connect.open();
    await added.catch(() => {});
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(promptsOf(a)).toEqual([]);
    expect(resourcesOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    expect(entriesOf(pool)).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
    expect(a.manager.getServerStatus('srv')).not.toBe(
      MCPServerStatus.CONNECTED,
    );
  });

  it('registers nothing after the server was disabled', async () => {
    const { budget, open } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();

    await a.registry.disableMcpServer('srv');
    connect.open();
    await pass;
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('registers nothing after the server was removed', async () => {
    const { budget, open } = world();
    const a = open('a');
    const connect = holdConnect('one');
    const added = add(a, 'one');
    await settle();

    await remove(a);
    connect.open();
    await added.catch(() => {});
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(a.config.getRuntimeMcpServers()['srv']).toBeUndefined();
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
    // The add is told that it did not happen.
    await expect(added).rejects.toBeInstanceOf(McpServerSpawnFailedError);
  });

  it.each([
    // Shared: kept for a session that wants it back, and counted.
    { configFor: stdio, left: 'a counted stdio', count: 1 },
    { configFor: http, left: 'no HTTP', count: 0 },
  ])(
    'leaves $left connection when it is given up while it reports connected',
    async ({ configFor, count }) => {
      const { budget, pool, open } = world({ cap: 1, drainDelayMs: 60_000 });
      const a = open('a');
      let gaveUp = false;
      const giveUp = (name: string, status: MCPServerStatus | undefined) => {
        // The client reports its handshake first, the entry the discovery.
        const ready = entriesOf(pool)[0]?.status === MCPServerStatus.CONNECTED;
        if (gaveUp || !ready || status !== MCPServerStatus.CONNECTED) return;
        gaveUp = true;
        void a.registry.disconnectServer(name);
      };
      addMCPStatusChangeListener(giveUp);
      try {
        const added = a.manager.addRuntimeMcpServer(
          'srv',
          configFor('one'),
          'client',
        );
        await expect(added).rejects.toBeInstanceOf(McpServerSpawnFailedError);
      } finally {
        removeMCPStatusChangeListener(giveUp);
      }
      await settle();

      expect(gaveUp).toBe(true);
      expect(toolsOf(a)).toEqual([]);
      expect(openTargets()).toHaveLength(count);
      expect(entriesOf(pool)).toHaveLength(count);
      expect(budget.getReservedSlots()).toHaveLength(count);
    },
  );

  it('leaves the tools of the server that replaced it', async () => {
    const { budget, open } = world();
    const a = open('a');
    const slow = holdConnect('one');
    const first = add(a, 'one');
    await settle();

    await add(a, 'two');
    expect(toolsOf(a)).toEqual(['two_v0']);
    slow.open();
    await first.catch(() => {});
    await settle();

    expect(toolsOf(a)).toEqual(['two_v0']);
    expect(promptsOf(a)).toEqual(['two_v0']);
    expect(resourcesOf(a)).toEqual(['two_v0']);
    expect(openTargets()).toEqual(['two']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    await expect(first).rejects.toBeInstanceOf(McpServerSpawnFailedError);
    await expect(first).rejects.toThrow(
      "the request was replaced by a newer one for MCP server 'srv'",
    );
  });

  it('does not undo the server that replaced it when it fails', async () => {
    const { open } = world();
    const a = open('a');
    const slow = holdConnect('one');
    const first = add(a, 'one');
    await settle();

    await add(a, 'two');
    slow.fail();
    await expect(first).rejects.toBeInstanceOf(McpServerSpawnFailedError);
    await expect(first).rejects.toThrow(
      "the request was replaced by a newer one for MCP server 'srv'",
    );
    await settle();

    expect(toolsOf(a)).toEqual(['two_v0']);
    expect(a.config.getRuntimeMcpServers()['srv']).toMatchObject({
      command: 'two',
    });
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    expect(openTargets()).toEqual(['two']);
  });

  it('opens nothing for a session that stopped', async () => {
    const { budget, pool, open, close } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();

    await close(a);
    connect.open();
    await pass;
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    expect(entriesOf(pool)).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);

    // Whatever still runs for the stopped session cannot acquire again.
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await a.manager.restorePooledConnection('srv');
    await settle();
    expect(openTargets()).toEqual([]);
    expect(toolsOf(a)).toEqual([]);
  });

  it('keeps the attempt for another session that still waits for it', async () => {
    const { open } = world();
    const a = open('a');
    const b = open('b');
    const connect = holdConnect('one');
    const first = add(a, 'one');
    const second = add(b, 'one');
    await settle();

    await remove(a);
    connect.open();
    await second;
    await first.catch(() => {});

    expect(fake.connects).toEqual(['one']);
    expect(toolsOf(a)).toEqual([]);
    expect(toolsOf(b)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
  });

  it('follows the last of two overlapping discovery passes', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const first = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();

    a.config.setExcludedMcpServers(['srv']);
    const second = a.manager.discoverAllMcpToolsIncremental(a.config);
    connect.open();
    await Promise.all([first, second]);
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
  });

  it('does not connect a server that is being disabled', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);

    const disabled = a.registry.disableMcpServer('srv');
    const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
    const added = add(a, 'two');
    await Promise.all([disabled, pass, added.catch(() => {})]);
    await settle();

    expect(a.config.isMcpServerDisabled('srv')).toBe(true);
    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    await expect(added).rejects.toThrow(/excludedMcpServers/);
  });

  it('keeps the server added while the removed one was still closing', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    await add(a, 'sdk');

    const removed = remove(a);
    const added = add(a, 'one');
    await Promise.all([removed, added]);
    await settle();

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);

    const disconnected = a.registry.disconnectServer('srv');
    const again = add(a, 'sdk');
    await Promise.all([disconnected, again]);
    await settle();
    expect(toolsOf(a)).toEqual(['sdk_v0']);
    expect(openTargets()).toEqual(['sdk']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
  });

  it('leaves nothing open when a server is restarted while it connects', async () => {
    const { pool, budget, open } = world();
    const a = open('a');
    const connect = holdConnect('one');
    const added = a.manager.addRuntimeMcpServer('srv', http('one'), 'client');
    added.catch(() => {});
    await settle();

    await expect(pool.restartByName('srv')).resolves.toMatchObject([
      { restarted: false },
    ]);
    await remove(a);
    connect.open();
    await settlePool(pool);

    expect(fake.connects).toEqual(['one']);
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('stops a local server at once, and lets a remote one finish connecting so that its session can be ended', async () => {
    const { pool, open } = world();
    const a = open('a');
    const local = holdConnect('one');
    const remote = holdConnect('two');
    add(a, 'one');
    a.manager.addRuntimeMcpServer('far', http('two'), 'client').catch(() => {});
    await settle();

    await remove(a);
    await a.manager.removeRuntimeMcpServer('far', 'client');
    await settle();
    local.open();
    remote.open();
    await settlePool(pool);

    // The process was killed while it started; the remote handshake went
    // through and was then closed properly.
    expect(fake.connected).toEqual(['two']);
    expect(openTargets()).toEqual([]);
    expect(toolsOf(a)).toEqual([]);
    expect(toolsOf(a, 'far')).toEqual([]);
  });

  it('joins a second request for the same server instead of connecting twice', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const first = a.manager.discoverAllMcpToolsIncremental(a.config);
    const second = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();
    connect.open();
    await Promise.all([first, second]);

    expect(fake.connects).toEqual(['one']);
    expect(toolsOf(a)).toEqual(['one_v0']);
  });
});

describe('a session keeps what it asked for', () => {
  it('keeps the tools of a connected server that is enabled again', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    expect(toolsOf(a)).toEqual(['one_v0']);

    await a.registry.discoverToolsForServer('srv');

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(promptsOf(a)).toEqual(['one_v0']);
    expect(resourcesOf(a)).toEqual(['one_v0']);
    expect(fake.connects).toEqual(['one']);
  });

  it('shows the tools again after a full rediscovery', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.registry.discoverMcpTools();
    await a.registry.discoverMcpTools();

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(fake.connects).toEqual(['one']);
  });

  it('gets the new tools of a restarted server', async () => {
    const { pool, open } = world();
    const a = open('a', { srv: stdio('one') });
    const b = open('b', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await b.manager.discoverAllMcpToolsIncremental(b.config);

    fake.version.set('one', 1);
    await pool.restartByName('srv');
    await settle();

    expect(toolsOf(a)).toEqual(['one_v1']);
    expect(toolsOf(b)).toEqual(['one_v1']);
    expect(openTargets()).toEqual(['one']);
  });

  it('connects again when asked after its connection was lost for good', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    const down = holdConnect('one');
    const restart = a.registry.discoverToolsForServer('srv', true);
    restart.catch(() => {});
    await settle();
    down.fail();
    await restart.catch(() => {});
    await settle();
    expect(toolsOf(a)).toEqual([]);
    expect(a.manager.getServerStatus('srv')).not.toBe(
      MCPServerStatus.CONNECTED,
    );

    await a.manager.restorePooledConnection('srv');

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    expect(openTargets()).toEqual(['one']);
  });

  it('reads a resource of a lost server through the pool again', async () => {
    const { budget, pool, open } = world({ cap: 1 });
    const a = open('a', { srv: stdio('one') });
    const b = open('b', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await b.manager.discoverAllMcpToolsIncremental(b.config);
    await a.manager.disconnectServer('srv');
    expect(toolsOf(a)).toEqual([]);

    await a.manager.readResource('srv', 'x://one_v0');

    // No connection of its own next to the shared one.
    expect(fake.connects).toEqual(['one']);
    expect(entriesOf(pool)).toMatchObject([{ refs: 2 }]);
    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(a.manager.getMcpDirectClientCount()).toBe(0);
    expect(budget.getReservedSlots()).toEqual(['srv']);
  });

  it.each([
    { transport: 'stdio', configFor: stdio },
    { transport: 'HTTP', configFor: http },
  ])(
    'reads on the cold $transport connection when its catalog times out',
    async ({ transport, configFor }) => {
      const { budget, pool, open } = world({ cap: 1 });
      const cfg = { ...configFor('one'), discoveryTimeoutMs: 100 };
      const a = open('a', { srv: cfg });
      const discoverySession =
        transport === 'stdio' ? open('b', { srv: cfg }) : a;
      let finishListing!: (snapshot: {
        tools: [];
        prompts: [];
        resources: [];
      }) => void;
      const listing = new Promise<{ tools: []; prompts: []; resources: [] }>(
        (resolve) => {
          finishListing = resolve;
        },
      );
      const discover = vi
        .spyOn(McpClient.prototype, 'discoverAndReturn')
        .mockReturnValueOnce(listing);
      const discoverNormally =
        discoverySession.manager.restorePooledConnection('srv');
      const read = a.registry.readMcpResource('srv', 'x://one_v0');

      try {
        await Promise.all([
          expect(read).resolves.toEqual({
            contents: [{ uri: 'x://one_v0', text: 'resource from one' }],
          }),
          expect(discoverNormally).rejects.toThrow('Timed out'),
        ]);
        expect(fake.connected).toEqual(['one']);
        expect(toolsOf(a)).toEqual([]);
        expect(toolsOf(discoverySession)).toEqual([]);
        expect(entriesOf(pool)).toEqual([]);
        expect(budget.getReservedSlots()).toEqual([]);
      } finally {
        finishListing({ tools: [], prompts: [], resources: [] });
        discover.mockRestore();
      }

      await a.manager.restorePooledConnection('srv');
      expect(toolsOf(a)).toEqual(['one_v0']);
    },
  );

  it('can be closed and loaded again under the same id', async () => {
    const { pool, open, close } = world();
    const first = open('a', { srv: stdio('one') });
    await first.manager.discoverAllMcpToolsIncremental(first.config);
    await close(first);
    // One close path releases a session the pool no longer knows.
    pool.releaseSession('a');

    const again = open('a', { srv: stdio('one') });
    await again.manager.discoverAllMcpToolsIncremental(again.config);

    expect(toolsOf(again)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
  });
});

describe('sessions do not damage each other', () => {
  it('keeps the connection of a session whose sub-agent finished', async () => {
    const { pool, open } = world();
    const parent = open('a', { srv: stdio('one') });
    await parent.manager.discoverAllMcpToolsIncremental(parent.config);
    // A sub-agent has registries of its own under the parent's session id.
    const subAgent = open('a', { srv: stdio('one') });
    await subAgent.manager.discoverAllMcpToolsIncremental(subAgent.config);
    expect(toolsOf(subAgent)).toEqual(['one_v0']);

    await subAgent.manager.stop();
    await settle();

    expect(toolsOf(subAgent)).toEqual([]);
    expect(toolsOf(parent)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(entriesOf(pool)).toMatchObject([{ refs: 1 }]);

    fake.version.set('one', 1);
    await pool.restartByName('srv');
    await settle();
    expect(toolsOf(parent)).toEqual(['one_v1']);
  });

  it('leaves the other session its server when one removes or replaces it', async () => {
    const { budget, open } = world();
    const a = open('a');
    const b = open('b');
    await add(a, 'one');
    await add(b, 'one');

    await add(a, 'two');
    expect(toolsOf(b)).toEqual(['one_v0']);
    await remove(a);
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(toolsOf(b)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(b.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
  });
});

describe('the limit on MCP servers', () => {
  it('counts a server until its last user gave it up', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    const b = open('b');
    await add(a, 'one');
    await add(b, 'one');

    await remove(a);
    await settle();
    expect(budget.getReservedSlots()).toEqual(['srv']);
    await expect(add(a, 'four', 'other')).rejects.toBeInstanceOf(
      McpBudgetWouldExceedError,
    );
    expect(a.config.getRuntimeMcpServers()['other']).toBeUndefined();

    await remove(b);
    await settle();
    await add(a, 'four', 'other');
    expect(toolsOf(a, 'other')).toEqual(['four_v0']);
    expect(budget.getReservedSlots()).toEqual(['other']);
  });

  it.each([
    { target: 'four', mode: 'enforce' },
    { target: 'sdk', mode: 'enforce' },
    { target: 'four', mode: 'warn' },
    { target: 'sdk', mode: 'warn' },
  ] as const)(
    'gives an idle slot to $target at once in $mode mode',
    async ({ target, mode }) => {
      // The removed server's connection lingers for a while so that a session
      // which wants it back need not start it again.
      const { budget, open } = world({ cap: 1, drainDelayMs: 60_000, mode });
      const a = open('a');
      await add(a, 'one');
      await remove(a);
      expect(openTargets()).toEqual(['one']);

      await add(a, target, 'other');
      await settle();

      expect(toolsOf(a, 'other')).toEqual([`${target}_v0`]);
      expect(openTargets()).toEqual([target]);
      expect(budget.getReservedSlots()).toEqual(['other']);
    },
  );

  it('still skips a runtime add in warn mode when the slot is in use', async () => {
    const { budget, open } = world({ cap: 1, mode: 'warn' });
    const a = open('a');
    await add(a, 'one');

    await expect(add(a, 'sdk', 'other')).resolves.toEqual({
      name: 'other',
      skipped: true,
      reason: 'budget_warning_only',
    });
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(openTargets()).toEqual(['one']);
  });

  it('reclaims enough idle slots after discovery exceeds the warn budget', async () => {
    const { budget, open } = world({
      cap: 1,
      drainDelayMs: 60_000,
      mode: 'warn',
    });
    const a = open('a', { srv: stdio('one'), other: stdio('two') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    expect(openTargets()).toEqual(['one', 'two']);

    await a.manager.disconnectServer('srv');
    await expect(add(a, 'four', 'far')).resolves.toMatchObject({
      skipped: true,
    });
    expect(openTargets()).toEqual(['one', 'two']);

    await a.manager.disconnectServer('other');
    await add(a, 'four', 'far');
    await settle();
    expect(openTargets()).toEqual(['four']);
    expect(budget.getReservedSlots()).toEqual(['far']);
  });

  it('skips an idle entry whose name still has a direct holder', async () => {
    const { budget, open } = world({ cap: 2, drainDelayMs: 60_000 });
    const a = open('a');
    const b = open('b');
    await add(a, 'one');
    await add(b, 'sdk');
    await add(a, 'two', 'other');
    await remove(a);
    await remove(a, 'other');
    expect(openTargets()).toEqual(['one', 'sdk', 'two']);

    await add(a, 'four', 'far');
    await settle();

    expect(toolsOf(a, 'far')).toEqual(['four_v0']);
    expect(openTargets()).toEqual(['four', 'one', 'sdk']);
    expect(budget.getReservedSlots()).toEqual(['srv', 'far']);
  });

  it('frees the slot of an attempt that was given up or failed', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    const slow = holdConnect('one');
    const first = add(a, 'one');
    await settle();
    await remove(a);
    await add(a, 'four', 'other');
    slow.open();
    await first.catch(() => {});
    await settle();
    expect(budget.getReservedSlots()).toEqual(['other']);

    await remove(a, 'other');
    await settle();
    const down = holdConnect('one');
    const failing = add(a, 'one');
    await settle();
    down.fail();
    await expect(failing).rejects.toBeInstanceOf(McpServerSpawnFailedError);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('keeps the slot of a name while it changes between a shared and a session-owned server', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    await add(a, 'one');

    await add(a, 'sdk');
    await settle();
    expect(toolsOf(a)).toEqual(['sdk_v0']);
    expect(openTargets()).toEqual(['sdk']);
    expect(budget.getReservedSlots()).toEqual(['srv']);

    await add(a, 'one');
    await settle();
    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(budget.getReservedSlots()).toEqual(['srv']);

    await remove(a);
    await settle();
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it("keeps a session-owned server's slot when a shared server of that name closes", async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    const b = open('b');
    await add(b, 'sdk');
    await add(a, 'one');
    expect(budget.getReservedSlots()).toEqual(['srv']);

    await remove(a);
    await settle();
    expect(openTargets()).toEqual(['sdk']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    await expect(add(a, 'four', 'other')).rejects.toBeInstanceOf(
      McpBudgetWouldExceedError,
    );

    await remove(b);
    await settle();
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('leaves nothing open or reserved when every session has ended', async () => {
    const { budget, pool, open, close } = world();
    const a = open('a', { srv: stdio('one') });
    const b = open('b');
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await add(b, 'two');
    await add(b, 'sdk', 'other');
    const slow = holdConnect('four');
    const pending = add(a, 'four', 'other');
    await settle();

    await close(a);
    await close(b);
    slow.open();
    await pending.catch(() => {});
    await settle();

    expect(openTargets()).toEqual([]);
    expect(pool.getSnapshot().total).toBe(0);
    expect(budget.getReservedSlots()).toEqual([]);
  });
});

describe('what a session reports', () => {
  it('lists instructions and event subscriptions only of the connection it holds', async () => {
    vi.spyOn(McpClient.prototype, 'getEvents').mockImplementation(function (
      this: McpClient,
    ) {
      return {
        client: {} as never,
        connectionId: this.getInstructions() as never,
        connected: this.getStatus() === MCPServerStatus.CONNECTED,
      };
    });
    const { pool, open } = world();
    const a = open('a');
    const eventsOf = () =>
      Object.fromEntries(
        [...a.manager.getEventsClients()].map(([name, events]) => [
          name,
          `${events.connectionId}${events.connected ? '' : ' (down)'}`,
        ]),
      );

    await add(a, 'one');
    expect(eventsOf()).toEqual({ srv: 'use one' });
    expect(a.manager.getServerInstructions().get('srv')).toBe('use one');

    // Kept: the same request again.
    await add(a, 'one');
    expect(eventsOf()).toEqual({ srv: 'use one' });

    // Replaced, with the old attempt still running.
    const slow = holdConnect('two');
    const replacing = add(a, 'two');
    await settle();
    expect(eventsOf()).toEqual({});
    slow.open();
    await replacing;
    expect(eventsOf()).toEqual({ srv: 'use two' });
    expect(a.manager.getServerInstructions().get('srv')).toBe('use two');

    // Restarted.
    await pool.restartByName('srv');
    await settle();
    expect(eventsOf()).toEqual({ srv: 'use two' });

    // Given up.
    await a.registry.disconnectServer('srv');
    expect(eventsOf()).toEqual({});
    expect(a.manager.getServerInstructions().has('srv')).toBe(false);
  });

  it('does not count a server it gave up', async () => {
    const { open } = world();
    const a = open('a');
    const b = open('b');
    await add(a, 'one');
    await add(b, 'one');
    expect(a.manager.getMcpClientAccounting().total).toBe(1);

    await remove(a);

    expect(a.manager.getMcpClientAccounting().total).toBe(0);
    expect(b.manager.getMcpClientAccounting().total).toBe(1);
  });
});

describe('a request that arrives before the transport of the attempt exists', () => {
  // Creating a transport is asynchronous, so the first few microtasks of an
  // attempt have nothing that could be closed yet.
  const gaps = [0, 1, 2, 3, 4, 6, 8, 12];
  const after = async (microtasks: number) => {
    for (let i = 0; i < microtasks; i++) await Promise.resolve();
  };
  // The server takes its time to answer, as a real one does, and so does
  // creating its transport.
  beforeEach(() => {
    holdConnect('one');
    delayTransports(() => 5);
  });

  it.each(gaps)(
    'starts no process for a server removed %i microtasks after it was added',
    async (gap) => {
      const { open } = world();
      const a = open('a');
      add(a, 'one');
      await after(gap);
      await remove(a);
      await settle();

      expect(runningProcesses()).toEqual([]);
      expect(openTargets()).toEqual([]);
      expect(toolsOf(a)).toEqual([]);
    },
  );

  it.each(gaps)(
    'starts no process for a session stopped %i microtasks after an add',
    async (gap) => {
      const { open, close } = world();
      const a = open('a');
      add(a, 'one');
      await after(gap);
      await close(a);
      await settle();

      expect(runningProcesses()).toEqual([]);
      expect(openTargets()).toEqual([]);
    },
  );

  it.each(gaps)(
    'runs only the replacement of a server replaced %i microtasks after it was added',
    async (gap) => {
      const { open } = world();
      const a = open('a');
      add(a, 'one');
      await after(gap);
      await add(a, 'two');
      await settle();

      expect(runningProcesses()).toEqual(['two']);
      expect(toolsOf(a)).toEqual(['two_v0']);
    },
  );

  it.each(gaps)(
    'starts no process for a client-hosted server replaced %i microtasks after a local one was added',
    async (gap) => {
      const { open } = world();
      const a = open('a');
      add(a, 'one');
      await after(gap);
      await add(a, 'sdk');
      await settle();

      expect(runningProcesses()).toEqual([]);
      expect(openTargets()).toEqual(['sdk']);
    },
  );
});

describe('shutting the pool down', () => {
  it('ends a local attempt and returns when its process is gone', async () => {
    const { pool, open } = world();
    const a = open('a');
    holdConnect('one');
    const added = add(a, 'one');
    await settle();
    expect(runningProcesses()).toEqual(['one']);

    await pool.drainAll({ timeoutMs: 1000 });

    expect(runningProcesses()).toEqual([]);
    await expect(added).rejects.toBeInstanceOf(McpServerSpawnFailedError);
  });

  it('waits for a remote attempt to finish so that its session can be ended', async () => {
    const { pool, open } = world();
    const a = open('a');
    const remote = holdConnect('two');
    const added = a.manager.addRuntimeMcpServer('far', http('two'), 'client');
    added.catch(() => {});
    await settle();

    let returned = false;
    const drained = pool.drainAll({ timeoutMs: 5000 }).then(() => {
      returned = true;
    });
    await settle();
    expect(returned).toBe(false);

    remote.open();
    await drained;
    expect(fake.connected).toEqual(['two']);
    expect(openTargets()).toEqual([]);
    await expect(added).rejects.toBeInstanceOf(McpServerSpawnFailedError);
  });

  it('waits for the connection of a session that gave it up a moment ago', async () => {
    const { pool, open } = world();
    const a = open('a');
    const remote = holdConnect('two');
    a.manager.addRuntimeMcpServer('far', http('two'), 'client').catch(() => {});
    await settle();
    await a.manager.removeRuntimeMcpServer('far', 'client');

    let returned = false;
    const drained = pool.drainAll({ timeoutMs: 5000 }).then(() => {
      returned = true;
    });
    await settle();
    expect(returned).toBe(false);
    remote.open();
    await drained;
    expect(openTargets()).toEqual([]);
  });
});

describe('a runtime add and the configuration it is added to', () => {
  it('succeeds when a discovery pass runs while it connects', async () => {
    const { open } = world();
    const a = open('a');
    const one = holdConnect('one');
    const added = add(a, 'one');
    await settle();
    const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();
    one.open();

    await expect(added).resolves.toMatchObject({ name: 'srv' });
    await pass;
    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(fake.connects).toEqual(['one']);
  });

  it('keeps its connection through the next discovery pass', async () => {
    const { open } = world();
    const a = open('a');
    await add(a, 'one');
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();

    expect(fake.connects).toEqual(['one']);
    expect(toolsOf(a)).toEqual(['one_v0']);
  });

  it('leaves the configured server it shadowed when it fails, connected before or not', async () => {
    const { open } = world();
    const connected = open('a', { srv: stdio('cfg') });
    await connected.manager.discoverAllMcpToolsIncremental(connected.config);
    expect(toolsOf(connected)).toEqual(['cfg_v0']);
    const connecting = open('b', { other: stdio('cfg2') });
    const cfg2 = holdConnect('cfg2');
    const pass = connecting.manager.discoverAllMcpToolsIncremental(
      connecting.config,
    );
    await settle();

    holdConnect('one').fail();
    await expect(add(connected, 'one')).rejects.toBeInstanceOf(
      McpServerSpawnFailedError,
    );
    holdConnect('two').fail();
    await expect(add(connecting, 'two', 'other')).rejects.toBeInstanceOf(
      McpServerSpawnFailedError,
    );
    cfg2.open();
    await pass;
    await settle();

    expect(toolsOf(connected)).toEqual(['cfg_v0']);
    expect(toolsOf(connecting, 'other')).toEqual(['cfg2_v0']);
  });
});
