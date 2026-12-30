/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { runFleet } from './fleet.mjs';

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

test(
  'disabled reports during drain do not stop cleanup-only reconciliation',
  { timeout: 5000 },
  async () => {
    const shutdown = new AbortController();
    const events = [];
    let generations = 0;
    let reports = 0;
    let cleanupResolve;
    const cleanupStarted = Promise.withResolvers();
    await runFleet(config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager() {
        const index = ++generations;
        let resolveRunning;
        return {
          start(options) {
            if (options?.cleanupOnly) {
              events.push(`cleanup${index}`);
              if (index === 2) {
                cleanupStarted.resolve();
                return new Promise((resolve) => {
                  cleanupResolve = resolve;
                });
              }
              return Promise.resolve();
            }
            events.push(`run${index}`);
            return new Promise((resolve) => {
              resolveRunning = resolve;
            });
          },
          stop() {
            events.push(`stop${index}`);
            resolveRunning?.();
          },
        };
      },
      async request() {
        reports++;
        if (reports === 1) return Response.json({ enabled: true });
        if (reports === 4) shutdown.abort();
        return Response.json({ enabled: false });
      },
      async wait() {
        if (reports === 3) {
          await cleanupStarted.promise;
          cleanupResolve();
        }
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    assert.ok(events.includes('stop1'));
    assert.ok(events.includes('cleanup2'));
    assert.ok(!events.includes('stop2'));
  },
);

test(
  'SIGTERM stops an in-flight cleanup-only reconciliation',
  { timeout: 5000 },
  async (t) => {
    const shutdown = new AbortController();
    const events = [];
    const sharedRejected = [];
    const errors = t.mock.method(console, 'error', () => {});
    let cleanups = 0;
    let rejectCleanup;
    await runFleet(config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager(_localConfig, { knownRejected }) {
        sharedRejected.push(knownRejected);
        return {
          start(options) {
            if (options?.cleanupOnly) {
              cleanups++;
              if (cleanups === 1) {
                setTimeout(() => shutdown.abort(), 0);
                return new Promise((_, reject) => {
                  rejectCleanup = reject;
                });
              }
              return Promise.resolve();
            }
            return new Promise(() => {});
          },
          stop() {
            events.push('stop');
            rejectCleanup?.(
              Object.assign(new Error('Manager shutdown deadline elapsed'), {
                shutdownInterrupted: true,
              }),
            );
          },
        };
      },
      request() {
        throw new Error('no report expected');
      },
      wait: async () => {},
    });
    assert.equal(cleanups, 2);
    assert.deepEqual(events, ['stop']);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(sharedRejected.length, 2);
    assert.ok(sharedRejected[0] instanceof Map);
    assert.equal(sharedRejected[0], sharedRejected[1]);
  },
);

test(
  'aborted cleanup failures other than shutdown interrupts are logged',
  { timeout: 5000 },
  async (t) => {
    const shutdown = new AbortController();
    const errors = t.mock.method(console, 'error', () => {});
    let cleanups = 0;
    await runFleet(config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager() {
        return {
          start(options) {
            if (options?.cleanupOnly) {
              cleanups++;
              if (cleanups === 1) {
                shutdown.abort();
                return Promise.reject(new Error('slot remains'));
              }
              return Promise.resolve();
            }
            return new Promise(() => {});
          },
          stop() {},
        };
      },
      request() {
        throw new Error('no report expected');
      },
      wait: async () => {},
    });
    assert.equal(cleanups, 2);
    assert.ok(
      errors.mock.calls.some((call) =>
        String(call.arguments[0]).includes('cleanup failed'),
      ),
    );
  },
);

test(
  'mixed quota pause and cleanup error logs both',
  { timeout: 5000 },
  async (t) => {
    const shutdown = new AbortController();
    const logs = t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    let cleanups = 0;
    await runFleet(config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager() {
        return {
          start(options) {
            if (options?.cleanupOnly) {
              cleanups++;
              if (cleanups === 1) {
                shutdown.abort();
                return Promise.reject(
                  Object.assign(new Error('real cleanup failure'), {
                    retryAt: Date.now() + 60000,
                    quotaPaused: true,
                  }),
                );
              }
              return Promise.resolve();
            }
            return new Promise(() => {});
          },
          stop() {},
        };
      },
      request() {
        throw new Error('no report expected');
      },
      wait: async () => {},
    });
    assert.equal(cleanups, 2);
    assert.ok(
      logs.mock.calls.some((call) =>
        String(call.arguments[0]).includes('cleanup paused by GitHub quota'),
      ),
    );
    assert.ok(
      errors.mock.calls.some((call) =>
        String(call.arguments[0]).includes('cleanup failed'),
      ),
    );
  },
);
