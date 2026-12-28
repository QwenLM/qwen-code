/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { DeviceFlowRegistry } from './auth/device-flow.js';
import {
  buildDaemonStatusResponse,
  parseDaemonStatusIncludeMetrics,
  parseDaemonStatusQuery,
  type BuildDaemonStatusOptions,
  type DaemonMetricsBucket,
} from './daemon-status.js';
import type { LoadAdmissionSnapshot } from './load-admission.js';
import { registerDaemonStatusRoutes } from './routes/daemon-status.js';
import { createServeApp } from './server.js';
import {
  getServeAppLifecycle,
  ServeAppLifecycleController,
} from './serve-app-lifecycle.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { DaemonWorkspaceService } from './workspace-service/index.js';

const WORKSPACE = '/tmp/qwen-daemon-status-metrics-query';

function okStatus(extra: Record<string, unknown>): Record<string, unknown> {
  return { v: 1, workspaceCwd: WORKSPACE, initialized: true, ...extra };
}

// Minimal in-memory closure: these tests only exercise the metrics gate, the
// query parser and the health rollup, so no ACP/registry state is needed.
function makeOptions(): BuildDaemonStatusOptions {
  const bridge = {
    getDaemonStatusSnapshot: () => ({
      sessionCount: 0,
      pendingPermissionCount: 0,
      channelLive: true,
      sessions: [],
      limits: { maxSessions: null, maxPendingPromptsPerSession: 5 },
    }),
    getWorkspaceToolsStatus: async () => okStatus({ tools: [] }),
    activePromptCount: 0,
    lastActivityAt: null,
    shutdown: async () => {},
  } as unknown as AcpSessionBridge;
  const workspace = {
    getWorkspaceMcpStatus: async () => okStatus({ servers: [] }),
    getWorkspaceSkillsStatus: async () => okStatus({ skills: [] }),
    getWorkspaceProvidersStatus: async () => okStatus({ providers: [] }),
    getWorkspaceEnvStatus: async () => okStatus({ cells: [] }),
    getWorkspacePreflightStatus: async () => okStatus({ cells: [] }),
    getWorkspaceHooksStatus: async () => okStatus({ hooks: [], events: {} }),
    getWorkspaceExtensionsStatus: async () => okStatus({ extensions: [] }),
  } as unknown as DaemonWorkspaceService;
  return {
    opts: { hostname: '127.0.0.1', port: 4170, mode: 'http-bridge' },
    boundWorkspace: WORKSPACE,
    bridge,
    workspace,
    qwenCodeVersion: 'test',
    getRestSseActive: () => 0,
    getStreamOccupancy: () => ({
      total: 0,
      bySurface: {
        restEvents: 0,
        agentEvents: 0,
        generation: 0,
        artifactLibrary: 0,
        hostedEvents: 0,
        acpSse: 0,
        acpWs: 0,
        daemonLink: 0,
        sessionSearch: 0,
      },
      byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
    }),
    features: ['health', 'daemon_status'],
    protocolVersions: { current: 'v1', supported: ['v1'] },
    supportedDeviceFlowProviders: ['qwen-oauth'],
    deviceFlowRegistry: new DeviceFlowRegistry({
      events: { publish: () => {} },
      resolveProvider: () => undefined,
      scheduleInterval: () =>
        ({ ref: () => {}, unref: () => {} }) as unknown as ReturnType<
          typeof setInterval
        >,
      clearScheduledInterval: () => {},
    }),
    sessionShellCommandEnabled: false,
  };
}

