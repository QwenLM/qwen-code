/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { WebSocketServer } from 'ws';
import { describe, expect, it } from 'vitest';
import { runPersonalWorkerStreamSession } from './personal-worker-stream.js';

async function listen(server: WebSocketServer): Promise<number> {
  if (!server.address()) {
    await new Promise<void>((resolve) => server.once('listening', resolve));
  }
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

describe('personal worker WSS stream hardening (#8)', () => {
  it('ignores non-object JSON frames (null, array, primitive) without crashing', async () => {
    const server = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    const port = await listen(server);
    const controller = new AbortController();
    const replyReceived = new Promise<Record<string, unknown>>((resolve) => {
      server.on('connection', (socket) => {
        socket.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as Record<
            string,
            unknown
          >;
          if (frame['type'] === 'hello') {
            socket.send('null');
            socket.send('[]');
            socket.send('"str"');
            socket.send('42');
            socket.send(
              JSON.stringify({
                type: 'welcome',
                nodeId: 'pwn_null',
                connectionId: 'conn_null',
              }),
            );
            socket.send(
              JSON.stringify({
                type: 'request',
                request: {
                  requestId: 'req-after-null',
                  kind: 'OBSERVE',
                  method: 'POST',
                  path: '/observe',
                  headers: {},
                  body: '{}',
                },
              }),
            );
          } else if (frame['type'] === 'reply') {
            resolve(frame);
          }
        });
      });
    });

    const session = runPersonalWorkerStreamSession({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${port}`,
        nodeId: 'pwn_null',
        deviceToken: 'qw_wrk_pwn_null.secret',
        displayName: 'Null Frame Box',
        allowedRoots: ['/tmp'],
        allowShell: false,
      },
      connectionId: 'conn_null',
      agentBootId: 'boot_null',
      clientVersion: '0.31.0',
      capabilities: ['files/1'],
      handleRequest: async () => ({
        connectionId: 'conn_null',
        status: 200,
        headers: {},
        body: '{"ok":true}',
      }),
      getRuntimeEndpoint: () => undefined,
      onLog: () => {},
      signal: controller.signal,
    });

    try {
      const reply = await replyReceived;
      expect(reply['requestId']).toBe('req-after-null');
      expect(reply['status']).toBe(200);
      controller.abort();
      const outcome = await session;
      expect(outcome.welcomed).toBe(true);
    } finally {
      server.close();
    }
  });

  it('falls back when welcome frame never arrives within welcomeTimeoutMs', async () => {
    const server = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    const port = await listen(server);
    try {
      const outcome = await runPersonalWorkerStreamSession({
        config: {
          version: 1,
          serverUrl: `http://127.0.0.1:${port}`,
          nodeId: 'pwn_silent',
          deviceToken: 'qw_wrk_pwn_silent.secret',
          displayName: 'Silent Server',
          allowedRoots: ['/tmp'],
          allowShell: false,
        },
        connectionId: 'conn_silent',
        agentBootId: 'boot_silent',
        clientVersion: '0.31.0',
        capabilities: ['files/1'],
        handleRequest: async () => ({
          connectionId: 'conn_silent',
          status: 200,
          headers: {},
        }),
        getRuntimeEndpoint: () => undefined,
        onLog: () => {},
        welcomeTimeoutMs: 120,
      });
      expect(outcome.outcome).toBe('fallback');
      expect(outcome.reason).toBe('ws_welcome_timeout');
      expect(outcome.welcomed).toBe(false);
    } finally {
      server.close();
    }
  });

  it('cancels pending terminal open when terminal.close arrives before async endpoint resolves', async () => {
    const localPty = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const cloud = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    const localPort = await listen(localPty);
    const cloudPort = await listen(cloud);
    let localConnections = 0;
    localPty.on('connection', (sock) => {
      localConnections += 1;
      sock.close();
    });
    let resolveEndpoint!: (value: { url: string; allowShell: boolean }) => void;
    const endpointPromise = new Promise<{ url: string; allowShell: boolean }>(
      (resolve) => {
        resolveEndpoint = resolve;
      },
    );
    const controller = new AbortController();
    const closeSent = new Promise<void>((resolve) => {
      cloud.on('connection', (workerSocket) => {
        workerSocket.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as { type?: string };
          if (frame.type !== 'hello') return;
          workerSocket.send(
            JSON.stringify({
              type: 'welcome',
              nodeId: 'pwn_cancel_open',
              connectionId: 'conn_cancel_open',
            }),
          );
          workerSocket.send(
            JSON.stringify({
              type: 'terminal.open',
              channelId: 'ch-cancel',
              runtimeInstanceId: 'rt-cancel',
              sessionId: 's1',
              terminalId: 't1',
            }),
          );
          workerSocket.send(
            JSON.stringify({
              type: 'terminal.close',
              channelId: 'ch-cancel',
              code: 1000,
            }),
          );
          setTimeout(resolve, 40);
        });
      });
    });

    const session = runPersonalWorkerStreamSession({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${cloudPort}`,
        nodeId: 'pwn_cancel_open',
        deviceToken: 'qw_wrk_pwn_cancel_open.secret',
        displayName: 'Cancel Open Box',
        allowedRoots: ['/tmp'],
        allowShell: true,
      },
      connectionId: 'conn_cancel_open',
      agentBootId: 'boot_cancel_open',
      clientVersion: '0.31.0',
      capabilities: ['files/1', 'terminal/1'],
      handleRequest: async () => ({
        connectionId: 'conn_cancel_open',
        status: 200,
        headers: {},
      }),
      getRuntimeEndpoint: () => endpointPromise,
      onLog: () => {},
      signal: controller.signal,
    });

    try {
      await closeSent;
      resolveEndpoint({
        url: `http://127.0.0.1:${localPort}`,
        allowShell: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(localConnections).toBe(0);
      controller.abort();
      await session;
    } finally {
      localPty.close();
      cloud.close();
    }
  });
});
