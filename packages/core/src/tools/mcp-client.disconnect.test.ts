/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as ClientLib from '@modelcontextprotocol/client';
import type { Transport } from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import { describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  getMCPServerStatus,
  McpClient,
  mcpServerRequiresOAuth,
  MCPServerStatus,
  probeMcpServerForOAuth,
  removeMCPServerStatus,
} from './mcp-client.js';
import type { ToolRegistry } from './tool-registry.js';

vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});

type Obj = Record<string, unknown>;

function mockClient<T extends Obj>(extra: T) {
  const client = {
    connect: vi.fn(),
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    getInstructions: vi.fn(),
    ...extra,
  };
  vi.mocked(ClientLib.Client).mockReturnValue(
    client as unknown as ClientLib.Client,
  );
  return client;
}

function mockStdioClient<T extends Obj>(extra: T, transport: Obj = {}) {
  vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
    transport as unknown as SdkClientStdioLib.StdioClientTransport,
  );
  return mockClient(extra);
}

function clientInWorkspace(
  name: string,
  config: MCPServerConfig = { command: 'test-command' },
) {
  const workspaceContext = {
    getDirectories: vi.fn().mockReturnValue([]),
  } as unknown as WorkspaceContext;
  return new McpClient(
    name,
    config,
    {} as ToolRegistry,
    {} as PromptRegistry,
    workspaceContext,
    false,
  );
}

const unauthorized = () =>
  Object.assign(new Error('unauthorized'), { status: 401 });

describe('McpClient — disconnect during connect and silent disconnect', () => {
  it.each([
    'transport creation',
    'SDK handshake',
    'SDK handshake rejected with 401',
  ])('aborts connection when disconnect runs during %s', async (phase) => {
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const sdk = mockClient({
      close: vi.fn(),
      connect: vi.fn(async () => {
        await pause;
        if (phase === 'SDK handshake rejected with 401') throw unauthorized();
      }),
    });
    const name = `cancelled-oauth-connect: ${phase}`;
    const config = { httpUrl: 'http://localhost/mcp' };
    const client = clientInWorkspace(name, config);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 401 }));
    const transport = {
      start: vi.fn(),
      send: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(
      client as unknown as { createTransport(): Promise<Transport> },
      'createTransport',
    ).mockImplementation(async () => {
      if (phase === 'transport creation') await pause;
      return transport;
    });

    const connecting = client.connect();
    try {
      if (phase !== 'transport creation') {
        await vi.waitFor(() => expect(sdk.connect).toHaveBeenCalledOnce());
      }
      await client.disconnect();
      resume();

      await expect
        .soft(connecting)
        .rejects.toThrow(
          phase === 'SDK handshake rejected with 401'
            ? 'unauthorized'
            : `MCP server '${name}' disconnected before transport connected`,
        );
      expect
        .soft(sdk.connect)
        .toHaveBeenCalledTimes(phase === 'transport creation' ? 0 : 1);
      expect
        .soft(transport.close)
        .toHaveBeenCalledTimes(phase === 'SDK handshake' ? 2 : 1);
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      expect.soft(mcpServerRequiresOAuth.get(name)).toBeUndefined();
      await expect
        .soft(probeMcpServerForOAuth(name, config))
        .resolves.toBe(false);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      resume();
      await connecting.catch(() => {});
      fetch.mockRestore();
      client.clearOAuthState();
      removeMCPServerStatus(name);
    }
  });

  it('disconnect({ publishStatus: false }) leaves the global status connected', async () => {
    mockStdioClient(
      { close: vi.fn().mockResolvedValue(undefined) },
      { close: vi.fn().mockResolvedValue(undefined) },
    );
    const name = 'silent-disconnect';
    const client = clientInWorkspace(name);
    try {
      await client.connect();
      await client.disconnect({ publishStatus: false });
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    } finally {
      removeMCPServerStatus(name);
    }
  });
});
