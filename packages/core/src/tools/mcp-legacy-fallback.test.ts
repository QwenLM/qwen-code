/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  UnsupportedProtocolVersionError,
  type Transport,
} from '@modelcontextprotocol/client';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectWithLegacyFallback } from './mcp-legacy-fallback.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A 2025-era Streamable HTTP server; `onDiscover` answers the probe. */
async function legacyServer(
  onDiscover: (response: ServerResponse, id?: number) => void,
  options: { holdInitialize?: boolean } = {},
) {
  const methods: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') return void response.writeHead(405).end();
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const message = JSON.parse(raw) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string };
    };
    methods.push(message.method);
    if (message.method === 'server/discover') {
      return onDiscover(response, message.id);
    }
    if (message.id === undefined) return void response.writeHead(202).end();
    if (message.method === 'initialize' && options.holdInitialize) return;
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'legacy', version: '1.0.0' },
          }
        : { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] };
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  return { url: new URL(`http://127.0.0.1:${port}/mcp`), methods };
}

function negotiatingClient(): Client {
  const client = new Client(
    { name: 'fallback-test', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 300 } } },
  );
  cleanups.push(() => client.close().catch(() => {}));
  return client;
}

describe('connectWithLegacyFallback', () => {
  it.each([
    { supported: ['2027-01-01', '2025-11-25'], retry: true },
    { supported: ['2027-01-01', '2024-11-05'], retry: true },
    { supported: ['2027-01-01', '2025-01-01'], retry: false },
  ])(
    'handles a -32022 probe listing $supported',
    async ({ supported, retry }) => {
      const server = await legacyServer((response, id) => {
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32022,
              message: 'Unsupported protocol version',
              data: { requested: '2026-07-28', supported },
            },
          }),
        );
      });
      const client = negotiatingClient();
      const connect = vi.spyOn(client, 'connect');
      const options = { timeout: 1_000 };
      const result = connectWithLegacyFallback(
        client,
        new StreamableHTTPClientTransport(server.url),
        options,
        async () => new StreamableHTTPClientTransport(server.url),
      );

      if (!retry) {
        await expect(result).rejects.toMatchObject({ code: -32022 });
        expect(server.methods).toEqual(['server/discover']);
        return;
      }
      await result;
      expect(connect).toHaveBeenNthCalledWith(2, expect.anything(), {
        ...options,
        prior: { kind: 'legacy' },
      });
      expect(server.methods).toEqual([
        'server/discover',
        'initialize',
        'notifications/initialized',
      ]);
    },
  );

  it.each<[string, (response: ServerResponse) => void]>([
    ['no answer', () => {}],
    ['HTTP 500', (response) => response.writeHead(500).end('boom')],
    [
      'an HTML page',
      (response) =>
        response
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<html></html>'),
    ],
    ['a dropped connection', (response) => response.destroy()],
  ])(
    'connects with the 2025 handshake when the probe gets %s',
    async (_, onDiscover) => {
      const server = await legacyServer(onDiscover);
      const client = negotiatingClient();
      const freshTransport = vi.fn(
        async () => new StreamableHTTPClientTransport(server.url),
      );

      await connectWithLegacyFallback(
        client,
        new StreamableHTTPClientTransport(server.url),
        {},
        freshTransport,
      );

      expect(client.getProtocolEra()).toBe('legacy');
      expect(freshTransport).toHaveBeenCalledTimes(1);
      expect(freshTransport.mock.calls[0]).toEqual([expect.any(SdkError)]);
      expect(server.methods).toEqual([
        'server/discover',
        'initialize',
        'notifications/initialized',
      ]);
      await expect(client.listTools()).resolves.toMatchObject({
        tools: [{ name: 'echo' }],
      });
    },
  );

  it.each([
    [401, 'CLIENT_HTTP_AUTHENTICATION'],
    [403, 'CLIENT_HTTP_FORBIDDEN'],
  ])('does not retry an HTTP %i probe answer', async (status, code) => {
    const server = await legacyServer((response) =>
      response.writeHead(status, { 'www-authenticate': 'Bearer' }).end(),
    );
    const freshTransport = vi.fn();

    await expect(
      connectWithLegacyFallback(
        negotiatingClient(),
        new StreamableHTTPClientTransport(server.url),
        {},
        freshTransport,
      ),
    ).rejects.toMatchObject({ code });
    expect(freshTransport).not.toHaveBeenCalled();
  });

  it('does not retry a version rejection from legacy initialize', async () => {
    const client = negotiatingClient();
    const rejection = new UnsupportedProtocolVersionError({
      requested: '2025-11-25',
      supported: ['2025-06-18'],
    });
    vi.spyOn(client, 'connect').mockRejectedValue(rejection);
    const freshTransport = vi.fn();
    await expect(
      connectWithLegacyFallback(
        client,
        new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp')),
        {},
        freshTransport,
      ),
    ).rejects.toBe(rejection);
    expect(freshTransport).not.toHaveBeenCalled();
  });

  it('does not run a slow initialize twice after the SDK chose the 2025 handshake', async () => {
    const server = await legacyServer(
      (response) => response.writeHead(404).end(),
      { holdInitialize: true },
    );
    const freshTransport = vi.fn();

    await expect(
      connectWithLegacyFallback(
        negotiatingClient(),
        new StreamableHTTPClientTransport(server.url),
        { timeout: 300 },
        freshTransport,
      ),
    ).rejects.toMatchObject({ code: SdkErrorCode.RequestTimeout });
    expect(freshTransport).not.toHaveBeenCalled();
    expect(server.methods).toEqual(['server/discover', 'initialize']);
  });

  it('makes no second attempt when the caller gives up', async () => {
    const server = await legacyServer((response) =>
      response.writeHead(500).end(),
    );

    await expect(
      connectWithLegacyFallback(
        negotiatingClient(),
        new StreamableHTTPClientTransport(server.url),
        {},
        async (probeError) => {
          throw probeError;
        },
      ),
    ).rejects.toMatchObject({ code: SdkErrorCode.EraNegotiationFailed });
    expect(server.methods).toEqual(['server/discover']);
  });

  it('leaves the fallback of other transports to the SDK', async () => {
    const probeError = new SdkError(
      SdkErrorCode.EraNegotiationFailed,
      'Version negotiation failed',
    );
    const client = {
      connect: vi.fn().mockRejectedValue(probeError),
    } as unknown as Client;
    const freshTransport = vi.fn();

    await expect(
      connectWithLegacyFallback(client, {} as Transport, {}, freshTransport),
    ).rejects.toBe(probeError);
    expect(freshTransport).not.toHaveBeenCalled();
  });
});
