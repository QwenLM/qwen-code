/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedRuntimeTerminals,
  MANAGED_RUNTIME_TERMINAL_ROUTE,
  TERMINAL_RELEASE_EXIT_CODE,
} from './managed-runtime-terminal.js';
import { WEB_TERMINAL_FAILURE_EXIT_CODE } from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';

const IDENTITY = {
  token: 'test-token',
  leaseId: 'lease-1',
  epoch: 7,
  tenantId: 'tenant-a',
};

const WORKSPACE_CWD = process.cwd();
let server: Server | undefined;
let terminals: ManagedRuntimeTerminals | undefined;
const sockets: Socket[] = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  terminals?.dispose();
  terminals = undefined;
  if (server) {
    server.close();
    server.closeAllConnections();
    server = undefined;
  }
});

async function start(
  resolveSessionDirectory: (id: string) => Promise<string | undefined>,
): Promise<number> {
  terminals = new ManagedRuntimeTerminals(
    IDENTITY,
    { mountRoot: WORKSPACE_CWD, executor: { resolveSessionDirectory } },
    process.env,
  );
  server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  terminals.register(server);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server!.address() as AddressInfo).port;
}

async function rawUpgrade(
  port: number,
  terminalId: string,
  selector: string,
): Promise<{ client: Socket; worker: Socket }> {
  const upgraded = once(server!, 'upgrade');
  const socket = netConnect(port, '127.0.0.1', () => {
    socket.write(
      `GET ${MANAGED_RUNTIME_TERMINAL_ROUTE.path}?terminalId=${terminalId}` +
        `&cwd=${selector}&replay=1 HTTP/1.1\r\n` +
        'Host: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        'Authorization: Bearer test-token\r\n' +
        'Cache-Control: no-store\r\n' +
        'X-Qwen-Managed-Lease-Id: lease-1\r\n' +
        'X-Qwen-Managed-Lease-Epoch: 7\r\n\r\n',
    );
  });
  socket.on('error', () => {});
  sockets.push(socket);
  const [, worker] = await upgraded;
  return { client: socket, worker };
}

function op(
  kind: 'terminal-status' | 'terminal-terminate',
  terminalId: string,
) {
  return {
    kind,
    operationId: `terminal-attach:${terminalId}:process`,
    sessionKey: { tenantId: IDENTITY.tenantId, sessionId: 'harness' },
    targetOperationId: terminalId,
  };
}

describe('ManagedRuntimeTerminals lookup disconnects', () => {
  it('records a failed start when every waiter disconnects before lookup settles', async () => {
    let finish!: (directory: string) => void;
    const resolve = vi.fn(
      () =>
        new Promise<string>((done) => {
          finish = done;
        }),
    );
    const port = await start(resolve);
    const first = await rawUpgrade(port, 'term-gone', 'harness');
    const second = await rawUpgrade(port, 'term-gone', 'harness');
    expect(resolve).toHaveBeenCalledOnce();
    first.client.destroy();
    second.client.destroy();
    const failed = {
      operationId: 'term-gone',
      state: 'exited',
      evidence: { exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE, exitSignal: null },
    };
    await vi.waitFor(
      () =>
        expect(terminals!.control(op('terminal-status', 'term-gone'))).toEqual(
          failed,
        ),
      { timeout: 5_000 },
    );
    finish(WORKSPACE_CWD);
    await new Promise((done) => setTimeout(done, 0));
    expect(terminals!.control(op('terminal-status', 'term-gone'))).toEqual(
      failed,
    );
    expect(terminals!.control(op('terminal-terminate', 'term-gone'))).toEqual(
      failed,
    );
  });

  it('keeps a still-connected waiter alive when another disconnects', async () => {
    let finish!: (directory: string) => void;
    const resolve = vi.fn(
      () =>
        new Promise<string>((done) => {
          finish = done;
        }),
    );
    const port = await start(resolve);
    const first = await rawUpgrade(port, 'term-keep', 'harness');
    const second = await rawUpgrade(port, 'term-keep', 'harness');
    expect(resolve).toHaveBeenCalledOnce();
    const closed = once(first.worker, 'close');
    first.client.destroy();
    await closed;
    expect(terminals!.control(op('terminal-status', 'term-keep')).state).toBe(
      'unknown',
    );
    const response = once(second.client, 'data');
    finish(WORKSPACE_CWD);
    const [data] = await response;
    expect(data.toString()).toContain('101 Switching Protocols');
    await vi.waitFor(
      () =>
        expect(
          terminals!.control(op('terminal-status', 'term-keep')),
        ).toMatchObject({
          state: 'running',
        }),
      { timeout: 5_000 },
    );
  });

  it('settles a waiter terminated while lookup is pending', async () => {
    let finish!: (directory: string) => void;
    const resolve = vi.fn(
      () =>
        new Promise<string>((done) => {
          finish = done;
        }),
    );
    const port = await start(resolve);
    await rawUpgrade(port, 'term-stop', 'harness');
    expect(resolve).toHaveBeenCalledOnce();
    expect(
      terminals!.control(op('terminal-terminate', 'term-stop')),
    ).toMatchObject({
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE },
    });
    finish(WORKSPACE_CWD);
  });
});
