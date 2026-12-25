/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SdkErrorCode } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectToMcpServer,
  type McpConnectionParams,
} from '../connector/connectMcpServer.js';
import { StdioMcpConnector } from '../connector/stdioConnector.js';
import { McpClientContext } from '../mcpClientContext.js';

const fixture = fileURLToPath(
  new URL(
    '../../tools/test-fixtures/mcp-stdio-handshake-server.mjs',
    import.meta.url,
  ),
);
const cliConfig = new McpClientContext({
  sanitizationConfig: {
    enableEnvironmentVariableRedaction: true,
    allowedEnvironmentVariables: [],
    blockedEnvironmentVariables: [],
  },
  emitDiagnostic: vi.fn(),
  isTrustedFolder: () => true,
});

describe('stdio handshake recovery', () => {
  let dir: string;
  let trace: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mcp-stdio-handshake-'));
    trace = join(dir, 'trace.jsonl');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function connect(
    behavior: string,
    options: Partial<McpConnectionParams> = {},
    initializeDelay = 0,
  ) {
    return connectToMcpServer({
      clientVersion: 'test',
      serverName: 'legacy-peer',
      debugMode: false,
      connector: new StdioMcpConnector(),
      cliConfig,
      timeoutMs: 1600,
      ...options,
      serverConfig: {
        command: process.execPath,
        args: [fixture, trace, behavior, String(initializeDelay)],
        ...options.serverConfig,
      },
    });
  }

  async function methodsByProcess() {
    const methods = new Map<number, string[]>();
    for (const line of (await readFile(trace, 'utf8')).trim().split('\n')) {
      const [pid, method]: [number, string] = JSON.parse(line);
      if (!methods.has(pid)) methods.set(pid, []);
      methods.get(pid)!.push(method);
    }
    return [...methods.values()];
  }

  it.each(['silent', 'wrong-id', 'method-not-found'])(
    'uses the expected process for initialize and ping (%s)',
    async (behavior) => {
      const client = await connect(behavior);
      try {
        expect(
          await client.callTool({ name: 'ping', arguments: {} }),
        ).toMatchObject({
          content: [{ type: 'text', text: 'pong' }],
        });
        const legacy = [
          'initialize',
          'notifications/initialized',
          'tools/call',
        ];
        expect(await methodsByProcess()).toEqual(
          behavior === 'method-not-found'
            ? [['server/discover', ...legacy]]
            : [['server/discover'], legacy],
        );
      } finally {
        await client.close();
      }
    },
  );

  it('keeps a successful modern discovery on its original process', async () => {
    const client = await connect('modern');
    try {
      expect(client.getProtocolEra()).toBe('modern');
      expect(await methodsByProcess()).toEqual([['server/discover']]);
    } finally {
      await client.close();
    }
  });

  it('propagates an initialize failure after Method not found in the original process', async () => {
    await expect(connect('reply-then-close')).rejects.toMatchObject({
      code: SdkErrorCode.ConnectionClosed,
    });
    expect(await methodsByProcess()).toEqual([
      ['server/discover', 'initialize'],
    ]);
  });

  it('leaves an explicitly pinned legacy handshake alone', async () => {
    await expect(
      connect('close', { serverConfig: { protocolVersion: '2025-06-18' } }),
    ).rejects.toMatchObject({ code: SdkErrorCode.ConnectionClosed });
    expect(await methodsByProcess()).toEqual([['initialize']]);
  });

  it('stops after one replacement process', async () => {
    await expect(connect('close')).rejects.toMatchObject({
      code: SdkErrorCode.ConnectionClosed,
    });
    expect(await methodsByProcess()).toEqual([
      ['server/discover'],
      ['initialize'],
    ]);
  });

  it.each(['cancel', 'deadline'])(
    'honors %s while cleaning up the first process',
    async (reason) => {
      const controller = new AbortController();
      let entered!: () => void;
      let release!: () => void;
      const closing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const connector = new StdioMcpConnector();
      const opens = vi.spyOn(connector, 'connect');
      const attempt = connect('silent', {
        connector,
        signal: controller.signal,
        onTransport(transport) {
          const close = transport.close.bind(transport);
          transport.close = async () => {
            await close();
            entered();
            await gate;
          };
        },
      });
      try {
        await Promise.all([
          expect(attempt).rejects.toThrow(
            reason === 'cancel' ? 'stop handshake' : 'within 1600ms',
          ),
          closing.then(() => {
            if (reason === 'cancel') {
              controller.abort(new Error('stop handshake'));
            }
          }),
        ]);
      } finally {
        release();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(opens).toHaveBeenCalledTimes(1);
    },
  );

  it('limits the second initialize to the original remaining budget', async () => {
    await expect(connect('silent', {}, 1200)).rejects.toThrow('within 1600ms');
    expect(await methodsByProcess()).toEqual([
      ['server/discover'],
      ['initialize'],
    ]);
  });
});
