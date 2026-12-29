/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForManagedRuntimeAsset } from '../managed-runtime-release.js';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const bytes = Buffer.concat([
  Buffer.from('504b0304', 'hex'),
  Buffer.from('release JAR fixture'),
]);

let temporary;
let jar;

beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-release-wait-'));
  jar = path.join(temporary, 'server.jar');
  fs.writeFileSync(jar, bytes);
});

afterEach(() => {
  fs.rmSync(temporary, { recursive: true, force: true });
});

describe('waitForManagedRuntimeAsset', () => {
  it('retries HTTP 404 with capped backoff until the published bytes match', async () => {
    let now = 1_000;
    const sleeps = [];
    const logs = [];
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls <= 4) return new Response('', { status: 404 });
      return new Response(bytes);
    });
    const result = await waitForManagedRuntimeAsset(
      'https://example.com/server.jar',
      jar,
      {
        waitSeconds: 60,
        fetchImpl,
        nowImpl: () => now,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        logger: (line) => logs.push(line),
      },
    );
    expect(result).toBe('present');
    expect(calls).toBe(5);
    expect(sleeps).toEqual([2_000, 4_000, 8_000, 15_000]);
    expect(logs).toHaveLength(4);
    expect(logs[0]).toContain('https://example.com/server.jar');
    expect(logs[0]).toContain('HTTP 404');
  });

  it('clamps the final retry sleep to the deadline and reports the URL on timeout', async () => {
    let now = 0;
    const sleeps = [];
    let calls = 0;
    await expect(
      waitForManagedRuntimeAsset('https://example.com/server.jar', jar, {
        waitSeconds: 5,
        fetchImpl: async () => {
          calls += 1;
          return new Response('', { status: 404 });
        },
        nowImpl: () => now,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        logger: () => {},
      }),
    ).rejects.toThrow(
      'Release artifact not available (HTTP 404) at https://example.com/server.jar after waiting 5s.',
    );
    expect(sleeps).toEqual([2_000, 3_000]);
    expect(calls).toBe(3);
  });

  it.each([
    [
      'different bytes',
      async () => new Response(Buffer.alloc(bytes.length, 1)),
      'refusing overwrite',
    ],
    ['HTTP 403', async () => new Response('', { status: 403 }), 'HTTP 403'],
    ['HTTP 500', async () => new Response('', { status: 500 }), 'HTTP 500'],
    [
      'network error',
      async () => {
        throw new Error('network unavailable');
      },
      'network unavailable',
    ],
  ])(
    'fails immediately without retrying on %s',
    async (_label, fetchImpl, expected) => {
      const sleepImpl = vi.fn();
      await expect(
        waitForManagedRuntimeAsset('https://example.com/server.jar', jar, {
          waitSeconds: 30,
          fetchImpl,
          sleepImpl,
          logger: () => {},
        }),
      ).rejects.toThrow(expected);
      expect(sleepImpl).not.toHaveBeenCalled();
    },
  );

  it('stops immediately without another retry if a 404 is followed by mismatched bytes', async () => {
    let now = 0;
    const sleeps = [];
    let calls = 0;
    await expect(
      waitForManagedRuntimeAsset('https://example.com/server.jar', jar, {
        waitSeconds: 30,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) return new Response('', { status: 404 });
          return new Response(Buffer.alloc(bytes.length, 1));
        },
        nowImpl: () => now,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        logger: () => {},
      }),
    ).rejects.toThrow('refusing overwrite');
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2_000]);
  });

  it('still runs one final check after timer overshoot past the deadline and never sleeps with negative delay', async () => {
    let now = 0;
    const sleeps = [];
    let calls = 0;
    await expect(
      waitForManagedRuntimeAsset('https://example.com/server.jar', jar, {
        waitSeconds: 5,
        fetchImpl: async () => {
          calls += 1;
          return new Response('', { status: 404 });
        },
        nowImpl: () => now,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          now += ms + 7;
        },
        logger: () => {},
      }),
    ).rejects.toThrow(
      'Release artifact not available (HTTP 404) at https://example.com/server.jar after waiting 5s.',
    );
    expect(sleeps).toEqual([2_000, 2_993]);
    expect(calls).toBe(3);
  });

  it('aborts without sleeping when the initial 404 already exhausts the wait budget', async () => {
    let now = 0;
    const sleepImpl = vi.fn();
    await expect(
      waitForManagedRuntimeAsset('https://example.com/server.jar', jar, {
        waitSeconds: 5,
        fetchImpl: async () => {
          now += 5_100;
          return new Response('', { status: 404 });
        },
        nowImpl: () => now,
        sleepImpl,
        logger: () => {},
      }),
    ).rejects.toThrow('after waiting 5s.');
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it('strips line breaks from logged and thrown URLs to prevent workflow command injection', async () => {
    let now = 0;
    const logs = [];
    await expect(
      waitForManagedRuntimeAsset(
        'https://example.com/server.jar\n::error::forged',
        jar,
        {
          waitSeconds: 2,
          fetchImpl: async () => new Response('', { status: 404 }),
          nowImpl: () => now,
          sleepImpl: async (ms) => {
            now += ms;
          },
          logger: (line) => logs.push(line),
        },
      ),
    ).rejects.toThrow(
      'Release artifact not available (HTTP 404) at https://example.com/server.jar::error::forged after waiting 2s.',
    );
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toMatch(/[\r\n]/);
  });

  it('documents wait-seconds deadline behavior distinctly in --help output', () => {
    const script = path.join(root, 'scripts/managed-runtime-release.js');
    const result = spawnSync(process.execPath, [script, '--help'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'Verify without replacing: --check-url HTTPS_URL --file PATH (prints present or missing).',
    );
    expect(result.stdout).toContain('--wait-seconds SECONDS');
    expect(result.stdout).toContain('per-URL backoff window');
    expect(result.stdout).toContain('exits non-zero');
  });

  it.each([0, -1, 1.5, 601, Number.NaN])(
    'rejects invalid waitSeconds %s',
    async (waitSeconds) => {
      const fetchImpl = vi.fn();
      await expect(
        waitForManagedRuntimeAsset('https://example.com/server.jar', jar, {
          waitSeconds,
          fetchImpl,
        }),
      ).rejects.toThrow('--wait-seconds');
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('rejects invalid CLI --wait-seconds values and disallowed combinations', () => {
    const script = path.join(root, 'scripts/managed-runtime-release.js');
    for (const args of [
      [
        '--check-url',
        'https://example.com/server.jar',
        '--file',
        jar,
        '--wait-seconds',
        '0',
      ],
      [
        '--check-url',
        'https://example.com/server.jar',
        '--file',
        jar,
        '--wait-seconds',
        '601',
      ],
      [
        '--check-url',
        'https://example.com/server.jar',
        '--file',
        jar,
        '--wait-seconds',
        '10s',
      ],
      [
        '--check-oss',
        'oss://bucket/server.jar',
        '--config',
        'cfg',
        '--file',
        jar,
        '--wait-seconds',
        '5',
      ],
      [
        '--jar',
        jar,
        '--version',
        '0.25.4',
        '--out-dir',
        path.join(temporary, 'out'),
        '--wait-seconds',
        '5',
      ],
    ]) {
      const result = spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(result.stderr).not.toBe('');
    }
  });
});
