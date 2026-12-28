/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import { expect, it, vi, onTestFinished } from 'vitest';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { mountAcpHttp, type MountAcpHttpOptions } from '../acp-http/index.js';
import { forwardManagedAcpUpgrade } from '../managed-local-web.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import type { AccessAuditRecord } from './access-audit.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  onTestFinished(() => {
    server.close();
  });
  await once(server, 'listening');
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function mount(
  managedTerminalUpgrade?: MountAcpHttpOptions['managedTerminalUpgrade'],
) {
  const records: AccessAuditRecord[] = [];
  const app = express();
  const bridge = { detachClient: vi.fn() } as unknown as HttpAcpBridge;
  const archiveCoordinator = new SessionArchiveCoordinator();
  const handle = mountAcpHttp(app, bridge, {
    boundWorkspace: '/ws',
    workspace: {} as MountAcpHttpOptions['workspace'],
    enabled: true,
    workspaceRememberLane: new WorkspaceRememberTaskLane(bridge),
    archiveCoordinator,
    requestedSessionIdAdmission: createRequestedSessionIdAdmission({
      archiveCoordinator,
      getBridges: () => [bridge],
      getPersistenceTargets: () => [],
    }),
    token: 'secret',
    managedTerminalUpgrade,
    accessAudit: { write: (record) => records.push(record) },
  });
  const server = createServer(app);
  handle?.attachServer(server);
  const host = await listen(server);
  return { records, url: `ws://${host}` };
}

it('pairs an authenticated upgrade with its close, not with a rejected attempt', async () => {
  const { records, url } = await mount();
  const denied = new WebSocket(`${url}/acp?secret`);
  await once(denied, 'error');
  const traceId = '3'.repeat(32);
  const client = new WebSocket(`${url}/acp?secret`, {
    headers: {
      authorization: 'Bearer secret',
      'x-request-id': 'secret',
      'x-forwarded-for': 'secret',
      traceparent: `00-${traceId}-${'4'.repeat(16)}-01`,
    },
  });
  await once(client, 'open');
  client.close(1000, 'secret');
  await vi.waitFor(() => expect(records).toHaveLength(3));
  expect(records).toMatchObject([
    { outcome: 'rejected', status: 401, auth: 'rejected' },
    {
      outcome: 'opened',
      status: 101,
      auth: 'bearer',
      sourceIp: '127.0.0.1',
      traceId,
      route: '/acp',
    },
    { outcome: 'closed', auth: 'bearer', requestId: records[1].requestId },
  ]);
  expect(records[0].requestId).not.toEqual(records[1].requestId);
  expect(JSON.stringify(records)).not.toContain('secret');
});

it('waits for the managed upstream decision before recording an open', async () => {
  const upstream = createServer();
  const wss = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => {
    if (req.headers['sec-websocket-protocol'] !== 'qwen-bearer.secret') {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => ws.close());
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const denied = new WebSocket(`${url}/managed/acp`);
  await once(denied, 'error');
  const client = new WebSocket(`${url}/managed/acp`, 'qwen-bearer.secret');
  await once(client, 'close');
  await vi.waitFor(() => expect(records).toHaveLength(3));
  expect(records).toMatchObject([
    { outcome: 'rejected', status: 403, auth: 'rejected' },
    { outcome: 'opened', status: 101, auth: 'managed-ticket' },
    {
      outcome: 'closed',
      auth: 'managed-ticket',
      requestId: records[1].requestId,
    },
  ]);
  expect(JSON.stringify(records)).not.toContain('secret');
});
