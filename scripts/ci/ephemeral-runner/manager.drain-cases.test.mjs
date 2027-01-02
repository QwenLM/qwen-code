/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

async function drainHarness(t) {
  const f = await managerFixture(t);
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

test('a stale-window rate-limited retirement backs off instead of polling', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  t.mock.method(Math, 'random', () => 0);
  const deleteTimes = [];
  let manager;
  const command = async (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    if (program === 'docker' && args[0] === 'top') return '';
    if (
      program === 'gh' &&
      args.some((arg) => arg.includes('generate-jitconfig'))
    ) {
      const result = await f.command(program, args, options);
      return `HTTP/2 201 Created\nX-RateLimit-Remaining: 5\nX-RateLimit-Reset: 1007\n\n${result}`;
    }
    if (program === 'gh' && args.includes('DELETE')) {
      deleteTimes.push(clock.now);
      if (deleteTimes.length === 1) {
        clock.now += 3000;
        throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
          status: 429,
          retry: 60,
          reset: 1007,
        });
      }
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
  assert.equal(deleteTimes.length, 2);
  assert.ok(
    deleteTimes[1] - deleteTimes[0] >= 20_000,
    `stale rate-limited retirement retried after ${deleteTimes[1] - deleteTimes[0]}ms`,
  );
});

test('a retirement Retry-After refusal retries at its exact deadline', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  t.mock.method(Math, 'random', () => 0);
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
        throw Object.assign(new Error('refused'), {
          status: 429,
          retry: 60,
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
  assert.equal(deleteTimes.length, 2);
  assert.equal(deleteTimes[1] - deleteTimes[0], 65_000);
});
