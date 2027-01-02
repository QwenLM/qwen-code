import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { command, createManager } from './manager.mjs';

async function retryOnce(t, status, headers, reason, random = 0) {
  const f = await managerFixture(t);
  const attempts = [];
  const alerts = [];
  const logs = [];
  let elapsed = 0;
  t.mock.method(Date, 'now', () => 1_000_000 + elapsed);
  t.mock.method(Math, 'random', () => random);
  t.mock.method(console, 'log', (line) => {
    logs.push(line);
    if (line.includes('STALL ALERT')) alerts.push(elapsed);
  });
  await writeFile(
    join(f.config.stateDir, 'gh'),
    '#!/bin/sh\nprintf "%s" "$RESPONSE"\nprintf "%s" "$ERR" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 10 },
    {
      async command(program, args, options) {
        if (program === 'gh' && args.includes('POST')) {
          attempts.push(elapsed);
          if (attempts.length === 1) {
            assert.ok(args.includes('--include'));
            return command('gh', args, {
              env: {
                PATH: f.config.stateDir,
                RESPONSE: `HTTP/2 ${status}\r\n${headers}\r\n\r\n`,
                ERR: `gh: ${reason}. fixture-private-detail (HTTP ${status})\n`,
              },
            });
          }
        }
        if (args[0] === 'start') manager.stop();
        return f.command(program, args, options);
      },
      async sleep(ms) {
        elapsed += ms;
        if (elapsed > 450_000) manager.stop();
      },
    },
  );
  await manager.start();
  assert.doesNotMatch(logs.join(' '), /fixture-private-detail/);
  return { attempts, alerts, logs: logs.join(' ') };
}

test('resumes a registration after Retry-After without a false stall alert', async (t) => {
  const { attempts, alerts } = await retryOnce(
    t,
    429,
    'Retry-After: 60',
    'Too Many Requests',
  );
  assert.deepEqual(attempts, [0, 60000]);
  assert.deepEqual(alerts, []);
});

test('spreads retries after a shared quota reset', async (t) => {
  const { attempts } = await retryOnce(
    t,
    403,
    'X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1090',
    'Forbidden',
    0.5,
  );
  assert.deepEqual(attempts, [0, 92500]);
});

test('caps the spread after a long Retry-After', async (t) => {
  const { attempts } = await retryOnce(
    t,
    429,
    'Retry-After: 400',
    'Too Many Requests',
    0.5,
  );
  assert.deepEqual(attempts, [0, 402500]);
});

test('recognizes a permission refusal without logging arbitrary response text', async (t) => {
  const { attempts, logs } = await retryOnce(
    t,
    403,
    'X-RateLimit-Remaining: 42',
    'You must have repository read permissions or have the repository runners fine-grained permission',
  );
  assert.deepEqual(attempts, [0, 5000]);
  assert.match(logs, /registration permission denied/);
});

test('does not diagnose an unknown 403 as a permission error', async (t) => {
  const { attempts, logs } = await retryOnce(
    t,
    403,
    'Content-Type: text/plain',
    'Forbidden by proxy',
  );
  assert.deepEqual(attempts, [0, 5000]);
  assert.doesNotMatch(logs, /registration permission denied/);
});

test('does not diagnose a recognized message during a quota cooldown', async (t) => {
  const { attempts, logs } = await retryOnce(
    t,
    403,
    'Retry-After: 60',
    'Resource not accessible by integration',
  );
  assert.deepEqual(attempts, [0, 60000]);
  assert.doesNotMatch(logs, /registration permission denied/);
});
