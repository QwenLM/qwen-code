/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture as fixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

async function drainHarness(t) {
  const f = await fixture(t);
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const clock = { now: 1_000_000 };
  t.mock.method(Date, 'now', () => clock.now);
  return { f, clock };
}

for (const status of [403, 404])
  test(`a ${status} retirement backs off instead of using the poll cadence`, async (t) => {
    const { f, clock } = await drainHarness(t);
    f.config.drainTimeoutSeconds = 600;
    f.setRejectFirstDelete(status);
    const deleteTimes = [];
    let manager;
    const command = (program, args, options) => {
      if (program === 'docker' && args[0] === 'start') manager.stop();
      if (program === 'docker' && args[0] === 'wait')
        return new Promise(() => {});
      if (program === 'docker' && args[0] === 'top') return '';
      if (program === 'gh' && args.includes('DELETE'))
        deleteTimes.push(clock.now);
      return f.command(program, args, options);
    };
    manager = createManager(f.config, {
      command,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    await manager.start();
    assert.equal(
      deleteTimes.length,
      2,
      'the gate is retried after the refusal',
    );
    const gap = deleteTimes[1] - deleteTimes[0];
    assert.ok(
      gap >= 20_000,
      `a ${status} retirement must back off, but retried after ${gap}ms`,
    );
  });

test('a stale 429 with zero Retry-After still uses the drain backoff', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  const deleteTimes = [];
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    if (program === 'docker' && args[0] === 'top') return '';
    if (program === 'gh' && args.includes('DELETE')) {
      deleteTimes.push(clock.now);
      if (deleteTimes.length === 1)
        throw Object.assign(new Error('stale limit'), {
          status: 429,
          remaining: 0,
          reset: clock.now / 1000 - 100,
          retry: 0,
        });
    }
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
  await manager.start();
  assert.equal(deleteTimes.length, 2, 'the gate is retried after the refusal');
  assert.ok(deleteTimes[1] - deleteTimes[0] >= 20_000);
});

test('an explicit retirement retryAt is honored', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  const deleteTimes = [];
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    if (program === 'docker' && args[0] === 'top') return '';
    if (program === 'gh' && args.includes('DELETE')) {
      deleteTimes.push(clock.now);
      if (deleteTimes.length === 1)
        throw Object.assign(new Error('temporary refusal'), {
          status: 503,
          retryAt: clock.now + 90_000,
        });
    }
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
  await manager.start();
  assert.equal(deleteTimes.length, 2, 'the gate is retried after the refusal');
  assert.ok(deleteTimes[1] - deleteTimes[0] >= 90_000);
});
