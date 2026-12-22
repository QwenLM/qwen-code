/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const script = '.github/scripts/restore-ci-lock-cache.py';
const sha = 'a'.repeat(40);

describe.skipIf(process.platform !== 'linux')('shared CI lock repair', () => {
  let home;
  let cache;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ci-lock-home-'));
    cache = join(home, '.cache', 'qwen-code-ci');
    mkdirSync(cache, { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function repair(lane) {
    return spawnSync(
      'python3',
      [script, lane, ...(lane === 'java' ? [] : [sha])],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: home },
      },
    );
  }

  it('makes only the current Docker locks writable without replacing them', () => {
    const paths = [
      'docker-sandbox-daemon.lock',
      'docker-sandbox-build.lock',
      `docker-sandbox-build-e2e-${sha}.lock`,
      `docker-sandbox-build-release-${sha}.lock`,
    ].map((name) => join(cache, name));
    for (const file of paths) writeFileSync(file, '', { mode: 0o400 });
    const inodes = paths.map((file) => statSync(file).ino);
    const result = repair('e2e');
    expect(result.status, result.stderr).toBe(0);
    expect(paths.map((file) => statSync(file).ino)).toEqual(inodes);
    expect(paths.map((file) => statSync(file).mode & 0o777)).toEqual([
      0o600, 0o600, 0o600, 0o400,
    ]);
  });

  it('preserves the Java lock and ticket counter', () => {
    const queue = join(cache, 'sdk-java-tests.lock.queue');
    mkdirSync(queue);
    const lock = join(cache, 'sdk-java-tests.lock');
    const seq = join(queue, '.seq');
    writeFileSync(lock, '', { mode: 0o400 });
    writeFileSync(seq, '42\n', { mode: 0o400 });
    const inodes = [lock, seq].map((file) => statSync(file).ino);
    const result = repair('java');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(seq, 'utf8')).toBe('42\n');
    expect([lock, seq].map((file) => statSync(file).ino)).toEqual(inodes);
    expect([lock, seq].map((file) => statSync(file).mode & 0o777)).toEqual([
      0o600, 0o600,
    ]);
  });

  it.each(['parent symlink', 'lock symlink', 'lock hard link'])(
    'rejects a redirected cache entry (%s)',
    (kind) => {
      const sentinel = join(home, 'sentinel');
      writeFileSync(sentinel, 'untouched', { mode: 0o400 });
      if (kind === 'parent symlink') {
        rmSync(join(home, '.cache'), { recursive: true });
        symlinkSync(home, join(home, '.cache'));
      } else {
        const lock = join(cache, 'docker-sandbox-daemon.lock');
        if (kind === 'lock symlink') symlinkSync(sentinel, lock);
        else linkSync(sentinel, lock);
      }
      const result = repair('e2e');
      expect(result.status, result.stderr).toBe(1);
      expect(statSync(sentinel).mode & 0o777).toBe(0o400);
      expect(readFileSync(sentinel, 'utf8')).toBe('untouched');
    },
  );
});

describe('shared CI lock repair wiring', () => {
  function job(workflow, name) {
    const doc = parse(
      readFileSync(`.github/workflows/${workflow}.yml`, 'utf8'),
    );
    return doc.jobs[name].steps;
  }

  it('repairs release Docker locks using the workflow checkout before the test step', () => {
    const steps = job('release', 'integration_docker');
    const heal = steps.findIndex(
      (step) => step.name === 'Restore shared CI lock cache',
    );
    const checkout = steps.findIndex(
      (step) => step.with?.path === '.release-workflow',
    );
    const run = steps.findIndex(
      (step) => step.name === 'Run Docker Integration Tests',
    );
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(heal).toBeGreaterThan(checkout);
    expect(heal).toBeLessThan(run);
    expect(steps[checkout].with.ref).toBe('${{ github.workflow_sha }}');
    expect(steps[heal].if).toBe("${{ runner.environment == 'self-hosted' }}");
    expect(steps[heal].run).toBe(
      `python3 .release-workflow/${script} release "$(git rev-parse HEAD)"`,
    );
  });

  it.skipIf(process.platform === 'win32').each(['test', 'mysql-integration'])(
    'uses the workflow revision and preserves the Maven verdict in the %s job',
    (name) => {
      const steps = job('sdk-java', name);
      const heal = steps.findIndex((step) => step.id === 'ci_lock_cache');
      const run = steps.findIndex((step) =>
        step.run?.includes('sdk_java_lock_acquire'),
      );
      expect(heal).toBeGreaterThanOrEqual(0);
      expect(run).toBeGreaterThan(heal);
      expect(steps[heal].if).toContain("runner.environment == 'self-hosted'");
      if (name === 'mysql-integration') {
        expect(steps[heal].if).toContain(
          "steps.managed_validation.outputs.mode != 'skip'",
        );
      }
      expect(steps[heal]['continue-on-error']).toBe(true);
      expect(steps[heal].env.WORKFLOW_SHA).toBe('${{ github.workflow_sha }}');
      expect(steps[heal].run).toContain(`/\${WORKFLOW_SHA}/${script}`);
      expect(steps[run].env.CI_LOCK_CACHE_OUTCOME).toBe(
        '${{ steps.ci_lock_cache.outcome }}',
      );
      const body = steps[run].run;
      const fallback = body.slice(
        body.indexOf('lock_setup_fault() {'),
        body.indexOf('\ncache_dir='),
      );
      for (const status of [0, 7]) {
        const result = spawnSync(
          'bash',
          [
            '-eu',
            '-c',
            `mvn_report_failed_suite() { :; }\nmvn_status=$1\n${fallback}\nexit 99`,
            'test',
            String(status),
          ],
          {
            encoding: 'utf8',
            env: { ...process.env, CI_LOCK_CACHE_OUTCOME: 'failure' },
          },
        );
        expect(result.status, result.stderr).toBe(status);
        expect(result.stdout).toContain(
          'write-back skipped: the shared CI lock cache could not be restored',
        );
      }
    },
  );
});
