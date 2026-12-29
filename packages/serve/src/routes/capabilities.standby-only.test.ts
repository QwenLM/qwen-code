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

const STANDBY_FEATURE_NAMES = [
  'standbyBind',
  'compiledExtensionIndexV1',
  'bootstrapAndPromptV1',
] as const;

const expectStandbyBody = (body: Record<string, unknown>, primary: object) => {
  const f = body['features'];
  expect(Array.isArray(f)).toBe(true);
  const list = f as string[];
  expect(list.every((v) => typeof v === 'string' && v.length > 0)).toBe(true);
  expect(new Set(list).size).toBe(list.length);
  for (const name of STANDBY_FEATURE_NAMES) {
    expect(list).toContain(name);
  }
  expect(body['qwenCodeVersion']).toBe('0.31.1');
  expect(body['workspaces']).toEqual([expect.objectContaining(primary)]);
  for (const k of ['error', 'errorCode', 'code', 'success'])
    expect(body).not.toHaveProperty(k);
};

describe('GET /capabilities --standby-only array contract', () => {
  it('keeps features as a deduplicated string[] with standby capabilities, preserves standard mode, invalidates ETag, and covers bootstrap app', async () => {
    const raw = getAdvertisedServeFeatures();
    const enabled = formatStandbyCapabilitiesFeatures(
      raw,
      PR1_STANDBY_CAPABILITY_FLAGS,
    );
    expect(Array.isArray(enabled)).toBe(true);
    expect(enabled).toEqual(
      expect.arrayContaining([...raw, ...STANDBY_FEATURE_NAMES]),
    );
    expect(new Set(enabled).size).toBe(enabled.length);

    const partial = formatStandbyCapabilitiesFeatures(raw, {
      standbyBind: true,
      bootstrapAndPromptV1: false,
      compiledExtensionIndexV1: false,
    });
    expect(partial).toContain('standbyBind');
    expect(partial).not.toContain('bootstrapAndPromptV1');
    expect(partial).not.toContain('compiledExtensionIndexV1');

    const stdApp = makeStandbyServeApp('/tmp/p-ws', {}, { standbyOnly: false });
    const std = await authed(stdApp.app, 'get', '/capabilities');
    expect([std.status, Array.isArray(std.body.features)]).toEqual([200, true]);
    for (const name of STANDBY_FEATURE_NAMES) {
      expect(std.body.features).not.toContain(name);
    }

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
