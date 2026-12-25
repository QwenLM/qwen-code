/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { getAdvertisedServeFeatures } from '../capabilities.js';
import type { ChannelWorkerSupervisor } from '../channel-worker-supervisor.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { createBootstrapServeApp } from '../run-qwen-serve.js';
import {
  formatStandbyCapabilitiesFeatures,
  PR1_STANDBY_CAPABILITY_FLAGS,
} from '../standby-capabilities.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { registerCapabilitiesRoutes } from './capabilities.js';
import { makeStandbyRuntime } from './__tests__/standby-control-fixture.js';

const makeCapApp = (
  registry: ReturnType<typeof createWorkspaceRegistry>,
  standbyOnly: boolean,
) => {
  const app = express();
  registerCapabilitiesRoutes(app, {
    qwenCodeVersion: '0.31.1',
    mode: 'http-bridge',
    currentServeFeatures: () => getAdvertisedServeFeatures(),
    boundWorkspace: registry.primary.workspaceCwd,
    workspaceRegistry: registry,
    permissionPolicy: 'first-responder',
    maxSessionsPerWorkspace: 128,
    maxRegisteredWorkspaces: 256,
    maxTotalSessions: 800,
    maxPendingPromptsPerSession: 5,
    sessionRestoreTimeoutMs: 60_000,
    languageCodes: ['en', 'zh'],
    daemonEnv: {},
    standbyOnly,
  });
  return app;
};

const expectStandbyBody = (
  body: Record<string, unknown>,
  expectedPrimary: Record<string, unknown>,
) => {
  const f = body['features'] as Record<string, unknown>;
  expect(Array.isArray(f)).toBe(false);
  for (const v of Object.values(f)) expect(typeof v).toBe('boolean');
  expect(f).toMatchObject(PR1_STANDBY_CAPABILITY_FLAGS);
  expect(body['qwenCodeVersion']).toBe('0.31.1');
  expect(body['workspaces']).toEqual([
    expect.objectContaining(expectedPrimary),
  ]);
  for (const k of ['error', 'errorCode', 'code', 'success']) {
    expect(body).not.toHaveProperty(k);
  }
};

describe('GET /capabilities --standby-only object mode', () => {
  it('formats features as a strict boolean map with standby flags', () => {
    const raw = getAdvertisedServeFeatures();
    const mapped = formatStandbyCapabilitiesFeatures(
      raw,
      PR1_STANDBY_CAPABILITY_FLAGS,
    );
    expect(Array.isArray(mapped)).toBe(false);
    for (const [k, v] of Object.entries(mapped)) {
      expect([typeof k, typeof v]).toEqual(['string', 'boolean']);
    }
    for (const f of raw) expect(mapped[f]).toBe(true);
    expect(mapped).toMatchObject(PR1_STANDBY_CAPABILITY_FLAGS);
  });

  it('keeps array features in standard mode and emits boolean object + ETag invalidation in standbyOnly mode', async () => {
    const reg = createWorkspaceRegistry([
      makeStandbyRuntime('/tmp/p-ws', { primary: true }),
    ]);
    const std = await request(makeCapApp(reg, false)).get('/capabilities');
    expect([std.status, Array.isArray(std.body.features)]).toEqual([200, true]);

    const sbApp = makeCapApp(reg, true);
    const r1 = await request(sbApp).get('/capabilities');
    expect(r1.status).toBe(200);
    expectStandbyBody(r1.body, { cwd: '/tmp/p-ws', primary: true });

    const etag = r1.headers['etag'];
    expect(etag).toBeTruthy();
    expect(
      (await request(sbApp).get('/capabilities').set('If-None-Match', etag))
        .status,
    ).toBe(304);

    reg.add(makeStandbyRuntime('/tmp/b-ws', { primary: false }));
    const r2 = await request(sbApp)
      .get('/capabilities')
      .set('If-None-Match', etag);
    expect(r2.status).toBe(200);
    expect(r2.headers['etag']).not.toBe(etag);
    expect(r2.body.workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cwd: '/tmp/p-ws', primary: true }),
        expect.objectContaining({ cwd: '/tmp/b-ws', primary: false }),
      ]),
    );
  });

  it('emits object-format features and workspaces[] from createBootstrapServeApp under standbyOnly', async () => {
    const app = createBootstrapServeApp({
      opts: {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        workspace: '/tmp/boot-p',
        maxRegisteredWorkspaces: 16,
        eventRingMaxBytes: 8 * 1024 * 1024,
        standbyOnly: true,
      },
      getPort: () => 0,
      boundWorkspace: '/tmp/boot-p',
      hostCapabilities: {
        nativeDirectoryPickerAvailable: false,
        localPathOpenAvailable: false,
        localTerminalOpenAvailable: false,
      },
      startup: {
        processStartedAt: '2026-12-26T00:00:00.000Z',
        preheat: { status: 'not_scheduled' },
      },
      daemonLog: {
        getStatus: () => ({
          runId: 'r',
          mode: 'stable',
          health: 'ok',
          issues: [],
          droppedRecords: 0,
          droppedBytes: 0,
        }),
        getDaemonId: () => undefined,
        getLogPath: () => undefined,
        warn: () => {},
      } as unknown as DaemonLogger,
      qwenCodeVersion: '0.31.1',
      sessionShellCommandEnabled: true,
      sessionArtifactsPersistenceAvailable: true,
      workspaceRuntimeAvailable: true,
      currentSessionSchedulingAvailable: true,
      getWorkspaceGenerationOptionsAvailable: async () => false,
      getPrimaryWorkspaceTrusted: async () => false,
      permissionPolicy: 'first-responder',
      multiWorkspaceCapabilitiesRequireRuntime: false,
      getRuntimeError: () => undefined,
      getChannelWorkerSnapshot: () =>
        ({ enabled: false, workers: [] }) as unknown as ReturnType<
          ChannelWorkerSupervisor['snapshot']
        >,
      getChannelWorkerSnapshots: () => [],
      getChannelRestoreFailures: () => [],
    });

    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expectStandbyBody(res.body, {
      cwd: '/tmp/boot-p',
      primary: true,
      trusted: false,
    });
  });
});
