/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer as createHttpServer,
  type RequestListener,
  type Server as HttpServer,
} from 'node:http';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { daemonCommand, processStartTime } from './daemon.js';
import {
  writeDaemonDiscovery,
  type DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';

function listenOnEphemeralPort(server: HttpServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('expected numeric port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: HttpServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makeRecord(port: number): DaemonDiscoveryRecord {
  return {
    v: 1,
    pid: process.pid,
    port,
    hostname: '127.0.0.1',
    url: `http://127.0.0.1:${port}`,
    workspaces: ['/tmp/ws'],
    startupWorkspaces: ['/tmp/ws'],
    primaryWorkspace: '/tmp/ws',
    startedAt: new Date(
      processStartTime(process.pid) ?? Date.now(),
    ).toISOString(),
    auth: 'bearer',
    web: true,
    requireAuth: true,
    logPath: '/tmp/daemon.log',
    managedLocal: {
      enabled: true,
      dataDirectory: '/tmp/managed-local-data',
    },
  };
}

async function runDaemonCli(args: string[]): Promise<string> {
  let out = '';
  const spy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      out +=
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    });
  try {
    await yargs(args)
      .command(daemonCommand)
      .strict()
      .fail((msg, err) => {
        throw err ?? new Error(msg);
      })
      .exitProcess(false)
      .parseAsync();
  } finally {
    spy.mockRestore();
  }
  return out;
}

