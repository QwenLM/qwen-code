/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as GenAiLib from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  addMCPStatusChangeListener,
  getAllMCPServerStatuses,
  getMCPServerStatus,
  MCPServerStatus,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
} from './mcp-status.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { WorkspaceMcpBudget } from './mcp-workspace-budget.js';
import { ToolRegistry } from './tool-registry.js';

/** Every connection made, oldest first. */
const connections: Array<{ open: boolean }> = [];
const connect = vi.fn();
const close = vi.fn();

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  Client: vi.fn(() => {
    let connection: { open: boolean } | undefined;
    return {
      connect: vi.fn(async () => {
        await connect();
        connection = { open: true };
        connections.push(connection);
      }),
      close: vi.fn(async () => {
        await close();
        if (connection) connection.open = false;
      }),
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      setNotificationHandler: vi.fn(),
      getServerCapabilities: () => ({ tools: {} }),
      getInstructions: vi.fn(),
      listTools: async () => ({ tools: [{ name: 'ping' }] }),
    };
  }),
}));
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(() => ({ close: async () => {} })),
}));
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<typeof GenAiLib>()),
  mcpToTool: vi.fn(),
}));

const http = (path: string) =>
  ({ httpUrl: `http://127.0.0.1:9/${path}` }) as MCPServerConfig;
const stdio = (command: string) => ({ command }) as MCPServerConfig;
const sdk = { type: 'sdk' } as MCPServerConfig;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const openConnections = () => connections.filter(({ open }) => open).length;
const isConnected = () =>
  getMCPServerStatus('srv') === MCPServerStatus.CONNECTED;

/** Holds the next connection attempt until the returned function is called. */
function holdNextConnect(): (error?: Error) => void {
  let finish!: (error?: Error) => void;
  const held = new Promise<void>((resolve, reject) => {
    finish = (error) => (error ? reject(error) : resolve());
  });
  connect.mockImplementationOnce(() => held);
  return finish;
}

