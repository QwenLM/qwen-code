/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { classifyProbeRun, findVitestBin } from './test-efficacy.js';

const cases = [
  {
    name: 'passing assertion',
    file: 'passing.test.js',
    body: "import { it, expect } from 'vitest'; it('passes', () => expect(1).toBe(1));",
    verdict: 'inert',
  },
  {
    name: 'failed assertion',
    file: 'assertion.test.js',
    body: "import { it, expect } from 'vitest'; it('fails', () => expect(1).toBe(2));",
    verdict: 'gated',
  },
  {
    name: 'snapshot mismatch',
    file: 'snapshot.test.js',
    body: "import { it, expect } from 'vitest'; it('changed', () => expect(2).toMatchInlineSnapshot('1'));",
    verdict: 'gated',
  },
  {
    name: 'missing element',
    file: 'missing-element.test.js',
    body: "// @vitest-environment jsdom\nimport { it } from 'vitest'; import { screen } from '@testing-library/react'; it('missing', () => screen.getByText('missing text'));",
    verdict: 'gated',
  },
  {
    name: 'beforeAll error',
    file: 'before-all-error.test.js',
    body: "import { beforeAll, it, expect } from 'vitest'; beforeAll(() => { throw new Error('fixture setup failed'); }); it('never reaches assertion', () => expect(1).toBe(1));",
    verdict: 'inconclusive',
  },
  {
    name: 'beforeAll assertion',
    file: 'before-all-assertion.test.js',
    body: "import { beforeAll, it, expect } from 'vitest'; beforeAll(() => expect(1).toBe(2)); it('never reaches assertion', () => expect(1).toBe(1));",
    verdict: 'inconclusive',
  },
  {
    name: 'beforeEach error',
    file: 'before-each-error.test.js',
    body: "import { beforeEach, it, expect } from 'vitest'; beforeEach(() => { throw new Error('fixture setup failed'); }); it('never reaches assertion', () => expect(1).toBe(1));",
    verdict: 'inconclusive',
  },
  {
    name: 'afterAll error',
    file: 'after-all-error.test.js',
    body: "import { afterAll, it, expect } from 'vitest'; afterAll(() => { throw new Error('fixture teardown failed'); }); it('passes', () => expect(1).toBe(1));",
    verdict: 'inconclusive',
  },
  {
    name: 'test runtime error',
    file: 'runtime-error.test.js',
    body: "import { it } from 'vitest'; it('throws before an assertion', () => { throw new Error('fixture runtime failed'); });",
    verdict: 'inconclusive',
  },
  {
    name: 'test timeout',
    file: 'timeout.test.js',
    body: "import { it } from 'vitest'; it('never reaches an assertion', () => new Promise(() => {}), 20);",
    verdict: 'inconclusive',
  },
] as const;

describe('classifyProbeRun with real Vitest reporter output', () => {
  let root: string;
  let stdout: string;
  let exitCode: number;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-probe-reporter-'));
    const vitestBin = findVitestBin(process.cwd());
    const modules = dirname(dirname(vitestBin));
    symlinkSync(modules, join(root, 'node_modules'), 'junction');
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    writeFileSync(
      join(root, 'vitest.config.mjs'),
      "export default { test: { include: ['*.test.js'], environment: 'node', pool: 'forks', maxWorkers: 1, minWorkers: 1, fileParallelism: false } };\n",
    );
    for (const entry of cases) {
      writeFileSync(join(root, entry.file), entry.body);
    }
    const report = join(root, 'report.json');
    const run = spawnSync(
      process.execPath,
      [
        vitestBin,
        'run',
        '--config',
        join(root, 'vitest.config.mjs'),
        '--reporter=json',
        '--outputFile',
        report,
      ],
      { cwd: root, encoding: 'utf8', timeout: 30_000 },
    );
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status).toBe(1);
    stdout = readFileSync(report, 'utf8');
    exitCode = run.status ?? -1;
    const parsed = JSON.parse(stdout) as { testResults: unknown[] };
    expect(parsed.testResults).toHaveLength(cases.length);
  }, 40_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it.each(cases)('$name is $verdict', ({ file, verdict }) => {
    const actual = classifyProbeRun(exitCode, stdout, [file]);
    expect(actual).toHaveLength(1);
    expect(actual[0].verdict).toBe(verdict);
  });
});

describe('classifyProbeRun', () => {
  const json = (o: unknown) => JSON.stringify(o);
  const only = <T>(got: T[]): T => got[0];
  const reasonOf = (r: ReturnType<typeof classifyProbeRun>[number]) =>
    r.verdict === 'inconclusive' ? r.reason : undefined;

  it.each([
    { failureMessages: undefined },
    { failureMessages: [] },
    { failureMessages: ['Error: Snapshot store unavailable'] },
    { failureMessages: ['Error: TestingLibraryElementError: missing'] },
    { failureMessages: ['Error: fixture setup failed'] },
    {
      failureMessages: ['Error: AssertionError: reported by a dependency'],
    },
  ])(
    'does not call a failed test with $failureMessages GATED',
    ({ failureMessages }) => {
      const got = only(
        classifyProbeRun(
          1,
          json({
            testResults: [
              {
                name: '/w/a.test.ts',
                assertionResults: [{ status: 'failed', failureMessages }],
              },
            ],
          }),
          ['a.test.ts'],
        ),
      );
      expect(got.verdict).toBe('inconclusive');
      expect(reasonOf(got)).toBe('non-assertion-failure');
    },
  );

  it('bounds the first diagnostic line and reports the exit code', () => {
    const got = only(
      classifyProbeRun(
        2,
        json({
          testResults: [
            {
              name: 'a.test.ts',
              assertionResults: [
                {
                  status: 'failed',
                  failureMessages: [
                    `TypeError: setup ${'x'.repeat(320)}\nprivate stack`,
                  ],
                },
              ],
            },
          ],
        }),
        ['a.test.ts'],
      ),
    );
    expect(got.detail).toContain('test failed');
    expect(got.detail).toContain('exit 2');
    expect(got.detail).toContain('TypeError: setup');
    expect(got.detail).not.toContain('x'.repeat(300));
    expect(got.detail).not.toContain('private stack');
    expect(got.detail).not.toContain('reverted');
  });

  it('recognizes a Node assertion failure without counting a runtime error', () => {
    const got = only(
      classifyProbeRun(
        1,
        json({
          testResults: [
            {
              name: '/w/a.test.ts',
              status: 'failed',
              assertionResults: [
                {
                  status: 'failed',
                  failureMessages: ['AssertionError [ERR_ASSERTION]: mismatch'],
                },
                {
                  status: 'failed',
                  failureMessages: ['Error: runtime failed'],
                },
              ],
            },
          ],
        }),
        ['a.test.ts'],
      ),
    );
    expect(got.verdict).toBe('gated');
    expect(got.detail).toContain('1 assertion(s) failed');
  });

  it('keeps a failed suite with passing tests inconclusive', () => {
    const got = only(
      classifyProbeRun(
        1,
        json({
          testResults: [
            {
              name: '/w/a.test.ts',
              status: 'failed',
              message: 'Error: teardown failed\n    at afterAll',
              assertionResults: [{ status: 'passed' }],
            },
          ],
        }),
        ['a.test.ts'],
      ),
    );
    expect(got.verdict).toBe('inconclusive');
    expect(reasonOf(got)).toBe('non-assertion-failure');
    expect(got.detail).toContain('suite failed');
    expect(got.detail).toContain('Error: teardown failed');
    expect(got.detail).not.toContain('at afterAll');
  });
});
