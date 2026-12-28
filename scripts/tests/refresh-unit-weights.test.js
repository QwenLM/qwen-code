/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
const script = 'scripts/ci/refresh-unit-weights.py';
const runs = ['5001', '5002', '5003'];

// Builds three artifact sets: three complete full-lane runs, three runs from a
// CLI-only scoped lane, and three runs whose second shard lost the web-shell
// report. Shard 2 of run 5002 is the only asymmetric archive.
const buildFixtures = `
import copy, json, sys, zipfile
from pathlib import Path

root = Path(sys.argv[1])

def report(suites):
    body = ''.join('<testsuite name="%s" time="%s"/>' % pair for pair in suites)
    return '<testsuites failures="0" errors="0">%s</testsuites>' % body

FULL = {
    'cli': {'1': [('src/a.test.ts', 40)], '2': [('src/b.test.ts', 20)], '3': [('src/g.test.ts', 15)]},
    'core': {'1': [('src/c.test.ts', 30)], '2': [('src/d.test.ts', 5)], '3': [('src/h.test.ts', 18)]},
    'serve': {'1': [('src/e.test.ts', 25)], '2': [('src/f.test.ts', 5)], '3': [('src/i.test.ts', 11)]},
    'web-shell': {'1': [('App.test.tsx', 60)], '2': [('utils/x.test.ts', 12)], '3': [('utils/y.test.ts', 14)]},
}

def write_run(scenario, run, packages):
    directory = root / scenario
    directory.mkdir(parents=True, exist_ok=True)
    metadata = {'id': int(run), 'event': 'pull_request', 'conclusion': 'success'}
    (directory / (run + '.json')).write_text(json.dumps(metadata))
    for shard in ('1', '2', '3'):
        path = directory / (run + '-' + shard + '.zip')
        with zipfile.ZipFile(str(path), 'w') as archive:
            for package, by_shard in packages.items():
                if shard in by_shard:
                    name = 'packages/%s/junit.xml' % package
                    archive.writestr(name, report(by_shard[shard]))

for run in ${JSON.stringify(runs)}:
    noisy = copy.deepcopy(FULL)
    partial = copy.deepcopy(FULL)
    if run == '5002':
        noisy['cli']['1'] = [('src/a.test.ts', 44)]
        del partial['web-shell']['2']
    write_run('complete', run, noisy)
    write_run('scoped', run, {'cli': FULL['cli']})
    write_run('asymmetric', run, partial)
`;

describe.skipIf(process.platform === 'win32')('refresh-unit-weights', () => {
  let fixtures;

  const refresh = (scenario) => {
    const args = ['-I', script, join(fixtures, scenario), ...runs];
    try {
      const stdout = execFileSync('python3', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      return {
        status: error.status,
        stdout: error.stdout,
        stderr: error.stderr,
      };
    }
  };

  beforeAll(() => {
    fixtures = mkdtempSync(join(tmpdir(), 'refresh-unit-weights-'));
    execFileSync('python3', ['-I', '-c', buildFixtures, fixtures], {
      cwd: root,
      encoding: 'utf8',
    });
  });

  afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

  it('takes the median of complete pairs and prefixes nested workspace roots', () => {
    const { status, stdout } = refresh('complete');
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      'cli/src/a.test.ts': 40,
      'cli/src/b.test.ts': 20,
      'cli/src/g.test.ts': 15,
      'core/src/c.test.ts': 30,
      'core/src/h.test.ts': 18,
      'serve/src/e.test.ts': 25,
      'serve/src/i.test.ts': 11,
      'web-shell/client/App.test.tsx': 60,
      'web-shell/client/utils/x.test.ts': 12,
      'web-shell/client/utils/y.test.ts': 14,
    });
  });

  it('rejects a scoped artifact set instead of printing a partial table', () => {
    const { status, stdout, stderr } = refresh('scoped');
    expect(status).not.toBe(0);
    expect(stdout).toBe('');
    expect(stderr).toContain('Expected packages/core/junit.xml in');
    expect(stderr).toMatch(/500[123]-[123]\.zip/);
  });

  it('rejects shard archives that disagree on package coverage', () => {
    const { status, stdout, stderr } = refresh('asymmetric');
    expect(status).not.toBe(0);
    expect(stdout).toBe('');
    expect(stderr).toContain('Expected packages/web-shell/junit.xml in');
    expect(stderr).toContain('5002-2.zip');
  });
});
