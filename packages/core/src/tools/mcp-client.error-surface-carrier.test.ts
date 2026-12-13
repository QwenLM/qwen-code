/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Carrier tests for the non-JSON-RPC error surface that need the SDK client
 * mocked. Relocated from `mcp-client.test.ts` so that file's net growth stays
 * under the repository's test-file-size gate (R2-1).
 *
 * R2-3: the fake parse failure carries realistic `issues` AND a message whose
 * text actually contains "invalid_union", so a regression that logs the raw
 * failure before the improvement can no longer slip past the dump-exclusion
 * assertions.
 */

import * as ClientLib from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { ToolRegistry } from './tool-registry.js';
import {
  _resetNonJsonRpcCapturesForTest,
  _setNonJsonRpcCaptureForTest,
  McpClient,
  removeMCPServerStatus,
} from './mcp-client.js';

const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

describe('non-JSON-RPC error surface: onerror carrier', () => {
  const serverName = 'onerror-capture-server';

  beforeEach(() => {
    _resetNonJsonRpcCapturesForTest();
    mockDebugLogger.error.mockClear();
  });

  it('R1-7/R2-3: surfaces a live capture through the onerror carrier, never the dump', async () => {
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
    vi.mocked(SdkClientStdioLib.StdioClientTransport).mockReturnValue(
      {} as SdkClientStdioLib.StdioClientTransport,
    );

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
    _setNonJsonRpcCaptureForTest(serverName, {
      status: 200,
      contentType: 'application/json',
      code: '401',
    });
    // R2-3: realistic shape — `issues` so isZodParseError matches, and a
    // message whose text carries the dump so raw-logging regressions surface.
    const issues = [
      { code: 'invalid_union', path: [], message: 'Invalid input' },
    ];
    const zodLike = Object.assign(new Error(JSON.stringify(issues, null, 2)), {
      issues,
    });
    expect(zodLike.message).toContain('invalid_union');

    mockedClient.onerror?.(zodLike);

    const lastError = client.getLastTransportError();
    expect(lastError).toBeInstanceOf(Error);
    expect(lastError?.message).toContain('non-JSON-RPC response');
    expect(lastError?.message).toContain('code=401');
    expect(lastError?.message).not.toContain('invalid_union');
    // The user-visible path: the debug log carries the improved message,
    // never the opaque Zod dump.
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('non-JSON-RPC response'),
    );
    expect(mockDebugLogger.error).not.toHaveBeenCalledWith(
      expect.stringContaining('invalid_union'),
    );
    removeMCPServerStatus(serverName);
  });
});
