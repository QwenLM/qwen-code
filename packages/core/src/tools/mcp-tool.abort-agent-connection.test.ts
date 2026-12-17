/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import * as ClientLib from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClient } from './mcp-client.js';
import {
  getMCPServerStatus,
  isMCPServerTeardownIntent,
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import { DiscoveredMCPTool, type McpDirectClient } from './mcp-tool.js';
import type { ToolRegistry } from './tool-registry.js';

vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});

const serverName = 'agent-abort-connection';

async function agentConnection() {
  const sdkClient = {
    connect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    getInstructions: vi.fn(),
    callTool: vi.fn(() => new Promise(() => {})),
    onerror: undefined as ((error: Error) => void) | undefined,
  };
  vi.mocked(ClientLib.Client).mockReturnValue(
    sdkClient as unknown as ClientLib.Client,
  );
  const registry = {
    mcpStatusIsolated: true,
    discoverToolsForServer: vi.fn().mockResolvedValue(undefined),
    ensureTool: vi.fn().mockResolvedValue(undefined),
  };
  const client = new McpClient(
    serverName,
    { command: 'test-command' },
    registry as unknown as ToolRegistry,
    {} as PromptRegistry,
    { getDirectories: () => [] } as unknown as WorkspaceContext,
    false,
  );
  await client.connect();
  const tool = new DiscoveredMCPTool(
    { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
    serverName,
    'read',
    'An MCP tool',
    { type: 'object', properties: {} },
    undefined,
    undefined,
    { getToolRegistry: () => registry } as unknown as Config,
    sdkClient as unknown as McpDirectClient,
  );
  return { client, sdkClient, registry, tool };
}

async function abortCall(tool: DiscoveredMCPTool) {
  const controller = new AbortController();
  const execution = tool.build({}).execute(controller.signal);
  controller.abort();
  await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
}

describe('agent-scoped MCP abort repair through McpClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as SdkClientStdioLib.StdioClientTransport);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
  });

  afterEach(() => {
    removeMCPServerStatus(serverName);
    vi.restoreAllMocks();
  });

  it('repairs after the SDK error callback without publishing shared status', async () => {
    const agent = await agentConnection();
    await abortCall(agent.tool);
    expect(agent.registry.discoverToolsForServer).not.toHaveBeenCalled();

    expect(agent.sdkClient.onerror).toBeDefined();
    agent.sdkClient.onerror!(new Error('Connection closed'));

    await vi.waitFor(() =>
      expect(agent.registry.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(agent.client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
    expect(agent.sdkClient.callTool).toHaveBeenCalledOnce();
  });

  it('does not repair or publish a deliberately stopped agent connection', async () => {
    const agent = await agentConnection();
    await abortCall(agent.tool);

    await agent.client.disconnect();
    agent.sdkClient.onerror?.(new Error('Late transport error'));

    expect(agent.registry.discoverToolsForServer).not.toHaveBeenCalled();
    expect(agent.client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
    expect(isMCPServerTeardownIntent(serverName)).toBe(false);
    expect(agent.sdkClient.callTool).toHaveBeenCalledOnce();
  });

  it('repairs two isolated same-named connections independently', async () => {
    const first = await agentConnection();
    const second = await agentConnection();
    await abortCall(first.tool);
    await abortCall(second.tool);

    first.sdkClient.onerror!(new Error('First connection closed'));
    await vi.waitFor(() =>
      expect(first.registry.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(second.registry.discoverToolsForServer).not.toHaveBeenCalled();

    second.sdkClient.onerror!(new Error('Second connection closed'));
    await vi.waitFor(() =>
      expect(second.registry.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
    expect(first.sdkClient.callTool).toHaveBeenCalledOnce();
    expect(second.sdkClient.callTool).toHaveBeenCalledOnce();
  });

  it('coalesces multiple cancelled calls on one tracked connection', async () => {
    const agent = await agentConnection();
    await abortCall(agent.tool);
    await abortCall(agent.tool);

    agent.sdkClient.onerror!(new Error('Connection closed'));
    await vi.waitFor(() =>
      expect(agent.registry.discoverToolsForServer).toHaveBeenCalledOnce(),
    );
    agent.sdkClient.onerror!(new Error('Repeated transport error'));
    expect(agent.registry.discoverToolsForServer).toHaveBeenCalledOnce();
    expect(agent.sdkClient.callTool).toHaveBeenCalledTimes(2);
  });
});
