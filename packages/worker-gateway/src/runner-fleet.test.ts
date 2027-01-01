/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createWorkerGateway } from './gateway-server.js';
import { RunnerFleet } from './runner-fleet.js';
import { SqliteGatewayStore } from './store.js';
import { actorHeaders, postJson } from './test-helpers.js';

it('projects bounded cleanup diagnostics even after shrinking the pool', ({
  onTestFinished,
}) => {
  const store = new SqliteGatewayStore(':memory:');
  onTestFinished(() => store.close());
  const fleet = new RunnerFleet(store, () => 100);
  const node = { tenantId: 't', actorId: 'a', nodeId: 'n', tokenGeneration: 1 };
  const project = (
    state: string,
    pendingCleanup: unknown,
    cleanupIssue: unknown,
  ) => {
    fleet.report(node, {
      sampledAt: 100,
      runner: { repo: 'team/code', poolId: 'ci', labels: ['x'], state },
      resources: {
        cpuCount: 1,
        memoryBytes: 1,
        freeDiskBytes: 0,
        slots: 1,
        budget: { pendingCleanup, cleanupIssue, stderr: 'secret' },
      },
    });
    return fleet.describe(node)?.report?.resources.budget;
  };
  for (const cleanupIssue of [
    'identity',
    'access',
    'timeout',
    'local',
    'remote',
  ]) {
    expect(project('running', 64, cleanupIssue)).toEqual({
      pendingCleanup: 64,
      cleanupIssue,
    });
  }
  expect(project('draining', 1, 'secret')).toEqual({ pendingCleanup: 1 });
  expect(project('running', 65, 'access')).toEqual({ cleanupIssue: 'access' });
  for (const invalid of [0, -1, 1.5, '1', null])
    expect(project('running', invalid, ['remote'])).toEqual({});
  expect(project('stopped', 1, 'timeout')).toEqual({});
});

