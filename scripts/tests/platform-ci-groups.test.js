/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPlatformGroup, TESTS_FAILED } from '../run-platform-ci-group.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const setPlatform = (value) =>
  Object.defineProperty(process, 'platform', { ...platform, value });
const results = (tests) =>
  `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites name="vitest tests" tests="${tests}" failures="1" errors="0" time="1">\n`;

describe('macOS and Windows CI groups', () => {
  let root;

  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  // Stands in for npm: leaves the given reports behind, then exits.
  const npm = (status, reports = {}) =>
    vi.fn(() => {
      for (const [path, text] of Object.entries(reports)) write(path, text);
      return { status };
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'platform-ci-groups-'));
    write(
      'package.json',
      '{"workspaces":["packages/*","packages/channels/*"]}',
    );
    for (const dir of [
      'channels/base',
      'cli',
      'core',
      'new',
      'sdk',
      'serve',
      'web-shell',
    ]) {
      write(
        `packages/${dir}/package.json`,
        '{"scripts":{"test:ci":"vitest run"}}',
      );
    }
    write('packages/no-tests/package.json', '{}');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('includes newly added workspace suites without duplicating heavy groups', () => {
    const spawn = npm(0);
    expect(runPlatformGroup('rest', '', spawn, root)).toBe(0);
    expect(spawn.mock.calls.map((call) => call[1])).toEqual([
      [
        'run',
        'test:ci',
        '--workspace=packages/channels/base',
        '--workspace=packages/new',
        '--workspace=packages/sdk',
      ],
    ]);
  });

  it('shards the heavy groups by workspace path and keeps their heap cap', () => {
    for (const [group, shard, script] of [
      ['cli', '2/2', 'test'],
      ['serve', '3/3', 'test:ci'],
      ['core', '1/2', 'test:ci'],
      ['web-shell', '1/2', 'test:ci'],
    ]) {
      const spawn = npm(0);
      expect(runPlatformGroup(group, shard, spawn, root)).toBe(0);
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

  it.each([
    ['win32', true],
    ['darwin', false],
  ])('on %s, starts npm through a shell: %s', (value, shell) => {
    setPlatform(value);
    for (const group of ['cli', 'scripts', 'rest']) {
      const spawn = npm(0);
      runPlatformGroup(group, '1/2', spawn, root);
      expect(spawn).toHaveBeenCalled();
      for (const call of spawn.mock.calls) expect(call[2].shell).toBe(shell);
    }
  });

  it('leaves the scripts group on the ambient environment', () => {
    const spawn = npm(0);
    expect(runPlatformGroup('scripts', '', spawn, root)).toBe(0);
    expect(spawn.mock.calls[0][2].env).toBe(process.env);
  });

  it('leaves the installer tests to the pass that gates them on Windows', () => {
    const excludedOn = (value) => {
      setPlatform(value);
      const spawn = npm(0);
      runPlatformGroup('scripts', '', spawn, root);
      return spawn.mock.calls[1][1]
        .filter((arg) => arg.startsWith('--exclude='))
        .map((arg) => arg.slice('--exclude='.length));
    };
    const [, gated] = /npx vitest run (.+?) --config/.exec(
      readFileSync('.github/workflows/ci.yml', 'utf8'),
    );
    expect(excludedOn('win32')).toEqual(gated.split(' '));
    expect(excludedOn('darwin')).toEqual([]);
  });

  it.each(['cli', 'core', 'serve', 'web-shell'])(
    'tells failing %s tests from a suite that did not run to its end',
    (group) => {
      const report = `packages/${group}/junit.xml`;
      const run = (reports) =>
        runPlatformGroup(group, '1/2', npm(1, reports), root);

      expect(run({ [report]: results(3) })).toBe(TESTS_FAILED);
      expect(console.error).not.toHaveBeenCalled();

      // The report of the run above is still there and must not count.
      expect(run({})).toBe(1);
      expect(run({ [report]: '' })).toBe(1);
      expect(run({ [report]: results(0) })).toBe(1);
      expect(console.error.mock.calls).toEqual(
        Array(3).fill([
          `::error::Test group ${group}: the suite in packages/${group} did not run to its end`,
        ]),
      );
    },
  );

  it('names the workspace that crashed among the remaining ones', () => {
    const reports = {
      'packages/channels/base/junit.xml': results(3),
      'packages/new/junit.xml': '',
      'packages/sdk/junit.xml': results(3),
    };
    expect(runPlatformGroup('rest', '', npm(1, reports), root)).toBe(1);
    expect(console.error.mock.calls).toEqual([
      [
        '::error::Test group rest: the suite in packages/new did not run to its end',
      ],
    ]);
    reports['packages/new/junit.xml'] = results(3);
    expect(runPlatformGroup('rest', '', npm(1, reports), root)).toBe(
      TESTS_FAILED,
    );
  });

  it('runs the script tests after a standalone failure, which always counts', () => {
    const report = { 'scripts/tests/junit.xml': results(3) };
    for (const [standalone, scripts, reports, expected] of [
      [3, 0, {}, 1],
      [3, 5, report, 1],
      [0, 5, report, TESTS_FAILED],
      [0, 5, {}, 1],
    ]) {
      const spawn = npm(scripts, reports).mockReturnValueOnce({
        status: standalone,
      });
      expect(runPlatformGroup('scripts', '', spawn, root)).toBe(expected);
      expect(spawn.mock.calls.map((call) => call[1].slice(0, 2))).toEqual([
        ['run', 'test:standalone:runtimes:ci'],
        ['run', 'test:scripts:unit'],
      ]);
      expect(spawn.mock.calls[1][1]).toContain(
        '--outputFile.junit=scripts/tests/junit.xml',
      );
    }
  });

  it('fails closed when npm does not start or no suites are discovered', () => {
    expect(runPlatformGroup('rest', '', npm(null), root)).toBe(1);
    write('package.json', '{"workspaces":["packages/cli"]}');
    expect(() => runPlatformGroup('rest', '', npm(0), root)).toThrow(
      'No remaining workspace',
    );
  });
});
