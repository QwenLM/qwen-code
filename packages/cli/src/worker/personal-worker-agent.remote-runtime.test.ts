/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKSPACE_CAPABILITY_DIGEST } from '../serve/managed-workspace-activation.js';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import type { PersonalWorkerConfig } from './personal-worker-policy.js';
import { runtimePresenceEndpoint } from './personal-worker-runtime-presence.js';

async function listenTcpServer(
  server: http.Server | WebSocketServer,
): Promise<number> {
  if (!server.address()) {
    await new Promise<void>((resolve) => server.once('listening', resolve));
  }
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

describe('Personal NAT Worker remote runtime handling', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return fs.realpath(dir);
  }

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeConfig(
    allowedDir: string,
    serverUrl: string,
  ): Promise<{
    config: PersonalWorkerConfig;
    repoDir: string;
  }> {
    const repoDir = path.join(allowedDir, 'demo');
    await fs.mkdir(repoDir, { recursive: true });
    return {
      repoDir,
      config: {
        version: 1,
        serverUrl,
        nodeId: `pwn_remote_${randomUUID().slice(0, 8)}`,
        deviceToken: 'qw_wrk_remote.secret',
        displayName: 'Remote Runtime Box',
        allowedRoots: [allowedDir],
        allowShell: false,
      },
    };
  }

  async function provisionRuntime(
    agent: PersonalWorkerAgent,
    repoDir: string,
    runtimeInstanceId: string,
    runtimeIncarnation: string,
  ): Promise<void> {
    const boot = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      runtimeInstanceId,
      runtimeIncarnation,
      leaseId: `lease-${runtimeInstanceId}`,
      provisionRequestId: `prov-${runtimeInstanceId}`,
      epoch: 1,
      token: `token-${runtimeInstanceId}`,
      tenantId: 'tenant-remote',
      workspaceId: 'ws-remote',
      workspaceGeneration: '1',
      storageId: 'storage-remote',
      isolationClass: 'session',
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      mountRoot: repoDir,
    };
    const reply = await agent.handleRequest({
      requestId: `prov-req-${runtimeInstanceId}`,
      kind: 'PROVISION',
      method: 'POST',
      path: '/provision',
      headers: {},
      body: JSON.stringify({ canonicalRoot: repoDir, boot }),
    });
    expect(reply.status).toBe(200);
  }

  it('stops reconnecting after another worker replaces its stream while keeping runtimes', async () => {
    const base = await makeTempDir('pw-replaced-');
    const allowedDir = path.join(base, 'work');
    await fs.mkdir(allowedDir, { recursive: true });
    let connectionCount = 0;
    const connections: string[] = [];
    const server = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    const serverPort = await listenTcpServer(server);
    server.on('connection', (socket) => {
      connectionCount += 1;
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          connectionId?: string;
        };
        if (frame.type !== 'hello') {
          return;
        }
        connections.push(frame.connectionId ?? '');
        socket.send(
          JSON.stringify({
            type: 'welcome',
            nodeId: 'pwn_replaced',
            connectionId: frame.connectionId,
          }),
        );
        socket.close(4409, 'worker_connection_replaced');
      });
    });
    cleanups.push(() => {
      for (const socket of server.clients) {
        socket.terminate();
      }
      server.close();
    });

    const { config, repoDir } = await makeConfig(
      allowedDir,
      `http://127.0.0.1:${serverPort}`,
    );
    const agent = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
    });
    cleanups.push(() => agent.close());
    const runtimeInstanceId = `rt-replaced-${randomUUID()}`;
    const runtimeIncarnation = `inc-replaced-${randomUUID()}`;
    await provisionRuntime(
      agent,
      repoDir,
      runtimeInstanceId,
      runtimeIncarnation,
    );

    const controller = new AbortController();
    let startSettled = false;
    const startPromise = agent.start(controller.signal).then(() => {
      startSettled = true;
    });
    cleanups.push(() => {
      controller.abort();
    });
    await waitFor(() => connectionCount >= 1, 'first stream connection');
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(connectionCount).toBe(1);
    expect(connections).toHaveLength(1);
    expect(startSettled).toBe(false);

    const observed = await agent.handleRequest({
      requestId: 'observe-after-replaced',
      kind: 'OBSERVE',
      method: 'POST',
      path: '/observe',
      headers: {},
      body: JSON.stringify({ runtimeInstanceId }),
    });
    expect(observed.status).toBe(200);
    expect(JSON.parse(observed.body ?? '{}')).toMatchObject({
      state: 'alive',
      runtimeInstanceId,
      runtimeIncarnation,
    });

    const current = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
    });
    cleanups.push(() => current.close());
    const stopFromCurrent = await current.handleRequest({
      requestId: 'stop-after-replaced',
      kind: 'OBSERVE',
      method: 'POST',
      path: '/stop',
      headers: {},
      body: JSON.stringify({ runtimeInstanceId }),
    });
    expect(stopFromCurrent.status).toBe(200);
    expect(JSON.parse(stopFromCurrent.body ?? '{}')).toMatchObject({
      stopped: true,
      runtimeInstanceId,
    });
    await Promise.race([
      startPromise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                'Replaced worker stayed in standby after its runtime was stopped',
              ),
            ),
          3_000,
        ),
      ),
    ]);
    expect(startSettled).toBe(true);
    const absentAfterStop = await current.handleRequest({
      requestId: 'observe-after-replaced-stop',
      kind: 'OBSERVE',
      method: 'POST',
      path: '/observe',
      headers: {},
      body: JSON.stringify({ runtimeInstanceId }),
    });
    expect(absentAfterStop.status).toBe(200);
    expect(JSON.parse(absentAfterStop.body ?? '{}')).toMatchObject({
      state: 'absent',
      runtimeInstanceId,
    });
    controller.abort();
  });

  it('rejects an expired request after the async presence probe without calling the runtime', async () => {
    const base = await makeTempDir('pw-expired-');
    const allowedDir = path.join(base, 'work');
    await fs.mkdir(allowedDir, { recursive: true });
    let runtimeHits = 0;
    const runtimeServer = http.createServer((request, response) => {
      runtimeHits += 1;
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json');
      response.end('{}');
      void request;
    });
    runtimeServer.listen(0, '127.0.0.1');
    const runtimePort = await listenTcpServer(runtimeServer);
    cleanups.push(() => {
      runtimeServer.close();
    });

    const runtimeInstanceId = `rt-expired-${randomUUID()}`;
    const endpoint = runtimePresenceEndpoint(runtimeInstanceId);
    const directory = path.dirname(endpoint);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
    await fs.rm(endpoint, { force: true });
    let presenceConnections = 0;
    const presenceServer = net.createServer((socket) => {
      presenceConnections += 1;
      socket.on('error', () => {});
      setTimeout(() => {
        socket.end(
          JSON.stringify({
            runtimeInstanceId,
            runtimeIncarnation: 'inc-expired',
            runtimeUrl: `http://127.0.0.1:${runtimePort}`,
            allowShell: false,
            canonicalRoot: allowedDir,
          }) + '\n',
        );
      }, 200);
    });
    await new Promise<void>((resolve, reject) => {
      presenceServer.once('error', reject);
      presenceServer.listen(endpoint, () => resolve());
    });
    cleanups.push(async () => {
      presenceServer.close();
      await fs.rm(endpoint, { force: true });
    });

    const { config } = await makeConfig(
      allowedDir,
      'https://cloud.example.com',
    );
    const agent = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
    });
    cleanups.push(() => agent.close());

    const reply = await agent.handleRequest({
      requestId: 'expired-remote-runtime',
      kind: 'RUNTIME_HTTP',
      method: 'POST',
      path: '/internal/managed-runtime/v3/attest',
      headers: {
        Authorization: 'Bearer token-expired',
        'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
        'X-Qwen-Managed-Lease-Id': 'lease-expired',
        'X-Qwen-Managed-Lease-Epoch': '1',
      },
      body: '{}',
      expiresAt: Date.now() + 50,
    });
    expect(presenceConnections).toBeGreaterThan(0);
    expect(reply.status).toBe(504);
    expect(reply.errorCode).toBe('personal_worker_request_expired');
    expect(runtimeHits).toBe(0);
  });

  it('keeps runtime requests on the owner origin across path normalization forms', async () => {
    const base = await makeTempDir('pw-runtime-origin-');
    const allowedDir = path.join(base, 'work');
    await fs.mkdir(allowedDir, { recursive: true });
    let runtimeHits = 0;
    const runtimeServer = http.createServer((request, response) => {
      runtimeHits += 1;
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ source: 'runtime', url: request.url }));
    });
    runtimeServer.listen(0, '127.0.0.1');
    const runtimePort = await listenTcpServer(runtimeServer);
    cleanups.push(() => {
      runtimeServer.close();
    });
    let decoyHits = 0;
    let decoyAuthorization = '';
    const decoyServer = http.createServer((request, response) => {
      decoyHits += 1;
      decoyAuthorization = request.headers.authorization ?? '';
      response.statusCode = 201;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ source: 'decoy' }));
    });
    decoyServer.listen(0, '127.0.0.1');
    const decoyPort = await listenTcpServer(decoyServer);
    cleanups.push(() => {
      decoyServer.close();
    });

    const runtimeInstanceId = `rt-origin-${randomUUID()}`;
    const endpoint = runtimePresenceEndpoint(runtimeInstanceId);
    const directory = path.dirname(endpoint);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
    await fs.rm(endpoint, { force: true });
    const presenceServer = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end(
        JSON.stringify({
          runtimeInstanceId,
          runtimeIncarnation: 'inc-origin',
          runtimeUrl: `http://127.0.0.1:${runtimePort}`,
          allowShell: false,
          canonicalRoot: allowedDir,
        }) + '\n',
      );
    });
    await new Promise<void>((resolve, reject) => {
      presenceServer.once('error', reject);
      presenceServer.listen(endpoint, () => resolve());
    });
    cleanups.push(async () => {
      presenceServer.close();
      await fs.rm(endpoint, { force: true });
    });

    const { config } = await makeConfig(
      allowedDir,
      'https://cloud.example.com',
    );
    const agent = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
    });
    cleanups.push(() => agent.close());
    const headers = {
      Authorization: 'Bearer secret-runtime-token',
      'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
    };
    const send = (requestId: string, pathName: string) =>
      agent.handleRequest({
        requestId,
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: pathName,
        headers,
        body: '{}',
      });

    const benign = await send(
      'origin-benign',
      '/internal/managed-runtime/v3/attest',
    );
    expect(benign.status).toBe(200);
    expect(runtimeHits).toBe(1);
    expect(decoyHits).toBe(0);

    const hostilePaths = [
      `//127.0.0.1:${decoyPort}/internal/managed-runtime/v3/attest`,
      `http://127.0.0.1:${decoyPort}/internal/managed-runtime/v3/attest`,
      `/\\127.0.0.1:${decoyPort}/internal/managed-runtime/v3/attest`,
      `/\t/127.0.0.1:${decoyPort}/internal/managed-runtime/v3/attest`,
      `/\n/127.0.0.1:${decoyPort}/internal/managed-runtime/v3/attest`,
      `/\r/127.0.0.1:${decoyPort}/internal/managed-runtime/v3/attest`,
    ];
    for (const [index, pathName] of hostilePaths.entries()) {
      const reply = await send(`origin-hostile-${index}`, pathName);
      expect(reply.status).toBe(400);
      expect(reply.errorCode).toBe('invalid_runtime_path');
    }
    expect(runtimeHits).toBe(1);
    expect(decoyHits).toBe(0);
    expect(decoyAuthorization).toBe('');
  });
});
