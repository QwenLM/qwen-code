/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { runPlatformGroup } from '../run-platform-ci-group.js';

describe('macOS and Windows CI groups', () => {
  it('includes newly added workspace suites without duplicating heavy groups', () => {
    const spawn = vi
      .fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({
          '@qwen-code/qwen-code': 'vitest run',
          '@qwen-code/serve': 'vitest run',
          '@qwen-code/qwen-code-core': 'vitest run',
          '@qwen-code/web-shell': 'vitest run',
          '@qwen-code/new-package': 'vitest run',
          '@qwen-code/sdk': 'npm run typecheck && vitest run',
          '@qwen-code/no-tests': {},
        }),
      })
      .mockReturnValueOnce({ status: 7 });

    expect(runPlatformGroup('rest', '', spawn)).toBe(7);
    expect(spawn.mock.calls[1][1]).toEqual([
      'run',
      'test:ci',
      '--workspace=@qwen-code/new-package',
      '--workspace=@qwen-code/sdk',
    ]);
  });

  it('shards the heavy groups by workspace path and keeps their heap cap', () => {
    for (const [group, shard, script] of [
      ['cli', '2/2', 'test'],
      ['serve', '3/3', 'test:ci'],
      ['core', '1/2', 'test:ci'],
      ['web-shell', '1/2', 'test:ci'],
    ]) {
      const spawn = vi.fn().mockReturnValue({ status: 0 });
      expect(runPlatformGroup(group, shard, spawn)).toBe(0);
      // Without the bare '--', npm consumes --shard itself and every leg
      // re-runs the whole workspace suite — the overrun this split removes.
      expect(spawn.mock.calls[0][1]).toEqual([
        'run',
        script,
        `--workspace=packages/${group}`,
        '--',
        `--shard=${shard}`,
      ]);
      expect(spawn.mock.calls[0][2].env.NODE_OPTIONS).toBe(
        '--max-old-space-size=3072',
      );
    }
  });

  it('runs the CLI suite past its first failure', () => {
    // The cli group runs `test`, which has to stay test:ci without the bail.
    const { scripts } = JSON.parse(
      readFileSync('packages/cli/package.json', 'utf8'),
    );
    expect(scripts['test:ci']).toBe(`${scripts.test} --bail=1`);
  });

  it('starts npm through a shell on Windows only', () => {
    const spawn = vi.fn().mockReturnValue({ status: 0, stdout: '{"a":"b"}' });
    runPlatformGroup('rest', '', spawn);
    expect(spawn.mock.calls.map((call) => call[2].shell)).toEqual(
      Array(2).fill(process.platform === 'win32'),
    );
  });

  it('leaves the scripts group on the ambient environment', () => {
    const spawn = vi.fn().mockReturnValue({ status: 0 });
    expect(runPlatformGroup('scripts', '', spawn)).toBe(0);
    expect(spawn.mock.calls[0][2].env).toBe(process.env);
  });

  it('runs helper tests after standalone failure and preserves either failure', () => {
    for (const [standalone, scripts] of [
      [3, 0],
      [0, 5],
      [3, 5],
    ]) {
      const spawn = vi
        .fn()
        .mockReturnValueOnce({ status: standalone })
        .mockReturnValueOnce({ status: scripts });
      expect(runPlatformGroup('scripts', '', spawn)).not.toBe(0);
      expect(spawn.mock.calls.map((call) => call[1])).toEqual([
        ['run', 'test:standalone:runtimes:ci'],
        ['run', 'test:scripts:unit'],
      ]);
    }
  });

  it('fails closed when workspace discovery fails or yields no suites', () => {
    expect(
      runPlatformGroup('rest', '', vi.fn().mockReturnValue({ status: null })),
    ).toBe(1);
    expect(() =>
      runPlatformGroup(
        'rest',
        '',
        vi.fn().mockReturnValue({ status: 0, stdout: '{}' }),
      ),
    ).toThrow('No remaining workspace');
  });
});
