/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import './__tests__/acp-agent-mocks.js';
import { describe, it, expect } from 'vitest';
import { toStdioServer, toSseServer, toHttpServer } from './acpAgent.js';
import type { McpServer } from '@agentclientprotocol/sdk';

// ---------------------------------------------------------------------------
// Unit tests for toStdioServer / toSseServer / toHttpServer helpers
// ---------------------------------------------------------------------------

describe('toStdioServer', () => {
  const stdioServer = {
    name: 'my-stdio',
    command: 'node',
    args: ['server.js'],
    env: [],
  } as unknown as McpServer;

  const sseServer = {
    type: 'sse',
    name: 'my-sse',
    url: 'http://localhost:3000/sse',
    headers: [],
  } as unknown as McpServer;

  it('returns the server when it is a stdio server', () => {
    expect(toStdioServer(stdioServer)).toBe(stdioServer);
  });

  it('returns undefined for SSE server', () => {
    expect(toStdioServer(sseServer)).toBeUndefined();
  });

  it('returns undefined for HTTP server', () => {
    const httpServer = {
      type: 'http',
      name: 'my-http',
      url: 'http://localhost:3000/mcp',
      headers: [],
    } as unknown as McpServer;
    expect(toStdioServer(httpServer)).toBeUndefined();
  });
});

describe('toSseServer', () => {
  it('returns the server when type is sse', () => {
    const sseServer = {
      type: 'sse',
      name: 'my-sse',
      url: 'http://localhost:3000/sse',
      headers: [],
    } as unknown as McpServer;
    const result = toSseServer(sseServer);
    expect(result).toBe(sseServer);
    expect(result?.type).toBe('sse');
  });

  it('returns undefined for stdio server', () => {
    const stdioServer = {
      name: 'my-stdio',
      command: 'node',
      args: [],
      env: [],
    } as unknown as McpServer;
    expect(toSseServer(stdioServer)).toBeUndefined();
  });

  it('returns undefined for http server', () => {
    const httpServer = {
      type: 'http',
      name: 'my-http',
      url: 'http://localhost:3000/mcp',
      headers: [],
    } as unknown as McpServer;
    expect(toSseServer(httpServer)).toBeUndefined();
  });
});

describe('toHttpServer', () => {
  it('returns the server when type is http', () => {
    const httpServer = {
      type: 'http',
      name: 'my-http',
      url: 'http://localhost:3000/mcp',
      headers: [],
    } as unknown as McpServer;
    const result = toHttpServer(httpServer);
    expect(result).toBe(httpServer);
    expect(result?.type).toBe('http');
  });

  it('returns undefined for stdio server', () => {
    const stdioServer = {
      name: 'my-stdio',
      command: 'node',
      args: [],
      env: [],
    } as unknown as McpServer;
    expect(toHttpServer(stdioServer)).toBeUndefined();
  });

  it('returns undefined for sse server', () => {
    const sseServer = {
      type: 'sse',
      name: 'my-sse',
      url: 'http://localhost:3000/sse',
      headers: [],
    } as unknown as McpServer;
    expect(toHttpServer(sseServer)).toBeUndefined();
  });
});
