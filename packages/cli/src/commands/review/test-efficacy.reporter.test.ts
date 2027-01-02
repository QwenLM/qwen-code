/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  classifyMutantRun,
  classifyProbeRun,
  findVitestBin,
} from './test-efficacy.js';
import { PROBE_REPORTER } from './test-efficacy-probe-reporter.js';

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
    name: 'snapshot properties',
    file: 'properties.test.js',
    body: "import { it, expect } from 'vitest'; it('changed', () => expect({x:1}).toMatchSnapshot({x:2}));",
    verdict: 'gated',
  },
  {
    name: 'missing snapshot in CI',
    file: 'missing-snapshot.test.js',
    body: "import { it, expect } from 'vitest'; it('missing', () => expect(1).toMatchSnapshot());",
    verdict: 'inconclusive',
    reason: 'unclassified-body-failure',
  },
  {
    name: 'snapshot properties on a primitive',
    file: 'invalid-properties.test.js',
    body: "import { it, expect } from 'vitest'; it('invalid', () => expect(5).toMatchSnapshot({x:1}));",
    verdict: 'inconclusive',
    reason: 'unclassified-body-failure',
  },
  {
    name: 'expected failure that unexpectedly passes',
    file: 'fails.test.js',
    body: "import { it, expect } from 'vitest'; it.fails('regression', () => expect(1).toBe(1));",
    verdict: 'gated',
  },
  {
    name: 'throwing matcher',
    file: 'throws.test.js',
    body: "import { it, expect } from 'vitest'; expect.extend({ toBeTwo(){ throw new Error('not two') } }); it('fails',()=>expect(1).toBeTwo());",
    verdict: 'gated',
  },
  {
    name: 'unrelated error after a caught matcher failure',
    file: 'caught.test.js',
    body: "import { it, expect } from 'vitest'; it('fails',()=>{ try { expect(2).toMatchInlineSnapshot('1') } catch {} throw Object.assign(new Error('Snapshot `x` mismatched'), { expected:1, actual:2 }); });",
    verdict: 'inconclusive',
  },
  {
    name: 'same error on retry outside the matcher',
    file: 'retry-matcher.test.js',
    body: "import { it, expect } from 'vitest'; const fault = new Error('again'); expect.extend({ toBeTwo(){ throw fault } }); let i=0; it('retry',{retry:1},()=>{ if (i++) throw fault; expect(1).toBeTwo() });",
    verdict: 'inconclusive',
  },
  {
    name: 'soft throwing matcher',
    file: 'soft-throw.test.js',
    body: "import { it, expect } from 'vitest'; expect.extend({ toBeTwo(){ throw new Error('not two') } }); it('soft',()=>expect.soft(1).toBeTwo());",
    verdict: 'gated',
  },
  {
    name: 'soft async mismatch',
    file: 'soft-async.test.js',
    body: "import { it, expect } from 'vitest'; expect.extend({ async toBeTwo(){ return {pass:false,message:()=> 'not two'} } }); it('soft',async()=>{await expect.soft(1).toBeTwo()});",
    verdict: 'gated',
  },
  {
    name: 'soft matcher in teardown only',
    file: 'soft-cleanup.test.js',
    body: "import { afterEach, it, expect } from 'vitest'; expect.extend({ toBeTwo(){ throw new Error('not two') } }); afterEach(()=>expect.soft(1).toBeTwo()); it('ok',()=>expect(1).toBe(1));",
    verdict: 'inconclusive',
    reason: 'non-assertion-failure',
  },
  {
    name: 'unrecognized assertion helper',
    file: 'custom-check.test.js',
    body: "import { it } from 'vitest'; function check(){throw Object.assign(new Error('not two'),{name:'AssertionError'})} it('fails',()=>check());",
    verdict: 'inconclusive',
    reason: 'unclassified-body-failure',
  },
  {
    name: 'soft assertion',
    file: 'soft.test.js',
    body: "import { it, expect } from 'vitest'; it('soft',()=>expect.soft(1).toBe(2));",
    verdict: 'gated',
  },
  {
    name: 'child project with a different Vitest major',
    file: 'child/other.test.js',
    body: "it('uses the parent runner',()=>expect(1).toBe(2));",
    verdict: 'gated',
  },
  {
    name: 'missing element',
    file: 'missing-element.test.js',
    body: "// @vitest-environment jsdom\nimport { it } from 'vitest'; import { screen } from '@testing-library/react'; it('missing', () => screen.getByText('missing text'));",
    verdict: 'gated',
  },
  {
    name: 'unassociated label',
    file: 'label.test.js',
    body: "// @vitest-environment jsdom\nimport { it } from 'vitest'; import { screen } from '@testing-library/react'; it('label',()=>{document.body.innerHTML='<label>Email</label>'; screen.getByLabelText('Email');});",
    verdict: 'gated',
  },
  {
    name: 'ambiguous query',
    file: 'duplicate.test.js',
    body: "// @vitest-environment jsdom\nimport { it } from 'vitest'; import { screen } from '@testing-library/react'; it('duplicate',()=>{document.body.innerHTML='<p>name</p><p>name</p>'; screen.getByText('name');});",
    verdict: 'gated',
  },
  {
    name: 'beforeEach assertion',
    file: 'before-each-assert.test.js',
    body: "import { beforeEach, afterEach, it, expect } from 'vitest'; beforeEach(()=>expect(1).toBe(2)); afterEach(()=>{}); it('never runs',()=>{});",
    verdict: 'inconclusive',
  },
  {
    name: 'afterEach assertion',
    file: 'after-each-assert.test.js',
    body: "import { afterEach, it, expect } from 'vitest'; afterEach(()=>expect(1).toBe(2)); it('passes',()=>{});",
    verdict: 'inconclusive',
  },
  {
    name: 'cleanup assertion',
    file: 'cleanup.test.js',
    body: "import { beforeEach, it, expect } from 'vitest'; beforeEach(()=>()=>expect(1).toBe(2)); it('passes',()=>{});",
    verdict: 'inconclusive',
  },
  {
    name: 'async cleanup',
    file: 'async-cleanup.test.js',
    body: "import { beforeEach, it, expect } from 'vitest'; beforeEach(()=>async()=>{await Promise.resolve(); expect(1).toBe(2)}); it('passes',()=>{});",
    verdict: 'inconclusive',
  },
  {
    name: 'stackless cleanup',
    file: 'stackless-cleanup.test.js',
    body: "import { beforeEach, it, expect } from 'vitest'; Error.stackTraceLimit=0; beforeEach(()=>()=>expect(1).toBe(2)); it('passes',()=>{});",
    verdict: 'inconclusive',
  },
  {
    name: 'stackless onTestFinished',
    file: 'finished.test.js',
    body: "import { it, expect } from 'vitest'; Error.stackTraceLimit=0; it('passes',({onTestFinished})=>onTestFinished(()=>expect(1).toBe(2)));",
    verdict: 'inconclusive',
  },
  {
    name: 'stackless body after setup',
    file: 'stackless-body.test.js',
    body: "import { beforeEach, it, expect } from 'vitest'; Error.stackTraceLimit=0; beforeEach(()=>{}); it('fails',()=>expect(1).toBe(2));",
    verdict: 'gated',
  },
  {
    name: 'custom matcher',
    file: 'custom.test.js',
    body: "import { it, expect } from 'vitest'; expect.extend({ toBeTwo: () => ({ pass:false, message:()=> 'not two' }) }); it('fails',()=>expect(1).toBeTwo());",
    verdict: 'gated',
  },
  {
    name: 'same message from plain Error',
    file: 'plain.test.js',
    body: "import { it } from 'vitest'; it('throws',()=>{throw new Error('not two')});",
    verdict: 'inconclusive',
  },
  {
    name: 'previous attempt failed in cleanup',
    file: 'retry.test.js',
    body: "import { beforeEach, it, expect } from 'vitest'; let attempt=0; beforeEach(()=>()=>{if(!attempt++) expect(1).toBe(2)}); it('retry',{retry:1},()=>{if(attempt) throw new Error('runtime')});",
    verdict: 'inconclusive',
  },
  {
    name: 'body and teardown assertions',
    file: 'both.test.js',
    body: "import { afterEach, it, expect } from 'vitest'; afterEach(()=>expect(3).toBe(4)); it('fails',()=>expect(1).toBe(2));",
    verdict: 'gated',
  },
  {
    name: 'Node assertion between hooks',
    file: 'node.test.js',
    body: "import { beforeEach, afterEach, it } from 'vitest'; import assert from 'node:assert/strict'; beforeEach(()=>{}); afterEach(()=>{}); it('fails',()=>assert.strictEqual(1,2));",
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
      "export default { test: { maxWorkers: 1, minWorkers: 1, fileParallelism: false, projects: [{ test: { name: 'main', include: ['*.test.js'] } }, './child'] } };\n",
    );
    // The child runs the root CLI. Its own Vitest must never supply a runner.
    const child = join(root, 'child');
    const foreign = join(child, 'node_modules', 'vitest');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(
      join(child, 'vitest.config.mjs'),
      "export default { test: { name: 'child', globals: true } };",
    );
    writeFileSync(
      join(foreign, 'package.json'),
      JSON.stringify({
        name: 'vitest',
        version: '1.6.1',
        exports: { './runners': './foreign.mjs' },
      }),
    );
    writeFileSync(
      join(foreign, 'foreign.mjs'),
      "throw new Error('Loaded the child runner');",
    );
    for (const entry of cases) {
      writeFileSync(join(root, entry.file), entry.body);
    }
    const run = spawnSync(
      process.execPath,
      [
        vitestBin,
        'run',
        '--config',
        join(root, 'vitest.config.mjs'),
        '--reporter=json',
        PROBE_REPORTER,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, CI: '1' },
        timeout: 30_000,
      },
    );
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status).toBe(1);
    // Match the direct and guest commands, which read JSON from stdout.
    stdout = run.stdout;
    exitCode = run.status ?? -1;
    const parsed = JSON.parse(stdout) as { testResults: unknown[] };
    expect(parsed.testResults).toHaveLength(cases.length);
  }, 40_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it.each(cases)('$name is $verdict', (entry) => {
    const { file, verdict } = entry;
    const actual = classifyProbeRun(exitCode, stdout, [file]);
    expect(actual).toHaveLength(1);
    expect(actual[0].verdict).toBe(verdict);
    if ('reason' in entry)
      expect(actual[0]).toMatchObject({ reason: entry.reason });
    expect(classifyMutantRun(actual)).toBe(
      { inert: 'survived', gated: 'killed', inconclusive: 'inconclusive' }[
        verdict
      ],
    );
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
    { failureMessages: ['AssertionError: unverified origin'] },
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
      expect(reasonOf(got)).toBe('reporter-unavailable');
    },
  );

  it('leaves an unsupported runner alone and treats missing metadata as inconclusive', () => {
    const reporterUrl = PROBE_REPORTER.slice('--reporter='.length);
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import Reporter from ${JSON.stringify(reporterUrl)};
      const config = {};
      new Reporter().onInit({version: '4.1.12', projects: [{config}]});
      console.log(JSON.stringify(config));`,
        process.execPath,
      ],
      { encoding: 'utf8' },
    );
    expect(run.status).toBe(0);
    expect(run.stderr).toContain('unsupported Vitest runner version');
    expect(JSON.parse(run.stdout)).toEqual({});
    const [result] = classifyProbeRun(
      1,
      json({
        testResults: [
          {
            name: 'x.test.ts',
            assertionResults: [{ status: 'failed', meta: {} }],
          },
        ],
      }),
      ['x.test.ts'],
    );
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      reason: 'reporter-unavailable',
    });
  });

  it.each(['suite', 'test'])(
    'flattens the %s diagnostic before reporting it',
    (kind) => {
      const message = 'TypeError: \u202e\u2028`x`\u2029 tail\nprivate stack';
      const got = only(
        classifyProbeRun(
          1,
          json({
            testResults: [
              {
                name: 'a.test.ts',
                status: 'failed',
                message: kind === 'suite' ? message : undefined,
                assertionResults:
                  kind === 'suite'
                    ? [{ status: 'passed' }]
                    : [{ status: 'failed', failureMessages: [message] }],
              },
            ],
          }),
          ['a.test.ts'],
        ),
      );
      expect(got.detail).toContain('TypeError:');
      expect(got.detail).toContain('tail');
      expect(got.detail).not.toMatch(/[\u202e\u2028\u2029`]/);
      expect(got.detail).not.toContain('private stack');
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
                  meta: { qwenBodyAssertion: true },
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
