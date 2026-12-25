/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { describe, expect, it, vi } from 'vitest';

import type { Config, MCPServerConfig } from '../config/config.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClientManager } from './mcp-client-manager.js';
import { MCPServerStatus } from './mcp-client.js';
import { defaultPoolEntryOptions } from './mcp-pool-entry.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import type { ToolRegistry } from './tool-registry.js';

const RETRY_DELAY_MS = 30;
const TOOL = {
  name: 'example_tool',
  inputSchema: { type: 'object', properties: {} },
};
const LIST_RESULTS = {
  initialize: {
    protocolVersion: '2025-03-26',
    capabilities: { tools: {}, prompts: {}, resources: {} },
    serverInfo: { name: 'reconnect-test', version: '1.0.0' },
  },
  'tools/list': { tools: [TOOL] },
  'prompts/list': { prompts: [] },
  'resources/list': { resources: [] },
};

function setup(name: string, mcpConfig: MCPServerConfig) {
  const workspaceContext = new WorkspaceContext(tmpdir());
  const tools = new Set<string>();
  const config = {
    getMcpServers: () => ({ [name]: mcpConfig }),
    getMcpServerCommand: () => undefined,
    getTargetDir: () => tmpdir(),
    getSessionId: () => name,
    isMcpServerDisabled: () => false,
    isTrustedFolder: () => true,
    getPromptRegistry: () => ({
      registerPrompt: vi.fn(),
      removePromptsByServer: vi.fn(),
    }),
    getResourceRegistry: () => ({
      registerResource: vi.fn(),
      removeResourcesByServer: vi.fn(),
    }),
  } as unknown as Config;
  const registry = {
    registerTool: (tool: { name: string }) => tools.add(tool.name),
    removeMcpToolsByServer: () => tools.clear(),
  } as unknown as ToolRegistry;
  const pool = new McpTransportPool(config, {
    workspaceContext,
    debugMode: false,
    entryOptions: (transport) => ({
      ...defaultPoolEntryOptions(transport),
      reconnectStrategy: { kind: 'fixed', delayMs: RETRY_DELAY_MS },
    }),
  });
  const manager = new McpClientManager(config, registry, { pool });
  const acquire = vi.spyOn(pool, 'acquire');
  return {
    acquire,
    manager,
    tools,
    async connect() {
      await manager.restorePooledConnection(name);
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(tools.size).toBe(1);
      return acquire.mock.results[0].value;
    },
    async close() {
      await manager.stop();
      await pool.drainAll({ force: true });
    },
  };
}

// The second process sends its tools page, then exits with the other listings
// unfinished. If the pool tries again, the next process answers every listing.
const STDIO_SERVER = `
  import { existsSync, unlinkSync } from 'node:fs';
  import { createInterface } from 'node:readline';

  const results = ${JSON.stringify(LIST_RESULTS)};
  const marker = process.argv[1];
  const exitsDuringDiscovery = existsSync(marker);
  if (exitsDuringDiscovery) unlinkSync(marker);
  let toolPageSent = false;
  let unfinishedListings = 0;
  function exitAfterToolPage() {
    if (toolPageSent && unfinishedListings === 2) process.exit(0);
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    if (exitsDuringDiscovery && ['prompts/list', 'resources/list'].includes(method)) {
      unfinishedListings++;
      exitAfterToolPage();
      continue;
    }
    const result = exitsDuringDiscovery && method === 'tools/list'
      ? {tools: [{...results[method].tools[0], name: 'partial_tool'}]}
      : results[method];
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n', () => {
      if (exitsDuringDiscovery && method === 'tools/list') {
        toolPageSent = true;
        exitAfterToolPage();
      }
    });
  }
`;

describe('MCP pool recovery', () => {
  it.each([
    [403, 'stops after refusal'],
    [503, 'retries a temporary failure'],
  ])('receives HTTP %i from tools/list and %s', async (status) => {
    let initializations = 0;
    let failedListings = 0;
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(request.method === 'DELETE' ? 200 : 405).end();
        return;
      }
      request.setEncoding('utf8');
      let body = '';
      for await (const chunk of request) body += chunk;
      const { id, method } = JSON.parse(body) as {
        id?: number;
        method: keyof typeof LIST_RESULTS;
      };
      if (id === undefined) {
        response.writeHead(202).end();
      } else {
        if (method === 'initialize') initializations++;
        // A 403 persists. The 503 lasts throughout the first recovery
        // connection, including any retries of tools/list on that connection.
        const fail =
          status === 403 ? initializations >= 2 : initializations === 2;
        if (method === 'tools/list' && fail) {
          failedListings++;
          response
            .writeHead(status, { 'content-type': 'text/plain' })
            .end(status === 403 ? 'Forbidden' : '503 Service Unavailable');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: LIST_RESULTS[method],
          }),
        );
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const name = `pool-recovery-http-${status}`;
    const session = setup(name, { httpUrl: `http://127.0.0.1:${port}/mcp` });
    try {
      const first = await session.connect();
      await first.client.getDirectClient().close();

      await vi.waitFor(() => {
        expect(session.acquire.mock.results[1]).toBeDefined();
      });
      await expect(session.acquire.mock.results[1].value).rejects.toThrow();
      if (status === 403) {
        await delay(3 * RETRY_DELAY_MS);
        expect(session.acquire).toHaveBeenCalledTimes(2);
        expect(failedListings).toBe(1);
        expect(session.manager.getServerStatus(name)).toBe(
          MCPServerStatus.DISCONNECTED,
        );
      } else {
        await vi.waitFor(() => {
          expect(initializations).toBe(3);
          expect(session.manager.getServerStatus(name)).toBe(
            MCPServerStatus.CONNECTED,
          );
          expect(session.tools.size).toBe(1);
        });
        expect(session.acquire).toHaveBeenCalledTimes(3);
        expect(failedListings).toBeGreaterThan(0);
      }
    } finally {
      await session.close();
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });

  it('retries stdio if the process exits after returning only the tools page', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-pool-recovery-'));
    const marker = join(dir, 'fail-once');
    const name = 'pool-recovery-stdio';
    const session = setup(name, {
      command: process.execPath,
      args: ['--input-type=module', '--eval', STDIO_SERVER, marker],
    });
    try {
      const first = await session.connect();
      await writeFile(marker, '');
      const pid = first.client.getTransportPid();
      expect(pid).toBeDefined();
      process.kill(pid!);

      await vi.waitFor(
        () => {
          expect(session.acquire.mock.results[2]).toBeDefined();
          expect(session.manager.getServerStatus(name)).toBe(
            MCPServerStatus.CONNECTED,
          );
          expect([...session.tools]).toEqual([
            'mcp__pool-recovery-stdio__example_tool',
          ]);
        },
        { timeout: 3_000 },
      );
      expect(session.acquire).toHaveBeenCalledTimes(3);
    } finally {
      await session.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
