/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createBootstrapServeApp } from './run-qwen-serve.js';
import { getRateLimiter } from './rate-limit.js';
import { createRemoteOAuthRuntime } from './remote-oauth/routes.js';
import { resolveRemoteOAuthConfig } from './remote-oauth/config.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { ChannelWorkerSupervisor } from './channel-worker-supervisor.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
import type { HostMemorySnapshot } from './host-memory-monitor.js';

type BootstrapInput = Parameters<typeof createBootstrapServeApp>[0];

function makeInput(
  diskSpaceSnapshot?: DiskSpaceSnapshot,
  hostMemorySnapshot?: HostMemorySnapshot,
): BootstrapInput {
  const daemonLog = {
    getStatus: () => ({
      runId: 'run-test',
      mode: 'stable',
      health: 'ok',
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    getDaemonId: () => undefined,
    getLogPath: () => undefined,
    warn: () => {},
  } as unknown as DaemonLogger;

  return {
    opts: {
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      workspace: '/work/bootstrap',
      maxRegisteredWorkspaces: 1,
      eventRingMaxBytes: 8 * 1024 * 1024,
    },
    getPort: () => 0,
    boundWorkspace: '/work/bootstrap',
    // Fixed flags keep this unit test off the host probes (/dev/console, PATH).
    hostCapabilities: {
      nativeDirectoryPickerAvailable: false,
      localPathOpenAvailable: false,
      localTerminalOpenAvailable: false,
    },
    startup: {
      processStartedAt: '2026-12-10T08:00:00.000Z',
      preheat: { status: 'not_scheduled' },
    },
    daemonLog,
    qwenCodeVersion: 'test-version',
    sessionShellCommandEnabled: false,
    sessionArtifactsPersistenceAvailable: false,
    workspaceRuntimeAvailable: true,
    currentSessionSchedulingAvailable: true,
    getWorkspaceGenerationOptionsAvailable: async () => false,
    permissionPolicy: undefined,
    multiWorkspaceCapabilitiesRequireRuntime: false,
    getRuntimeError: () => undefined,
    getChannelWorkerSnapshot: () =>
      ({
        enabled: false,
        state: 'disabled',
        channels: [],
      }) as unknown as ReturnType<ChannelWorkerSupervisor['snapshot']>,
    getChannelWorkerSnapshots: () => [],
    getChannelRestoreFailures: () => [],
    ...(diskSpaceSnapshot
      ? { getDiskSpaceSnapshot: () => diskSpaceSnapshot }
      : {}),
    ...(hostMemorySnapshot
      ? { getHostMemorySnapshot: () => hostMemorySnapshot }
      : {}),
  };
}

describe('bootstrap /daemon/status disk-space rollup', () => {
  it('promotes bootstrap status to error for a critical disk snapshot', async () => {
    const diskSpace: DiskSpaceSnapshot = {
      enabled: true,
      level: 'critical',
      sampledAtMs: 1_700_000_000_000,
      mounts: [],
    };
    const app = createBootstrapServeApp(makeInput(diskSpace));
    const res = await request(app)
      .get('/daemon/status?detail=summary')
      .set('Host', '127.0.0.1:0');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('error');
    expect(res.body.runtime.diskSpace).toEqual(diskSpace);
    expect(res.body.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'daemon_disk_critical',
          severity: 'error',
        }),
      ]),
    );
  });

  it('keeps warning-only bootstrap status when disk sampling is healthy', async () => {
    const diskSpace: DiskSpaceSnapshot = {
      enabled: true,
      level: 'ok',
      sampledAtMs: 1_700_000_000_000,
      mounts: [],
    };
    const app = createBootstrapServeApp(makeInput(diskSpace));
    const res = await request(app)
      .get('/daemon/status?detail=summary')
      .set('Host', '127.0.0.1:0');

    expect(res.status).toBe(200);
    // Healthy snapshot must be echoed and must NOT promote severity: the rollup
    // follows issue severity, not the mere presence of diskSpace.
    expect(res.body.status).toBe('warning');
    expect(res.body.runtime.diskSpace).toEqual(diskSpace);
    expect(
      res.body.issues.some(
        (issue: { code: string }) => issue.code === 'daemon_runtime_starting',
      ),
    ).toBe(true);
    expect(
      res.body.issues.some((issue: { code: string }) =>
        issue.code.startsWith('daemon_disk_'),
      ),
    ).toBe(false);
  });

  it('keeps warning-only bootstrap status when no disk snapshot is supplied', async () => {
    const app = createBootstrapServeApp(makeInput());
    const res = await request(app)
      .get('/daemon/status?detail=summary')
      .set('Host', '127.0.0.1:0');

    expect(res.status).toBe(200);
    // The absent-snapshot path is a distinct contract: nothing is echoed and
    // the startup sentinel stays a warning.
    expect(res.body.status).toBe('warning');
    expect(res.body.runtime.diskSpace).toBeUndefined();
    expect(
      res.body.issues.some(
        (issue: { code: string }) => issue.code === 'daemon_runtime_starting',
      ),
    ).toBe(true);
    expect(
      res.body.issues.some((issue: { code: string }) =>
        issue.code.startsWith('daemon_disk_'),
      ),
    ).toBe(false);
  });

  it('promotes bootstrap /daemon/status to error for a critical host memory snapshot', async () => {
    const GiB = 1024 ** 3;
    const hostMemory: HostMemorySnapshot = {
      enabled: true,
      level: 'critical',
      source: 'meminfo',
      scope: 'host',
      usedBytes: 60 * GiB,
      availableBytes: 4 * GiB,
      totalBytes: 64 * GiB,
      usedRatio: 0.9375,
      sampledAtMs: 1_700_000_000_000,
      warnEnterRatio: 0.85,
      critEnterRatio: 0.92,
    };
    const app = createBootstrapServeApp(makeInput(undefined, hostMemory));
    const res = await request(app)
      .get('/daemon/status?detail=summary')
      .set('Host', '127.0.0.1:0');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('error');
    expect(res.body.runtime.hostMemory).toEqual(hostMemory);
    expect(res.body.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'daemon_host_memory_critical',
          severity: 'error',
        }),
      ]),
    );
  });

  it('throttles pre-auth OAuth login during bootstrap when rate limiting is enabled', async () => {
    const input = makeInput();
    const config = resolveRemoteOAuthConfig({
      enabled: true,
      publicOrigin: 'http://127.0.0.1:4170',
      persistSessions: false,
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'cid',
          clientSecret: 'secret',
          webBaseUrl: 'http://127.0.0.1:9',
          apiBaseUrl: 'http://127.0.0.1:9',
          allowedSubjects: ['42'],
        },
      ],
    })!;
    input.opts = {
      ...input.opts,
      rateLimit: true,
      rateLimitRead: 1,
      rateLimitWindowMs: 60_000,
    };
    input.remoteOAuth = createRemoteOAuthRuntime({ config });
    const app = createBootstrapServeApp(input);

    const first = await request(app)
      .get('/auth/oauth/login/github')
      .set('Host', '127.0.0.1:0');
    expect(first.status).toBe(302);
    const second = await request(app)
      .get('/auth/oauth/login/github')
      .set('Host', '127.0.0.1:0');
    expect(second.status).toBe(429);
    const limiter = getRateLimiter(app);
    expect(limiter).toBeDefined();
    expect(limiter?.getHitCounts().read).toBe(1);
  });

  it('serves compact detail=health and rejects invalid metricsSince during bootstrap', async () => {
    const diskSpace: DiskSpaceSnapshot = {
      enabled: true,
      level: 'warning',
      sampledAtMs: 1_700_000_000_000,
      mounts: [],
    };
    const app = createBootstrapServeApp(makeInput(diskSpace));

    const health = await request(app)
      .get('/daemon/status?detail=health')
      .set('Host', '127.0.0.1:0');
    expect(health.status).toBe(200);
    expect(health.body.detail).toBe('health');
    expect(health.body.status).toBe('warning');
    expect(health.body.runtime.loading).toBe(true);
    expect(health.body.runtime.diskSpace).toEqual(diskSpace);
    expect(health.body.daemon.runId).toBe('run-test');
    expect(health.body.daemon.qwenCodeVersion).toBe('test-version');
    expect(health.body.capabilities).toBeUndefined();
    expect(health.body.limits).toBeUndefined();
    expect(health.body.security).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(health.body), 'utf8')).toBeLessThan(
      1_500,
    );

    const invalid = await request(app)
      .get('/daemon/status?metricsSince=not-an-int')
      .set('Host', '127.0.0.1:0');
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ code: 'invalid_metrics_since' });
  });

  it('accepts a valid metricsSince during bootstrap without emitting runtime.metrics', async () => {
    const app = createBootstrapServeApp(makeInput());

    const health = await request(app)
      .get('/daemon/status?detail=health&metricsSince=1000')
      .set('Host', '127.0.0.1:0');
    expect(health.status).toBe(200);
    expect(health.body.detail).toBe('health');
    expect(health.body.runtime).not.toHaveProperty('metrics');

    const summary = await request(app)
      .get('/daemon/status?metricsSince=1000')
      .set('Host', '127.0.0.1:0');
    expect(summary.status).toBe(200);
    expect(summary.body.detail).toBe('summary');
    expect(summary.body.runtime).not.toHaveProperty('metrics');
  });
});
