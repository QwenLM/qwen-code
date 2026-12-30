/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createWorkerGateway } from './gateway-server.js';
import { actorHeaders, postJson } from './test-helpers.js';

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
        report: (body: unknown) =>
          postJson(
            gateway.publicUrl + '/v1/worker/v1/runner-report',
            body,
            deviceHeaders,
          ),
        read: async () =>
          (await fetch(url(), { headers })).json() as Promise<{
            fleet?: { revision: string; remainingMs?: number };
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
    const malformed = await fetch(
      gateway.publicUrl + '/v1/worker/v1/runner-report',
      {
        method: 'POST',
        body: '{',
      },
    );
    expect(malformed.status).toBe(401);
    const malformedAuthenticated = await fetch(
      gateway.publicUrl + '/v1/worker/v1/runner-report',
      {
        method: 'POST',
        headers: { ...a.headers, 'content-type': 'application/json' },
        body: '{',
      },
    );
    expect(malformedAuthenticated.status).toBe(400);
    const oversizedAuthenticated = await fetch(
      gateway.publicUrl + '/v1/worker/v1/runner-report',
      {
        method: 'POST',
        headers: { ...a.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, padding: 'x'.repeat(8192) }),
      },
    );
    expect(oversizedAuthenticated.status).toBe(413);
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
      { poolId: 'host/a' },
      { labels: [] },
      { labels: [{}] },
      { labels: ['a'.repeat(64)] },
      { labels: [...labels, 'extra'] },
      { state: 'unknown' },
    ]) {
      expect((await reportRunner(invalid)).status).toBe(400);
    }
    expect((await reportRunner({ labels })).status).toBe(200);
    expect((await a.report(body)).json).toEqual({ enabled: false });
    const node = await a.read();
    const resources = measurements.valid;
    const sample = { resources, runner: { ...body.runner, state: 'draining' } };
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
    now = sampleAt + 2500;
    expect(await a.read()).not.toHaveProperty('fleet');
    expect((await a.report(sample)).status).toBe(200);
    const refreshed = await a.read();
    expect(refreshed).toMatchObject({
      fleet: { remainingMs: 30_000, report: sample },
    });
    expect(node).toMatchObject({
      online: false,
      fleet: { enabled: false, report: body },
    });
    const enable = { enabled: true, revision: refreshed.fleet?.revision };
    now += 10_000;
    vi.advanceTimersByTime(10_000);
    expect((await a.read()).fleet?.revision).toBe(enable.revision);
    expect((await a.report(body)).json).toEqual({ enabled: false });
    expect((await a.read()).fleet?.revision).toBe(enable.revision);
    const update = (data: unknown, headers = owner) =>
      postJson(a.url() + '/runner', data, headers);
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
    expect(
      await postJson(
        b.url() + '/runner',
        { enabled: true, revision: (await b.read()).fleet?.revision },
        owner,
      ),
    ).toMatchObject({
      status: 409,
      json: {
        error: {
          code: 'runner_pool_unavailable',
          message: expect.stringMatching(/permanently binds.*new pool ID/s),
        },
      },
    });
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
    expect((await update({ enabled: true, revision })).status).toBe(409);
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
    expect((await a.report(body)).json).toEqual({ enabled: false });
    expect(
      (
        await update({
          enabled: true,
          revision: (await a.read()).fleet?.revision,
        })
      ).status,
    ).toBe(200);
    expect((await postJson(a.url() + '/revoke', {}, owner)).status).toBe(200);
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
