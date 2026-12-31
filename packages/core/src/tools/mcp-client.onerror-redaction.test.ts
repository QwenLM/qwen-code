/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Kept out of mcp-client.test.ts, which is past the test-file-size gate's
// hard limit, with the small slice of its mock harness this suite needs.

import * as ClientLib from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import { describe, expect, it, vi } from 'vitest';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import {
  removeMCPServerStatus,
  setMCPServerExpandedSecrets,
} from './mcp-status.js';
import type { ToolRegistry } from './tool-registry.js';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('@google/genai');
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

describe('McpClient onerror log redaction', () => {
  it('redacts expanded secrets from the class onerror debug log', async () => {
    const mockedClient = {
      connect: vi.fn(),
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      getInstructions: vi.fn(),
      onerror: undefined as ((error: Error) => void) | undefined,
    };
    vi.mocked(ClientLib.Client).mockReturnValue(
      mockedClient as unknown as ClientLib.Client,
    );
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      {} as SdkClientStdioLib.StdioClientTransport,
    );
    const serverName = 'class-onerror-redaction-server';
    const expandedSecret = 'class-onerror-expanded-secret';
    setMCPServerExpandedSecrets(serverName, [expandedSecret]);
    try {
      const client = new McpClient(
        serverName,
        { command: 'test-command' },
        {} as ToolRegistry,
        {} as PromptRegistry,
        {
          getDirectories: vi.fn().mockReturnValue([]),
        } as unknown as WorkspaceContext,
        false,
      );
      await client.connect();
      mockDebugLogger.error.mockClear();
      mockedClient.onerror?.(
        new Error(`ECONNRESET argv=--key=${expandedSecret}`),
      );
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      const errorLogs = mockDebugLogger.error.mock.calls
        .map((args) => args.map(String).join(' '))
        .join('\n');
      expect(errorLogs).not.toContain(expandedSecret);
      expect(errorLogs).toContain('[redacted]');
    } finally {
      removeMCPServerStatus(serverName);
    }
  });
});
