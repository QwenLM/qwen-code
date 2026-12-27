/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PersonalWorkerAgent,
  type RelayedWorkerRequest,
} from './personal-worker-agent.js';
import { runtimePresenceEndpoint } from './personal-worker-runtime-presence.js';

const agents: PersonalWorkerAgent[] = [];
const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    await agent.stop().catch(() => {});
  }
  for (const close of closers.splice(0)) {
    await close().catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  condition: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startFakeRuntimeHttp(): Promise<string> {
  const server = http.createServer((req, res) => {
    if (
      req.method === 'POST' &&
      req.url === '/internal/managed-runtime/v2/publication:stop-drained'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          protocolVersion: 2,
          state: 'drained',
          proof: { kind: 'external-publication' },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

interface PresenceHooks {
  onRetire: (callIndex: number) => unknown;
  onStop: (callIndex: number) => unknown;
  runtimeUrl: string;
  canonicalRoot: string;
  runtimeInstanceId: string;
}

async function startFakePresenceServer(
  runtimeInstanceId: string,
  hooks: PresenceHooks,
): Promise<{ retireCalls: () => number; stopCalls: () => number }> {
  const endpoint = runtimePresenceEndpoint(runtimeInstanceId);
  await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
  await fs.rm(endpoint, { force: true });
  let retireCalls = 0;
  let stopCalls = 0;
  const owner = {
    runtimeInstanceId,
    runtimeIncarnation: 'inc-remote-1',
    agentBootId: 'boot-remote-1',
    allowShell: false,
    canonicalRoot: hooks.canonicalRoot,
    runtimeUrl: hooks.runtimeUrl,
  };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        return;
      }
      const line = buffer.slice(0, newline);
      buffer = '';
      let command: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === 'object' && parsed !== null) {
          command = parsed as Record<string, unknown>;
        }
      } catch {
        // Fall through with empty command.
      }
      if (command['command'] === 'retire_drained') {
        retireCalls += 1;
        socket.end(JSON.stringify(hooks.onRetire(retireCalls)) + '\n');
        return;
      }
      if (command['command'] === 'stop') {
        stopCalls += 1;
        socket.end(JSON.stringify(hooks.onStop(stopCalls)) + '\n');
        return;
      }
      socket.end(JSON.stringify(owner) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  closers.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(endpoint, { force: true }).catch(() => {});
  });
  return {
    retireCalls: () => retireCalls,
    stopCalls: () => stopCalls,
  };
}

function stopDrainedRequest(runtimeInstanceId: string): RelayedWorkerRequest {
  return {
    requestId: `req-${randomUUID().slice(0, 8)}`,
    kind: 'RUNTIME_HTTP',
    method: 'POST',
    path: '/internal/managed-runtime/v2/publication:stop-drained',
    headers: {
      authorization: 'Bearer token',
      'content-type': 'application/json',
      'x-qwen-personal-runtime-instance': runtimeInstanceId,
      'x-qwen-managed-storage-revision': '1',
      'x-qwen-managed-runtime-incarnation': 'inc-remote-1',
    },
    body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
  };
}

function makeAgent(
  root: string,
  logs: string[],
  retireMs: number,
): PersonalWorkerAgent {
  const agent = new PersonalWorkerAgent({
    config: {
      version: 1,
      serverUrl: 'http://127.0.0.1:1',
      nodeId: 'n',
      deviceToken: 'tok',
      displayName: 'Test',
      allowedRoots: [root],
      allowShell: false,
    },
    clientVersion: '0.31.0',
    drainedRuntimeRetireMs: retireMs,
    onLog: (line) => logs.push(line),
  });
  agents.push(agent);
  return agent;
}

describe('PersonalWorkerAgent remote drained-runtime retirement retries', () => {
  it('retries failed retire_drained with backoff and stops once scheduled', async () => {
    const root = await makeTempDir('qwen-retire-');
    const id = `rt-retry-${randomUUID().slice(0, 8)}`;
    const runtimeUrl = await startFakeRuntimeHttp();
    const logs: string[] = [];
    const presence = await startFakePresenceServer(id, {
      runtimeInstanceId: id,
      runtimeUrl,
      canonicalRoot: root,
      onRetire: (callIndex) =>
        callIndex >= 2
          ? {
              type: 'retire_receipt',
              runtimeInstanceId: id,
              scheduled: true,
            }
          : {
              type: 'retire_receipt',
              runtimeInstanceId: id,
              scheduled: false,
              reason: 'runtime_not_ready',
            },
      onStop: () => ({
        type: 'stop_receipt',
        runtimeInstanceId: id,
        stopped: false,
      }),
    });
    const agent = makeAgent(root, logs, 25);
    const reply = await agent.handleRequest(stopDrainedRequest(id));
    expect(reply.status).toBe(200);
    await waitFor(() => presence.retireCalls() >= 2, 'second retire attempt');
    const callsAfterSuccess = presence.retireCalls();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(presence.retireCalls()).toBe(callsAfterSuccess);
    expect(presence.stopCalls()).toBe(0);
    expect(logs.some((line) => line.includes('gave up retiring'))).toBe(false);
  });

  it('falls back to stop with backoff when the peer only answers legacy probe', async () => {
    const root = await makeTempDir('qwen-retire-legacy-');
    const id = `rt-legacy-${randomUUID().slice(0, 8)}`;
    const runtimeUrl = await startFakeRuntimeHttp();
    const logs: string[] = [];
    const presence = await startFakePresenceServer(id, {
      runtimeInstanceId: id,
      runtimeUrl,
      canonicalRoot: root,
      onRetire: () => ({
        runtimeInstanceId: id,
        runtimeIncarnation: 'inc-remote-1',
        allowShell: false,
        canonicalRoot: root,
        runtimeUrl,
      }),
      onStop: (callIndex) =>
        callIndex >= 2
          ? { type: 'stop_receipt', runtimeInstanceId: id, stopped: true }
          : {
              type: 'stop_receipt',
              runtimeInstanceId: id,
              stopped: false,
              reason: 'runtime_not_ready',
            },
    });
    const agent = makeAgent(root, logs, 25);
    expect((await agent.handleRequest(stopDrainedRequest(id))).status).toBe(
      200,
    );
    await waitFor(
      () => presence.stopCalls() >= 2,
      'second legacy stop attempt',
    );
    const callsAfterStop = presence.stopCalls();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(presence.stopCalls()).toBe(callsAfterStop);
    expect(presence.retireCalls()).toBe(1);
  });

  it('logs when remote retirement exhausts its bounded retries', async () => {
    const root = await makeTempDir('qwen-retire-giveup-');
    const id = `rt-giveup-${randomUUID().slice(0, 8)}`;
    const runtimeUrl = await startFakeRuntimeHttp();
    const logs: string[] = [];
    const presence = await startFakePresenceServer(id, {
      runtimeInstanceId: id,
      runtimeUrl,
      canonicalRoot: root,
      onRetire: () => ({
        type: 'retire_receipt',
        runtimeInstanceId: id,
        scheduled: false,
        reason: 'runtime_not_ready',
      }),
      onStop: () => ({
        type: 'stop_receipt',
        runtimeInstanceId: id,
        stopped: false,
      }),
    });
    const agent = makeAgent(root, logs, 5);
    expect((await agent.handleRequest(stopDrainedRequest(id))).status).toBe(
      200,
    );
    await waitFor(
      () =>
        logs.some((line) => line.includes('gave up retiring drained runtime')),
      'give-up log line',
    );
    expect(
      logs.some(
        (line) =>
          line.includes(id) &&
          line.includes('after 5 attempts') &&
          line.includes('failed:runtime_not_ready'),
      ),
    ).toBe(true);
    expect(presence.retireCalls()).toBe(6);
  });
});
