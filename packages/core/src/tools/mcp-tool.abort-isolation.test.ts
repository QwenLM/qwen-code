/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  getMCPServerStatus,
  markMCPConnectionTeardownIntent,
  MCPServerStatus,
  recordMCPConnectionStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import { DiscoveredMCPTool, type McpDirectClient } from './mcp-tool.js';
import type { McpAppToolResult } from './tools.js';

const serverName = 'abort-isolation-server';

function invocation(isolated: boolean, existingClient?: McpDirectClient) {
  const discoverToolsForServer = vi.fn().mockResolvedValue(undefined);
  const ensureTool = vi.fn().mockResolvedValue(undefined);
  const config = {
    getToolRegistry: () => ({
      mcpStatusIsolated: isolated,
      discoverToolsForServer,
      ensureTool,
    }),
  } as unknown as Config;
  const client: McpDirectClient = existingClient ?? {
    callTool: vi.fn(() => new Promise<McpAppToolResult>(() => {})),
  };
  const tool = new DiscoveredMCPTool(
    { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
    serverName,
    'read',
    'An MCP tool',
    { type: 'object', properties: {} },
    undefined,
    undefined,
    config,
    client,
  );
  if (!existingClient) {
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
  }
  return { client, tool, discoverToolsForServer, ensureTool };
}

async function abortCall(tool: DiscoveredMCPTool) {
  const controller = new AbortController();
  const execution = tool.build({}).execute(controller.signal);
  controller.abort();
  await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
}

describe('abort repair by MCP connection identity', () => {
  afterEach(() => removeMCPServerStatus(serverName));

  it('repairs its own disconnected transport without changing shared status', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const agent = invocation(true);
    await abortCall(agent.tool);

    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);

    await vi.waitFor(() =>
      expect(agent.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(agent.client.callTool).toHaveBeenCalledOnce();
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
  });

  it('keeps same-named shared and agent repairs independently armed', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const shared = invocation(false);
    const agent = invocation(true);
    await abortCall(shared.tool);
    await abortCall(agent.tool);

    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(agent.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    recordMCPConnectionStatus(shared.client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(shared.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(shared.client.callTool).toHaveBeenCalledOnce();
    expect(agent.client.callTool).toHaveBeenCalledOnce();
  });

  it('keeps same-named tracked shared connections independently armed', async () => {
    // The pool can hold the same server name under different fingerprints.
    // A batch cancel must not let one connection replace the other's repair.
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const first = invocation(false);
    const second = invocation(false);
    await abortCall(first.tool);
    await abortCall(second.tool);

    recordMCPConnectionStatus(first.client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(first.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(second.discoverToolsForServer).not.toHaveBeenCalled();

    recordMCPConnectionStatus(second.client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(second.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(first.client.callTool).toHaveBeenCalledOnce();
    expect(second.client.callTool).toHaveBeenCalledOnce();
  });

  it('does not let an old stopped generation replace a newer abort repair', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const agent = invocation(true);
    const oldController = new AbortController();
    const oldExecution = agent.tool.build({}).execute(oldController.signal);

    // The same connection marker is stopped and reconnected before its old call
    // rejects. A fresh call then arms repair for the new generation.
    markMCPConnectionTeardownIntent(agent.client);
    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(agent.client, MCPServerStatus.CONNECTED);
    await abortCall(agent.tool);

    oldController.abort();
    await expect(oldExecution).rejects.toMatchObject({ name: 'AbortError' });
    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);

    await vi.waitFor(() =>
      expect(agent.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(agent.client.callTool).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer registry in charge after an older call aborts late', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const old = invocation(true);
    const oldController = new AbortController();
    const oldExecution = old.tool.build({}).execute(oldController.signal);

    recordMCPConnectionStatus(old.client, MCPServerStatus.CONNECTING);
    recordMCPConnectionStatus(old.client, MCPServerStatus.CONNECTED);
    const fresh = invocation(true, old.client);
    await abortCall(fresh.tool);

    oldController.abort();
    await expect(oldExecution).rejects.toMatchObject({ name: 'AbortError' });
    recordMCPConnectionStatus(old.client, MCPServerStatus.DISCONNECTED);

    await vi.waitFor(() =>
      expect(fresh.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(old.discoverToolsForServer).not.toHaveBeenCalled();
    expect(old.client.callTool).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['missing registry accessor', {}],
    ['missing registry result', { getToolRegistry: () => undefined }],
  ])('preserves cancellation with a %s', async (_name, config) => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const client: McpDirectClient = {
      callTool: vi.fn(() => new Promise<McpAppToolResult>(() => {})),
    };
    const tool = new DiscoveredMCPTool(
      { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
      serverName,
      'read',
      'An MCP tool',
      { type: 'object', properties: {} },
      undefined,
      undefined,
      config as unknown as Config,
      client,
    );
    const controller = new AbortController();
    const execution = tool.build({}).execute(controller.signal);
    controller.abort();
    await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    expect(client.callTool).toHaveBeenCalledOnce();
  });

  it('repairs each session sharing a tracked connection', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const first = invocation(false);
    const second = invocation(false, first.client);
    await abortCall(first.tool);
    await abortCall(second.tool);

    recordMCPConnectionStatus(first.client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);

    await vi.waitFor(() => {
      expect(first.discoverToolsForServer).toHaveBeenCalledOnce();
      expect(second.discoverToolsForServer).toHaveBeenCalledOnce();
    });
    expect(first.client.callTool).toHaveBeenCalledTimes(2);
  });

  it('coalesces a batch cancelled after its connection already dropped', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const agent = invocation(true);
    const controller = new AbortController();
    const first = agent.tool.build({}).execute(controller.signal);
    const second = agent.tool.build({}).execute(controller.signal);

    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
    controller.abort();
    const outcomes = await Promise.allSettled([first, second]);

    expect(outcomes).toEqual([
      {
        status: 'rejected',
        reason: expect.objectContaining({ name: 'AbortError' }),
      },
      {
        status: 'rejected',
        reason: expect.objectContaining({ name: 'AbortError' }),
      },
    ]);
    expect(agent.discoverToolsForServer).toHaveBeenCalledOnce();
    expect(agent.client.callTool).toHaveBeenCalledTimes(2);
  });

  it('coalesces in-flight repairs without letting an old generation clear a new one', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const agent = invocation(true);
    let finishFirst = () => {};
    let finishSecond = () => {};
    const firstRepair = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const secondRepair = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    agent.discoverToolsForServer
      .mockReturnValueOnce(firstRepair)
      .mockReturnValueOnce(secondRepair);

    try {
      const firstController = new AbortController();
      const sameController = new AbortController();
      const first = agent.tool.build({}).execute(firstController.signal);
      const same = agent.tool.build({}).execute(sameController.signal);
      recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
      firstController.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() =>
        expect(agent.discoverToolsForServer).toHaveBeenCalledOnce(),
      );
      sameController.abort();
      await expect(same).rejects.toMatchObject({ name: 'AbortError' });
      expect(agent.discoverToolsForServer).toHaveBeenCalledOnce();

      recordMCPConnectionStatus(agent.client, MCPServerStatus.CONNECTING);
      recordMCPConnectionStatus(agent.client, MCPServerStatus.CONNECTED);
      const nextController = new AbortController();
      const nextSameController = new AbortController();
      const next = agent.tool.build({}).execute(nextController.signal);
      const nextSame = agent.tool.build({}).execute(nextSameController.signal);
      recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
      nextController.abort();
      await expect(next).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() =>
        expect(agent.discoverToolsForServer).toHaveBeenCalledTimes(2),
      );

      // Completion of the old repair must not remove the new one's latch.
      finishFirst();
      await vi.waitFor(() => expect(agent.ensureTool).toHaveBeenCalledOnce());
      await Promise.resolve();
      nextSameController.abort();
      await expect(nextSame).rejects.toMatchObject({ name: 'AbortError' });
      expect(agent.discoverToolsForServer).toHaveBeenCalledTimes(2);
      expect(agent.client.callTool).toHaveBeenCalledTimes(4);
    } finally {
      finishFirst();
      finishSecond();
    }
  });

  it('expires a hung in-flight repair so later cancellation can try again', async () => {
    vi.useFakeTimers();
    try {
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const agent = invocation(true);
      agent.discoverToolsForServer.mockImplementation(
        () => new Promise<void>(() => {}),
      );
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = agent.tool.build({}).execute(firstController.signal);
      const second = agent.tool.build({}).execute(secondController.signal);
      recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
      firstController.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      expect(agent.discoverToolsForServer).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(60_000);
      secondController.abort();
      await expect(second).rejects.toMatchObject({ name: 'AbortError' });
      expect(agent.discoverToolsForServer).toHaveBeenCalledTimes(2);
      expect(agent.client.callTool).toHaveBeenCalledTimes(2);
    } finally {
      vi.advanceTimersByTime(60_000);
      vi.useRealTimers();
    }
  });

  it.each(['model', 'app'] as const)(
    'does not reconnect a stopped session after a %s connection error',
    async (kind) => {
      const token = {};
      let ownerCurrent = true;
      const manager = {
        captureAbortRepairToken: () => token,
        isAbortRepairTokenCurrent: (_name: string, value: object) =>
          ownerCurrent && value === token,
      };
      const discoverToolsForServer = vi.fn();
      const registry = {
        mcpStatusIsolated: false,
        getMcpClientManager: () => manager,
        discoverToolsForServer,
        ensureTool: vi.fn(),
      };
      let rejectCall!: (error: Error) => void;
      const client: McpDirectClient = {
        callTool: vi.fn(
          () =>
            new Promise<McpAppToolResult>((_resolve, reject) => {
              rejectCall = reject;
            }),
        ),
      };
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
        serverName,
        'write',
        'An MCP tool',
        { type: 'object', properties: {} },
        undefined,
        undefined,
        { getToolRegistry: () => registry } as unknown as Config,
        client,
      );
      recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const invocation =
        kind === 'app' ? tool.buildForApp({}, vi.fn()) : tool.build({});
      const execution = invocation.execute(new AbortController().signal);

      // This session releases its view, but a sibling still owns the client.
      ownerCurrent = false;
      recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
      rejectCall(new Error('Connection closed'));
      await expect(execution).rejects.toThrow(
        kind === 'app' ? 'MCP App tool call failed' : 'Connection closed',
      );
      expect(discoverToolsForServer).not.toHaveBeenCalled();
      expect(client.callTool).toHaveBeenCalledOnce();
    },
  );

  it('honors an owner stop before the deferred repair runs', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const agent = invocation(true);
    await abortCall(agent.tool);

    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
    markMCPConnectionTeardownIntent(agent.client);
    await Promise.resolve();

    expect(agent.discoverToolsForServer).not.toHaveBeenCalled();
    expect(agent.client.callTool).toHaveBeenCalledOnce();
  });

  it('does not repair a connection already restarted before deferred work', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const agent = invocation(true);
    await abortCall(agent.tool);

    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(agent.client, MCPServerStatus.CONNECTED);
    await Promise.resolve();

    expect(agent.discoverToolsForServer).not.toHaveBeenCalled();
    expect(agent.client.callTool).toHaveBeenCalledOnce();
  });

  it('retires a pending repair when its connection has already restarted', async () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const agent = invocation(true);
    await abortCall(agent.tool);

    // Another recovery succeeds before this abort's transport reports a drop.
    recordMCPConnectionStatus(agent.client, MCPServerStatus.CONNECTING);
    recordMCPConnectionStatus(agent.client, MCPServerStatus.CONNECTED);
    recordMCPConnectionStatus(agent.client, MCPServerStatus.DISCONNECTED);
    await Promise.resolve();

    expect(agent.discoverToolsForServer).not.toHaveBeenCalled();
    expect(agent.client.callTool).toHaveBeenCalledOnce();
  });
});
