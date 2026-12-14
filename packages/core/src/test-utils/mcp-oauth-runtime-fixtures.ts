/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';
import * as net from 'node:net';

export interface LocalServerHandle {
  server: http.Server;
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

/** Starts a real loopback HTTP server on an ephemeral port (or `port`). */
export async function startHttpServer(
  handler: http.RequestListener,
  port = 0,
): Promise<LocalServerHandle> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1' }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address() as net.AddressInfo;
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export async function canBindPort(port: number): Promise<boolean> {
  const probe = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen({ port, host: '127.0.0.1' }, () => resolve());
    });
    return true;
  } catch {
    return false;
  } finally {
    await new Promise<void>((resolve) => {
      if (probe.listening) {
        probe.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}

/**
 * Occupies `port` with a real listener. Returns null when the port is already
 * taken externally, which still satisfies an EADDRINUSE precondition.
 */
export async function occupyPort(
  port: number,
): Promise<(() => Promise<void>) | null> {
  const blocker = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen({ port, host: '127.0.0.1' }, () => resolve());
    });
    return () =>
      new Promise<void>((resolve) => {
        blocker.close(() => resolve());
      });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      return null;
    }
    throw error;
  }
}

/** Minimal JSON-RPC replies for a real MCP tool-call round trip. */
export function handleJsonRpc(
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  const method = body['method'];
  const id = body['id'];

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'test-mcp-server', version: '1.0.0' },
      },
    };
  }
  if (method === 'notifications/initialized') {
    return null;
  }
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'ping',
            description: 'Returns pong',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    };
  }
  if (method === 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: 'pong' }] },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Unknown method: ${String(method)}` },
  };
}