describe('daemon status --detail managed-local ops integration', () => {
  const servers: HttpServer[] = [];
  const tempDirs: string[] = [];
  const savedEnv = {
    runtimeDir: process.env['QWEN_RUNTIME_DIR'],
    token: process.env['QWEN_SERVER_TOKEN'],
  };

  afterEach(async () => {
    while (servers.length > 0) {
      await closeServer(servers.pop()!);
    }
    while (tempDirs.length > 0) {
      await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
    if (savedEnv.runtimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = savedEnv.runtimeDir;
    }
    if (savedEnv.token === undefined) {
      delete process.env['QWEN_SERVER_TOKEN'];
    } else {
      process.env['QWEN_SERVER_TOKEN'] = savedEnv.token;
    }
  });

  it('prints managed ops summary in text and --json for managed-local, omits on 404, and skips plain daemons', async () => {
    const runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-daemon-managed-ops-'),
    );
    tempDirs.push(runtimeDir);
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    process.env['QWEN_SERVER_TOKEN'] = 'ops-detail-token';

    let plainSawOpsProbe = false;
    const managedServer = createHttpServer((req, res) => {
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url?.startsWith('/daemon/status')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            v: 1,
            status: 'ok',
            daemon: { qwenCodeVersion: '0.30.8', uptimeMs: 65_000 },
            issues: [],
          }),
        );
        return;
      }
      if (req.url === '/managed/local/ops/status') {
        if (req.headers.authorization !== 'Bearer ops-detail-token') {
          res.statusCode = 401;
          res.end();
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            generatedAt: '2026-12-20T00:00:00.000Z',
            overallStatus: 'degraded',
            dataDirectory: '/tmp/managed-local-data',
            runtime: { totalManagedRssBytes: 512 * 1024 * 1024 },
            controlPlane: {
              sessions: { active: 2, harnessPlaced: 1 },
              turns: { active: 1, actionParked: 0, recoveryBlocked: 1 },
              pendingActions: 0,
              recoveryBlockedHeads: 1,
              claimBacklog: { count: 0, oldestAgeMs: 0 },
              jvm: {
                uptimeMs: 60_000,
                heapUsedBytes: 100 * 1024 * 1024,
                heapCommittedBytes: 256 * 1024 * 1024,
                heapMaxBytes: 1024 * 1024 * 1024,
                nonHeapUsedBytes: 32 * 1024 * 1024,
                liveThreads: 35,
                gcCount: 4,
                gcTimeMs: 20,
              },
              dataSource: {
                active: 2,
                idle: 6,
                maxActive: 20,
                waitThreads: 0,
                connectErrors: 0,
              },
            },
            java: {
              status: 'up',
              ready: true,
              httpStatus: 200,
              pid: 1111,
              pidAlive: true,
              actuatorStatus: 'UP',
              components: { readinessState: 'UP', db: 'UP' },
              checkedAt: '2026-12-20T00:00:00.000Z',
              latencyMs: 4,
            },
            harness: {
              status: 'ok',
              pid: 1112,
              pidAlive: true,
              instanceId: 'local-1',
              state: 'ACCEPTING',
              pollStatus: 'ok',
              startedAt: '2026-12-20T00:00:00.000Z',
              lastPollAt: '2026-12-20T00:00:00.000Z',
              updatedAt: '2026-12-20T00:00:00.000Z',
              stale: false,
            },
            storage: {
              status: 'ok',
              dataDirectoryBytes: 1024,
              dataDirectoryBytesTruncated: false,
              databaseBytes: 512,
              logsBytes: 256,
              diskFreeBytes: 100_000,
              diskTotalBytes: 200_000,
              diskUsedPercent: 50,
            },
            workers: {
              status: 'ok',
              total: 0,
              alive: 0,
              ready: 0,
              retiring: 0,
              retired: 0,
              stale: 0,
              truncated: false,
              itemsTruncated: false,
              items: [],
            },
            takeover: {
              startedAt: '2026-12-20T00:00:00.000Z',
              uptimeMs: 65_000,
              writerLeaseDurationMs: 60_000,
              leaseTakeoverRemainingMs: 0,
              leaseTakeoverActive: false,
              phase: 'steady',
              adoptableWorkers: 0,
            },
            logs: { sources: [] },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(managedServer);

    const legacyManagedServer = createHttpServer((req, res) => {
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url?.startsWith('/daemon/status')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            v: 1,
            status: 'ok',
            daemon: { qwenCodeVersion: '0.30.6', uptimeMs: 12_000 },
            issues: [],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(legacyManagedServer);

    const plainServer = createHttpServer((req, res) => {
      if (req.url === '/managed/local/ops/status') {
        plainSawOpsProbe = true;
      }
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url?.startsWith('/daemon/status')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            v: 1,
            status: 'ok',
            daemon: { qwenCodeVersion: '0.30.8', uptimeMs: 5_000 },
            issues: [],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(plainServer);

    const [managedPort, legacyPort, plainPort] = await Promise.all([
      listenOnEphemeralPort(managedServer),
      listenOnEphemeralPort(legacyManagedServer),
      listenOnEphemeralPort(plainServer),
    ]);

    const startedAt = new Date(
      processStartTime(process.pid) ?? Date.now(),
    ).toISOString();
    const baseRecord = (port: number): DaemonDiscoveryRecord => ({
      v: 1,
      pid: process.pid,
      port,
      hostname: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      workspaces: ['/tmp/ws'],
      startupWorkspaces: ['/tmp/ws'],
      primaryWorkspace: '/tmp/ws',
      startedAt,
      auth: 'bearer',
      web: true,
      requireAuth: true,
      logPath: '/tmp/daemon.log',
    });

    writeDaemonDiscovery({
      ...baseRecord(managedPort),
      managedLocal: {
        enabled: true,
        managedOnly: true,
        dataDirectory: '/tmp/managed-local-data',
      },
    });
    writeDaemonDiscovery({
      ...baseRecord(legacyPort),
      managedLocal: {
        enabled: true,
        dataDirectory: '/tmp/legacy-data',
      },
    });
    writeDaemonDiscovery(baseRecord(plainPort));

    const textOut = await runDaemonCli(['daemon', 'status', '--detail']);
    expect(textOut).toContain(
      `qwen daemon: port ${managedPort}: managed=degraded java=up(UP) harness=ok(ACCEPTING) ` +
        'sessions=2(1placed) turns=1(blocked=1) blockedHeads=1 jvm=100MiB/1.0GiB pool=2/20 rss=512MiB',
    );
    expect(textOut).not.toContain(`port ${legacyPort}: managed`);
    expect(textOut).not.toContain(`port ${plainPort}: managed`);
    expect(plainSawOpsProbe).toBe(false);

    const jsonOut = await runDaemonCli([
      'daemon',
      'status',
      '--detail',
      '--json',
    ]);
    const rows = jsonOut
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const managedRow = rows.find((row) => row['port'] === managedPort);
    const legacyRow = rows.find((row) => row['port'] === legacyPort);
    const plainRow = rows.find((row) => row['port'] === plainPort);
    expect(
      (managedRow?.['managedOps'] as { overallStatus?: string })?.overallStatus,
    ).toBe('degraded');
    expect(legacyRow?.['managedOps']).toBeUndefined();
    expect(plainRow?.['managedOps']).toBeUndefined();
  });

  it('does not leak a malformed bearer token into text or --json detail output', async () => {
    const runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-daemon-managed-ops-'),
    );
    tempDirs.push(runtimeDir);
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    const tokenHead = 'leaky-token-HEAD-f9e2';
    const tokenTail = 'leaky-SECRET-TAIL-4c71';
    process.env['QWEN_SERVER_TOKEN'] = `${tokenHead}\n${tokenTail}`;

    const requestedPaths: string[] = [];
    const server = createHttpServer((req, res) => {
      requestedPaths.push(req.url ?? '');
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(server);
    const port = await listenOnEphemeralPort(server);
    writeDaemonDiscovery(makeRecord(port));

    const expected = 'invalid bearer token; cannot be sent as an HTTP header';
    const textOut = await runDaemonCli(['daemon', 'status', '--detail']);
    expect(textOut).toContain(
      `qwen daemon: port ${port}: detail unavailable: ${expected}`,
    );
    expect(textOut).toContain(
      `qwen daemon: port ${port}: managed detail unavailable: ${expected}`,
    );
    expect(textOut).not.toContain(tokenHead);
    expect(textOut).not.toContain(tokenTail);

    const jsonOut = await runDaemonCli([
      'daemon',
      'status',
      '--detail',
      '--json',
    ]);
    expect(jsonOut).not.toContain(tokenHead);
    expect(jsonOut).not.toContain(tokenTail);
    const row = JSON.parse(jsonOut.trim()) as Record<string, unknown>;
    expect(row['detail']).toBe(expected);
    expect(row['managedOps']).toBe(expected);
    expect(
      requestedPaths.every((requestPath) => requestPath === '/health'),
    ).toBe(true);
  });

  it('marks only a malformed managed snapshot unavailable and still prints later instances', async () => {
    const runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-daemon-managed-ops-'),
    );
    tempDirs.push(runtimeDir);
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    process.env['QWEN_SERVER_TOKEN'] = 'ops-detail-token';

    let malformedPort = -1;
    const handler: RequestListener = (req, res) => {
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url?.startsWith('/daemon/status')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            v: 1,
            status: 'ok',
            daemon: { qwenCodeVersion: '0.30.8', uptimeMs: 5_000 },
            issues: [],
          }),
        );
        return;
      }
      if (req.url === '/managed/local/ops/status') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            req.socket.localPort === malformedPort
              ? {
                  schemaVersion: 1,
                  overallStatus: 'degraded',
                  java: { status: 'up' },
                  harness: { status: 'ok' },
                  controlPlane: {
                    sessions: {
                      active: '3\nqwen daemon: forged',
                      harnessPlaced: 1,
                    },
                  },
                }
              : {
                  schemaVersion: 1,
                  overallStatus: 'ok',
                  java: { status: 'up', actuatorStatus: 'UP' },
                  harness: { status: 'ok', state: 'ACCEPTING' },
                },
          ),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    };
    const serverA = createHttpServer(handler);
    const serverB = createHttpServer(handler);
    servers.push(serverA, serverB);
    const [portA, portB] = await Promise.all([
      listenOnEphemeralPort(serverA),
      listenOnEphemeralPort(serverB),
    ]);
    malformedPort = Math.min(portA, portB);
    const healthyPort = Math.max(portA, portB);
    writeDaemonDiscovery(makeRecord(portA));
    writeDaemonDiscovery(makeRecord(portB));

    const textOut = await runDaemonCli(['daemon', 'status', '--detail']);
    expect(textOut).toContain(
      `qwen daemon: port ${malformedPort}: managed detail unavailable: invalid managed ops status response`,
    );
    expect(textOut).not.toContain('qwen daemon: forged');
    expect(textOut).toContain(
      `qwen daemon: port ${healthyPort}: managed=ok java=up(UP) harness=ok(ACCEPTING)`,
    );

    const jsonOut = await runDaemonCli([
      'daemon',
      'status',
      '--detail',
      '--json',
    ]);
    const rows = jsonOut
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const malformedRow = rows.find((row) => row['port'] === malformedPort);
    const healthyRow = rows.find((row) => row['port'] === healthyPort);
    expect(malformedRow?.['managedOps']).toBe(
      'invalid managed ops status response',
    );
    expect(healthyRow?.['managedOps']).toMatchObject({
      overallStatus: 'ok',
    });
  });
});
