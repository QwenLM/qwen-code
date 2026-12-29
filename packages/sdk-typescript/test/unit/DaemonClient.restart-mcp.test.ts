/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { AcpHttpTransport } from '../../src/daemon/AcpHttpTransport.js';
import { AcpWsTransport } from '../../src/daemon/AcpWsTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

it('keeps the legacy runtime restart request and sends configured scope only when requested', async () => {
  const all = {
    serverName: 'docs',
    entries: [
      { entryIndex: 0, restarted: true },
      { entryIndex: 1, restarted: true },
    ],
  };
  const configured = {
    serverName: 'docs',
    entries: [{ entryIndex: 0, restarted: true }],
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(all))
    .mockResolvedValueOnce(Response.json(configured));
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  const workspace = client.workspaceByCwd('/work');

  await expect(workspace.restartRuntimeMcpServer('docs')).resolves.toEqual(all);
  await expect(
    workspace.restartRuntimeMcpServer('docs', 'configured'),
  ).resolves.toEqual(configured);
  expect(
    fetch.mock.calls.map(([url, init]) => [
      String(url),
      init?.method,
      init?.body,
    ]),
  ).toEqual([
    ['http://daemon/workspaces/%2Fwork/runtime/mcp/docs/restart', 'POST', '{}'],
    [
      'http://daemon/workspaces/%2Fwork/runtime/mcp/docs/restart?entryIndex=configured',
      'POST',
      '{}',
    ],
  ]);
  client.dispose();
});

it.each(['http', 'ws'] as const)(
  'keeps the ACP %s all-entry reconnect compatible with older daemons',
  async (kind) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const transport =
      kind === 'http'
        ? new AcpHttpTransport('http://daemon', undefined, fetch)
        : new AcpWsTransport('ws://daemon/acp', undefined, fetch);
    const rpc = transport as unknown as {
      ensureConnected(): Promise<void>;
      ensureInitialized(): Promise<void>;
      sendRequest(
        method: string,
        params: Record<string, unknown>,
      ): Promise<unknown>;
    };
    vi.spyOn(
      rpc,
      kind === 'http' ? 'ensureInitialized' : 'ensureConnected',
    ).mockResolvedValue();
    const result = {
      serverName: 'docs',
      entries: [
        { entryIndex: 0, restarted: true },
        { entryIndex: 1, restarted: true },
      ],
    };
    const send = vi
      .spyOn(rpc, 'sendRequest')
      .mockResolvedValue({ jsonrpc: '2.0', id: 1, result });
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      transport,
      fetch,
    });

    await expect(client.restartMcpServer('docs')).resolves.toEqual(result);
    await expect(
      client.restartMcpServer('docs', { entryIndex: '*' }),
    ).resolves.toEqual(result);
    expect(
      send.mock.calls.map(([method, params]) => ({ method, params })),
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        method: '_qwen/workspace/restart_mcp_server',
        params: { serverName: 'docs' },
      })),
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);
