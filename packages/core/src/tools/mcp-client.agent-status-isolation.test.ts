/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as GenAiLib from '@google/genai';
import * as ClientLib from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  getMCPServerLastError,
  getMCPServerStatus,
  McpClient,
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-client.js';
import type { ToolRegistry } from './tool-registry.js';

// Kept out of mcp-client.test.ts, which is past the test-file-size gate's
// hard limit, with the small slice of its mock harness these suites need.
vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('@google/genai');

type Obj = Record<string, unknown>;

/** Minimal Config stub for the non-pool `discover()` path. */
function cfgWithResources(): Config {
  return {
    getMcpToolIdleTimeoutMs: () => 300_000,
    getResourceRegistry: () => ({
      registerResource: vi.fn(),
      removeResourcesByServer: vi.fn(),
    }),
  } as unknown as Config;
}

/** Makes `new Client()` return `extra` behind a stubbed stdio transport. */
function mockStdioClient<T extends Obj>(extra: T, transport: Obj = {}): T {
  vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
    transport as unknown as SdkClientStdioLib.StdioClientTransport,
  );
  vi.mocked(ClientLib.Client).mockReturnValue({
    connect: vi.fn(),
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    getInstructions: vi.fn(),
    ...extra,
  } as unknown as ClientLib.Client);
  return extra;
}

/** A stdio server that declares no tools, prompts, or resources. */
function mockEmptyServer() {
  return mockStdioClient({
    getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
    request: vi.fn().mockResolvedValue({ prompts: [] }),
    listTools: vi.fn().mockResolvedValue({ tools: [] }),
  });
}

/** An McpClient (stdio `test-command` by default), not in debug mode. */
function newClient(
  name: string,
  config: MCPServerConfig = { command: 'test-command' },
  tools = {} as ToolRegistry,
  prompts = {} as PromptRegistry,
  workspaceContext = {} as WorkspaceContext,
) {
  return new McpClient(name, config, tools, prompts, workspaceContext, false);
}

const promptReg = () =>
  ({ registerPrompt: vi.fn() }) as unknown as PromptRegistry;

/** A registry marked agent-scoped: its clients skip the shared status map. */
const agentScopedReg = () =>
  ({
    mcpStatusIsolated: true,
    registerTool: vi.fn(),
  }) as unknown as ToolRegistry;

/** A workspace with no directories and no directory watcher. */
const workspaceNoWatch = () =>
  ({
    getDirectories: vi.fn().mockReturnValue([]),
  }) as unknown as WorkspaceContext;

describe('agent-scoped MCP status isolation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps a discovery failure of an agent-scoped client out of the shared registry', async () => {
    // Same gate as connect()'s catch. A teammate can shadow a session
    // server of the same name and the registry is keyed by bare name
    // process-wide, so attributing the teammate's own failure to that key
    // would report the leader's live server as failed to
    // `qwen mcp reconnect` and the health surfaces.
    const name = 'agent-scoped-discovery';
    updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
    mockEmptyServer();
    vi.mocked(GenAiLib.mcpToTool).mockReturnValue({
      tool: () => Promise.resolve({ functionDeclarations: [] }),
    } as unknown as GenAiLib.CallableTool);

    const client = newClient(name, undefined, agentScopedReg(), promptReg());
    await client.connect();
    await expect(client.discoverAndReturn(cfgWithResources())).rejects.toThrow(
      'No prompts, tools, or resources found on the server.',
    );

    // The client still tracks its own state; the shared entry never moved.
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(name)).toBeUndefined();

    removeMCPServerStatus(name);
  });

  it('keeps an agent-scoped client out of the shared status registry', async () => {
    // The teammate side of a shadowed name: its client shares the bare
    // server key with the leader's live entry, so neither a failed connect
    // nor teardown may republish that entry.
    const name = 'agent-scoped-server';
    updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
    const cause = 'connect ECONNREFUSED 127.0.0.1:3939';
    const mockedClient = mockStdioClient(
      {
        close: vi.fn(),
        connect: vi.fn().mockRejectedValue(new Error(cause)),
      },
      { close: vi.fn().mockResolvedValue(undefined) },
    );
    const client = newClient(
      name,
      undefined,
      agentScopedReg(),
      undefined,
      workspaceNoWatch(),
    );

    await expect(client.connect()).rejects.toThrow(cause);
    // The client still tracks its own state; the shared entry never moved.
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(name)).toBeUndefined();

    // Teardown of a healthy agent client leaves the shared entry alone too.
    mockedClient.connect.mockResolvedValue(undefined);
    await client.connect();
    await client.disconnect();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);

    removeMCPServerStatus(name);
  });

  it('keeps an onerror failure of an agent-scoped client out of the shared registry', async () => {
    const name = 'agent-scoped-onerror';
    updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
    mockStdioClient(
      {
        connect: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
        getInstructions: vi.fn(),
      },
      { close: vi.fn().mockResolvedValue(undefined) },
    );
    const client = newClient(
      name,
      undefined,
      agentScopedReg(),
      undefined,
      workspaceNoWatch(),
    );
    const clientInstance = vi.mocked(ClientLib.Client).mock.results.at(-1)
      ?.value as unknown as {
      onerror?: (error: unknown) => void;
    };

    await client.connect();
    expect(clientInstance.onerror).toBeTypeOf('function');
    clientInstance.onerror?.(new Error('stream dropped'));

    // Local status flips, but neither the shared status nor the cause entry
    // is written for an agent-scoped client.
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(name)).toBeUndefined();

    removeMCPServerStatus(name);
  });
});
