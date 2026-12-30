/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runFleet } from './fleet.mjs';
import { createManager } from './manager.mjs';
import { managerFixture } from './manager-test-fixture.mjs';

const config = {
  repo: 'owner/repo',
  poolId: 'local',
  labels: ['self-hosted'],
  slots: 2,
  stateDir: tmpdir(),
  image: 'local-only',
};
const worker = {
  version: 1,
  nodeId: 'node',
  serverUrl: 'https://gateway.example/base/',
  deviceToken: 'device_secret',
};

function fixture(cleanup = async () => {}, options = {}) {
  const shutdown = new AbortController();
  const events = [];
  const requests = [];
  const managers = [];
  const run = (responses, wait = async () => {}) =>
    runFleet(config, worker, shutdown.signal, {
      ...options,
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager(localConfig, { fleetNodeId }) {
        assert.equal(localConfig, config);
        assert.equal(fleetNodeId, worker.nodeId);
        const { promise, resolve, reject } = Promise.withResolvers();
        let retired = false;
        let running = false;
        return {
          start(options) {
            if (options?.cleanupOnly)
              return cleanup().catch((error) => {
                retired = true;
                throw error;
              });
            if (retired) events.push('reused retired manager');
            managers.push({ resolve, reject });
            running = true;
            events.push('start');
            return promise;
          },
          stop() {
            retired = true;
            if (running) events.push('stop');
            running = false;
            if (shutdown.signal.aborted) resolve();
          },
        };
      },
      async request(url, options) {
        requests.push({ url, ...options });
        const reply = responses.shift();
        return typeof reply === 'function'
          ? reply(options)
          : Response.json({ enabled: reply });
      },
      async wait(ms) {
        assert.ok(ms > 0 && ms <= 10_000);
        await wait();
        if (!responses.length) shutdown.abort();
      },
    });
  return { shutdown, requests, events, managers, run };
}

test('reports R9 resources and slot usage with local capacity only', async () => {
  const f = fixture();
  await f.run([
    false,
    true,
    true,
    false,
    true,
    () => {
      f.managers[0].resolve();
      return Response.json({ enabled: true });
    },
    true,
  ]);
  const first = f.requests[0];
  assert.equal(
    first.url.href,
    'https://gateway.example/base/v1/worker/v1/runner-report',
  );
  assert.equal(first.headers.Authorization, 'Bearer device_secret');
  const body = JSON.parse(first.body);
  assert.deepEqual(body.runner, {
    repo: config.repo,
    poolId: config.poolId,
    labels: config.labels,
    state: 'stopped',
  });
  assert.equal(body.resources.slots, 2);
  assert.equal(body.resources.diskBytes, 10 * 4096);
  assert.equal(body.resources.cpuUsagePercent, undefined);
  if (body.resources.availableMemoryBytes !== undefined)
    assert.equal(
      body.resources.availableMemoryBytes + body.resources.usedMemoryBytes,
      body.resources.memoryBytes,
    );
  const samples = f.requests.map(
    ({ body }) => JSON.parse(body).resources.slotUsage,
  );
  assert.equal(samples[0].idle, 2);
  assert.equal(samples[2].unknown, 2);
  assert.equal(samples[4].draining, 2);
  assert.ok(body.resources.cpuCount > 0 && body.resources.memoryBytes > 0);
  assert.equal(body.resources.freeDiskBytes, 3 * 4096);
  assert.doesNotMatch(first.body, /device_secret|local-only/);
  assert.deepEqual(
    f.requests.map(({ body }) => JSON.parse(body).runner.state),
    [
      'stopped',
      'stopped',
      'running',
      'running',
      'draining',
      'draining',
      'stopped',
    ],
  );
  assert.deepEqual(f.events, ['start', 'stop', 'start', 'stop']);
  assert.equal(f.managers.length, 2);
});