describe('a pooled MCP connection attempt that is no longer wanted', () => {
  let pool: McpTransportPool;
  let budget: WorkspaceMcpBudget;

  beforeEach(() => {
    connections.length = 0;
    connect.mockReset();
    close.mockReset();
    vi.mocked(GenAiLib.mcpToTool).mockImplementation(
      () =>
        ({
          tool: async () => ({
            functionDeclarations: [
              { name: 'ping', parametersJsonSchema: { type: 'object' } },
            ],
          }),
        }) as unknown as GenAiLib.CallableTool,
    );
    budget = new WorkspaceMcpBudget({ clientBudget: 2, mode: 'enforce' });
    pool = new McpTransportPool({ isTrustedFolder: () => false } as Config, {
      workspaceContext: {} as WorkspaceContext,
      debugMode: false,
      drainDelayMs: 0,
      budget,
    });
  });

  afterEach(async () => {
    await pool.drainAll();
    removeMCPServerStatus('srv');
  });

  function openSession(sessionId = 'a', servers = {}) {
    const config = makeFakeConfig({ mcpServers: servers, sessionId });
    config.setMcpTransportPool(pool);
    const registry = new ToolRegistry(config, undefined, vi.fn());
    const prompts = new PromptRegistry();
    const resources = new ResourceRegistry();
    Object.assign(config, {
      getToolRegistry: () => registry,
      getPromptRegistry: () => prompts,
      getResourceRegistry: () => resources,
    });
    const manager = registry.getMcpClientManager();
    return {
      config,
      registry,
      manager,
      add: (server: MCPServerConfig) =>
        manager.addRuntimeMcpServer('srv', server, 'client'),
      remove: () => manager.removeRuntimeMcpServer('srv', 'client'),
      hasTool: () => !!registry.getTool('mcp__srv__ping'),
      server: () => config.getRuntimeMcpServers()['srv'],
    };
  }

  describe.each([
    ['HTTP', http],
    ['stdio', stdio],
  ])('over %s', (_, target) => {
    it('keeps the tools of the server that replaced it', async () => {
      const session = openSession();
      await session.add(target('old'));
      await session.manager.disconnectServer('srv');
      await settle();
      const finish = holdNextConnect();
      const restore = session.manager.restorePooledConnection('srv');
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));

      await session.remove();
      await session.add(target('new'));
      finish();
      await restore;
      await settle();

      expect(session.hasTool()).toBe(true);
      expect(openConnections()).toBe(1);
      expect(isConnected()).toBe(true);
    });

    it.each(['removed first', 'replaced directly'])(
      'closes a first connection that is still pending when %s',
      async (order) => {
        const session = openSession();
        const finish = holdNextConnect();
        const first = session.add(target('old'));
        first.catch(() => undefined);

        if (order === 'removed first') await session.remove();
        await session.add(target('new'));
        finish();
        await expect(first).rejects.toThrow(/cancelled/);
        await settle();

        expect(session.hasTool()).toBe(true);
        expect(session.server()).toEqual(target('new'));
        expect(openConnections()).toBe(1);
        expect(isConnected()).toBe(true);
        expect(budget.getReservedSlots()).toEqual(['srv']);
      },
    );

    it.each(['disconnect', 'stop'] as const)(
      'keeps only the config of a pending add after %s',
      async (action) => {
        const session = openSession();
        const finish = holdNextConnect();
        const add = session.add(target('old'));
        add.catch(() => undefined);

        if (action === 'stop') await session.manager.stop();
        else await session.manager.disconnectServer('srv');
        finish();
        await expect(add).rejects.toThrow(/cancelled/);
        await settle();

        expect(session.hasTool()).toBe(false);
        expect(session.server()).toEqual(target('old'));
        expect(openConnections()).toBe(0);
        expect(budget.getReservedSlots()).toEqual([]);
      },
    );

    it('comes back when it is enabled again before it was connected', async () => {
      const session = openSession('a', { srv: target('old') });
      const finish = holdNextConnect();
      const discovery = session.registry.discoverMcpTools();
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

      await session.registry.disableMcpServer('srv');
      session.config.setExcludedMcpServers([]);
      const enabled = session.registry.discoverToolsForServer('srv');
      finish();
      await Promise.all([discovery, enabled]);
      await settle();

      expect(session.hasTool()).toBe(true);
      expect(openConnections()).toBe(1);
    });

    it.each(['disconnected', 'disabled'])(
      'can be enabled after its pending add was %s and has ended',
      async (action) => {
        const session = openSession();
        const server = target('target');
        const finish = holdNextConnect();
        const add = session.add(server);
        add.catch(() => undefined);

        if (action === 'disabled')
          await session.registry.disableMcpServer('srv');
        else await session.registry.disconnectServer('srv');
        finish();
        await expect(add).rejects.toThrow(/cancelled/);
        expect(session.server()).toEqual(server);
        expect(session.hasTool()).toBe(false);

        session.config.setExcludedMcpServers([]);
        await session.registry.discoverToolsForServer('srv');
        expect(session.hasTool()).toBe(true);
      },
    );

    it('keeps runtime config when a pending add is disabled and re-enabled', async () => {
      const session = openSession();
      const server = target('target');
      const finish = holdNextConnect();
      const add = session.add(server);
      add.catch(() => undefined);

      await session.registry.disableMcpServer('srv');
      session.config.setExcludedMcpServers([]);
      const enabled = session.registry.discoverToolsForServer('srv');
      finish();
      await Promise.all([expect(add).rejects.toThrow(/cancelled/), enabled]);

      expect(session.server()).toEqual(server);
      expect(session.hasTool()).toBe(true);
    });

    it('cancels a queued enable when a later disconnect wins', async () => {
      const session = openSession('a', {
        srv: target('target'),
        sibling: target('sibling'),
      });
      session.config.setExcludedMcpServers(['srv']);
      const finish = holdNextConnect();
      const discovery = session.registry.discoverMcpTools();
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

      session.config.setExcludedMcpServers([]);
      const enabled = session.registry.discoverToolsForServer('srv');
      await session.registry.disconnectServer('srv');
      finish();
      await Promise.all([discovery, enabled]);

      expect(connect).toHaveBeenCalledOnce();
      expect(session.hasTool()).toBe(false);
    });

    it('keeps a disconnected replacement in runtime config', async () => {
      const session = openSession();
      const finish = holdNextConnect();
      const first = session.add(target('old'));
      first.catch(() => undefined);
      const replacement = target('new');

      await session.add(replacement);
      await session.registry.disconnectServer('srv');
      finish();
      await expect(first).rejects.toThrow(/cancelled/);

      expect(session.server()).toEqual(replacement);
      expect(session.hasTool()).toBe(false);
    });

    it('keeps the connection in use when the same server is added again', async () => {
      const session = openSession();
      const [finishFirst, finishSecond] = [
        holdNextConnect(),
        holdNextConnect(),
      ];
      const [first, second] = [
        session.add(target('same')),
        session.add(target('same')),
      ];
      finishFirst();
      await first;
      finishSecond();
      await second;
      await settle();

      expect(connections[0].open).toBe(true);
      expect(openConnections()).toBe(1);
      expect(session.hasTool()).toBe(true);
      expect(isConnected()).toBe(true);
    });

    it('stays connected when the server it replaced fails to connect', async () => {
      const session = openSession();
      const finish = holdNextConnect();
      const first = session.add(target('old'));
      first.catch(() => undefined);
      await session.add(target('new'));
      finish(new Error('server is down'));
      await expect(first).rejects.toThrow();
      await settle();

      expect(session.hasTool()).toBe(true);
      expect(session.server()).toEqual(target('new'));
      expect(isConnected()).toBe(true);
      expect(budget.getReservedSlots()).toEqual(['srv']);
    });

    it('lets two adds of the same server succeed', async () => {
      const session = openSession();
      const finish = holdNextConnect();
      const adds = [session.add(target('same')), session.add(target('same'))];
      finish();
      await Promise.all(adds);

      expect(session.hasTool()).toBe(true);
      await settle();
      expect(openConnections()).toBe(1);
    });
  });

  it('uses the new connection when the first one is restarting', async () => {
    const session = openSession();
    const [finishFirst, finishSecond] = [holdNextConnect(), holdNextConnect()];
    const adds = [session.add(http('same')), session.add(http('same'))];
    finishFirst();
    await adds[0];
    const finishRestart = holdNextConnect();
    const restart = pool.restartByName('srv', { entryIndex: 0 });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(3));
    finishSecond();
    await adds[1];
    finishRestart();
    await restart;
    await settle();

    expect(openConnections()).toBe(1);
    expect(session.hasTool()).toBe(true);
  });

  it('stays connected while the unused connection is closing', async () => {
    const session = openSession();
    const adds = [session.add(http('same')), session.add(http('same'))];
    let finishClose!: () => void;
    close.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishClose = resolve)),
    );
    const statuses: unknown[] = [];
    const listener = (name: string, status: unknown) =>
      name === 'srv' && statuses.push(status);
    await Promise.race(adds);
    addMCPStatusChangeListener(listener);
    await Promise.all(adds);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());

    expect(isConnected()).toBe(true);
    finishClose();
    await settle();
    removeMCPStatusChangeListener(listener);
    expect(isConnected()).toBe(true);
    expect(statuses).not.toContain(MCPServerStatus.DISCONNECTED);
  });

  describe('when an SDK server uses the name', () => {
    it.each(['connecting', 'connected'])(
      'keeps the slot after it replaced a %s stdio server',
      async (state) => {
        const session = openSession();
        const finish = holdNextConnect();
        const first = session.add(stdio('old'));
        first.catch(() => undefined);
        await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
        if (state === 'connected') {
          finish();
          await first;
        }
        await session.add(sdk);
        finish();
        await first.catch(() => undefined);
        await settle();

        expect(session.hasTool()).toBe(true);
        expect(openConnections()).toBe(1);
        expect(budget.getReservedSlots()).toEqual(['srv']);
        await session.remove();
        expect(budget.getReservedSlots()).toEqual([]);
      },
    );

    it('keeps the slot until the last session is done with it', async () => {
      const [a, b] = [openSession('a'), openSession('b')];
      await a.add(sdk);
      await b.add(sdk);
      await a.remove();
      expect(budget.getReservedSlots()).toEqual(['srv']);
      await b.manager.stop();
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('releases the slot on disable and needs a free one on enable', async () => {
      const [a, b] = [openSession('a'), openSession('b')];
      const enable = () => {
        b.config.setExcludedMcpServers([]);
        return b.registry.discoverToolsForServer('srv');
      };
      await a.add(sdk);
      await b.add(sdk);
      await a.remove();
      await b.registry.disableMcpServer('srv');
      expect(budget.getReservedSlots()).toEqual([]);

      budget.tryReserve('one');
      budget.tryReserve('two');
      await enable();
      expect(b.hasTool()).toBe(false);
      expect(budget.getRefusedServerNames()).toEqual(['srv']);
      budget.release('one');
      await enable();
      expect(b.hasTool()).toBe(true);
      expect(budget.getReservedSlots()).toEqual(['two', 'srv']);
      expect(budget.getRefusedServerNames()).toEqual([]);
    });

    it.each(['enable', 'resource read'])(
      'does not keep the slot of another session when %s fails',
      async (attempt) => {
        const [a, b] = [openSession('a'), openSession('b')];
        await a.add(sdk);
        await b.add(sdk);
        await b.registry.disableMcpServer('srv');
        b.config.setExcludedMcpServers([]);
        connect.mockRejectedValueOnce(new Error('server is down'));
        await (attempt === 'enable'
          ? b.registry.discoverToolsForServer('srv')
          : expect(
              b.manager.readResource('srv', 'test://resource'),
            ).rejects.toThrow('server is down'));
        expect(budget.getReservedSlots()).toEqual(['srv']);
        expect(a.hasTool()).toBe(true);
        await a.remove();
        expect(budget.getReservedSlots()).toEqual([]);
      },
    );

    it('keeps the slot when a reconnect fails', async () => {
      const session = openSession();
      await session.add(sdk);
      connect.mockRejectedValueOnce(new Error('server is down'));
      await session.registry.discoverToolsForServer('srv');
      expect(budget.getReservedSlots()).toEqual(['srv']);
    });

    it('releases the slot when a connect fails', async () => {
      const session = openSession();
      const error = new Error('server is down');
      connect.mockRejectedValueOnce(error);
      await expect(session.add(sdk)).rejects.toThrow();
      expect(budget.getReservedSlots()).toEqual([]);

      await session.add(sdk);
      await session.registry.disableMcpServer('srv');
      session.config.setExcludedMcpServers([]);
      connect.mockRejectedValueOnce(error);
      await session.registry.discoverToolsForServer('srv');
      expect(budget.getReservedSlots()).toEqual([]);

      connect.mockRejectedValueOnce(error);
      await expect(
        session.manager.readResource('srv', 'test://resource'),
      ).rejects.toThrow('server is down');
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('leaves the slot to the stdio server that replaced it', async () => {
      const session = openSession();
      await session.add(sdk);
      await session.add(stdio('new'));
      expect(budget.getReservedSlots()).toEqual(['srv']);
      await pool.drainAll();
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('releases the slot when discovery finds the server excluded', async () => {
      const { config, manager } = openSession();
      await manager.addRuntimeMcpServer('channel_loop', sdk, 'client', {
        firstParty: true,
      });
      expect(budget.getReservedSlots()).toEqual(['channel_loop']);
      config.setExcludedMcpServers(['channel_loop']);
      await manager.discoverAllMcpToolsIncremental(config);
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('keeps the slot when it is removed and added in the same tick', async () => {
      const session = openSession();
      await session.add(sdk);
      const removed = session.remove();
      await session.add(sdk);
      await removed;
      expect(session.hasTool()).toBe(true);
      expect(budget.getReservedSlots()).toEqual(['srv']);
    });

    it('does not keep the slot for a resource read of another server', async () => {
      const a = openSession('a');
      const b = openSession('b', { srv: stdio('settings') });
      await b.manager.addRuntimeMcpServer('previous', sdk, 'client');
      await b.manager.removeRuntimeMcpServer('previous', 'client');
      await a.add(sdk);
      connect.mockClear();
      const finish = holdNextConnect();
      const read = b.manager.readResource('srv', 'test://resource');
      read.catch(() => undefined);
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
      await a.remove();
      expect(budget.getReservedSlots()).toEqual([]);
      finish(new Error('server is down'));
      await expect(read).rejects.toThrow('server is down');
    });

    it('releases the slot when a pending server of another session fails last', async () => {
      const [a, b] = [openSession('a'), openSession('b')];
      await a.add(sdk);
      const finish = holdNextConnect();
      const pending = b.add(stdio('other'));
      pending.catch(() => undefined);
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
      await a.remove();
      expect(budget.getReservedSlots()).toEqual(['srv']);
      finish(new Error('server is down'));
      await expect(pending).rejects.toThrow();
      expect(budget.getReservedSlots()).toEqual([]);
    });
  });

  it('leaves a shared connection to the other session', async () => {
    const [a, b] = [openSession('a'), openSession('b')];
    const finish = holdNextConnect();
    const adds = [a.add(stdio('shared')), b.add(stdio('shared'))];
    adds[0].catch(() => undefined);

    await a.remove();
    finish();
    await expect(adds[0]).rejects.toThrow(/cancelled/);
    await adds[1];
    await settle();

    expect([a.hasTool(), b.hasTool()]).toEqual([false, true]);
    expect([connect.mock.calls.length, openConnections()]).toEqual([1, 1]);
    expect(isConnected()).toBe(true);
  });

  it.each([
    ['replaced', 'other', false],
    ['removed and added again', 'shared', true],
  ])(
    'keeps the tools when a shared server is %s in the same tick',
    async (_, command, removed) => {
      const [a, b, c] = [openSession('a'), openSession('b'), openSession('c')];
      await b.add(stdio('shared'));
      await c.add(stdio('other'));

      const first = a.add(stdio('shared'));
      first.catch(() => undefined);
      if (removed) void a.remove();
      await a.add(stdio(command));
      await first.catch(() => undefined);
      await settle();

      expect(a.server()).toEqual(stdio(command));
      expect([a.hasTool(), b.hasTool(), c.hasTool()]).toEqual([
        true,
        true,
        true,
      ]);
      expect(openConnections()).toBe(2);
    },
  );

  it('keeps the shared reservation and status when a pending session stops', async () => {
    const [a, b] = [openSession('a'), openSession('b')];
    const finish = holdNextConnect();
    const server = stdio('shared');
    const first = a.add(server);
    first.catch(() => undefined);
    const surviving = b.add(server);

    await a.manager.stop();
    finish();
    await Promise.all([expect(first).rejects.toThrow(/cancelled/), surviving]);

    expect([a.hasTool(), b.hasTool()]).toEqual([false, true]);
    expect(openConnections()).toBe(1);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(isConnected()).toBe(true);
  });

  it('keeps runtime config while re-enable is waiting for discovery', async () => {
    const session = openSession('a', { sibling: http('sibling') });
    const server = http('target');
    const finishAdd = holdNextConnect();
    const add = session.add(server);
    add.catch(() => undefined);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

    await session.registry.disableMcpServer('srv');
    const finishDiscovery = holdNextConnect();
    const discovery = session.registry.discoverMcpTools();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));

    session.config.setExcludedMcpServers([]);
    const enabled = session.registry.discoverToolsForServer('srv');
    finishAdd();
    await expect(add).rejects.toThrow(/cancelled/);
    finishDiscovery();
    await Promise.all([discovery, enabled]);

    expect(session.server()).toEqual(server);
    expect(session.hasTool()).toBe(true);
  });

  it('keeps the re-enabled runtime config after a second disconnect', async () => {
    const session = openSession();
    const server = http('target');
    const finish = holdNextConnect();
    const add = session.add(server);
    add.catch(() => undefined);

    await session.registry.disableMcpServer('srv');
    session.config.setExcludedMcpServers([]);
    await session.registry.discoverToolsForServer('srv');
    expect(session.hasTool()).toBe(true);
    await session.registry.disconnectServer('srv');
    finish();
    await expect(add).rejects.toThrow(/cancelled/);

    expect(session.server()).toEqual(server);
    expect(session.hasTool()).toBe(false);
  });

  it('keeps runtime config while discovery waits for another server to restore', async () => {
    const session = openSession('a', { sibling: http('sibling') });
    const server = http('target');
    const finishAdd = holdNextConnect();
    const add = session.add(server);
    add.catch(() => undefined);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

    await session.registry.disconnectServer('srv');
    const finishRestore = holdNextConnect();
    const restore = session.manager.restorePooledConnection('sibling');
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));

    const enabled = session.registry.discoverToolsForServer('srv');
    finishAdd();
    await expect(add).rejects.toThrow(/cancelled/);
    finishRestore();
    await Promise.all([restore, enabled]);

    expect(session.server()).toEqual(server);
    expect(session.hasTool()).toBe(true);
  });

  it('releases the reservation when a disabled pending add fails', async () => {
    const session = openSession();
    const server = stdio('target');
    let failConnect!: (error: Error) => void;
    connect.mockImplementationOnce(
      () => new Promise<void>((_, reject) => (failConnect = reject)),
    );
    const add = session.add(server);
    add.catch(() => undefined);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

    await session.registry.disableMcpServer('srv');
    failConnect(new Error('connection failed'));
    await expect(add).rejects.toThrow(/cancelled/);

    expect(session.server()).toEqual(server);
    expect(session.hasTool()).toBe(false);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('clears status when the only HTTP add is disabled', async () => {
    const session = openSession();
    const finish = holdNextConnect();
    const add = session.add(http('target'));
    add.catch(() => undefined);

    await session.registry.disableMcpServer('srv');
    finish();
    await expect(add).rejects.toThrow(/cancelled/);

    expect(getAllMCPServerStatuses().has('srv')).toBe(false);
  });
});
