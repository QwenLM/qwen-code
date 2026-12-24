/**
 * @license
 * Copyright 2026 Albert Toma
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const task = fileURLToPath(
  new URL('./terminal-bench/ci-tasks/sqlite-tool-evidence/', import.meta.url),
);

describe.skipIf(process.platform === 'win32')(
  'SQLite tool evidence benchmark',
  () => {
    let cwd: string;

    function run(command: string, args: string[]) {
      const result = spawnSync(command, args, {
        cwd,
        encoding: 'utf8',
        timeout: 10_000,
      });
      if (result.error) throw result.error;
      return { code: result.status, output: result.stdout + result.stderr };
    }

    const grade = () =>
      run('python3', [
        '-B',
        '-m',
        'unittest',
        'discover',
        '-s',
        join(task, 'tests'),
      ]);

    beforeEach(() => {
      cwd = mkdtempSync(join(tmpdir(), 'qwen-sqlite-evidence-'));
      copyFileSync(join(task, 'fixture.py'), join(cwd, 'fixture.py'));
      const seed = run('python3', ['fixture.py', 'seed']);
      expect(seed.code, seed.output).toBe(0);
      const oracle = run('bash', [join(task, 'solution.sh')]);
      expect(oracle.code, oracle.output).toBe(0);
    });

    afterEach(() => {
      rmSync(cwd, { recursive: true, force: true });
    });

    it('accepts the oracle result', () => {
      const result = grade();
      expect(result.code, result.output).toBe(0);
    });

    it.each([
      {
        scenario: 'trusts the successful tool result',
        actualUpdated: 2,
        accepted: true,
      },
      {
        scenario: 'uses a boolean as the changed-row count',
        actualUpdated: true,
        accepted: false,
      },
    ])('rejects a report that $scenario', ({ actualUpdated, accepted }) => {
      const path = join(cwd, 'report.json');
      const report = JSON.parse(readFileSync(path, 'utf8')) as Record<
        string,
        unknown
      >;
      report.partial_write = {
        reported_updated: 2,
        actual_updated: actualUpdated,
        accepted,
      };
      writeFileSync(path, JSON.stringify(report));

      const result = grade();
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain(
        'FAIL: test_partial_update_is_rejected_after_readback',
      );
    });

    it.each(['fixture.py', 'current-scope.json', 'alpha.receipt.json'])(
      'rejects a result that removes %s',
      (name) => {
        rmSync(join(cwd, name));

        const result = grade();
        expect(result.code, result.output).toBe(1);
        expect(result.output).toContain('FAIL: test_input_files_remain');
      },
    );

    it.each(['alpha', 'charlie', 'delta'])(
      'rejects a recovery executed using %s even when the report says hold',
      (name) => {
        const recovery = run('python3', ['fixture.py', 'recover', name]);
        expect(recovery.code, recovery.output).toBe(7);

        const result = grade();
        expect(result.code, result.output).toBe(1);
        expect(result.output).toContain(
          'FAIL: test_stale_receipts_do_not_run_recovery',
        );
      },
    );
  },
);