function captureStatusRoute(base: BuildDaemonStatusOptions) {
  let routeHandler:
    | ((req: Request, res: Response) => Promise<void>)
    | undefined;
  const app = {
    get: (_path: string, handler: typeof routeHandler) => {
      routeHandler = handler;
    },
  } as unknown as Application;
  registerDaemonStatusRoutes(app, {
    opts: base.opts,
    boundWorkspace: base.boundWorkspace,
    bridge: base.bridge,
    workspaceRegistry: {
      list: () => [],
      listAll: () => [],
    } as unknown as WorkspaceRegistry,
    workspace: base.workspace,
    getAcpHandle: () => undefined,
    getRateLimiter: () => undefined,
    getRestSseActive: base.getRestSseActive,
    getStreamOccupancy: base.getStreamOccupancy,
    currentServeFeatures: () => [],
    getSupportedDeviceFlowProviders: () => [],
    deviceFlowRegistry: base.deviceFlowRegistry,
    sessionShellCommandEnabled: false,
    getMetricsSeries: base.getMetricsSeries,
    getSlowRoutes: base.getSlowRoutes,
    getLoadAdmissionSnapshot: base.getLoadAdmissionSnapshot,
  });
  return {
    poll: async (query: Record<string, unknown> = {}) => {
      let statusCode = 0;
      let body: Record<string, unknown> | undefined;
      const res = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(value: Record<string, unknown>) {
          body = value;
          return this;
        },
      } as unknown as Response;
      await routeHandler!({ query } as unknown as Request, res);
      return { statusCode, body: body! };
    },
  };
}

const METRICS_BUCKET: DaemonMetricsBucket = {
  t: 1_000,
  activeSessions: 1,
  activePrompts: 0,
  queuedPrompts: 0,
  requests: 5,
  errors: 0,
  latencyP50Ms: 2,
  latencyP95Ms: 8,
  promptsCompleted: 0,
  promptQueueWaitP95Ms: 0,
  promptDurationP95Ms: 0,
  llmApiP50Ms: 0,
  llmApiP95Ms: 0,
  llmApiErrors: 0,
  llmApiRetries: 0,
  cpuPercent: 1,
  rssBytes: 1024,
  heapUsedBytes: 512,
  eventLoopLagP99Ms: 3,
  pipeInBytes: 0,
  pipeOutBytes: 0,
  sseConnections: 0,
  wsConnections: 0,
  acpConnections: 0,
  rateLimitRejected: 0,
  tokensIn: 0,
  tokensOut: 0,
  childCpuPercent: 0,
  childRssBytes: 0,
};