it('binds runner grants to a fresh, owned configuration without claiming workspace presence', async () => {
  const measurements: {
    valid: { slotUsage: object };
    invalidCapacity: object[];
    invalidMeasurements: object[];
  } = JSON.parse(
    await readFile(
      new URL(
        '../../../scripts/tests/fixtures/runner-resources.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const dir = await mkdtemp(join(tmpdir(), 'runner-fleet-'));
  let now = Date.now();
  const open = () =>
    createWorkerGateway({
      dbPath: join(dir, 'fleet.db'),
      managementToken: 'management',
      providerToken: 'provider',
      now: () => now,
    });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let gateway = await open();
  try {
    const owner = actorHeaders('tenant', 'alice', 'management');
    const ownerB = actorHeaders('tenant-b', 'bob', 'management');
    const base = () => gateway.publicUrl + '/v1/personal-workers';
    const enroll = async (headers = owner) => {
      const issued = await postJson(base() + '/enrollment-tokens', {}, headers);
      const { json, status } = await postJson(
        gateway.publicUrl + '/v1/worker/v1/enroll',
        { enrollmentToken: issued.json['enrollmentToken'] },
      );
      expect(status).toBe(200);
      const url = () => `${base()}/nodes/${json['nodeId']}`;
      const deviceHeaders = {
        Authorization: `Bearer ${json['deviceToken']}`,
      };
      return {
        url,
        token: json['deviceToken'] as string,
        headers: deviceHeaders,
        report: (body: unknown) =>
          postJson(
            gateway.publicUrl + '/v1/worker/v1/runner-report',
            body,
            deviceHeaders,
          ),
        read: async () =>
          (await fetch(url(), { headers })).json() as Promise<{
            fleet?: {
              revision: string;
              remainingMs?: number;
              enabled?: boolean;
              report?: {
                resources: {
                  busyRunners?: Array<Record<string, unknown>>;
                  budget?: Record<string, unknown>;
                  [key: string]: unknown;
                };
                runner: Record<string, unknown>;
              };
            };
          }>,
      };
    };
    const a = await enroll();
    const b = await enroll();
    const c = await enroll();
    const body = {
      resources: {
        cpuCount: 4,
        memoryBytes: 8192,
        freeDiskBytes: 1024,
        slots: 2,
      },
      runner: {
        repo: 'org/repo',
        poolId: 'host-a',
        labels: ['self-hosted', 'Linux', 'qwen-managed'],
        state: 'stopped',
      },
    };
    expect(
      (await postJson(gateway.publicUrl + '/v1/worker/v1/runner-report', body))
        .status,
    ).toBe(401);
    for (const raw of ['{', 'x'.repeat(8193)]) {
      const response = await fetch(
        gateway.publicUrl + '/v1/worker/v1/runner-report',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: raw,
        },
      );
      expect(response.status).toBe(401);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe('worker_token_invalid');
    }
    const malformedAuthenticated = await fetch(
      gateway.publicUrl + '/v1/worker/v1/runner-report',
      {
        method: 'POST',
        headers: { ...a.headers, 'content-type': 'application/json' },
        body: '{',
      },
    );
    expect(malformedAuthenticated.status).toBe(400);
    const tooLarge = await fetch(
      gateway.publicUrl + '/v1/worker/v1/runner-report',
      {
        method: 'POST',
        headers: { ...a.headers, 'content-type': 'application/json' },
        body: 'x'.repeat(8193),
      },
    );
    expect(tooLarge.status).toBe(413);
    expect(
      ((await tooLarge.json()) as { error: { code: string } }).error.code,
    ).toBe('payload_too_large');
    const boundaryBase = JSON.stringify({
      ...body,
      resources: { ...body.resources, padding: '' },
    });
    const exactBody = JSON.stringify({
      ...body,
      resources: {
        ...body.resources,
        padding: 'x'.repeat(8192 - Buffer.byteLength(boundaryBase)),
      },
    });
    expect(Buffer.byteLength(exactBody)).toBe(8192);
    const boundaryAuthenticated = await fetch(
      gateway.publicUrl + '/v1/worker/v1/runner-report',
      {
        method: 'POST',
        headers: { ...a.headers, 'content-type': 'application/json' },
        body: exactBody,
      },
    );
    expect(boundaryAuthenticated.status).toBe(200);
    expect(await boundaryAuthenticated.json()).toEqual({ enabled: false });
    for (const invalid of measurements.invalidCapacity) {
      expect(
        (
          await a.report({
            ...body,
            resources: { ...body.resources, ...invalid },
          })
        ).status,
      ).toBe(400);
    }
    const labels = Array.from({ length: 100 }, (_, i) => `label-${i}`);
    const reportRunner = (runner: Record<string, unknown>) =>
      a.report({ ...body, runner: { ...body.runner, ...runner } });
    for (const invalid of [
      { repo: 'org/repo/sub' },
      { repo: '../x' },
      { repo: 'org/.' },
      { repo: 'org/..' },
      { poolId: 'host/a' },
      { labels: [] },
      { labels: [{}] },
      { labels: ['a'.repeat(64)] },
      { labels: [...labels, 'extra'] },
      { state: 'unknown' },
    ]) {
      expect((await reportRunner(invalid)).status).toBe(400);
    }
    expect((await reportRunner({ repo: 'acme_ci/repo.name' })).status).toBe(
      200,
    );
    expect((await reportRunner({ labels })).status).toBe(200);
    expect((await a.report(body)).json).toEqual({ enabled: false });
    const node = await a.read();
    const resources = {
      ...measurements.valid,
      busyRunners: [
        {
          slot: 2,
          runnerId: 71,
          validMs: 9000,
          job: {
            id: 78,
            runId: 42,
            name: 'Linux',
            branch: 'fix/one',
            pr: 17,
            elapsedMs: 60000,
            validMs: 5000,
          },
        },
      ],
      budget: {
        remaining: 0,
        windowMs: 60000,
        reset: true,
        cooldownMs: 75000,
        cleanupFailed: true,
      },
    };
    const sample = {
      sampledAt: now,
      resources,
      runner: { ...body.runner, state: 'draining' },
    };
    for (const state of ['running', 'stopped']) {
      const draining = state === 'running' ? 2 : 0;
      expect(
        (
          await a.report({
            runner: { ...body.runner, state },
            resources: {
              ...resources,
              slotUsage: { ...resources.slotUsage, draining },
            },
          })
        ).status,
      ).toBe(400);
    }
    for (const invalid of measurements.invalidMeasurements) {
      expect(
        (await a.report({ ...sample, resources: { ...resources, ...invalid } }))
          .status,
      ).toBe(400);
    }
    const sampleAt = now;
    expect((await a.report(sample)).status).toBe(200);
    now = sampleAt + 29_999;
    expect((await a.read()).fleet?.remainingMs).toBe(1);
    now = sampleAt - 1_000;
    expect((await a.read()).fleet?.remainingMs).toBe(1);
    now = sampleAt + 30_000;
    expect(await a.read()).not.toHaveProperty('fleet');
    now = sampleAt;
    await a.report({
      ...sample,
      resources: {
        ...resources,
        busyRunners: [{ slot: 3, runnerId: 71, validMs: 1000 }],
        budget: { remaining: -1, windowMs: 1000, cooldownMs: 'secret' },
      },
    });
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners',
    );
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.budget.remaining',
    );
    expect(
      (
        await a.report({
          ...sample,
          resources: {
            ...resources,
            busyRunners: [
              {
                ...resources.busyRunners[0],
                job: {
                  ...resources.busyRunners[0]!.job,
                  url: 'secret',
                  steps: ['secret'],
                },
              },
            ],
            budget: { ...resources.budget, stderr: 'secret' },
          },
        })
      ).status,
    ).toBe(200);
    expect(JSON.stringify(await a.read())).not.toContain('secret');
    for (const headers of [
      actorHeaders('tenant', 'bob', 'management'),
      actorHeaders('other', 'alice', 'management'),
    ]) {
      expect((await fetch(a.url(), { headers })).status).toBe(404);
    }
    now = sampleAt + 2500;
    expect(await a.read()).toMatchObject({
      fleet: {
        remainingMs: 27500,
        report: { resources, runner: sample.runner },
      },
    });
    expect(node).toMatchObject({
      online: false,
      fleet: { enabled: false, report: body },
    });
    now += 2500;
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners.0.job',
    );
    await a.report({ ...sample, sampledAt: now - 5000 });
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners.0.job',
    );
    expect(await a.read()).toHaveProperty(
      'fleet.report.resources.busyRunners.0.runnerId',
      71,
    );
    await a.report({ ...sample, sampledAt: now - 10000 });
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners',
    );
    expect(await a.read()).toMatchObject({
      fleet: {
        report: {
          resources: {
            budget: { windowMs: 50000, cooldownMs: 65000 },
          },
        },
      },
    });
    const refreshed = await a.read();
    const enable = { enabled: true, revision: refreshed.fleet?.revision };
    now += 10_000;
    vi.advanceTimersByTime(10_000);
    expect((await a.read()).fleet?.revision).toBe(enable.revision);
    expect((await a.report(body)).json).toEqual({ enabled: false });
    expect((await a.read()).fleet?.revision).toBe(enable.revision);
    const update = (data: unknown, headers = owner) =>
      postJson(a.url() + '/runner', data, headers);
    const invalidState = await update({ enabled: 'false' });
    expect(invalidState.status).toBe(400);
    expect((invalidState.json as { error: { code: string } }).error.code).toBe(
      'invalid_runner_state',
    );
    expect(
      await (
        await fetch(gateway.publicUrl + '/v1/personal-workers/workspaces', {
          headers: owner,
        })
      ).json(),
    ).toEqual({ workspaces: [] });
    expect(
      (await update(enable, actorHeaders('tenant', 'bob', 'management')))
        .status,
    ).toBe(404);
    expect(
      (await update(enable, actorHeaders('other', 'alice', 'management')))
        .status,
    ).toBe(404);
    expect((await update(enable)).json).toEqual({ enabled: true });
    for (const state of ['running', 'draining', 'stopped']) {
      expect((await reportRunner({ state })).json).toEqual({ enabled: true });
      expect((await a.read()).fleet?.revision).toBe(enable.revision);
    }
    const reportStorage = (storage: unknown) =>
      a.report({ ...body, resources: { ...body.resources, storage } });
    const observe = { mode: 'observe', quota: 'unknown', risk: 'unknown' };
    const soft = {
      mode: 'soft',
      quota: 'unsupported',
      risk: 'budget',
      bytes: 10,
    };
    const hard = {
      mode: 'hard',
      quota: 'configured',
      risk: 'none',
      driver: 'overlay2',
      filesystem: 'xfs',
      freeBytes: 0,
      freeInodes: 1,
      peakBytes: 10,
      peakInodes: 0,
      bytes: 20,
      inodes: 2,
    };
    for (const invalid of [
      null,
      {},
      { ...observe, mode: 'auto' },
      { ...observe, quota: 'verified' },
      { ...observe, risk: 'other' },
      { ...observe, bytes: 1 },
      { ...observe, inodes: 1 },
      { ...soft, quota: 'configured' },
      { ...soft, bytes: 0 },
      { ...hard, bytes: undefined },
      { ...hard, inodes: -1 },
      { ...hard, driver: 'a'.repeat(33) },
      { ...hard, filesystem: '/data' },
      { ...hard, freeBytes: -1 },
      { ...hard, freeInodes: 0.5 },
      { ...hard, peakBytes: Number.MAX_SAFE_INTEGER + 1 },
      { ...hard, peakInodes: null },
    ]) {
      expect((await reportStorage(invalid)).status).toBe(400);
    }
    for (const storage of [
      observe,
      soft,
      hard,
      { ...soft, risk: 'sampling' },
    ]) {
      expect(
        (await reportStorage({ ...storage, upperDir: '/data' })).json,
      ).toEqual({ enabled: true });
      const current = await a.read();
      expect(current.fleet?.revision).toBe(enable.revision);
      expect(current).toHaveProperty('fleet.report.resources.storage', storage);
    }
    expect((await a.report(body)).json).toEqual({ enabled: true });
    expect(
      (await reportRunner({ labels: [...body.runner.labels].reverse() })).json,
    ).toEqual({ enabled: true });
    expect(
      (await reportRunner({ repo: 'Org/Repo', poolId: 'Host-A' })).json,
    ).toEqual({ enabled: true });
    expect((await a.read()).fleet?.revision).toBe(enable.revision);
    expect((await update(enable)).status).toBe(200);
    expect((await reportRunner({ labels: ['other'] })).json).toEqual({
      enabled: false,
    });
    expect((await update(enable)).status).toBe(409);
    expect((await a.report(body)).json).toEqual({ enabled: false });
    expect(
      (
        await update({
          enabled: true,
          revision: (await a.read()).fleet?.revision,
        })
      ).status,
    ).toBe(200);
    const secondOwner = actorHeaders('other', 'alice', 'management');
    const second = await enroll(secondOwner);
    expect((await second.report(body)).json).toEqual({ enabled: false });
    const list = await fetch(base() + '/nodes', { headers: secondOwner });
    expect(await list.json()).toMatchObject({
      nodes: [{ fleet: { enabled: false, report: body } }],
    });
    const grant = {
      enabled: true,
      revision: (await second.read()).fleet?.revision,
    };
    expect(
      await postJson(second.url() + '/runner', grant, secondOwner),
    ).toMatchObject({
      status: 200,
      json: { enabled: true },
    });
    expect(
      (
        await b.report({
          ...body,
          runner: { ...body.runner, poolId: 'host-b' },
        })
      ).json,
    ).toEqual({ enabled: false });
    expect(await c.read()).not.toHaveProperty('fleet');
    await b.report(body);
    const poolConflict = await postJson(
      b.url() + '/runner',
      { enabled: true, revision: (await b.read()).fleet?.revision },
      owner,
    );
    expect(poolConflict.status).toBe(409);
    expect(poolConflict.json).toMatchObject({
      error: {
        code: 'runner_pool_unavailable',
        message: expect.stringMatching(
          /Disable the original node.*original repository and pool ID/s,
        ),
      },
    });
    const outsider = await enroll(ownerB);
    await outsider.report(body);
    const outsiderEnable = await postJson(
      outsider.url() + '/runner',
      { enabled: true, revision: (await outsider.read()).fleet?.revision },
      ownerB,
    );
    expect(outsiderEnable.status).toBe(200);
    expect(outsiderEnable.json).toEqual({ enabled: true });
    expect((await a.report(body)).json).toEqual({ enabled: true });
    const other = { ...body, runner: { ...body.runner, poolId: 'host-c' } };
    await c.report(other);
    expect(
      (
        await postJson(
          c.url() + '/runner',
          { enabled: true, revision: (await c.read()).fleet?.revision },
          owner,
        )
      ).status,
    ).toBe(200);
    expect((await postJson(c.url() + '/rotate-token', {}, owner)).status).toBe(
      200,
    );
    expect(await c.read()).not.toHaveProperty('fleet');
    expect((await c.report(other)).status).toBe(401);
    await gateway.close();
    gateway = await open();
    expect((await a.read()).fleet).toEqual({ enabled: true });
    expect((await a.report(body)).json).toEqual({ enabled: true });
    const revision = (await a.read()).fleet?.revision;
    expect(
      (await a.report({ ...body, resources: { ...body.resources, slots: 3 } }))
        .json,
    ).toEqual({ enabled: false });
    const stale = await update({ enabled: true, revision });
    expect(stale.status).toBe(409);
    expect((stale.json as { error: { code: string } }).error.code).toBe(
      'runner_changed',
    );
    const fresh = { enabled: true, revision: (await a.read()).fleet?.revision };
    expect((await update(fresh)).status).toBe(200);
    now += 30_001;
    expect((await update(fresh)).status).toBe(409);
    vi.advanceTimersByTime(10_000);
    // A backwards clock jump must not resurrect a swept revision.
    now -= 30_001;
    expect((await update(fresh)).status).toBe(409);
    expect((await update({ enabled: false })).json).toEqual({ enabled: false });
    await b.report(body);
    const takeover = () =>
      b
        .read()
        .then((node) =>
          postJson(
            b.url() + '/runner',
            { enabled: true, revision: node.fleet?.revision },
            owner,
          ),
        );
    expect((await takeover()).status).toBe(409);
    const enableCurrent = async () =>
      update({ enabled: true, revision: (await a.read()).fleet?.revision });
    // Neither an unfinished drain nor a clean report for a different pool
    // establishes that the original pool is safe to reassign.
    expect((await reportRunner({ state: 'draining' })).status).toBe(200);
    expect((await takeover()).status).toBe(409);
    const replacement = { repo: 'org/other', poolId: 'host-new' };
    expect((await reportRunner(replacement)).status).toBe(200);
    expect((await enableCurrent()).status).toBe(409);
    expect((await takeover()).status).toBe(409);
    expect((await reportStorage({ ...observe, risk: 'cleanup' })).status).toBe(
      200,
    );
    expect((await takeover()).status).toBe(409);
    expect((await a.report(body)).json).toEqual({ enabled: false });
    expect((await reportRunner(replacement)).json).toEqual({ enabled: false });
    expect((await enableCurrent()).json).toEqual({ enabled: true });
    expect((await takeover()).json).toEqual({ enabled: true });
    expect((await b.report(body)).json).toEqual({ enabled: true });
    expect((await reportRunner(replacement)).json).toEqual({ enabled: true });
    expect(
      (await postJson(b.url() + '/runner', { enabled: false }, owner)).status,
    ).toBe(200);
    expect((await b.report(body)).json).toEqual({ enabled: false });
    expect((await postJson(a.url() + '/revoke', {}, owner)).status).toBe(200);
    await b.report({ ...body, runner: { ...body.runner, ...replacement } });
    expect(await update(enable)).toMatchObject({
      status: 409,
      json: { error: { code: 'worker_revoked' } },
    });
    expect((await second.report(body)).json).toEqual({ enabled: true });
    await second.report(other);
    expect(
      (
        await postJson(
          second.url() + '/runner',
          { enabled: true, revision: (await second.read()).fleet?.revision },
          secondOwner,
        )
      ).status,
    ).toBe(409);
    expect((await takeover()).status).toBe(409);
    expect((await a.report(body)).status).toBe(401);
  } finally {
    await gateway.close();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  }
});

