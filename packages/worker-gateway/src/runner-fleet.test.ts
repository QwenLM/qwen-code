/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createWorkerGateway } from './gateway-server.js';
import { actorHeaders, postJson } from './test-helpers.js';

it('binds runner grants to a fresh, owned configuration without claiming workspace presence', async () => {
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
      const auth = { Authorization: `Bearer ${json['deviceToken']}` };
      return {
        url,
        auth,
        report: (body: unknown) =>
          postJson(
            gateway.publicUrl + '/v1/worker/v1/runner-report',
            body,
            auth,
          ),
        read: async () =>
          (await fetch(url(), { headers })).json() as Promise<{
            fleet?: { revision: string };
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
    const malformedReport = (headers = {}) =>
      fetch(gateway.publicUrl + '/v1/worker/v1/runner-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: '{',
      });
    const anonymous = await malformedReport();
    expect(anonymous.status).toBe(401);
    await anonymous.body?.cancel();
    const malformed = await malformedReport(a.auth);
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({
      error: { code: 'invalid_json' },
    });
    expect(
      (await a.report({ ...body, resources: { ...body.resources, slots: 65 } }))
        .status,
    ).toBe(400);
    const labels = Array.from({ length: 100 }, (_, i) => `label-${i}`);
    const reportRunner = (runner: Record<string, unknown>) =>
      a.report({ ...body, runner: { ...body.runner, ...runner } });
    for (const invalid of [
      { repo: 'org/repo/sub' },
      { repo: `org/${'x'.repeat(101)}` },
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
    expect(node).toMatchObject({
      online: false,
      fleet: { enabled: false, report: body },
    });
    const enable = { enabled: true, revision: node.fleet?.revision };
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
    expect((await update({ ...enable, enabled: 'false' })).status).toBe(400);
    expect((await update(enable)).json).toEqual({ enabled: true });
    for (const state of ['running', 'draining']) {
      const report = {
        resources: { ...body.resources, freeDiskBytes: 0 },
        runner: { ...body.runner, state },
      };
      expect(await a.report(report)).toMatchObject({
        status: 200,
        json: { enabled: true },
      });
      expect((await a.read()).fleet).toEqual({ ...enable, report });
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
    await a.report(body);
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
      json: { error: { code: 'runner_pool_unavailable' } },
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
    expect(await update(enable)).toMatchObject({
      status: 409,
      json: { error: { code: 'runner_changed' } },
    });
    expect((await a.report(body)).json).toEqual({ enabled: true });
    for (const change of [
      { repo: 'org/other' },
      { poolId: 'other-pool' },
      { labels: ['qwen-managed', 'linux'] },
    ]) {
      const previous = (await a.read()).fleet?.revision;
      expect(await reportRunner(change)).toMatchObject({
        status: 200,
        json: { enabled: false },
      });
      expect((await update({ enabled: true, revision: previous })).status).toBe(
        409,
      );
      // Reverting the configuration must not resurrect a revoked grant.
      expect((await a.report(body)).json).toEqual({ enabled: false });
      const current = (await a.read()).fleet?.revision;
      expect((await update({ enabled: true, revision: current })).json).toEqual(
        {
          enabled: true,
        },
      );
    }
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
    const unavailable = {
      status: 409,
      json: { error: { code: 'runner_pool_unavailable' } },
    };
    expect(await takeover()).toMatchObject(unavailable);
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
    expect(await takeover()).toMatchObject(unavailable);
    expect((await a.report(body)).status).toBe(401);
    const replacement = await enroll();
    await replacement.report({
      ...body,
      runner: { ...body.runner, poolId: 'replacement' },
    });
    const revisionAfterRevoke = (await replacement.read()).fleet?.revision;
    const result = await postJson(
      replacement.url() + '/runner',
      { enabled: true, revision: revisionAfterRevoke },
      owner,
    );
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ enabled: true });
  } finally {
    await gateway.close();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  }
});