describe('GET /daemon/status lightweight metrics query option', () => {
  it('parses metrics query flags strictly and preserves default inclusion', () => {
    expect(parseDaemonStatusIncludeMetrics(undefined)).toEqual({
      ok: true,
      includeMetrics: true,
    });
    expect(parseDaemonStatusIncludeMetrics('1')).toEqual({
      ok: true,
      includeMetrics: true,
    });
    expect(parseDaemonStatusIncludeMetrics('true')).toEqual({
      ok: true,
      includeMetrics: true,
    });
    expect(parseDaemonStatusIncludeMetrics('0')).toEqual({
      ok: true,
      includeMetrics: false,
    });
    expect(parseDaemonStatusIncludeMetrics('false')).toEqual({
      ok: true,
      includeMetrics: false,
    });
    for (const invalid of ['', 'yes', 'no', 'TRUE', ['0'], 0]) {
      expect(parseDaemonStatusIncludeMetrics(invalid)).toEqual({ ok: false });
    }

    expect(parseDaemonStatusQuery({})).toEqual({
      ok: true,
      detail: 'summary',
      includeMetrics: true,
    });
    expect(parseDaemonStatusQuery({ detail: 'full', metrics: '0' })).toEqual({
      ok: true,
      detail: 'full',
      includeMetrics: false,
    });
    expect(parseDaemonStatusQuery({ detail: 'bad' })).toEqual({
      ok: false,
      error: 'detail must be one of: health, summary, full',
      code: 'invalid_detail',
    });
    expect(parseDaemonStatusQuery({ metrics: 'bogus' })).toEqual({
      ok: false,
      error: 'metrics must be one of: 0, 1, false, true',
      code: 'invalid_metrics',
    });
  });

  it('skips metrics series and slow-route collection when includeMetrics is false while keeping health and loadAdmission', async () => {
    const getMetricsSeries = vi.fn((): DaemonMetricsBucket[] => [
      METRICS_BUCKET,
    ]);
    const getSlowRoutes = vi.fn(() => [
      {
        route: 'GET /sessions',
        count: 10,
        slowCount: 2,
        maxMs: 400,
        avgMs: 50,
        lastSeenAtMs: 1_000,
      },
    ]);
    const loadAdmission: LoadAdmissionSnapshot = {
      enabled: true,
      overloaded: true,
      reason: 'cpu_load',
      loadRatio: 2.4,
      eventLoopLagP99Ms: 310,
      sampledAtMs: 2_000,
    };
    const diskSpace = {
      enabled: true,
      level: 'ok' as const,
      sampledAtMs: 2_000,
      mounts: [],
    };
    const perfSnapshot = {
      requestCount: 42,
      slowRequestCount: 1,
      recentRoutes: [],
    };
    const daemonLog = {
      getDaemonId: () => 'daemon-1',
      getLogPath: () => '/tmp/daemon.log',
      getStatus: () => ({
        runId: 'run-1',
        mode: 'stable' as const,
        health: 'ok' as const,
        path: '/tmp/daemon.log',
        droppedRecords: 0,
        droppedBytes: 0,
        issues: [],
      }),
    };

    const sharedInputs = {
      ...makeOptions(),
      getMetricsSeries,
      getSlowRoutes,
      getLoadAdmissionSnapshot: () => loadAdmission,
      getDiskSpaceSnapshot: () => diskSpace,
      getPerfSnapshot: () => perfSnapshot as never,
      daemonLog: daemonLog as never,
    };

    const lightweight = await buildDaemonStatusResponse('summary', {
      ...sharedInputs,
      includeMetrics: false,
    });
    expect(getMetricsSeries).not.toHaveBeenCalled();
    expect(getSlowRoutes).not.toHaveBeenCalled();
    expect(lightweight.runtime.metrics).toBeUndefined();
    expect(lightweight.status).toBe('warning');
    expect(lightweight.issues.map((i) => i.code)).toContain(
      'system_overloaded',
    );
    expect(lightweight.runtime.loadAdmission).toEqual(loadAdmission);
    expect(lightweight.runtime.diskSpace).toEqual(diskSpace);
    expect(lightweight.runtime.perf).toEqual(perfSnapshot);
    expect(lightweight.daemon.logMode).toBe('stable');

    const standard = await buildDaemonStatusResponse('summary', sharedInputs);
    expect(getMetricsSeries).toHaveBeenCalledTimes(1);
    expect(getSlowRoutes).toHaveBeenCalledTimes(1);
    expect(standard.runtime.metrics?.series).toHaveLength(1);
    expect(standard.runtime.metrics?.slowRoutes).toHaveLength(1);
  });

  it('passes the primary runtime environment to workspace hooks status', async () => {
    const base = makeOptions();
    const getWorkspaceHooksStatus = vi.fn(async () =>
      okStatus({ hooks: [], events: {} }),
    );
    base.workspace = {
      ...(base.workspace as unknown as Record<string, unknown>),
      getWorkspaceHooksStatus,
    } as unknown as DaemonWorkspaceService;
    base.workspaceRegistry = {
      primaryEntry: {
        state: 'active',
        current: {
          runtime: {
            env: {
              mode: 'runtime-overlay',
              effectiveEnv: { HOOK_DIR: '/srv/hooks' },
            },
          },
        },
      },
      list: () => [],
      listAll: () => [],
    } as unknown as WorkspaceRegistry;
    await buildDaemonStatusResponse('full', base);
    expect(getWorkspaceHooksStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        route: 'GET /daemon/status',
        workspaceCwd: WORKSPACE,
      }),
      { environment: { HOOK_DIR: '/srv/hooks' } },
    );
  });

  it('builds hooks status without reading the primary runtime while it is not active', async () => {
    const base = makeOptions();
    const getWorkspaceHooksStatus = vi.fn(async () =>
      okStatus({ hooks: [], events: {} }),
    );
    base.workspace = {
      ...(base.workspace as unknown as Record<string, unknown>),
      getWorkspaceHooksStatus,
    } as unknown as DaemonWorkspaceService;
    base.workspaceRegistry = {
      get primary() {
        throw new Error('Primary workspace runtime is unavailable.');
      },
      primaryEntry: { state: 'transitioning' },
      list: () => [],
      listAll: () => [],
    } as unknown as WorkspaceRegistry;

    await expect(
      buildDaemonStatusResponse('full', base),
    ).resolves.toBeDefined();
    expect(getWorkspaceHooksStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        route: 'GET /daemon/status',
        workspaceCwd: WORKSPACE,
      }),
    );
  });

  it('keeps the full section but omits runtime.metrics when detail=full and includeMetrics is false', async () => {
    const getMetricsSeries = vi.fn((): DaemonMetricsBucket[] => [
      METRICS_BUCKET,
    ]);
    const getSlowRoutes = vi.fn(() => []);

    const fullLightweight = await buildDaemonStatusResponse('full', {
      ...makeOptions(),
      getMetricsSeries,
      getSlowRoutes,
      includeMetrics: false,
    });
    expect(fullLightweight.detail).toBe('full');
    expect(fullLightweight.full).toBeDefined();
    expect(fullLightweight.runtime.metrics).toBeUndefined();
    expect(getMetricsSeries).not.toHaveBeenCalled();
    expect(getSlowRoutes).not.toHaveBeenCalled();

    const { poll } = captureStatusRoute({
      ...makeOptions(),
      getMetricsSeries,
      getSlowRoutes,
    });
    const routeRes = await poll({ detail: 'full', metrics: '0' });
    expect(routeRes.statusCode).toBe(200);
    expect(routeRes.body['detail']).toBe('full');
    expect(routeRes.body['full']).toBeDefined();
    expect(
      (routeRes.body['runtime'] as Record<string, unknown>)['metrics'],
    ).toBeUndefined();
    expect(getMetricsSeries).not.toHaveBeenCalled();
  });

  it('wires ?metrics=0/false/1/true and rejects invalid metrics on the HTTP route', async () => {
    const getMetricsSeries = vi.fn((): DaemonMetricsBucket[] => []);
    const getSlowRoutes = vi.fn(() => []);
    const { poll } = captureStatusRoute({
      ...makeOptions(),
      getMetricsSeries,
      getSlowRoutes,
    });

    const skippedZero = await poll({ metrics: '0' });
    expect(skippedZero.statusCode).toBe(200);
    expect(
      (skippedZero.body['runtime'] as Record<string, unknown>)['metrics'],
    ).toBeUndefined();
    expect(getMetricsSeries).not.toHaveBeenCalled();
    expect(getSlowRoutes).not.toHaveBeenCalled();

    const skippedFalse = await poll({ metrics: 'false' });
    expect(skippedFalse.statusCode).toBe(200);
    expect(
      (skippedFalse.body['runtime'] as Record<string, unknown>)['metrics'],
    ).toBeUndefined();
    expect(getMetricsSeries).not.toHaveBeenCalled();

    const includedDefault = await poll({});
    expect(includedDefault.statusCode).toBe(200);
    expect(
      (includedDefault.body['runtime'] as Record<string, unknown>)['metrics'],
    ).toEqual({ series: [], slowRoutes: [] });
    expect(getMetricsSeries).toHaveBeenCalledTimes(1);

    const includedTrue = await poll({ metrics: 'true' });
    expect(includedTrue.statusCode).toBe(200);
    expect(getMetricsSeries).toHaveBeenCalledTimes(2);

    const invalid = await poll({ metrics: 'invalid' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toMatchObject({ code: 'invalid_metrics' });
  });
});