it('validates and projects runner job and budget metadata with rotation and rollback guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-fleet-jobs-'));
  let now = Date.now();
  let mono = now;
  const open = () =>
    createWorkerGateway({
      dbPath: join(dir, 'jobs.db'),
      managementToken: 'management',
      providerToken: 'provider',
      now: () => now,
      monotonic: () => mono,
    });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const gateway = await open();
  try {
    const owner = actorHeaders('tenant', 'alice', 'management');
    const base = () => gateway.publicUrl + '/v1/personal-workers';
    const enroll = async (headers = owner) => {
      const issued = await postJson(base() + '/enrollment-tokens', {}, headers);
      const { json, status } = await postJson(
        gateway.publicUrl + '/v1/worker/v1/enroll',
        { enrollmentToken: issued.json['enrollmentToken'] },
      );
      expect(status).toBe(200);
      const url = () => `${base()}/nodes/${json['nodeId']}`;
      const deviceHeaders = {
        Authorization: `Bearer ${json['deviceToken']}`,
      };
      return {
        url,
        headers: deviceHeaders,
        token: json['deviceToken'] as string,
        report: (body: unknown) =>
          postJson(
            gateway.publicUrl + '/v1/worker/v1/runner-report',
            body,
            deviceHeaders,
          ),
        read: async () =>
          (await fetch(url(), { headers })).json() as Promise<{
            fleet?: {
              revision: string;
              remainingMs?: number;
              enabled?: boolean;
              report?: {
                resources: {
                  busyRunners?: Array<Record<string, unknown>>;
                  budget?: Record<string, unknown>;
                  [key: string]: unknown;
                };
                runner: Record<string, unknown>;
              };
            };
          }>,
      };
    };
    const a = await enroll();
    const body = {
      resources: {
        cpuCount: 1,
        memoryBytes: 1024,
        freeDiskBytes: 0,
        slots: 2,
      },
      runner: {
        repo: 'team/code',
        poolId: 'ci',
        labels: ['x'],
        state: 'draining',
      },
    };
    const job = {
      id: 78,
      runId: 42,
      name: 'Linux',
      branch: 'fix/one',
      pr: 17,
      elapsedMs: 60000,
      validMs: 5000,
    };
    const busyRunners = [{ slot: 2, runnerId: 71, validMs: 9000, job }];
    const budget = {
      remaining: 0,
      windowMs: 60000,
      reset: true,
      cooldownMs: 75000,
      cleanupFailed: true,
    };
    const slotUsage = { busy: 1, idle: 0, failed: 0, unknown: 1, draining: 2 };
    const resources = { ...body.resources, slotUsage, busyRunners, budget };
    const sample = { sampledAt: now, resources, runner: body.runner };
    const sampleAt = now;
    expect((await a.report(sample)).status).toBe(200);
    const initial = await a.read();
    expect(initial.fleet?.report).toMatchObject({
      resources: { busyRunners, budget, slotUsage },
      runner: body.runner,
    });
    expect(
      (
        await a.report({
          ...sample,
          resources: {
            ...resources,
            busyRunners: [{ slot: 3, runnerId: 71, validMs: 1000 }],
            budget: { remaining: -1, windowMs: 1000, cooldownMs: 'secret' },
          },
        })
      ).status,
    ).toBe(200);
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners',
    );
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.budget.remaining',
    );
    expect(
      (
        await a.report({
          ...sample,
          resources: {
            ...resources,
            busyRunners: [
              {
                ...busyRunners[0],
                job: { ...job, url: 'secret', steps: ['secret'] },
              },
            ],
            budget: { ...budget, stderr: 'secret' },
          },
        })
      ).status,
    ).toBe(200);
    expect(JSON.stringify(await a.read())).not.toContain('secret');
    for (const headers of [
      actorHeaders('tenant', 'bob', 'management'),
      actorHeaders('other', 'alice', 'management'),
    ]) {
      expect((await fetch(a.url(), { headers })).status).toBe(404);
    }
    now = sampleAt + 2500;
    const refreshed = await a.read();
    expect(refreshed.fleet?.remainingMs).toBe(27500);
    expect(
      refreshed.fleet?.report?.resources.busyRunners?.[0]?.['job'],
    ).toMatchObject({
      elapsedMs: 60000,
    });
    now += 2500;
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners.0.job',
    );
    await a.report({ ...sample, sampledAt: now - 5000 });
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners.0.job',
    );
    expect(await a.read()).toHaveProperty(
      'fleet.report.resources.busyRunners.0.runnerId',
      71,
    );
    await a.report({ ...sample, sampledAt: now - 10000 });
    expect(await a.read()).not.toHaveProperty(
      'fleet.report.resources.busyRunners',
    );
    expect(await a.read()).toMatchObject({
      fleet: {
        report: {
          resources: {
            budget: { windowMs: 50000, cooldownMs: 65000 },
          },
        },
      },
    });
    const d = await enroll();
    const staleBody = JSON.stringify(body);
    const slow = httpRequest(
      gateway.publicUrl + '/v1/worker/v1/runner-report',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(staleBody),
        },
      },
    );
    const staleResponse = new Promise<{
      status: number;
      json: Record<string, unknown>;
    }>((resolve, reject) => {
      slow.on('response', (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            json: JSON.parse(text) as Record<string, unknown>,
          }),
        );
      });
      slow.on('error', reject);
    });
    slow.write(staleBody.slice(0, 5));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const rotated = await postJson(d.url() + '/rotate-token', {}, owner);
    expect(rotated.status).toBe(200);
    const nextToken = rotated.json['deviceToken'] as string;
    const nextReport = (payload: unknown) =>
      postJson(gateway.publicUrl + '/v1/worker/v1/runner-report', payload, {
        Authorization: `Bearer ${nextToken}`,
      });
    const freshBody = { ...body, runner: { ...body.runner, poolId: 'host-d' } };
    expect((await nextReport(freshBody)).json).toEqual({ enabled: false });
    const freshNode = await d.read();
    expect(
      (
        await postJson(
          d.url() + '/runner',
          { enabled: true, revision: freshNode.fleet?.revision },
          owner,
        )
      ).status,
    ).toBe(200);
    slow.end(staleBody.slice(5));
    const stale = await staleResponse;
    expect(stale.status).toBe(401);
    expect((stale.json['error'] as { code?: string } | undefined)?.code).toBe(
      'worker_token_revoked',
    );
    expect((await nextReport(freshBody)).json).toEqual({ enabled: true });
    const e = await enroll();
    const expiryBody = {
      ...body,
      runner: { ...body.runner, poolId: 'host-e' },
    };
    expect((await e.report(expiryBody)).json).toEqual({ enabled: false });
    const expiryRevision = (await e.read()).fleet?.revision;
    now += 30_001;
    expect(await e.read()).not.toHaveProperty('fleet');
    now -= 15_000;
    expect(await e.read()).not.toHaveProperty('fleet');
    expect(
      (
        await postJson(
          e.url() + '/runner',
          { enabled: true, revision: expiryRevision },
          owner,
        )
      ).status,
    ).toBe(409);
    const g = await enroll();
    const rollbackNow = now + 100_000;
    now = rollbackNow;
    mono = rollbackNow;
    const rollbackBody = {
      sampledAt: rollbackNow,
      resources: {
        cpuCount: 1,
        memoryBytes: 1024,
        freeDiskBytes: 0,
        slots: 2,
        slotUsage: { busy: 1, idle: 1, failed: 0, unknown: 0, draining: 0 },
        busyRunners: [{ slot: 2, runnerId: 71, validMs: 9000, job }],
        budget: {
          remaining: 3,
          windowMs: 60_000,
          reset: true,
          cooldownMs: 90_000,
        },
      },
      runner: { ...body.runner, poolId: 'host-g', state: 'running' },
    };
    expect((await g.report(rollbackBody)).status).toBe(200);
    expect((await g.read()).fleet).toMatchObject({
      remainingMs: 30_000,
      report: {
        resources: {
          busyRunners: [{ job: { id: 78 } }],
          budget: { remaining: 3 },
        },
      },
    });
    mono = rollbackNow + 7000;
    const rolledBack = await g.read();
    expect(rolledBack.fleet?.remainingMs).toBe(23_000);
    expect(
      rolledBack.fleet?.report?.resources.busyRunners?.[0]?.['job'],
    ).toBeUndefined();
    expect(
      rolledBack.fleet?.report?.resources.busyRunners?.[0]?.['runnerId'],
    ).toBe(71);
  } finally {
    await gateway.close();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  }
});
