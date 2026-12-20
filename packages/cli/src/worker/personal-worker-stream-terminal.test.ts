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

describe('personal worker stream terminal forwarding', () => {
  it('buffers terminal frames while resolving a remote runtime endpoint', async () => {
    const receivedByLocalPty: string[] = [];
    const localPtyServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const cloudStreamServer = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    const localPort = await listen(localPtyServer);
    const cloudPort = await listen(cloudStreamServer);

    const controller = new AbortController();
    const localClosed = new Promise<void>((resolve) => {
      localPtyServer.on('connection', (ptySocket) => {
        ptySocket.on('message', (data) =>
          receivedByLocalPty.push(data.toString('utf8')),
        );
        ptySocket.on('close', () => resolve());
      });
    });
    cloudStreamServer.on('connection', (workerSocket) => {
      workerSocket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as { type?: string };
        if (frame.type !== 'hello') return;
        workerSocket.send(
          JSON.stringify({
            type: 'welcome',
            nodeId: 'pwn_remote_pty',
            connectionId: 'conn_remote_pty',
          }),
        );
        workerSocket.send(
          JSON.stringify({
            type: 'terminal.open',
            channelId: 'ch-remote',
            runtimeInstanceId: 'rt-remote',
            leaseToken: 'tok',
            leaseId: 'lease',
            leaseEpoch: 1,
            sessionId: 'sess-1',
            terminalId: 'term-1',
          }),
        );
        workerSocket.send(
          JSON.stringify({
            type: 'terminal.data',
            channelId: 'ch-remote',
            encoding: 'utf8',
            data: '{"type":"resize","cols":120,"rows":40}',
          }),
        );
        workerSocket.send(
          JSON.stringify({
            type: 'terminal.data',
            channelId: 'ch-remote',
            encoding: 'utf8',
            data: '{"type":"release"}',
          }),
        );
        workerSocket.send(
          JSON.stringify({
            type: 'terminal.close',
            channelId: 'ch-remote',
            code: 1000,
          }),
        );
      });
    });

    const sessionPromise = runPersonalWorkerStreamSession({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${cloudPort}`,
        nodeId: 'pwn_remote_pty',
        deviceToken: 'qw_wrk_pwn_remote_pty.secret',
        displayName: 'Remote PTY Box',
        allowedRoots: ['/tmp'],
        allowShell: true,
      },
      connectionId: 'conn_remote_pty',
      agentBootId: 'boot_remote_pty',
      clientVersion: '0.31.0',
      capabilities: ['files/1', 'terminal/1'],
      handleRequest: async () => ({
        connectionId: 'conn_remote_pty',
        status: 200,
        headers: {},
      }),
      getRuntimeEndpoint: async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return id === 'rt-remote'
          ? { url: `http://127.0.0.1:${localPort}`, allowShell: true }
          : undefined;
      },
      onLog: () => {},
      signal: controller.signal,
    });

    try {
      await Promise.race([
        localClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `local PTY did not close; received=${JSON.stringify(receivedByLocalPty)}`,
                ),
              ),
            2_000,
          ),
        ),
      ]);
      controller.abort();
      await sessionPromise;
      expect(receivedByLocalPty).toEqual([
        '{"type":"resize","cols":120,"rows":40}',
        '{"type":"release"}',
      ]);
    } finally {
      localPtyServer.close();
      cloudStreamServer.close();
    }
  });

  it('denies terminal forwarding when the runtime owner disables shell', async () => {
    const cloudStreamServer = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    const cloudPort = await listen(cloudStreamServer);
    const closedReason = new Promise<string>((resolve) => {
      cloudStreamServer.on('connection', (workerSocket) => {
        workerSocket.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as {
            type?: string;
            reason?: string;
          };
          if (frame.type === 'hello') {
            workerSocket.send(
              JSON.stringify({
                type: 'welcome',
                nodeId: 'pwn_denied_pty',
                connectionId: 'conn_denied_pty',
              }),
            );
            workerSocket.send(
              JSON.stringify({
                type: 'terminal.open',
                channelId: 'ch-denied',
                runtimeInstanceId: 'rt-denied',
                sessionId: 'sess-1',
                terminalId: 'term-1',
              }),
            );
          } else if (frame.type === 'terminal.closed') {
            resolve(frame.reason ?? '');
          }
        });
      });
    });
    const controller = new AbortController();
    const sessionPromise = runPersonalWorkerStreamSession({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${cloudPort}`,
        nodeId: 'pwn_denied_pty',
        deviceToken: 'qw_wrk_pwn_denied_pty.secret',
        displayName: 'Denied PTY Box',
        allowedRoots: ['/tmp'],
        allowShell: true,
      },
      connectionId: 'conn_denied_pty',
      agentBootId: 'boot_denied_pty',
      clientVersion: '0.31.0',
      capabilities: ['files/1', 'terminal/1'],
      handleRequest: async () => ({
        connectionId: 'conn_denied_pty',
        status: 200,
        headers: {},
      }),
      getRuntimeEndpoint: async () => ({
        url: 'http://127.0.0.1:1',
        allowShell: false,
      }),
      onLog: () => {},
      signal: controller.signal,
    });
    try {
      await expect(closedReason).resolves.toBe('local_policy_denied');
      controller.abort();
      await sessionPromise;
    } finally {
      cloudStreamServer.close();
    }
  });

  it('does not open a local terminal when pending frames overflow while resolving an endpoint', async () => {
    const localPtyServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const cloudStreamServer = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    const localPort = await listen(localPtyServer);
    const cloudPort = await listen(cloudStreamServer);
    let localConnections = 0;
    localPtyServer.on('connection', (ptySocket) => {
      localConnections += 1;
      ptySocket.close();
    });
    let resolveEndpoint:
      | ((value: { url: string; allowShell: boolean }) => void)
      | undefined;
    const endpointPromise = new Promise<{
      url: string;
      allowShell: boolean;
    }>((resolve) => {
      resolveEndpoint = resolve;
    });
    const cloudFrames: string[] = [];
    const closedReason = new Promise<string>((resolve) => {
      cloudStreamServer.on('connection', (workerSocket) => {
        workerSocket.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as {
            type?: string;
            reason?: string;
          };
          cloudFrames.push(frame.type ?? '');
          if (frame.type === 'hello') {
            workerSocket.send(
              JSON.stringify({
                type: 'welcome',
                nodeId: 'pwn_overflow_pty',
                connectionId: 'conn_overflow_pty',
              }),
            );
            workerSocket.send(
              JSON.stringify({
                type: 'terminal.open',
                channelId: 'ch-overflow',
                runtimeInstanceId: 'rt-overflow',
                sessionId: 'sess-1',
                terminalId: 'term-1',
              }),
            );
            for (let index = 0; index < 65; index += 1) {
              workerSocket.send(
                JSON.stringify({
                  type: 'terminal.data',
                  channelId: 'ch-overflow',
                  encoding: 'utf8',
                  data: `frame-${index}`,
                }),
              );
            }
          } else if (frame.type === 'terminal.closed') {
            resolve(frame.reason ?? '');
          }
        });
      });
    });
    const controller = new AbortController();
    const sessionPromise = runPersonalWorkerStreamSession({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${cloudPort}`,
        nodeId: 'pwn_overflow_pty',
        deviceToken: 'qw_wrk_pwn_overflow_pty.secret',
        displayName: 'Overflow PTY Box',
        allowedRoots: ['/tmp'],
        allowShell: true,
      },
      connectionId: 'conn_overflow_pty',
      agentBootId: 'boot_overflow_pty',
      clientVersion: '0.31.0',
      capabilities: ['files/1', 'terminal/1'],
      handleRequest: async () => ({
        connectionId: 'conn_overflow_pty',
        status: 200,
        headers: {},
      }),
      getRuntimeEndpoint: () => endpointPromise,
      onLog: () => {},
      signal: controller.signal,
    });
    try {
      await expect(closedReason).resolves.toBe('terminal_buffer_overflow');
      resolveEndpoint?.({
        url: `http://127.0.0.1:${localPort}`,
        allowShell: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(localConnections).toBe(0);
      expect(cloudFrames).not.toContain('terminal.opened');
      controller.abort();
      await sessionPromise;
    } finally {
      localPtyServer.close();
      cloudStreamServer.close();
    }
  });
});