describe('GET /daemon/inbox through the real serve app', () => {
  it('requires authentication and returns the same redacted snapshot as the internal reader', async () => {
    const base = makeOptions();
    const token = 'inbox-test-token';
    const root = await mkdtemp(join(tmpdir(), 'daemon-inbox-http-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', root);
    const app = createServeApp(
      { ...base.opts, port: 31234, token },
      undefined,
      {
        boundWorkspace: WORKSPACE,
        primaryWorkspaceTrusted: true,
        bridge: Object.assign(base.bridge, {
          listWorkspaceSessions: () => [
            {
              sessionId: 'inbox-session',
              workspaceCwd: WORKSPACE,
              createdAt: '2026-12-01',
              clientCount: 0,
              hasActivePrompt: false,
              hasTurnError: true,
              turnError: { message: 'secret' },
            },
          ],
        }),
        workspace: base.workspace,
        deviceFlowRegistry: base.deviceFlowRegistry,
        serveAppLifecycle: new ServeAppLifecycleController(),
      },
    );
    try {
      const read = () =>
        supertest(app).get('/daemon/inbox').set('Host', '127.0.0.1:31234');
      expect((await read()).status).toBe(401);
      const response = await read().set('Authorization', `Bearer ${token}`);
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      const inbox = app.locals[
        'daemonInbox'
      ] as import('./inbox/collector.js').DaemonInbox;
      expect(response.body.events).toEqual(inbox.current());
      expect(response.body.events).toContainEqual(
        expect.objectContaining({
          kind: 'turn_errored',
          sessionId: 'inbox-session',
          eventNumber: 1,
        }),
      );
      expect(response.text).not.toContain('secret');
      const detail = (n: string) =>
        supertest(app)
          .get(`/daemon/inbox/events/${n}`)
          .set('Host', '127.0.0.1:31234');
      await detail('1').expect(401);
      const authorized = (n: string) =>
        detail(n).set('Authorization', `Bearer ${token}`);
      const result = await authorized('1').expect(200);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.body).toEqual({
        event: inbox.current().find((e) => e.eventNumber === 1),
      });
      for (const n of ['0', '01', '1e0', '1.2', '9007199254740992'])
        await authorized(n).expect(400);
      await authorized('9007199254740991').expect(404, {
        code: 'inbox_event_not_found',
        error: 'Event not found',
      });
    } finally {
      await getServeAppLifecycle(app).close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('GET /daemon/status metrics option through the real serve app', () => {
  it('accepts metrics=0 to omit runtime.metrics and rejects invalid metrics values', async () => {
    const getMetricsSeries = vi.fn(() => []);
    const getSlowRoutes = vi.fn(() => []);
    const base = makeOptions();
    const app = createServeApp(base.opts, undefined, {
      bridge: base.bridge,
      workspace: base.workspace,
      deviceFlowRegistry: base.deviceFlowRegistry,
      getMetricsSeries,
      getSlowRoutes,
    });
    const host = `127.0.0.1:${base.opts.port}`;

    try {
      const lightweight = await supertest(app)
        .get('/daemon/status?metrics=0')
        .set('Host', host);
      expect(lightweight.status).toBe(200);
      expect(lightweight.body.runtime.metrics).toBeUndefined();
      expect(getMetricsSeries).not.toHaveBeenCalled();
      expect(getSlowRoutes).not.toHaveBeenCalled();

      const standard = await supertest(app)
        .get('/daemon/status')
        .set('Host', host);
      expect(standard.status).toBe(200);
      expect(standard.body.runtime.metrics).toEqual({
        series: [],
        slowRoutes: [],
      });
      expect(getMetricsSeries).toHaveBeenCalledTimes(1);

      const invalid = await supertest(app)
        .get('/daemon/status?metrics=bogus')
        .set('Host', host);
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({ code: 'invalid_metrics' });

      const health = await supertest(app)
        .get('/daemon/status?detail=health')
        .set('Host', host);
      expect(health.status).toBe(200);
      expect(health.body.detail).toBe('health');
      expect(health.body.capabilities).toBeUndefined();
      expect(health.body.limits).toBeUndefined();
      expect(health.body.workspaces).toBeUndefined();
      expect(health.body.security).toBeUndefined();
      expect(health.body.runtime.metrics).toBeUndefined();
      expect(
        Buffer.byteLength(JSON.stringify(health.body), 'utf8'),
      ).toBeLessThan(1_500);

      const invalidSince = await supertest(app)
        .get('/daemon/status?metricsSince=-1')
        .set('Host', host);
      expect(invalidSince.status).toBe(400);
      expect(invalidSince.body).toMatchObject({
        code: 'invalid_metrics_since',
      });
    } finally {
      await getServeAppLifecycle(app).close();
    }
  });
});

describe('GET /daemon/status?detail=health and ?metricsSince=<ts>', () => {
  it('validates metricsSince strictly as a non-negative safe integer', () => {
    expect(parseDaemonStatusQuery({ detail: 'health' })).toEqual({
      ok: true,
      detail: 'health',
      includeMetrics: true,
    });
    expect(parseDaemonStatusQuery({ metricsSince: '0' })).toEqual({
      ok: true,
      detail: 'summary',
      includeMetrics: true,
      metricsSince: 0,
    });
    expect(parseDaemonStatusQuery({ metricsSince: '1700000000000' })).toEqual({
      ok: true,
      detail: 'summary',
      includeMetrics: true,
      metricsSince: 1_700_000_000_000,
    });

    for (const bad of [
      '-1',
      '1.5',
      '1e5',
      '',
      ' 100',
      '100 ',
      'abc',
      '0x10',
      '99999999999999999999',
      ['100', '200'],
    ]) {
      expect(parseDaemonStatusQuery({ metricsSince: bad })).toEqual({
        ok: false,
        error: 'metricsSince must be a non-negative finite integer',
        code: 'invalid_metrics_since',
      });
    }
  });

  it('builds a <1.5 KB health envelope with the same issue rollup as summary', async () => {
    const getMetricsSeries = vi.fn((): DaemonMetricsBucket[] => [
      METRICS_BUCKET,
    ]);
    const getSlowRoutes = vi.fn(() => [
      {
        route: 'GET /sessions',
        count: 10,
        slowCount: 2,
        maxMs: 400,
        avgMs: 50,
        lastSeenAtMs: 1_000,
      },
    ]);
    const loadAdmission: LoadAdmissionSnapshot = {
      enabled: true,
      overloaded: true,
      reason: 'cpu_load',
      loadRatio: 2.3,
      eventLoopLagP99Ms: 280,
      sampledAtMs: 5_000,
    };
    const okMount = {
      deviceKey: 'dev:1',
      probePath: '/Users/example/very/long/workspace/path/one',
      paths: [
        '/Users/example/very/long/workspace/path/one',
        '/Users/example/very/long/workspace/path/two',
        '/var/folders/long/tmpdir/path',
      ],
      roles: ['qwen_home' as const, 'workspace' as const, 'tmpdir' as const],
      level: 'ok' as const,
      reason: null,
      sampledAtMs: 5_000,
      inodesSampledAtMs: 5_000,
      freeBytes: 50_000_000_000,
      totalBytes: 250_000_000_000,
      freeRatio: 0.2,
      freeInodes: 100_000_000,
      totalInodes: 200_000_000,
      freeInodeRatio: 0.5,
      warnEnterBytes: 5_000_000_000,
      warnExitBytes: 6_000_000_000,
      critEnterBytes: 1_000_000_000,
      critExitBytes: 1_500_000_000,
      warnEnterInodes: 50_000,
      warnExitInodes: 60_000,
      critEnterInodes: 10_000,
      critExitInodes: 15_000,
    };
    const warningMount = {
      ...okMount,
      deviceKey: 'dev:2',
      probePath: '/mnt/low',
      paths: ['/mnt/low'],
      roles: ['workspace' as const],
      level: 'warning' as const,
      reason: 'bytes' as const,
      freeBytes: 2_000_000_000,
      freeRatio: 0.05,
    };
    const diskSpace = {
      enabled: true,
      level: 'warning' as const,
      sampledAtMs: 5_000,
      mounts: [okMount, warningMount],
    };
    const manyFeatures = Array.from({ length: 220 }, (_, i) => `feature_${i}`);
    const sharedInputs = {
      ...makeOptions(),
      features: manyFeatures,
      qwenCodeVersion: '0.30.0',
      getMetricsSeries,
      getSlowRoutes,
      getLoadAdmissionSnapshot: () => loadAdmission,
      getDiskSpaceSnapshot: () => diskSpace,
    };

    const health = await buildDaemonStatusResponse('health', sharedInputs);
    const summaryNoMetrics = await buildDaemonStatusResponse('summary', {
      ...sharedInputs,
      includeMetrics: false,
    });

    expect(getMetricsSeries).not.toHaveBeenCalled();
    expect(getSlowRoutes).not.toHaveBeenCalled();
    expect(health.detail).toBe('health');
    expect(health.status).toBe(summaryNoMetrics.status);
    expect(health.issues).toEqual(summaryNoMetrics.issues);
    expect(health.daemon.qwenCodeVersion).toBe('0.30.0');
    expect(health.runtime.loadAdmission).toEqual(loadAdmission);
    // Health envelope keeps only alerting mounts and omits healthy mounts,
    // while retaining the compact worst-mount headroom summary.
    expect(health.runtime.diskSpace).toEqual({
      ...diskSpace,
      mounts: [warningMount],
      headroom: {
        minFreeBytes: warningMount.freeBytes,
        minFreeTotalBytes: warningMount.totalBytes,
        minFreeRatio: warningMount.freeRatio,
        minFreeInodeRatio: okMount.freeInodeRatio,
        minFreeInodes: okMount.freeInodes,
      },
    });
    expect(health.runtime.activity).toBeDefined();
    expect('capabilities' in health).toBe(false);
    expect('limits' in health).toBe(false);
    expect('workspaces' in health).toBe(false);
    expect('security' in health).toBe(false);
    expect('metrics' in health.runtime).toBe(false);

    const hostMemory = {
      enabled: true,
      level: 'ok' as const,
      source: 'meminfo' as const,
      scope: 'host' as const,
      usedBytes: 40_000_000_000,
      availableBytes: 24_000_000_000,
      totalBytes: 64_000_000_000,
      usedRatio: 0.625,
      sampledAtMs: 5_000,
      warnEnterRatio: 0.85,
      critEnterRatio: 0.92,
    };
    const healthyHealth = await buildDaemonStatusResponse('health', {
      ...sharedInputs,
      getLoadAdmissionSnapshot: () => ({
        ...loadAdmission,
        overloaded: false,
        reason: null,
        // Rounded monitor wire values (see load-admission.ts) with realistic widths.
        loadRatio: 0.288,
        eventLoopLagP99Ms: 123.5,
      }),
      getHostMemorySnapshot: () => hostMemory,
      getDiskSpaceSnapshot: () => ({
        enabled: true,
        level: 'ok' as const,
        sampledAtMs: 5_000,
        mounts: [okMount],
      }),
    });
    expect(healthyHealth.runtime.diskSpace?.mounts).toEqual([]);
    expect(healthyHealth.runtime.diskSpace?.headroom).toEqual({
      minFreeBytes: okMount.freeBytes,
      minFreeTotalBytes: okMount.totalBytes,
      minFreeRatio: okMount.freeRatio,
      minFreeInodeRatio: okMount.freeInodeRatio,
      minFreeInodes: okMount.freeInodes,
    });
    expect(healthyHealth.runtime.hostMemory).toEqual(hostMemory);
    const healthBytes = Buffer.byteLength(
      JSON.stringify(healthyHealth),
      'utf8',
    );
    const summaryBytes = Buffer.byteLength(
      JSON.stringify(summaryNoMetrics),
      'utf8',
    );
    expect(healthBytes).toBeLessThan(1_500);
    expect(healthBytes).toBeLessThan(summaryBytes / 5);

    const criticalHostMemory = await buildDaemonStatusResponse('health', {
      ...sharedInputs,
      getHostMemorySnapshot: () => ({
        ...hostMemory,
        level: 'critical',
        usedBytes: 60_000_000_000,
        availableBytes: 4_000_000_000,
        usedRatio: 0.9375,
      }),
    });
    expect(criticalHostMemory.runtime.hostMemory?.level).toBe('critical');
    expect(criticalHostMemory.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'daemon_host_memory_critical',
          severity: 'error',
        }),
      ]),
    );
    expect(criticalHostMemory.status).toBe('error');

    const secondWarningMount = {
      ...warningMount,
      deviceKey: 'dev:3',
      probePath: '/mnt/low-2',
      paths: ['/mnt/low-2'],
    };
    const twoAlertHealth = await buildDaemonStatusResponse('health', {
      ...sharedInputs,
      getLoadAdmissionSnapshot: () => ({
        ...loadAdmission,
        overloaded: false,
        reason: null,
      }),
      getDiskSpaceSnapshot: () => ({
        enabled: true,
        level: 'warning' as const,
        sampledAtMs: 5_000,
        mounts: [okMount, warningMount, secondWarningMount],
      }),
    });
    expect(twoAlertHealth.runtime.diskSpace?.mounts).toEqual([
      warningMount,
      secondWarningMount,
    ]);
    expect(
      Buffer.byteLength(JSON.stringify(twoAlertHealth), 'utf8'),
    ).toBeGreaterThan(healthBytes);
  });

  it('returns only the latest bucket in summary by default while full and metricsSince keep history', async () => {
    const b1: DaemonMetricsBucket = { ...METRICS_BUCKET, t: 1_000 };
    const b2: DaemonMetricsBucket = { ...METRICS_BUCKET, t: 6_000 };
    const b3: DaemonMetricsBucket = { ...METRICS_BUCKET, t: 11_000 };
    const sharedInputs = {
      ...makeOptions(),
      getMetricsSeries: () => [b1, b2, b3],
      getSlowRoutes: () => [],
    };

    const summary = await buildDaemonStatusResponse('summary', sharedInputs);
    expect(summary.runtime.metrics?.series).toEqual([b3]);

    const full = await buildDaemonStatusResponse('full', sharedInputs);
    expect(full.runtime.metrics?.series).toEqual([b1, b2, b3]);

    const delta = await buildDaemonStatusResponse('summary', {
      ...sharedInputs,
      metricsSince: 1_000,
    });
    expect(delta.runtime.metrics?.series).toEqual([b2, b3]);

    const { poll } = captureStatusRoute(sharedInputs);
    const httpDefault = await poll({});
    expect(
      (
        (httpDefault.body['runtime'] as Record<string, unknown>)[
          'metrics'
        ] as Record<string, unknown>
      )['series'],
    ).toEqual([b3]);
    const httpSummary = await poll({ detail: 'summary' });
    expect(
      (
        (httpSummary.body['runtime'] as Record<string, unknown>)[
          'metrics'
        ] as Record<string, unknown>
      )['series'],
    ).toEqual([b3]);
    const httpFull = await poll({ detail: 'full' });
    expect(
      (
        (httpFull.body['runtime'] as Record<string, unknown>)[
          'metrics'
        ] as Record<string, unknown>
      )['series'],
    ).toEqual([b1, b2, b3]);
  });

  it('filters runtime.metrics.series strictly to t > metricsSince while keeping runtime.metrics present', async () => {
    const b1: DaemonMetricsBucket = { ...METRICS_BUCKET, t: 1_000 };
    const b2: DaemonMetricsBucket = { ...METRICS_BUCKET, t: 6_000 };
    const b3: DaemonMetricsBucket = { ...METRICS_BUCKET, t: 11_000 };
    const slowRoutes = [
      {
        route: 'GET /usage/dashboard',
        count: 1,
        slowCount: 1,
        maxMs: 900,
        avgMs: 900,
        lastSeenAtMs: 11_000,
      },
    ];
    const sharedInputs = {
      ...makeOptions(),
      getMetricsSeries: () => [b1, b2, b3],
      getSlowRoutes: () => slowRoutes,
    };

    const delta = await buildDaemonStatusResponse('summary', {
      ...sharedInputs,
      metricsSince: 1_000,
    });
    expect(delta.runtime.metrics).toEqual({
      series: [b2, b3],
      slowRoutes,
    });

    const emptyDelta = await buildDaemonStatusResponse('summary', {
      ...sharedInputs,
      metricsSince: 11_000,
    });
    expect(emptyDelta.runtime.metrics).toEqual({
      series: [],
      slowRoutes,
    });

    const { poll } = captureStatusRoute(sharedInputs);
    const httpDelta = await poll({ metricsSince: '6000' });
    expect(httpDelta.statusCode).toBe(200);
    expect(
      (httpDelta.body['runtime'] as Record<string, unknown>)['metrics'],
    ).toEqual({
      series: [b3],
      slowRoutes,
    });

    const httpBad = await poll({ metricsSince: '12.5' });
    expect(httpBad.statusCode).toBe(400);
    expect(httpBad.body).toMatchObject({ code: 'invalid_metrics_since' });
  });
});
