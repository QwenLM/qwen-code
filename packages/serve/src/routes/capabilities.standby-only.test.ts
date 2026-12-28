/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { getAdvertisedServeFeatures } from '../capabilities.js';
import { createBootstrapServeApp } from '../run-qwen-serve.js';
import {
  formatStandbyCapabilitiesFeatures,
  PR1_STANDBY_CAPABILITY_FLAGS,
} from '../standby-capabilities.js';
import {
  authed,
  makeStandbyRuntime,
  makeStandbyServeApp,
} from './__tests__/standby-control-fixture.js';

const expectStandbyBody = (body: Record<string, unknown>, primary: object) => {
  const f = body['features'] as Record<string, unknown>;
  expect(Array.isArray(f)).toBe(false);
  expect(Object.values(f).every((v) => typeof v === 'boolean')).toBe(true);
  expect(f).toMatchObject(PR1_STANDBY_CAPABILITY_FLAGS);
  expect(f['standbyBind']).toBe(true);
  expect(f['compiledExtensionIndexV1']).toBe(true);
  expect(f['bootstrapAndPromptV1']).toBe(false);
  expect(body['qwenCodeVersion']).toBe('0.31.1');
  expect(body['workspaces']).toEqual([expect.objectContaining(primary)]);
  for (const k of ['error', 'errorCode', 'code', 'success'])
    expect(body).not.toHaveProperty(k);
};

describe('GET /capabilities --standby-only object mode', () => {
  it('formats features as a strict boolean map, preserves array mode, invalidates ETag, and covers bootstrap app', async () => {
    const raw = getAdvertisedServeFeatures();
    const mapped = formatStandbyCapabilitiesFeatures(
      raw,
      PR1_STANDBY_CAPABILITY_FLAGS,
    );
    expect(mapped).toMatchObject(PR1_STANDBY_CAPABILITY_FLAGS);
    expect(raw.every((f) => mapped[f] === true)).toBe(true);

    const stdApp = makeStandbyServeApp('/tmp/p-ws', {}, { standbyOnly: false });
    const std = await authed(stdApp.app, 'get', '/capabilities');
    expect([std.status, Array.isArray(std.body.features)]).toEqual([200, true]);

    const { app: sbApp, registry } = makeStandbyServeApp('/tmp/p-ws', {
      qwenCodeVersion: '0.31.1',
    });
    const r1 = await authed(sbApp, 'get', '/capabilities');
    const etag = r1.headers['etag'];
    expect([r1.status, Boolean(etag)]).toEqual([200, true]);
    expectStandbyBody(r1.body, { cwd: '/tmp/p-ws', primary: true });
    const getC = () =>
      authed(sbApp, 'get', '/capabilities').set('If-None-Match', etag);
    expect((await getC()).status).toBe(304);

    registry.add(makeStandbyRuntime('/tmp/b-ws', { primary: false }));
    const r2 = await getC();
    expect([r2.status, r2.headers['etag'] !== etag]).toEqual([200, true]);
    expect(r2.body.workspaces).toMatchObject([
      { cwd: '/tmp/p-ws', primary: true },
      { cwd: '/tmp/b-ws', primary: false },
    ]);

    const [empty, no] = [() => [], async () => false];
    const bootApp = createBootstrapServeApp({
      opts: {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        workspace: '/tmp/boot-p',
        standbyOnly: true,
      },
      getPort: () => 0,
      boundWorkspace: '/tmp/boot-p',
      hostCapabilities: {},
      startup: { processStartedAt: '2026-12-26T00:00:00.000Z' },
      daemonLog: { getStatus: () => ({}), warn: () => {} },
      qwenCodeVersion: '0.31.1',
      getPrimaryWorkspaceTrusted: no,
      getWorkspaceGenerationOptionsAvailable: no,
      permissionPolicy: 'first-responder',
      getRuntimeError: () => undefined,
      getChannelWorkerSnapshot: () => ({ enabled: false, workers: [] }),
      getChannelWorkerSnapshots: empty,
      getChannelRestoreFailures: empty,
    } as unknown as Parameters<typeof createBootstrapServeApp>[0]);
    const bRes = await request(bootApp)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0');
    expectStandbyBody(bRes.body, {
      cwd: '/tmp/boot-p',
      primary: true,
      trusted: false,
    });
    expect(bRes.status).toBe(200);
  });
});
