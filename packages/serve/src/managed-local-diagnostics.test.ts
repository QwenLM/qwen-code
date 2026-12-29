/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import {
  MAX_ACTUATOR_BODY_BYTES,
  MAX_RUNTIME_WORKER_FILES,
  STORAGE_WALK_MAX_ENTRIES,
  collectManagedLocalOpsStatus,
  mountManagedLocalDiagnostics,
  readManagedLocalLogTail,
  redactManagedLocalLogLine,
} from './managed-local-diagnostics.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';

const SECRETS = {
  publicToken: 'pub_tok_9f8e7d6c5b4a3210fedcba9876543210',
  signingKey: 'sig_key_0123456789abcdef0123456789abcdef',
  harnessToken: 'hrn_tok_abcdef0123456789abcdef0123456789',
  brokerToken: 'brk_tok_11223344556677889900aabbccddeeff',
  writerBindingKey: 'wrb_key_ffeeddccbbaa00998877665544332211',
  runtimeCredentialKey: 'rtc_key_deadbeefcafebabe0123456789abcdef',
};

describe('managed-local diagnostics routes & helpers', () => {
  let rootDir: string;
  let dataDir: string;
  let workspaceDir: string;
  let javaServer: ReturnType<typeof createServer>;
  let javaUrl: string;
  let javaHandler: (req: IncomingMessage, res: ServerResponse) => void;
  let closeApp: (() => Promise<void>) | undefined;
  let appUrl = '';

  function makeOptions(
    overrides: Partial<ManagedLocalWebOptions> = {},
  ): ManagedLocalWebOptions {
    return {
      javaUrl,
      signingKey: SECRETS.signingKey,
      tenantId: 'local',
      actorId: 'owner',
      productScope: 'local:test-install',
      agentId: 'qwen-code',
      dataDirectory: dataDir,
      localOps: {
        startedAt: new Date(Date.now() - 15_000).toISOString(),
        javaPid: process.pid,
        harnessPid: process.pid,
        redactedSecrets: Object.values(SECRETS),
      },
      ...overrides,
    };
  }

  async function startFrontDoor(
    managedLocalWeb: ManagedLocalWebOptions | undefined,
  ): Promise<string> {
    let port = 0;
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        port,
        workspace: workspaceDir,
        token: SECRETS.publicToken,
        requireAuth: true,
        serveWebShell: false,
      },
      () => port,
      managedLocalWeb ? { managedLocalWeb } : {},
    );
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Missing bound port');
    }
    port = addr.port;
    closeApp = async () => {
      await getServeAppLifecycle(app)?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    appUrl = `http://127.0.0.1:${port}`;
    return appUrl;
  }

  it('only forwards authenticated, unambiguous release selections', async () => {
    const options = makeOptions();
    options.localOps!.harnessToken = SECRETS.harnessToken;
    const results = [{ id: 'a:1', released: true }];
    const calls: string[] = [];
    javaHandler = (req, res) => {
      calls.push(`${req.method} ${req.url}`);
      res.end(JSON.stringify({ results }));
    };
    const url = `${await startFrontDoor(options)}/managed/local/resources/release`;
    const post = (body: string, token: string = SECRETS.publicToken) =>
      fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body,
      });
    const valid = JSON.stringify({ ids: ['a:1'] });
    expect((await post(valid, 'wrong')).status).toBe(401);
    const duplicate = JSON.stringify({ ids: ['a:1', 'a:1'] });
    expect((await post(duplicate)).status).toBe(400);
    const malformed = await post('{"ids":');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: 'invalid_resources' });
    expect(await (await post(valid)).json()).toEqual({ results });
    expect(calls).toEqual(['POST /internal/managed-ops/v1/resources/release']);
  });

  it('authenticates the inventory and samples local worker memory', async () => {
    const options = makeOptions();
    options.localOps!.harnessToken = SECRETS.harnessToken;
    javaHandler = (req, res) => {
      if (
        req.url !== '/internal/managed-ops/v1/resources' ||
        req.headers.authorization !== `Bearer ${SECRETS.harnessToken}`
      ) {
        res.writeHead(403).end();
        return;
      }
      res.end(JSON.stringify({ items: [{ id: 'one', pid: process.pid }] }));
    };
    const url = `${await startFrontDoor(options)}/managed/local/resources`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${SECRETS.publicToken}` },
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const supportsRss = ['darwin', 'linux'].includes(process.platform);
    expect(await response.json()).toEqual({
      items: [
        {
          id: 'one',
          pid: process.pid,
          ...(supportsRss ? { rssBytes: expect.any(Number) } : {}),
        },
      ],
    });
  });

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'qwen-managed-ops-'));
    dataDir = path.join(rootDir, 'managed-local');
    workspaceDir = path.join(rootDir, 'workspace');
    await mkdir(path.join(dataDir, 'harness'), { recursive: true });
    await mkdir(path.join(dataDir, 'database'), { recursive: true });
    await mkdir(path.join(dataDir, 'logs'), { recursive: true });
    await mkdir(path.join(dataDir, 'runtime'), { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    javaHandler = (req, res) => {
      if (req.url === '/actuator/health/readiness') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            status: 'UP',
            components: {
              readinessState: { status: 'UP' },
              db: {
                status: 'UP',
                details: {
                  url: `jdbc:h2:file:${dataDir}/database/managed;PASSWORD=${SECRETS.writerBindingKey}`,
                },
              },
              harnessContract: { status: 'UP' },
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    };
    javaServer = createServer((req, res) => javaHandler(req, res));
    await new Promise<void>((resolve) =>
      javaServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = javaServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing Java port');
    javaUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
    javaServer.closeAllConnections();
    await new Promise<void>((resolve) => javaServer.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  });

  it('requires bearer auth, stays absent on plain daemons and external managed-web gateways, and mounts for local managedOnly with localOps & dataDirectory', async () => {
    const plainUrl = await startFrontDoor(undefined);
    const plainStatus = await fetch(`${plainUrl}/managed/local/ops/status`, {
      headers: { Authorization: `Bearer ${SECRETS.publicToken}` },
    });
    expect(plainStatus.status).toBe(404);
    const plainLogs = await fetch(
      `${plainUrl}/managed/local/ops/logs?source=server`,
      {
        headers: { Authorization: `Bearer ${SECRETS.publicToken}` },
      },
    );
    expect(plainLogs.status).toBe(404);
    await closeApp?.();
    closeApp = undefined;

    // External --managed-web-config gateway (no localOps / dataDirectory) never mounts local ops routes.
    for (const unownedOverrides of [
      { managedOnly: true, localOps: undefined, dataDirectory: undefined },
      { managedOnly: true, localOps: undefined },
      { managedOnly: true, dataDirectory: undefined },
    ] as Array<Partial<ManagedLocalWebOptions>>) {
      const externalApp = express();
      mountManagedLocalDiagnostics(externalApp, makeOptions(unownedOverrides));
      const externalServer = createServer(externalApp);
      await new Promise<void>((resolve) =>
        externalServer.listen(0, '127.0.0.1', resolve),
      );
      try {
        const sAddr = externalServer.address();
        if (!sAddr || typeof sAddr === 'string')
          throw new Error('Missing port');
        const statusRes = await fetch(
          `http://127.0.0.1:${sAddr.port}/managed/local/ops/status`,
        );
        const logsRes = await fetch(
          `http://127.0.0.1:${sAddr.port}/managed/local/ops/logs?source=server`,
        );
        expect(statusRes.status).toBe(404);
        expect(logsRes.status).toBe(404);
      } finally {
        externalServer.closeAllConnections();
        await new Promise<void>((resolve) =>
          externalServer.close(() => resolve()),
        );
      }
    }

    // Local --managed --managed-only owns localOps and dataDirectory, so diagnostics mount normally.
    await writeFile(
      path.join(dataDir, 'logs', 'server.log'),
      `managed-only boot ${SECRETS.signingKey}\n`,
    );
    const localManagedOnlyApp = express();
    mountManagedLocalDiagnostics(
      localManagedOnlyApp,
      makeOptions({ managedOnly: true }),
    );
    const localManagedOnlyServer = createServer(localManagedOnlyApp);
    await new Promise<void>((resolve) =>
      localManagedOnlyServer.listen(0, '127.0.0.1', resolve),
    );
    try {
      const sAddr = localManagedOnlyServer.address();
      if (!sAddr || typeof sAddr === 'string') throw new Error('Missing port');
      const statusRes = await fetch(
        `http://127.0.0.1:${sAddr.port}/managed/local/ops/status`,
      );
      expect(statusRes.status).toBe(200);
      const statusBody = await statusRes.json();
      expect(statusBody.java.status).toBe('up');
      expect(statusBody.dataDirectory).toBe(dataDir);

      const logsRes = await fetch(
        `http://127.0.0.1:${sAddr.port}/managed/local/ops/logs?source=server`,
      );
      expect(logsRes.status).toBe(200);
      const logsBody = await logsRes.json();
      expect(logsBody.lines.join('\n')).not.toContain(SECRETS.signingKey);
    } finally {
      localManagedOnlyServer.closeAllConnections();
      await new Promise<void>((resolve) =>
        localManagedOnlyServer.close(() => resolve()),
      );
    }

    const managedUrl = await startFrontDoor(makeOptions());
    for (const route of [
      '/managed/local/ops/status',
      '/managed/local/ops/logs?source=server',
    ]) {
      const unauth = await fetch(`${managedUrl}${route}`);
      expect(unauth.status).toBe(401);
    }
  });

  it('aggregates Java readiness, Harness health, H2 storage, durable workers, and SQL writer lease takeover without leaking secrets', async () => {
    const nowMs = 1_800_000_020_000;
    const startedAt = new Date(nowMs - 20_000).toISOString();
    await writeFile(
      path.join(dataDir, 'harness', HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        pid: 4242,
        instanceId: 'managed-local',
        bootId: '11111111-1111-4111-8111-111111111111',
        state: 'ACCEPTING',
        pollStatus: 'ok',
        startedAt: nowMs - 25_000,
        lastPollAt: nowMs - 1_000,
        updatedAt: nowMs - 1_000,
      }),
    );
    await writeFile(
      path.join(dataDir, 'database', 'managed.mv.db'),
      Buffer.alloc(4096, 0x41),
    );
    await writeFile(
      path.join(dataDir, 'logs', 'server.log'),
      'server started\n',
    );
    await writeFile(
      path.join(dataDir, 'logs', 'harness.log'),
      'harness polling\n',
    );
    await writeFile(
      path.join(dataDir, 'runtime', 'worker-alive.json'),
      JSON.stringify({
        version: 1,
        handle: JSON.stringify({
          resourceId: 'abcdef0123456789abcdef',
          bootId: 'boot-current',
          hostId: 'secret-host-id-should-not-appear',
          identityDigest: 'secret-digest-should-not-appear',
        }),
        state: 'READY',
        pid: 5001,
        started: 'ticks:98765',
        endpoint: 'http://127.0.0.1:49999',
      }),
    );
    await writeFile(
      path.join(dataDir, 'runtime', 'worker-intent.json'),
      JSON.stringify({
        version: 1,
        handle: JSON.stringify({
          resourceId: '1111222233334444',
          bootId: 'boot-current',
        }),
        state: 'INTENT',
        pid: 0,
        started: '',
        endpoint: '',
      }),
    );
    await writeFile(
      path.join(dataDir, 'runtime', 'worker-launching.json'),
      JSON.stringify({
        version: 1,
        handle: JSON.stringify({
          resourceId: '2222333344445555',
          bootId: 'boot-current',
        }),
        state: 'LAUNCHING',
        pid: 0,
        started: '',
        endpoint: '',
      }),
    );
    await writeFile(
      path.join(dataDir, 'runtime', 'worker-retired.json'),
      JSON.stringify({
        version: 1,
        handle: JSON.stringify({
          resourceId: '9999888877776666',
          bootId: 'boot-previous',
        }),
        state: 'RETIRED',
        pid: 0,
        started: '',
        endpoint: '',
      }),
    );

    const status = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt,
          javaPid: 4001,
          harnessPid: 4242,
          redactedSecrets: Object.values(SECRETS),
        },
      }),
      {
        now: () => nowMs,
        processAlive: (pid) => pid === 4001 || pid === 4242 || pid === 5001,
        readProcessRssBytes: async () => new Map(),
        readLinuxBootId: async () => 'boot-current',
        readLinuxBootTimeSeconds: async () => null,
        readLinuxProcStat: async (pid) => {
          const pad = Array.from({ length: 18 }, () => '0').join(' ');
          if (pid === 5001) return `5001 (node) S ${pad} 98765 0`;
          return '';
        },
      },
    );

    expect(status.overallStatus).toBe('ok');
    expect(status.java.status).toBe('up');
    expect(status.java.ready).toBe(true);
    expect(status.java.components).toEqual({
      readinessState: 'UP',
      db: 'UP',
      harnessContract: 'UP',
    });
    expect(status.harness.status).toBe('ok');
    expect(status.harness.state).toBe('ACCEPTING');
    expect(status.harness.pollStatus).toBe('ok');
    expect(status.harness.pid).toBe(4242);
    expect(status.harness.pidAlive).toBe(true);
    expect(status.harness.stale).toBe(false);
    expect(status.storage.status).toBe('ok');
    expect(status.storage.dataDirectoryBytesTruncated).toBe(false);
    expect(status.storage.databaseBytes).toBe(4096);
    expect(status.storage.logsBytes).toBeGreaterThan(0);
    expect(status.storage.dataDirectoryBytes).toBeGreaterThanOrEqual(4096);
    expect(status.storage.diskFreeBytes).toBeGreaterThan(0);
    expect(status.workers).toMatchObject({
      status: 'ok',
      total: 4,
      alive: 1,
      ready: 1,
      stale: 0,
      retired: 1,
      truncated: false,
      itemsTruncated: false,
    });
    expect(status.workers.items[0]).toEqual({
      id: 'abcdef012345',
      state: 'READY',
      pid: 5001,
      alive: true,
      sameBoot: true,
      version: 1,
    });
    expect(status.takeover).toEqual({
      startedAt,
      uptimeMs: 20_000,
      writerLeaseDurationMs: 60_000,
      leaseTakeoverRemainingMs: 40_000,
      leaseTakeoverActive: true,
      phase: 'settling',
      adoptableWorkers: 1,
    });
    expect(status.logs.sources.map((s) => [s.source, s.available])).toEqual([
      ['server', true],
      ['harness', true],
    ]);

    // Verify no secret or raw worker endpoint / actuator details leaked.
    const serialized = JSON.stringify(status);
    for (const secret of Object.values(SECRETS)) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain('49999');
    expect(serialized).not.toContain('secret-host-id');
    expect(serialized).not.toContain('secret-digest');
    expect(serialized).not.toContain('jdbc:h2');

    // Past the 60s writer lease window -> steady phase with 0 remaining.
    const steady = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: { startedAt, javaPid: 4001, harnessPid: 4242 },
      }),
      {
        now: () => nowMs + 50_000,
        processAlive: () => true,
        readLinuxBootId: async () => 'boot-current',
        readLinuxBootTimeSeconds: async () => null,
        readLinuxProcStat: async () => '',
      },
    );
    expect(steady.takeover.phase).toBe('steady');
    expect(steady.takeover.leaseTakeoverActive).toBe(false);
    expect(steady.takeover.leaseTakeoverRemainingMs).toBe(0);
  });

  it.skipIf(process.platform !== 'linux')(
    'classifies a recycled PID with mismatched Linux start ticks as stale',
    async () => {
      await rm(path.join(dataDir, 'runtime'), { recursive: true, force: true });
      await mkdir(path.join(dataDir, 'runtime'), { recursive: true });
      await writeFile(
        path.join(dataDir, 'runtime', 'worker-recycled.json'),
        JSON.stringify({
          version: 1,
          handle: JSON.stringify({
            resourceId: '1111222233334444',
            bootId: 'boot-current',
          }),
          state: 'READY',
          pid: 5002,
          started: 'ticks:11111',
        }),
      );
      const pad = Array.from({ length: 18 }, () => '0').join(' ');
      const status = await collectManagedLocalOpsStatus(makeOptions(), {
        now: () => 1_800_000_020_000,
        processAlive: () => true,
        readLinuxBootId: async () => 'boot-current',
        readLinuxBootTimeSeconds: async () => null,
        readLinuxProcStat: async (pid) =>
          pid === 5002 ? `5002 (node) S ${pad} 77777 0` : '',
      });
      expect(status.workers.total).toBe(1);
      expect(status.workers.alive).toBe(0);
      expect(status.workers.stale).toBe(1);
      expect(status.workers.items[0]?.alive).toBe(false);
    },
  );

  it('treats a cold start with no runtime records as steady and counts only READY workers as adoptable', async () => {
    const nowMs = 1_800_000_200_000;
    await rm(path.join(dataDir, 'runtime'), { recursive: true, force: true });
    await mkdir(path.join(dataDir, 'runtime'), { recursive: true });

    const cold = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt: new Date(nowMs).toISOString(),
          javaPid: process.pid,
          harnessPid: process.pid,
        },
      }),
      {
        now: () => nowMs,
        processAlive: () => true,
        readLinuxBootId: async () => 'boot-current',
      },
    );
    expect(cold.takeover).toMatchObject({
      phase: 'steady',
      leaseTakeoverActive: false,
      leaseTakeoverRemainingMs: 0,
      adoptableWorkers: 0,
    });

    for (const [name, state, pid] of [
      ['ready.json', 'READY', 6001],
      ['retiring.json', 'RETIRING', 6002],
    ] as const) {
      await writeFile(
        path.join(dataDir, 'runtime', name),
        JSON.stringify({
          version: 1,
          handle: JSON.stringify({ resourceId: `${name}-resource` }),
          state,
          pid,
          started: '',
        }),
      );
    }
    const restart = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt: new Date(nowMs - 20_000).toISOString(),
          javaPid: process.pid,
          harnessPid: process.pid,
        },
      }),
      {
        now: () => nowMs,
        processAlive: () => true,
        readLinuxBootId: async () => 'boot-current',
      },
    );
    expect(restart.workers).toMatchObject({ ready: 1, retiring: 1, alive: 2 });
    expect(restart.takeover).toMatchObject({
      adoptableWorkers: 1,
      phase: 'settling',
      leaseTakeoverActive: true,
      leaseTakeoverRemainingMs: 40_000,
    });
  });

  it('maps producer Harness states, detects staleness and dead PIDs, and tolerates out-of-range timestamps', async () => {
    const nowMs = 1_800_000_300_000;
    const harnessFile = path.join(
      dataDir,
      'harness',
      HOSTED_HARNESS_HEALTH_FILENAME,
    );
    const writeHealth = (patch: Record<string, unknown>) =>
      writeFile(
        harnessFile,
        JSON.stringify({
          format: HOSTED_HARNESS_HEALTH_FORMAT,
          pid: 4242,
          instanceId: 'managed-local',
          state: 'ACCEPTING',
          pollStatus: 'ok',
          updatedAt: nowMs - 2_000,
          ...patch,
        }),
      );

    await writeHealth({ state: 'QUIESCING' });
    const quiescing = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => nowMs,
      processAlive: () => true,
    });
    expect(quiescing.java.status).toBe('up');
    expect(quiescing.harness.status).toBe('draining');
    expect(quiescing.overallStatus).toBe('degraded');

    await writeHealth({ state: 'DRAINED' });
    const drained = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => nowMs,
      processAlive: () => true,
    });
    expect(drained.harness.status).toBe('draining');
    expect(drained.overallStatus).toBe('error');

    await writeHealth({ updatedAt: nowMs - 65_000 });
    const stale = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => nowMs,
      processAlive: () => true,
    });
    expect(stale.harness.stale).toBe(true);
    expect(stale.harness.status).toBe('degraded');
    expect(stale.overallStatus).toBe('degraded');

    await writeHealth({ updatedAt: nowMs - 1_000 });
    const deadPid = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => nowMs,
      processAlive: (pid) => pid !== 4242,
    });
    expect(deadPid.harness.pidAlive).toBe(false);
    expect(deadPid.harness.stale).toBe(true);
    expect(deadPid.overallStatus).toBe('error');

    await writeHealth({
      startedAt: 1e16,
      lastPollAt: 9e15,
      updatedAt: 1e16,
    });
    const outOfRange = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => nowMs,
      processAlive: () => true,
    });
    expect(outOfRange.harness.startedAt).toBeNull();
    expect(outOfRange.harness.lastPollAt).toBeNull();
    expect(outOfRange.harness.updatedAt).toBeNull();
  });

  it('marks error states when Java is down', async () => {
    javaHandler = (_req, res) => {
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'DOWN' }));
    };
    const status = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => 1_800_000_400_000,
      processAlive: () => true,
    });
    expect(status.java.status).toBe('down');
    expect(status.java.ready).toBe(false);
    expect(status.overallStatus).toBe('error');
  });

  it('serves bounded, redacted tail logs over HTTP and validates query parameters', async () => {
    const rawLines = [
      '2026-12-15T00:00:01Z INFO boot started',
      `Authorization: Bearer ${SECRETS.publicToken}`,
      `X-Qwen-Signature: v1=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`,
      `raw signingKey=${SECRETS.signingKey} harnessToken=${SECRETS.harnessToken}`,
      `{"brokerToken":"${SECRETS.brokerToken}","runtimeCredentialKey":"${SECRETS.runtimeCredentialKey}"}`,
      `bare leak ${SECRETS.writerBindingKey} and qwen-bearer.ws_ticket_999999999999`,
      `\u001b[31mERROR\u001b[0m clean message after ansi`,
    ];
    await writeFile(
      path.join(dataDir, 'logs', 'server.log'),
      `${rawLines.join('\n')}\n`,
    );

    const url = await startFrontDoor(makeOptions());
    const authHeaders = { Authorization: `Bearer ${SECRETS.publicToken}` };

    const badSource = await fetch(
      `${url}/managed/local/ops/logs?source=../state.json`,
      { headers: authHeaders },
    );
    expect(badSource.status).toBe(400);
    expect(await badSource.json()).toMatchObject({
      error: 'invalid_log_source',
    });

    const badLines = await fetch(
      `${url}/managed/local/ops/logs?source=server&tailLines=0`,
      { headers: authHeaders },
    );
    expect(badLines.status).toBe(400);
    expect(await badLines.json()).toMatchObject({
      error: 'invalid_tail_lines',
    });

    const res = await fetch(
      `${url}/managed/local/ops/logs?source=server&tailLines=200`,
      { headers: authHeaders },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      source: string;
      lines: string[];
      redactedLines: number;
    };
    expect(body.source).toBe('server');
    expect(body.lines).toHaveLength(rawLines.length);
    expect(body.redactedLines).toBeGreaterThanOrEqual(5);

    const joined = body.lines.join('\n');
    for (const secret of Object.values(SECRETS)) {
      expect(joined).not.toContain(secret);
    }
    expect(joined).not.toContain('ws_ticket_999999999999');
    expect(joined).not.toContain('\u001b');
    expect(joined).toContain('Authorization: <redacted>');
    expect(joined).toContain('X-Qwen-Signature: <redacted>');
    expect(joined).toContain('qwen-bearer.<redacted>');
    expect(joined).toContain('ERROR clean message after ansi');
  });

  it('truncates large logs to maxLogReadBytes and drops the partial leading line', async () => {
    const entries = Array.from(
      { length: 40 },
      (_, idx) => `line-${String(idx).padStart(2, '0')}-${'x'.repeat(20)}`,
    );
    await writeFile(
      path.join(dataDir, 'logs', 'harness.log'),
      `${entries.join('\n')}\n`,
    );

    // The 260-byte window starts mid-line inside entry 31; with tailLines=10
    // the dropped partial line must leave exactly the 8 complete lines.
    const wide = await readManagedLocalLogTail(makeOptions(), 'harness', 10, {
      maxLogReadBytes: 260,
    });
    expect(wide.ok).toBe(true);
    if (!wide.ok) return;
    expect(wide.payload.truncatedByBytes).toBe(true);
    expect(wide.payload.truncatedByLines).toBe(false);
    expect(wide.payload.lines).toEqual(entries.slice(32));

    const res = await readManagedLocalLogTail(makeOptions(), 'harness', 5, {
      maxLogReadBytes: 260,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.truncatedByBytes).toBe(true);
    expect(res.payload.truncatedByLines).toBe(true);
    expect(res.payload.lines).toEqual(entries.slice(-5));
  });

  it('keeps the newest capped tail when the tail window is a single overlong line without newline', async () => {
    const tailMarker = 'DISTINCTIVE-TAIL-MARKER';
    const longLine = `${'head-'.repeat(2000)}${tailMarker}`;
    await writeFile(path.join(dataDir, 'logs', 'server.log'), longLine);

    const smallWindow = await readManagedLocalLogTail(
      makeOptions(),
      'server',
      20,
      { maxLogReadBytes: 512 },
    );
    expect(smallWindow.ok).toBe(true);
    if (!smallWindow.ok) return;
    expect(smallWindow.payload.truncatedByBytes).toBe(true);
    expect(smallWindow.payload.lines).toHaveLength(1);
    expect(smallWindow.payload.lines[0]!.endsWith(tailMarker)).toBe(true);
    expect(smallWindow.payload.lines[0]!.startsWith('head-')).toBe(false);

    const largerWindow = await readManagedLocalLogTail(
      makeOptions(),
      'server',
      20,
      { maxLogReadBytes: 6000 },
    );
    expect(largerWindow.ok).toBe(true);
    if (!largerWindow.ok) return;
    expect(largerWindow.payload.lines).toHaveLength(1);
    expect(largerWindow.payload.lines[0]!.length).toBeLessThanOrEqual(4096);
    expect(largerWindow.payload.lines[0]!.endsWith(tailMarker)).toBe(true);
  });

  it('strips C1 controls, bidi overrides, zero-width format chars, line separators, and variation selectors', () => {
    const { text } = redactManagedLocalLogLine(
      'keep\tdrop\u009b\u202e\u200b\u2028\u2029\ufe0fend',
    );
    expect(text).toBe('keep\tdropend');
  });

  it('caps streamed actuator health bodies at MAX_ACTUATOR_BODY_BYTES and cancels the reader', async () => {
    const chunkSize = 16 * 1024;
    let pulledBytes = 0;
    let cancelled = false;
    const fakeFetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulledBytes += chunkSize;
              controller.enqueue(new Uint8Array(chunkSize).fill(0x20));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const status = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => 1_800_000_400_000,
      fetchImpl: fakeFetch as unknown as typeof fetch,
      processAlive: () => true,
      readLinuxBootId: async () => null,
    });
    expect(status.java.status).toBe('up');
    expect(status.java.ready).toBe(true);
    expect(pulledBytes).toBeLessThanOrEqual(
      MAX_ACTUATOR_BODY_BYTES + chunkSize,
    );
    expect(pulledBytes).toBeLessThan(MAX_ACTUATOR_BODY_BYTES * 4);
    expect(cancelled).toBe(true);
  });

  it('flags truncated storage walks while keeping the total at least the measured database and logs', async () => {
    await writeFile(
      path.join(dataDir, 'database', 'managed.mv.db'),
      Buffer.alloc(4096, 0x41),
    );
    await writeFile(path.join(dataDir, 'logs', 'server.log'), 'x'.repeat(1024));
    const deepDir = path.join(dataDir, 'other', 'a', 'b', 'c', 'd', 'too-deep');
    await mkdir(deepDir, { recursive: true });
    await writeFile(path.join(deepDir, 'file.bin'), Buffer.alloc(128, 0x42));

    const status = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => 1_800_000_500_000,
      processAlive: () => true,
      readLinuxBootId: async () => null,
    });
    expect(status.storage.status).toBe('ok');
    expect(status.storage.dataDirectoryBytesTruncated).toBe(true);
    expect(status.storage.dataDirectoryBytes!).toBeGreaterThanOrEqual(
      status.storage.databaseBytes! + status.storage.logsBytes!,
    );

    // More entries than the bounded budget also sets the flag.
    const wideDir = path.join(dataDir, 'wide');
    await mkdir(wideDir, { recursive: true });
    for (let offset = 0; offset < STORAGE_WALK_MAX_ENTRIES; offset += 200) {
      await Promise.all(
        Array.from(
          { length: Math.min(200, STORAGE_WALK_MAX_ENTRIES - offset) },
          (_, index) =>
            writeFile(path.join(wideDir, `entry-${offset + index}.txt`), 'x'),
        ),
      );
    }
    const wide = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => 1_800_000_500_000,
      processAlive: () => true,
      readLinuxBootId: async () => null,
    });
    expect(wide.storage.dataDirectoryBytesTruncated).toBe(true);
    expect(wide.storage.dataDirectoryBytes!).toBeGreaterThanOrEqual(
      wide.storage.databaseBytes! + wide.storage.logsBytes!,
    );
  });

  it('selects the newest 256 worker records by mtime and reports truncation', async () => {
    await rm(path.join(dataDir, 'runtime'), { recursive: true, force: true });
    await mkdir(path.join(dataDir, 'runtime'), { recursive: true });
    const oldTime = new Date(1_000_000_000_000);
    const newTime = new Date(1_800_000_000_000);
    const oldNames: string[] = [];
    for (let index = 0; index < MAX_RUNTIME_WORKER_FILES; index += 1) {
      const name = `worker-${String(index).padStart(3, '0')}.json`;
      oldNames.push(name);
      await writeFile(
        path.join(dataDir, 'runtime', name),
        JSON.stringify({
          version: 1,
          handle: JSON.stringify({ resourceId: `old-${index}` }),
          state: 'RETIRED',
          pid: 0,
          started: '',
        }),
      );
      await utimes(path.join(dataDir, 'runtime', name), oldTime, oldTime);
    }
    // Sort-last filename so alphabetical selection would drop the live worker.
    const liveName = 'zzz-live.json';
    await writeFile(
      path.join(dataDir, 'runtime', liveName),
      JSON.stringify({
        version: 1,
        handle: JSON.stringify({
          resourceId: 'zzzzzzzzzzzz9999',
          bootId: 'boot-current',
        }),
        state: 'READY',
        pid: 7001,
        started: '',
      }),
    );
    await utimes(path.join(dataDir, 'runtime', liveName), newTime, newTime);

    const status = await collectManagedLocalOpsStatus(makeOptions(), {
      now: () => 1_800_000_600_000,
      processAlive: (pid) => pid === 7001,
      readLinuxBootId: async () => 'boot-current',
    });
    expect(status.workers.total).toBe(MAX_RUNTIME_WORKER_FILES);
    expect(status.workers.truncated).toBe(true);
    expect(status.workers.itemsTruncated).toBe(true);
    expect(status.workers.alive).toBe(1);
    expect(status.workers.ready).toBe(1);
    expect(status.workers.items[0]?.id).toBe('zzzzzzzzzzzz');
  });

  it('returns 500 log_read_failed when the logs directory probe hits a permission error', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      ctx.skip();
      return;
    }
    await chmod(dataDir, 0o600);
    try {
      const res = await readManagedLocalLogTail(makeOptions(), 'server', 50);
      expect(res).toEqual({
        ok: false,
        status: 500,
        error: 'log_read_failed',
      });
    } finally {
      await chmod(dataDir, 0o700);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlink log files, symlink logs directories, and FIFOs (both unwrited and writer-fed)',
    async () => {
      const secretOutside = path.join(rootDir, 'outside-secret.txt');
      await writeFile(secretOutside, 'top-secret-file\n');

      // 1. Symlink log file
      const serverLog = path.join(dataDir, 'logs', 'server.log');
      await symlink(secretOutside, serverLog);
      const symFileRes = await readManagedLocalLogTail(
        makeOptions(),
        'server',
        50,
      );
      expect(symFileRes).toEqual({
        ok: false,
        status: 403,
        error: 'log_symlink_refused',
      });
      await rm(serverLog);

      // 2. Unwrited FIFO -> must not hang (O_NONBLOCK) and must be rejected
      const fifoPath = path.join(dataDir, 'logs', 'harness.log');
      execFileSync('mkfifo', [fifoPath]);
      const unwritedFifoRes = await readManagedLocalLogTail(
        makeOptions(),
        'harness',
        50,
      );
      expect(unwritedFifoRes).toEqual({
        ok: false,
        status: 403,
        error: 'log_not_regular_file',
      });

      // 3. Writer-fed FIFO -> arms the regular-file check after open succeeds
      const writer = spawn(
        process.execPath,
        [
          '-e',
          `const fs = require('node:fs'); const fd = fs.openSync(${JSON.stringify(fifoPath)}, 'r+'); fs.writeSync(fd, 'hello\\n'); setTimeout(() => fs.closeSync(fd), 3000);`,
        ],
        { stdio: 'ignore' },
      );
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const writerFifoRes = await readManagedLocalLogTail(
          makeOptions(),
          'harness',
          50,
        );
        expect(writerFifoRes).toEqual({
          ok: false,
          status: 403,
          error: 'log_not_regular_file',
        });
      } finally {
        writer.kill('SIGKILL');
      }

      // 4. Symlink logs directory
      const outsideDir = path.join(rootDir, 'outside-logs');
      await mkdir(outsideDir);
      await writeFile(path.join(outsideDir, 'server.log'), 'outside\n');
      await rm(path.join(dataDir, 'logs'), { recursive: true, force: true });
      await symlink(outsideDir, path.join(dataDir, 'logs'));
      const symDirRes = await readManagedLocalLogTail(
        makeOptions(),
        'server',
        50,
      );
      expect(symDirRes).toEqual({
        ok: false,
        status: 403,
        error: 'log_symlink_refused',
      });
    },
  );

  it('redacts a secret straddling the 4 KiB line truncation boundary before truncating', async () => {
    const padding = 'a'.repeat(4_085);
    await writeFile(
      path.join(dataDir, 'logs', 'server.log'),
      `${padding}${SECRETS.signingKey}tail\n`,
    );
    const res = await readManagedLocalLogTail(makeOptions(), 'server', 10);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.redactedLines).toBe(1);
    expect(res.payload.lines[0]).not.toContain(SECRETS.signingKey.slice(0, 10));
    expect(res.payload.lines[0]).toContain('<redacted>');
    expect(res.payload.lines[0]).toMatch(/… \[truncated\]$/);
  });

  it('redacts bare exact secrets even when URL-encoded', async () => {
    const trickySecret = 'tok+slash/eq=secret12345';
    const encoded = encodeURIComponent(trickySecret);
    await writeFile(
      path.join(dataDir, 'logs', 'server.log'),
      `request-body-dump ${encoded} end\n`,
    );
    const res = await readManagedLocalLogTail(
      makeOptions({
        localOps: {
          startedAt: new Date().toISOString(),
          redactedSecrets: [trickySecret],
        },
      }),
      'server',
      50,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.redactedLines).toBe(1);
    expect(res.payload.lines[0]).toBe('request-body-dump <redacted> end');
    expect(res.payload.lines[0]).not.toContain(encoded);
  });

  it('redacts short configured database passwords only as standalone tokens', async () => {
    await writeFile(
      path.join(dataDir, 'logs', 'server.log'),
      'SQLException: password=abc123 for user qwen\nembedded abc123xyz untouched\n',
    );
    const res = await readManagedLocalLogTail(
      makeOptions({
        localOps: {
          startedAt: new Date().toISOString(),
          redactedSecrets: ['abc123'],
        },
      }),
      'server',
      50,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.redactedLines).toBe(1);
    expect(res.payload.lines[0]).toBe(
      'SQLException: password=<redacted> for user qwen',
    );
    expect(res.payload.lines[1]).toBe('embedded abc123xyz untouched');

    const tiny = redactManagedLocalLogLine('password=ab and abcd and ab!', [
      'ab',
    ]);
    expect(tiny.text).toBe('password=<redacted> and abcd and <redacted>!');
  });

  it('redacts direct redactManagedLocalLogLine calls with signing and bearer markers', () => {
    const { text, redacted } = redactManagedLocalLogLine(
      `Authorization: Bearer ${SECRETS.publicToken} X-Qwen-Signature: v1=${'a'.repeat(64)}`,
      [SECRETS.publicToken],
    );
    expect(redacted).toBe(true);
    expect(text).toBe('Authorization: <redacted> X-Qwen-Signature: <redacted>');
  });

  it('rejects secondary listener requests with 401 for primary token and 403 primary_listener_required for valid secondary token', async (ctx) => {
    const primaryUrl = await startFrontDoor(makeOptions());
    const primaryHeaders = {
      Authorization: `Bearer ${SECRETS.publicToken}`,
      'Content-Type': 'application/json',
    };

    const statusRes = await fetch(`${primaryUrl}/remote-access`, {
      headers: { Authorization: `Bearer ${SECRETS.publicToken}` },
    });
    expect(statusRes.status).toBe(200);
    const raStatus = (await statusRes.json()) as {
      interfaces: Array<{ address: string }>;
    };
    const iface = raStatus.interfaces[0];
    if (!iface) {
      ctx.skip();
      return;
    }

    const enableRes = await fetch(`${primaryUrl}/remote-access/enable`, {
      method: 'POST',
      headers: primaryHeaders,
      body: JSON.stringify({ address: iface.address, port: 0 }),
    });
    expect(enableRes.status).toBe(200);

    const revealRes = await fetch(`${primaryUrl}/remote-access/reveal`, {
      method: 'POST',
      headers: primaryHeaders,
      body: '{}',
    });
    expect(revealRes.status).toBe(200);
    const revealed = (await revealRes.json()) as {
      url: string;
      token: string;
    };
    expect(revealed.url).toBeTruthy();
    expect(revealed.token).toBeTruthy();

    for (const route of [
      '/managed/local/ops/status',
      '/managed/local/ops/logs?source=server',
    ]) {
      const wrongToken = await fetch(`${revealed.url}${route}`, {
        headers: { Authorization: `Bearer ${SECRETS.publicToken}` },
      });
      expect(wrongToken.status).toBe(401);

      const secondaryRes = await fetch(`${revealed.url}${route}`, {
        headers: { Authorization: `Bearer ${revealed.token}` },
      });
      expect(secondaryRes.status).toBe(403);
      expect(await secondaryRes.json()).toEqual({
        error: 'primary_listener_required',
      });
    }
  });

  it('reports databaseEngine=mysql, databaseTarget, and databaseBytes=null in MySQL mode', async () => {
    await writeFile(path.join(dataDir, 'logs', 'server.log'), 'mysql-ready\n');
    const status = await collectManagedLocalOpsStatus(
      makeOptions({
        localOps: {
          startedAt: '2026-12-18T00:00:00.000Z',
          javaPid: process.pid,
          harnessPid: process.pid,
          databaseEngine: 'mysql',
          databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
          redactedSecrets: Object.values(SECRETS),
        },
      }),
    );
    expect(status.storage.status).toBe('ok');
    expect(status.storage.databaseEngine).toBe('mysql');
    expect(status.storage.databaseTarget).toBe(
      'mysql://127.0.0.1:3306/qwen_managed_agent',
    );
    expect(status.storage.databaseBytes).toBeNull();
    expect(status.storage.logsBytes).toBeGreaterThan(0);
  });
});
