/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import { runPersonalWorkerStreamSession } from './personal-worker-stream.js';

const send = vi.fn();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  send.mockClear();
});

async function gateway(managed: boolean, fetchImpl?: typeof fetch) {
  vi.stubEnv('QWEN_MANAGED_WORKER_IPC', managed ? '1' : undefined);
  vi.stubGlobal(
    'process',
    Object.create(process, {
      connected: { value: true },
      send: { value: send },
    }),
  );
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const agent = new PersonalWorkerAgent({
    config: {
      version: 1,
      serverUrl: `http://127.0.0.1:${address.port}`,
      nodeId: 'node',
      displayName: 'private',
      deviceToken: 'secret',
      allowShell: false,
      allowedRoots: [process.cwd()],
    },
    clientVersion: 'test',
    heartbeatIntervalMs: 500,
    initialReconnectDelayMs: 5000,
    fetchImpl,
  });
  const connected = once(server, 'connection');
  const running = agent.start();
  const [ws] = await connected;
  return {
    ws,
    welcome: {
      type: 'welcome',
      nodeId: 'node',
      connectionId: agent.connectionId,
    },
    async close() {
      await agent.stop();
      await running;
      ws.terminate();
      server.close();
    },
  };
}

function events() {
  return send.mock.calls.map(([message]) => message);
}

function event(name: string) {
  return {
    type: 'worker.gateway',
    event: name,
    at: expect.any(Number),
    clientVersion: 'test',
  };
}

it.each([true, false])(
  'reports only confirmed stream events (managed: %s)',
  async (managed) => {
    const { ws, welcome, close } = await gateway(managed);
    try {
      ws.send(JSON.stringify({ type: 'heartbeat.ack' }));
      await once(ws, 'ping');
      expect(events()).toEqual([]);
      ws.send(JSON.stringify(welcome));
      await once(ws, 'ping');
      expect(events()).toEqual(managed ? [event('ack')] : []);
      ws.send(JSON.stringify({ type: 'heartbeat.ack', private: 'secret' }));
      ws.close(1000, 'private reason');
      await once(ws, 'close');
      if (managed) {
        await vi.waitFor(() =>
          expect(events()).toEqual([
            event('ack'),
            event('ack'),
            event('reconnecting'),
          ]),
        );
      }
    } finally {
      await close();
    }
    if (!managed) expect(events()).toEqual([]);
  },
);

it('sends resource snapshots on hello and heartbeat', async () => {
  const { ws, welcome, close } = await gateway(false);
  try {
    const [hello] = await once(ws, 'message');
    ws.send(JSON.stringify(welcome));
    const [heartbeat] = await once(ws, 'message');
    for (const [type, frame] of Object.entries({ hello, heartbeat })) {
      expect(JSON.parse(String(frame))).toMatchObject({
        type,
        resources: {
          arch: process.arch,
          singleRootFreeBytes: expect.any(Number),
        },
      });
    }
  } finally {
    await close();
  }
});

it('ignores duplicate welcome frames after the stream is established', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const logs: string[] = [];
  const abort = new AbortController();
  const running = runPersonalWorkerStreamSession({
    config: {
      version: 1,
      serverUrl: `http://127.0.0.1:${address.port}`,
      nodeId: 'node',
      displayName: 'private',
      deviceToken: 'secret',
      allowShell: false,
      allowedRoots: [process.cwd()],
    },
    connectionId: 'duplicate-welcome',
    agentBootId: 'boot',
    clientVersion: 'test',
    capabilities: ['files/1'],
    handleRequest: vi.fn(async () => ({
      connectionId: 'duplicate-welcome',
      status: 404,
      headers: {},
      body: '{}',
    })),
    getRuntimeEndpoint: () => undefined,
    onLog: (message) => logs.push(message),
    signal: abort.signal,
    heartbeatIntervalMs: 10_000,
  });
  const [ws] = await once(server, 'connection');
  try {
    const welcome = {
      type: 'welcome',
      nodeId: 'node',
      connectionId: 'duplicate-welcome',
    };
    ws.send(JSON.stringify(welcome));
    await vi.waitFor(() =>
      expect(
        logs.filter((line) => line.includes('stream established')),
      ).toHaveLength(1),
    );
    ws.send(JSON.stringify(welcome));
    ws.send(
      JSON.stringify({ ...welcome, connectionId: 'unexpected-connection' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      logs.filter((line) => line.includes('stream established')),
    ).toHaveLength(1);
  } finally {
    abort.abort();
    await running.catch(() => undefined);
    ws.terminate();
    server.close();
  }
});

it('rejects a welcome whose connection or node identity does not match', async () => {
  const { ws, welcome, close } = await gateway(true);
  try {
    ws.send(JSON.stringify({ ...welcome, connectionId: 'other-connection' }));
    await once(ws, 'close');
    await vi.waitFor(() =>
      expect(events().some((message) => message.event === 'ack')).toBe(false),
    );
    expect(events()).toContainEqual(event('reconnecting'));
  } finally {
    await close();
  }
});

it('requires a matching poll response and invalidates it on transport failure', async () => {
  const poll = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ nodeId: 'other', requests: [] }))
    .mockResolvedValueOnce(Response.json({ nodeId: 'node', requests: [] }))
    .mockRejectedValue(new Error('private network error'));
  const { ws, close } = await gateway(true, poll);
  try {
    ws.close();
    await vi.waitFor(() =>
      expect(events()).toEqual([
        event('reconnecting'),
        event('reconnecting'),
        event('ack'),
        event('reconnecting'),
      ]),
    );
  } finally {
    await close();
  }
  expect(events().at(-1)).toEqual(event('offline'));
  expect(
    JSON.parse(String(poll.mock.calls[0][1]?.body)).resources,
  ).toMatchObject({
    arch: process.arch,
    singleRootFreeBytes: expect.any(Number),
  });
});
