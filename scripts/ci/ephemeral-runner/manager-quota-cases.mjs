/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

test('a paused GitHub budget does not log a runner health watchdog alert', async (t) => {
  const f = await managerFixture(t);
  let now = 0;
  let finish;
  const quota = {};
  let alerts = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'log', (message) => {
    if (message.includes('WATCHDOG ALERT')) alerts += 1;
  });
  const command = async (program, args, options) => {
    if (program === 'docker' && args[0] === 'wait')
      return new Promise((resolve) => {
        finish = resolve;
      });
    const result = await f.command(program, args, options);
    if (
      program === 'gh' &&
      args.some((arg) => arg.includes('generate-jitconfig'))
    ) {
      quota.left = 2;
      quota.resetAt = now + 60_000;
    }
    return result;
  };
  await createManager(f.config, {
    command,
    quota,
    sleep: async (ms) => {
      now += ms;
      if (now >= 6000) finish('0\n');
    },
  }).cycle(1);
  assert.equal(alerts, 0);
});
