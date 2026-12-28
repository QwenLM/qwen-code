/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  runOneHunkProbe,
  runOneMutant,
  splitDiffIntoHunks,
} from './test-efficacy.js';
import {
  isolateHostGitConfig,
  isolateOperatorReviewSettings,
} from './lib/test-utils.js';

describe('per-file probe diagnostics', () => {
  let host: ReturnType<typeof isolateHostGitConfig>;
  let settings: ReturnType<typeof isolateOperatorReviewSettings>;

  beforeEach(() => {
    host = isolateHostGitConfig();
    settings = isolateOperatorReviewSettings();
  });

  afterEach(() => {
    settings.dispose();
    host.dispose();
  });

  it.each([false, true])(
    'keeps test errors distinct for hunks and mutants (empty peer: %s)',
    (emptyPeer) => {
      const repo = join(host.home, 'repo');
      const file = 'src/x.ts';
      mkdirSync(join(repo, 'src'), { recursive: true });
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
      git('init', '-q', '-b', 'main');
      git('config', 'core.autocrlf', 'false');
      git('config', 'user.name', 'test');
      git('config', 'user.email', 'a@b');
      for (const line of ['line2', 'line2_CHANGED']) {
        writeFileSync(join(repo, file), `line1;\n${line};\n`);
        git('add', file);
        git('commit', '-qm', line);
      }
      const [first] = splitDiffIntoHunks(git('diff', 'HEAD^', 'HEAD'));

      // The runner sees the requested files. Only the optional peer collects
      // nothing, so its diagnostic must not swallow the setup error.
      const dir = join(repo, 'node_modules', 'vitest');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'vitest', bin: { vitest: './vitest.mjs' } }),
      );
      writeFileSync(
        join(dir, 'vitest.mjs'),
        String.raw`import path from 'node:path';
const files = process.argv.slice(2).filter((arg) => arg.endsWith('.test.ts'));
process.stdout.write(JSON.stringify({
  testResults: files.map((name) => ({
    name: path.resolve(name),
    assertionResults: name === 'src/empty.test.ts' ? [] :
      name === 'src/ok.test.ts' ? [{ status: 'passed' }] : [{
      status: 'failed',
      meta: { qwenBodyAssertion: false },
      failureMessages: ['TypeError: setup failed\nprivate stack'],
    }],
  })),
}));
process.exitCode = 1;
`,
      );
      const probes = emptyPeer
        ? ['src/x.test.ts', 'src/ok.test.ts', 'src/empty.test.ts']
        : ['src/x.test.ts'];
      const hunk = runOneHunkProbe(
        repo,
        {
          file,
          index: 0,
          header: first.header,
          startLine: first.startLine,
          patch: first.patch,
        },
        probes,
      );
      const mutant = runOneMutant(
        repo,
        { file, line: 2, statement: 'line2_CHANGED;' },
        probes,
      );
      for (const result of [hunk, mutant]) {
        expect(result.verdict).toBe('inconclusive');
        expect(result.detail).toContain(
          'without a confirmed assertion failure',
        );
        expect(result.detail).not.toContain('src/ok.test.ts');
        if (emptyPeer) {
          expect(result.detail.indexOf('src/empty.test.ts')).toBeLessThan(
            result.detail.indexOf('src/x.test.ts'),
          );
          expect(result.detail).toContain(
            'src/empty.test.ts: it collected no tests',
          );
        } else {
          expect(result.detail).not.toContain('compile or import error');
        }
        expect(result.detail).toContain('src/x.test.ts: test failed');
        expect(result.detail).toContain('TypeError: setup failed');
        expect(result.detail).not.toContain('private stack');
      }
    },
  );
});
