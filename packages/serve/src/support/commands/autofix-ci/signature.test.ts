/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  classifyInfraFailure,
  computeFailureSignature,
  detectAddedTestSkips,
  evaluateDiffGuardrails,
  extractFailureLocus,
  extractSigFromPr,
  formatAutofixCiMarker,
  isAutofixCiPr,
  isSafeCustomRegex,
  isTrustedAutofixCiPr,
  matchGlobPath,
  parseAutofixCiMarker,
  prMatchesSignature,
  stripAutofixCiMarkers,
} from './signature.js';
type GuardrailInput = Parameters<typeof evaluateDiffGuardrails>[0];
type GuardrailPatch = Partial<GuardrailInput> & Pick<GuardrailInput, 'files'>;
const guardrails = (input: GuardrailPatch) =>
  evaluateDiffGuardrails({
    additions: 1,
    deletions: 0,
    patch: '',
    protectedPaths: ['.github/workflows/**'],
    maxChangedFiles: 10,
    maxNetLines: 300,
    isRevert: false,
    ...input,
  });
describe('autofix-ci signature & guardrails', () => {
  it('classifies infra vs code failures and supports custom regexes', () => {
    for (const log of [
      'Error: No space left on device (ENOSPC)',
      'fatal: RPC failed; curl 56 Recv failure: Connection reset by peer',
      'The runner has received a shutdown signal. This can happen when the runner service is stopped.',
      'Error response from daemon: toomanyrequests: You have reached your pull rate limit',
    ]) {
      expect(classifyInfraFailure(log).isInfra).toBe(true);
    }
    expect(
      classifyInfraFailure(
        'FAIL src/math.test.ts > adds numbers\nAssertionError: expected 3 to be 4',
      ),
    ).toEqual({ isInfra: false, matchedPatterns: [] });
    const patterns = ['[invalid-regex', 'XYZ-99'];
    const custom = classifyInfraFailure(
      'Custom transient outage XYZ-99',
      patterns,
    );
    expect(custom.isInfra).toBe(true);
    expect(custom.matchedPatterns).toContain('custom:XYZ-99');
  });
  it('extracts normalized loci and computes stable signatures across languages', () => {
    const cases: Array<[string, string, string]> = [
      `unit\t2026-12-19T00:00:01Z FAIL src/foo.test.ts > suite > case|Run tests|test:src/foo.test.ts > suite > case`,
      `FAILED tests/test_auth.py::test_login|pytest|pytest:tests/test_auth.py::test_login`,
      `--- FAIL: TestRouterDispatch (0.04s)|go test|gotest:testrouterdispatch`,
      `test parser::handles_utf8 ... FAILED|cargo|cargo:parser::handles_utf8`,
      `[ERROR] com.example.AppTest.validatesToken:42 expected true|mvn test|junit:com.example.apptest.validatestoken`,
      `/home/runner/work/repo/src/index.ts(18,7): error TS2345: Argument of type...|tsc|tsc:index.ts:ts2345`,
      `Process exited with code 1|Build App|step:build app`,
      `Run tests\tFAIL src/foo.test.ts > suite > case\nRun tests\t##[error]Process completed with exit code 1.|Run tests|test:src/foo.test.ts > suite > case`,
      `job\t##[error]Process completed with exit code 1.|Run tests|step:run tests`,
      `job\t##[error]ENOSPC|Run tests|gh_error:enospc`,
      `job\t ❯ src/foo.test.ts:12:5\njob\t FAIL  src/foo.test.ts > suite > case|Run tests|test:src/foo.test.ts > suite > case`,
      `job\tnpm ERR! /home/runner/work/repo/src/index.ts(18,7): error TS2345: bad|tsc|tsc:index.ts:ts2345`,
      `job\tFAIL src/tmp/foo.test.ts > suite > case|Run tests|test:src/tmp/foo.test.ts > suite > case`,
    ].map((line) => line.split('|') as [string, string, string]);
    for (const [log, step, expected] of cases) {
      expect(extractFailureLocus(log, step)).toBe(expected);
    }
    const mk = (workflowName: string, jobName: string, locus: string) =>
      computeFailureSignature({ workflowName, jobName, locus });
    const a = mk('CI', 'Unit Tests', 'test:src/a.test.ts:12:4');
    const b = mk('ci', 'unit tests', 'test:src/a.test.ts:99:1');
    expect([a.sig12.length, a.sig12]).toEqual([12, b.sig12]);
  });
  it('round-trips markers (including wf/wfid and forged stripping), falls back to branch name, and enforces PR trust', () => {
    const marker = formatAutofixCiMarker({
      branch: 'main',
      sig12: 'abcdef012345',
      runId: 98765,
    });
    expect(parseAutofixCiMarker(`PR body\n\n${marker}`)).toEqual({
      version: 'v1',
      branch: 'main',
      sig12: 'abcdef012345',
      runId: 98765,
    });
    const pr = {
      headRefName: 'autofix-ci/main-123456-abcdef01-deadbee',
      body: `Summary\n${marker}`,
    };
    expect([
      isAutofixCiPr(pr),
      extractSigFromPr(pr),
      prMatchesSignature(pr, 'abcdef012345'),
      prMatchesSignature(pr, 'ffffffffffff'),
    ]).toEqual([true, 'abcdef012345', true, false]);
    const noMarker = {
      headRefName: 'autofix-ci/main-123456-abcdef01-1234567',
      body: 'Manual edit removed marker',
    };
    expect([
      isAutofixCiPr(noMarker),
      extractSigFromPr(noMarker),
      prMatchesSignature(noMarker, 'abcdef012345'),
    ]).toEqual([true, 'abcdef01', true]);
    const markerWithWf = formatAutofixCiMarker({
      branch: 'release---2026',
      sig12: 'abcdef012345',
      runId: 98765,
      workflowName: 'CI --- Unit',
      workflowId: 202,
    });
    expect(parseAutofixCiMarker(markerWithWf)).toMatchObject({
      branch: 'release---2026',
      workflowName: 'CI --- Unit',
      workflowId: 202,
    });
    for (const assoc of ['NONE', undefined] as const) {
      expect(
        isTrustedAutofixCiPr({
          number: 9,
          headRefName: 'autofix-ci/main-abcdef01-1234567',
          body: markerWithWf,
          authorAssociation: assoc,
        }),
      ).toBe(false);
    }
    expect(
      isAutofixCiPr({ headRefName: 'feat/human', body: markerWithWf }),
    ).toBe(false);
    const forged = formatAutofixCiMarker({
      branch: 'spoof',
      sig12: '000000000000',
      runId: 1,
    });
    const real = formatAutofixCiMarker({
      branch: 'main',
      sig12: 'abcdef012345',
      runId: 42,
    });
    expect(parseAutofixCiMarker(`Summary ${forged}\n\n${real}`)).toEqual({
      version: 'v1',
      branch: 'main',
      sig12: 'abcdef012345',
      runId: 42,
    });
    expect(stripAutofixCiMarkers(`hello ${forged} world`)).toBe('hello  world');
  });
  it('matches globs in linear time and enforces diff guardrails and safe custom regexes', () => {
    for (const [p, g, expected] of [
      ['.github/workflows/ci.yml', '.github/workflows/**', true],
      ['.github/workflows/nested/release.yml', '.github/workflows/**', true],
      ['src/index.ts', '.github/workflows/**', false],
      ['packages/a/foo.ts', 'packages/*/foo.ts', true],
      ['./.github/workflows/ci.yml', '.github/workflows/**', true],
    ] as const) {
      expect(matchGlobPath(p, g)).toBe(expected);
    }
    const gStart = performance.now();
    expect(
      matchGlobPath(`${'a/'.repeat(60)}target.ts`, '**/**/**/**/nope.ts'),
    ).toBe(false);
    expect(performance.now() - gStart).toBeLessThan(100);
    const g = (
      files: string[],
      patch = '',
      extra: Partial<GuardrailInput> = {},
    ) => guardrails({ files, patch, ...extra });
    for (const [input, code] of [
      [g(['.github/workflows/ci.yml'], '+run: true'), 'protected_path_touched'],
      [g(['.GITHUB/WORKFLOWS/ci.yml'], '+run: true'), 'protected_path_touched'],
      [
        g(['a.ts', 'b.ts', 'c.ts'], '+x', { maxChangedFiles: 2 }),
        'diff_budget_exceeded',
      ],
      [
        g(['a.ts'], '+x', { additions: 200, deletions: 150 }),
        'diff_budget_exceeded',
      ],
      [
        g(
          ['src/foo.test.ts'],
          '@@ -1 +1 @@\n-it("w", () => {})\n+it.skip("w", () => {})',
          { deletions: 1 },
        ),
        'test_skip_detected',
      ],
    ] as const) {
      expect(input).toMatchObject({ ok: false, code });
    }
    expect(
      guardrails({
        files: ['src/foo.test.ts'],
        deletions: 1,
        patch: '+it.skip("r", () => {})',
        isRevert: true,
      }),
    ).toEqual({ ok: true });
    expect(g(['a.test.ts'], '+const m={[k]:1}')).toEqual({ ok: true });
    expect(g(['a.test.ts'], '+const f=({skip})=>skip')).toEqual({ ok: true });
    for (const bad of [
      ...`(a+)+$\n([a-z]+)*$\n(a|aa)+$\n(a?a?)+b\n.*.*.*XYZ\n[\\s\\S]*[\\s\\S]*XYZ\n.{0,}.{0,}x\n(\\(\\(?)+X\n[\\s\\S]+[\\s\\S]{0,99}X\n..\n.*\n.+\na{1,500}\n(foo)\\1\n(?<=foo)bar`.split(
        '\n',
      ),
      `${'a{0,9}'.repeat(12)}b`,
      `${'(a|a)'.repeat(39)}b`,
      `${'a?'.repeat(10)}a{10}`,
    ]) {
      expect(isSafeCustomRegex(bad)).toBe(false);
    }
    expect([
      isSafeCustomRegex('TRANSIENT_ERR_503'),
      isSafeCustomRegex('runner.*shutdown'),
    ]).toEqual([true, true]);
    const rStart = performance.now();
    expect([
      classifyInfraFailure(`${'a'.repeat(40_000)}!`, ['(a+)+$', '.*.*.*.*.*x'])
        .isInfra,
      extractFailureLocus(`job\t${'a'.repeat(40_000)}`, 'tsc'),
      extractFailureLocus(`job\t${': error TS1)'.repeat(14_000)}`, 'tsc'),
    ]).toEqual([false, 'step:tsc', 'step:tsc']);
    expect(performance.now() - rStart).toBeLessThan(100);
  });
  it('detects added test skips while ignoring deletions, comments, strings, and non-test files', () => {
    const cases: Array<[string, string[]]> = [
      ['-it.skip("old", () => {})\n+it("fixed", () => {})', []],
      ['+// avoid it.skip( in new tests', []],
      ['--- a/a.ts\n+++ b/a.ts\n+const note = "it.skip(";', []],
      ['--- a/src/App.java\n+++ b/src/App.java\n+@Disabled("flaky")', []],
      ['--- a/Test.java\n+++ b/Test.java\n+@Disabled("x")', ['junit_disabled']],
      ['+it.skip("works", () => {})', ['js_ts_test_skip']],
      ['--- a/src/lib.rs\n+++ b/src/lib.rs\n+#[ignore]', ['rust_ignore']],
      ['--- a/src/lib.go\n+++ b/src/lib.go\n+t.Skip("x")', []],
      ['+const opts = { skip: true };', ['js_ts_test_skip']],
      ['+opts.skip = 1;', ['js_ts_test_skip']],
      [
        '+test("x", { skip: false }, () => {})\n+const map = { [key]: value };\n+const map2 = { [Symbol.iterator]: () => rows[Symbol.iterator]() };\n+expect(fn()).toEqual({ [entry.id]: entry.value });\n+const m = { [0]: 1 };\n+expect(x).toEqual({ [k]: /abc/ });\n+function run({ skip } = {}) { return skip; }\n+const fn = ({ skip }) => skip;\n+test("x", { skip: false && (a || b) }, () => {})\n+test("x", { skip: false as Array<boolean> }, () => {})\n+test("x", { skip: false as const }, () => {})\n+opts.skip = false;\n+test("x", { skip: false && cond }, () => {})\n+test("x", { skip: 0 as const }, () => {})\n+test("x", { skip: false! }, () => {})\n+const vals = rows.skip(1);\n+const opts = { skipped: true };\n+test("x", { reason: skip }, () => {})\n+test("x", { skip: false satisfies boolean }, () => {})\n+test("x", { skip: 0! }, () => {})\n+const fn2 = ({\n+  skip,\n+}) => skip;\n+const fn3 = ({\n+  skip,\n+} = {}) => skip;\n+const fn4 = ({\n+  skip,\n+}: Ctx) => skip;\n+const fn5 = ({\n+  skip,\n+}: Ctx = {}) => skip;\n+test("x", { todo: false as const }, () => {})\n+test("x", { skip: false as boolean | undefined }, () => {})\n+test("x",{skip:false satisfies boolean|undefined})\n+opts.skip = false as const;\n+opts.skip = 0!;\n+test("x", { skip: false && (a && (b || c)) }, () => {})\n+test("x", { skip: false && ((a || b)) }, () => {})\n+test("x", { skip: false as readonly boolean[] }, () => {})\n+test("x", { skip: (false) }, () => {})\n+test("x", { skip: false satisfies (boolean) }, () => {})\n+test("x", { skip: false as (boolean) }, () => {})\n+test("x", { skip: false as keyof Foo }, () => {})\n+test("x", { skip: false as typeof foo }, () => {})\n+test("x", { skip: false && fn(a, g(b)) }, () => {})\n+test("x", { skip: 0x0 }, () => {})\n+const fn6 = ({\n+  skip,\n+})\n+  => skip;\n+test("x", { skip: ((false)) }, () => {})\n+test("x", { skip: ((null)) }, () => {})\n+test("x", { skip: (0) }, () => {})\n+test("x", { skip: (false as boolean) }, () => {})\n+test("x", { skip: false as readonly (boolean)[] }, () => {})\n+test("x", { skip: false as keyof typeof Foo }, () => {})\n+test("x", { skip: 0n }, () => {})\n+test("x", { skip: -0 }, () => {})\n+const result = fetchData({ skip });\n+const rows = [{ skip }];\n+function opts() {\n+  return { skip };\n+}\n+const mapped = items.map((x) => ({ id: x.id, skip }));\n+expect(api.list({ skip })).toEqual([]);\n+const nullishOpts = input ?? { skip };\n+const nested = { a: { skip } };\n+const runner = test\n+const v = rows.skip(1);\n+const fn7 = ({ a: { skip } }) => skip;\n+const fn8 = ({\n+  skip,\n+} = {})\n+  => skip;\n+const fn9 = ({\n+  skip,\n}: Ctx)\n+  => skip;\n+const fn10 = ({\n+  skip,\n} = {}\n+) => skip;\n+const fn11 = ({ skip: s }) => s;\n+const cfg = fn(a, { skip });\n+const rows2 = [a, { skip }];\n+const fn12 = ({\n+  skip: s,\n+}: Ctx) => s;\n+test("x", { skip: +0 }, () => {})\n+const result2 = compute({ skip });\n+const samples = [{ skip }];\n+foo(a, { skip });\n+test("x", { skip: (0.0) }, () => {})\n+const ok = /x/.test(value);\n+if (thing.skip) {\n+}\n+const data = this.fetch();\n+if (data.skip) {\n+}\n+const resolve = (ctx) => {\n+  return ctx.payload.skip;\n+};\n+const fn = (it) => {\n+  return rows.skip(1);\n+};\n+const fn = () => this.value;\n+if (x.skip) {\n+}\n+const suite = test.suite;\n+if (opts.skip) {\n+}\n+const ok2 = /foo/.test(s);\n+if (x.skip) {\n+}\n+const result = this.run();\n+expect(result.skip).toBe(false);\n+const response = await context.request.get(url);\n+expect(response.skip).toBe(false);\n+const value = compute(it);\n+return value.skip;\n+const cfg2 = build(context);\n+if (cfg2.skip) {\n+  return;\n+}\n+const f = (t) => t;\n+if (x.skip) {\n+}\n+const fnA = ({\n+  skip: s, }: Ctx) => s;\n+const fnB = ({\n+  skip: s, }, other) => s;\n+test("x", { skip: 0_0 }, () => {})\n+test("x", { skip: 0e0 }, () => {})\n+test("x", { skip: 00 }, () => {})\n+const castVal = (it as Foo).value;\n+if (y.skip) {\n+}\n+const castVal2 = (\n+  it as Foo).value;\n+if (y.skip) {\n+}\n+test("x", { [key]: +0 }, () => {})\n+opts.skip = +0;\n+test("x", { [key]: 0.0 }, () => {})\n+opts.skip = 0.0;\n+const computed0 = (\n+  compute(value)\n+).skip;\n+const api = rows.skip(1);\n+if (api.skip) {\n+}\n+function ta() {\n+  const tv = this;\n+  console.log(tv.value);\n+}\n+function tb() {\n+  const tv = { skip: false };\n+  if (tv.skip) {}\n+}\n+function ca() {\n+  const cfg = it as any;\n+  console.log(cfg.value);\n+}\n+function cb() {\n+  const cfg = { skip: false };\n+  if (cfg.skip) {}\n+}\n+let cfgRe = it as any;\n+cfgRe = { payload: 1 };\n+if (cfgRe.skip) {}\n+const m = { [skip]: 1 };\n+const m2 = { [skip]: true };\n+const castVal3 = (\n+  it as Foo\n+).value\n+if (y.skip) {\n+}\n+let checkRe = test;\n+checkRe = { payload: 1 };\n+checkRe.skip("adds", () => {});\n+const map3 = { [skip]: true };\n+page({ limit: 3, skip: 3 });\n+fetchGitLog({ limit: 3, skip: 3 });\n+const pagination = { limit: 3, skip: 3 };\n+page(pagination);\n+const cfgData = { skip: 3 };\n+page(cfgData);\n+it("paginates2", (rows) => {\n+  function local(rows) {\n+    rows.skip(1);\n+  }\n+  return local;\n+});\n+const opts = { limit: 3, skip: 3 };\n+page(opts);\n+const pageOpts = { limit: 3, skip: 3 };\n+page(pageOpts);\n+function outerTaint() {\n+  const cfg = it as any;\n+  return (cfg) => {\n+    if (cfg.skip) {}\n+  };\n+}\n+function catchTaint() {\n+  const cfg = it as any;\n+  try {\n+    foo();\n+  } catch (cfg) {\n+    if (cfg.skip) {}\n+  }\n+}\n+test("x", (testContext) => {\n+  testContext.ok();\n+});\n+testContext.skip("x");\n+function a() {\n+  const cfg = it as any;\n+  if (ok) {\n+    const cfg = { skip: false };\n+    if (cfg.skip) {}\n+  }\n+}\n+it("paginatesBody", () => {\n+  const pagination = {\n+    limit: 3,\n+    skip: 3,\n+  };\n+  expect(page(pagination)).toEqual([1, 2]);\n+});\n+it("paginatesBody2", () => {\n+  const opts = { limit: 3, skip: 3 };\n+  expect(page(opts)).toEqual([1, 2]);\n+});\n+test("x", () => {\n+  const cfg = {\n+    skip: true,\n+  };\n+  expect(cfg.skip).toBe(true);\n+});\n+const list = [\n+  {\n+    skip: true,\n+  },\n+];\n+const list2 = [\n+  {\n+    limit: 3,\n+    skip: 3,\n+  },\n+];\n+const { x } = {\n+  skip: true,\n+};\n+const plainObj = {\n+  skip: true,\n+};\n+interface Options {\n+  skip: boolean;\n+}\n+class Page {\n+  run() {\n+    return {\n+      skip: 3,\n+    };\n+  }\n+}\n+test("x", helper)\n+const wrapLeak = (rows) => {\n+  rows.skip(2);\n+};\n+test("x", helper);\n+const wrapControl = (rows) => {\n+  rows.skip(2);\n+};\n+function outerSingle() {\n+  const cfg = it as any;\n+  return (cfg) => cfg.skip;\n+}\n+function outerOneLine() {\n+  const cfg = it as any;\n+  function inner(cfg) { return cfg.skip; }\n+}\n+it("memberDomain", (rows) => {\n+  foo.rows.skip(2);\n+});\n+const cfgBody = { skip: true };\n+test("x", () => { expect(cfgBody).toBe(1); });\n+function outerInlineShadow() {\n+  const cfg = it as any;\n+  return (cfg) => cfg.skip;\n+}\n+function innerDestructured() {\n+  const cfg = it as any;\n+  function inner({ cfg }) { return cfg.skip; }\n+}\n+function innerDestructuredBlock() {\n+  const cfg = it as any;\n+  function inner({ cfg }) {\n+    return cfg.skip;\n+  }\n+}\n+test("x", helper)\n+const wrapLeakCtx = (testContext) => {\n+  testContext.skip(2);\n+};\n+const frozenCtl = Object.freeze({\n+  timeout: 250,\n+});\n+test("adds", frozenCtl, () => {});\n+const defaultsCtl = Object.freeze({ timeout: 1 });\n+const spreadCtl = { timeout: 250, ...defaultsCtl };\n+test("adds", spreadCtl, () => {});\n+test("adds", (testContext) =>\n+  expect(testContext.value).toBe(1)\n+);\n+test("adds", (testContext) => {\n+  testContext\n+    .find("x");\n+});\n+test("x", () => { page({ limit: 3, skip: 3 }); });\ndiff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,5 +1,6 @@\n const cfg = { timeout: 2000 };\n test("paginates", () => {\n   const cfg = { limit: 3, skip: 3 };\n   expect(page(cfg)).toEqual([1, 2]);\n });\n+test("adds", cfg, () => {});\ndiff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,3 +1,4 @@\n const pending = { skip: true };\n test.skip("existing", fn);\n function helper() { return 1; }\n+console.log(1);\n+function outer() {\n+  const cfg = it as any;\n+  items.map((cfg) => (cfg, cfg.skip));\n+}\n+function outer() {\n+  const cfg = it as any;\n+  function inner({ a: [cfg] }) { return cfg.skip; }\n+}\n+function outer() {\n+  const cfg = it as any;\n+  function inner({ [key]: cfg }) { return cfg.skip; }\n+}\n+it("x", (testContext) => {\n+  assert.equal(\n+    testContext.value,\n+    1,\n+  );\n+});\ndiff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,1 +1,2 @@\n const cfg = { skip: true };\n+test("x", () => { use(cfg); }, () => {});\n+function outer() {\n+  const cfg = it as any;\n+  items.map((cfg) => wrap(cfg.skip(inner())));\n+}\n+function outer() {\n+  const cfg = it as any;\n+  items.map((cfg) => (cfg, wrap(cfg.skip(inner()))));\n+}\n+function outer() {\n+  const cfg = it as any;\n+  function inner(cfg) { if (x) { return cfg.skip(inner()); } }\n+}\n+const defaults = Object.freeze({ timeout: 1 });\n+const cfg = {\n+  timeout: 250,\n+  ...defaults,\n+};\n+test("adds", cfg, () => {});\n+const defaults = { timeout: 1 };\n+const cfg = defaults.timeout;\n+test("x", cfg, () => {});\n+const defaults = { timeout: 1 };\n+const cfg = 1; use(defaults); test("x", cfg, () => {});\n+const defaults = { timeout: 1 };\n+const cfg = { defaults: 1 };\n+test("x", cfg, () => {});\n+const defaults = { timeout: 1 };\n+const cfg = Object.freeze(\n+  defaults,\n+);\n+test("x", cfg, () => {});\n+t.skip(1 + 1);',
        [],
      ],
      ['+const { skip } = test;\n+skip("a");', ['js_ts_test_skip']],
      ['+const { todo } = test;\n+todo("a");', ['js_ts_test_skip']],
      ['+const { skip } = ctx;', ['js_ts_test_skip']],
      ['+const skipTest = (it as any).skip;', ['js_ts_test_skip']],
      ['+const skipTest = it!.skip;', ['js_ts_test_skip']],
      ['+const skipTest = it!["skip"];', ['js_ts_test_skip']],
      ['+const skipTest = (it as any)!.skip;', ['js_ts_test_skip']],
      ['+const skipTest = (it as (typeof it)).skip;', ['js_ts_test_skip']],
      ['+const { skip = false } = test;', ['js_ts_test_skip']],
      ['+const ctxSkip = (ctx as any).skip;', ['js_ts_test_skip']],
      ['+test("x", { skipIf: cond }, () => {})', ['js_ts_test_skip']],
      ['+t["skip"]("x");', ['js_ts_test_skip']],
      ['+t\n+.skip("x");', ['js_ts_test_skip']],
      ['+t?.skip?.("x");', ['js_ts_test_skip']],
      ['+t.\n+skip("x");', ['js_ts_test_skip']],
      ['+t.skip\n+("x");', ['js_ts_test_skip']],
      ['+test("x", { skip }, () => {})', ['js_ts_test_skip']],
      ['+test("x", { skip: false || flag }, () => {})', ['js_ts_test_skip']],
      ['+this.opts["skip"] = true;', ['js_ts_test_skip']],
      ['+opts.skip ||= true;', ['js_ts_test_skip']],
      [
        'diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n it("works", {\n   skip: true,\n+  retry: 1,\n }, () => {})',
        [],
      ],
      ['--- a/a_test.go\n+++ b/a_test.go\n+t.Skip("x")', ['go_t_skip']],
      ['+const opts = { skip };', ['js_ts_test_skip']],
      ['+const opts = { todo };', ['js_ts_test_skip']],
      ['+opts.skip = false || flag;', ['js_ts_test_skip']],
      ["+test('x',{skip:false as any||flag})", ['js_ts_test_skip']],
      ['+let skip = true;', ['js_ts_test_skip']],
      ['+skip = true;', ['js_ts_test_skip']],
      ['+skip ||= cond;', ['js_ts_test_skip']],
      ['+const skipTest = it.skip;', ['js_ts_test_skip']],
      ['+test("b", { [key]: true }, () => {})', ['js_ts_test_skip']],
      ['+test.skip\n+.each([1])("x", () => {});', ['js_ts_test_skip']],
      ['+opts.skip = false as const || flag;', ['js_ts_test_skip']],
    ];
    for (const [diff, expected] of cases) {
      expect(detectAddedTestSkips(diff)).toEqual(expected);
    }
    for (const diff of [
      `diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const opts = ok && {\n+  skip,\n};\n test("x", opts, () => {});`,
      `diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,3 +1,4 @@\n const opts = ({\n+  skip,\n });\n test("x", opts, () => {});`,
      'diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n it(\n   "works",\n+  { skip: true },\n   () => {',
      '--- a/foo.test.ts\n+++ b/foo.test.ts\n+it("w", { \'skip\': true }, () => {})',
      '--- a/foo.test.ts\n+++ b/foo.test.ts\n+it("w", { [\'skip\']: true }, () => {})',
      "--- a/foo.test.ts\n+++ b/foo.test.ts\n@@ -1,5 +1,6 @@\n test(\n   'adds',\n   {\n+    skip:\n       true,\n   },",
      `+test("a", (t) => {\n+  t\n+  .\n+  skip("x");\n+});`,
      `+test("a", (t) => {\n+  t\n+  ?.\n+  skip?.("x");\n+});`,
      `+test("a", (t) => {\n+  t\n+  .\n+  todo("x");\n+});`,
      `+test("a", (t) => {\n+  t.\n+  .skip("x");\n+});`,
      `+test("a", (t) => {\n+  t.\n+  skip\n+  ("x");\n+});`,
      `diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1 +1,3 @@\n+++ spoof\n+* flaky */ it.skip.each([1])("x", () => {})\n+it("y", { skip: true }, () => {})`,
      `+const opts = {\n+  a: 1,\n+  skip,\n+};\n+test("x", opts, () => {});`,
      `+test("a", (t) => {\n+  t\n+  .skip.each([1])("x");\n+});`,
      `+test("a", (t) => {\n+  t\n+  [\n+  "skip"\n+  ]\n+  ("x");\n+});`,
      ...`+test("a", (t) => {\n+  t\n+  .skip\n+  .each([1])("x");\n+});@@CASE@@+test("a", (t) => {\n+  t\n+  .skip\n+  ("x");\n+});@@CASE@@+test("a", (t) => {\n+  t\n+  .skip\n+  \`x\`;\n+});@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const opts =\n {\n+  skip,\n };\n test("x", opts, () => {});@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n function mk() {\n   return {\n+    skip,\n   };\n }\n test("x", mk(), () => {});@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const opts = flag ? {\n+  skip,\n } : {};\n test("x", opts, () => {});@@CASE@@+const {\n+  skip,\n+} = test;\n+skip("a", () => {});@@CASE@@+const {\n+  skip,\n+} = it;\n+skip("a", () => {});@@CASE@@+test("a", (ctx) => {\n+  const {\n+    skip,\n+  } = ctx;\n+  skip("a");\n+});@@CASE@@+const { skip } =\n+  test;\n+skip("a", () => {});@@CASE@@+const skipTest = (it\n+  as any).skip;@@CASE@@+const skipTest = ((it as any)).skip;@@CASE@@+const skipTest = (<any>it).skip;@@CASE@@+const opts = wrap({ skip });@@CASE@@+const opts = ({ skip });@@CASE@@+test("x", makeOpts({ skip }), () => {});@@CASE@@+const opts = Object.assign({}, { skip });@@CASE@@+const mk = () => ({ skip });@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const opts = Object.assign({}, {\n+  skip,\n });\n test("x", opts, () => {});@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const opts = wrap({\n+  skip,\n });\n test("x", opts, () => {});@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const opts = wrap(({\n+  skip,\n }));\n test("x", opts, () => {});@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const mk = () => ({\n+  skip,\n });\n test("x", mk(), () => {});@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,4 +1,5 @@\n const mk = () =>\n   ({\n+    skip,\n   });\n test("x", mk(), () => {});@@CASE@@+const opts = ok || {\n+  skip,\n+};\n+test("x", opts, () => {});@@CASE@@+const opts = ok ?? {\n+  skip,\n+};\n+test("x", opts, () => {});@@CASE@@+test("a", (t) => {\n+  t\n+  .\n+  skip\n+  .each([1])("x");\n+});@@CASE@@+const skipTest = (it as any)\n+  .skip;@@CASE@@+const skipTest = it!\n+  .skip;@@CASE@@+const { skip }\n+= test;@@CASE@@+const { skip } = (\n+  test);@@CASE@@+const\n+{\n+  skip,\n+} = test;@@CASE@@+const skipTest = (it as\n+  any).skip;@@CASE@@+const skipTest = (it satisfies any).skip;@@CASE@@+const skipTest = (it satisfies\n+  any).skip;@@CASE@@+const opts = ok || { skip };\n+test("x", opts, () => {});@@CASE@@+const opts = ok && { skip };\n+test("x", opts, () => {});@@CASE@@+const opts = ok ?? { skip };\n+test("x", opts, () => {});@@CASE@@+const opts = flag ? { skip } : {};\n+test("x", opts, () => {});@@CASE@@+const cfg = wrap({ skip });\n+test("x", cfg, () => {});@@CASE@@+const cfg = makeOpts({ skip });\n+test("x", cfg, () => {});@@CASE@@+const skipTest = (\n+  it\n+).skip;@@CASE@@+const skipTest = (it as (Foo\n+)).skip;@@CASE@@+const skipTest = (\n+  it as\n+  any\n+).skip;@@CASE@@+const {\n+  skip,\n+}\n+  = test;\n+skip("a");@@CASE@@+const {\n+  skip,\n+} = (\n+  test\n+);\n+skip("a");@@CASE@@+const skipTest = (it as any) as any\n+  .skip;@@CASE@@+const skipTest = (it satisfies any)\n+  .skip;@@CASE@@+const opts = (\n+  {\n+    skip,\n+  }\n+);\n+test("x", opts, () => {});@@CASE@@+const mk = () => (\n+  {\n+    skip,\n+  }\n+);\n+test("x", mk(), () => {});@@CASE@@+test("x", ok || { skip }, () => {});@@CASE@@+test("x", ok && { skip }, () => {});@@CASE@@+test("x", ok ?? { skip }, () => {});@@CASE@@+test("x", flag ? { skip } : {}, () => {});@@CASE@@+const opts = flag ? {} : { skip };\n+test("x", opts, () => {});@@CASE@@+let opts; opts = ok || { skip };\n+test("x", opts, () => {});@@CASE@@+this.opts = ok || { skip };\n+test("x", this.opts, () => {});@@CASE@@+const opts: TestOptions = ok || { skip };\n+test("x", opts, () => {});@@CASE@@+const cfg = wrap({ skip });\n+test("x", cfg, () => {});@@CASE@@+const cfg: Options = wrap({ skip });\n+test("x", cfg, () => {});@@CASE@@+const other = 1, cfg = ok || { skip };\n+test("x", cfg, () => {});@@CASE@@+const opts = ok\n+|| { skip };\n+test("x", opts, () => {});@@CASE@@+const opts = ok || { skip, retry: 1 };\n+test("x", opts, () => {});@@CASE@@+const cfg = wrap({ skip, retry: 1 });\n+test("x", cfg, () => {});@@CASE@@+const opts = ok || { ...base, skip };\n+test("x", opts, () => {});@@CASE@@+const cfg = wrap(\n+{ skip }\n+);\n+test("x", cfg, () => {});@@CASE@@+const s = (\n+it\n+);\n+const x = s["skip"];@@CASE@@+const skipTest = it as any\n+  .skip;@@CASE@@+const skipTest = (it as any)\n+  .skip;@@CASE@@+const mkArrow = () =>\n+({ skip });\n+test("x", mkArrow(), () => {});@@CASE@@+const mkArrow2 = () =>\n+  ({ skip, retry: 1 });\n+test("x", mkArrow2(), () => {});@@CASE@@+const skipTest = it as { a: string }\n+  .skip;@@CASE@@+const s = it as { a: string };\n+const x = s["skip"];@@CASE@@+const cfg =\n+  ok || { skip };\n+test("x", cfg, () => {});@@CASE@@+this.opts =\n+  ok || { skip };\n+test("x", this.opts, () => {});@@CASE@@+let cfg;\n+cfg =\n+  ok || { skip };\n+test("x", cfg, () => {});@@CASE@@+const cfg = (\n+  ok || { skip }\n+);\n+test("x", cfg, () => {});@@CASE@@+const cfg =\n+  flag ? { skip } : {};\n+test("x", cfg, () => {});@@CASE@@+const cfg =\n+  flag ? {} : { skip };\n+test("x", cfg, () => {});@@CASE@@+function mk() {\n+  return ok || { skip };\n+}\n+test("x", mk(), () => {});@@CASE@@+const cfg =\n+  wrap({ skip });\n+test("x", cfg, () => {});@@CASE@@+const mkArrow3 = (x) => {\n+  return ok || { skip };\n+};\n+test("x", mkArrow3(1), () => {});@@CASE@@+const check = test;\n+function helper() {\n+  const check = () => true;\n+  return check();\n+}\n+check.skip("adds", () => {});@@CASE@@+const check = test;\n+const settings = {};\n+settings.check = true;\n+check.skip("adds", () => {});@@CASE@@+const cfg = { [skip]: true };\n+test("adds", cfg, () => {});@@CASE@@+test("adds", (testContext) => {\n+  return testContext.skip("flaky");\n+});@@CASE@@+const check = test;\n+function helper() { const check = () => true; }\n+check.skip("adds", () => {});@@CASE@@+const opts = {\n+  skip: true,\n+};\n+test("x", opts, () => {});@@CASE@@+const cfg = {\n+  ...base,\n+  skip: true,\n+};\n+test("x", cfg, () => {});@@CASE@@+const cfg = {\n+  [skip]: true,\n+};\n+test("x", cfg, () => {});@@CASE@@+const cfg = {\n+  "skip": true,\n+};\n+test("x", cfg, () => {});@@CASE@@+const opts = { skip: true,\n+};\n+test("x", opts, () => {});@@CASE@@+function mk() {\n+  return { skip: true };\n+}\n+test("x", mk(), () => {});@@CASE@@+function opts() {\n+  return { skip: true };\n+}\n+test("x", opts(), () => {});@@CASE@@+const mk = () => {\n+  return { skip: true };\n+};\n+test("x", mk(), () => {});@@CASE@@+function mk() {\n+  return {\n+    skip: true,\n+  };\n+}\n+test("x", mk(), () => {});@@CASE@@+const cfg = { skip: true };\n+test(\n+  "x",\n+  cfg,\n+  () => {}\n+);@@CASE@@+function mk() {\n+  function inner() { return 1; }\n+  return ok || { skip };\n+}\n+test("x", mk(), () => {});@@CASE@@+const mk = function () {\n+  return ok || { skip };\n+};\n+test("x", mk(), () => {});@@CASE@@+const mk = () => {\n+  const inner = () => {\n+    return 1;\n+  };\n+  return ok || { skip };\n+};\n+test("x", mk(), () => {});@@CASE@@+const mk = <T,>(x: T) => {\n+  return ok || { skip };\n+};\n+test("x", mk(), () => {});@@CASE@@+function mk() {\n+  return { skip };\n+}\n+test("x", mk(), () => {});@@CASE@@+test(\n+  "adds",\n+  async (testContext) => {\n+    return testContext.skip("flaky");\n+  },\n+);@@CASE@@+test(\n+  "adds",\n+  async (\n+    testContext,\n+  ) => {\n+    return testContext.skip("flaky");\n+  },\n+);@@CASE@@+beforeEach((testContext) => {\n+  testContext.skip("x");\n+});@@CASE@@+afterEach((testContext) => {\n+  testContext.todo("x");\n+});@@CASE@@+const $s = it as any;\n+if ($s.skip) {}@@CASE@@+test("adds", async (testContext) => {\n+  if (cond) testContext.skip("flaky");\n+});@@CASE@@+test("adds", async (testContext) => {\n+  const r = testContext.skip("flaky");\n+  return r;\n+});@@CASE@@+test("adds", async (testContext) => {\n+  void testContext.skip("flaky");\n+});@@CASE@@+test(\n+  "adds",\n+  async (\n+    testContext: TestContext,\n+  ) => {\n+    testContext.skip("flaky");\n+  },\n+);@@CASE@@+export const mk = () => {\n+  return { skip: true };\n+};\n+test("x", mk(), () => {});@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,0 +2,1 @@\n+  skip: true,@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,0 +2,1 @@\n+  todo: true,@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,0 +2,1 @@\n+  skip: "flaky",@@CASE@@+beforeEach(\n+  (testContext) => {\n+    testContext.skip("flaky");\n+  },\n+);@@CASE@@+afterEach(\n+  async (testContext) => {\n+    testContext.skip("flaky");\n+  },\n+);@@CASE@@+it("x", (testContext) => {\n+  expect(() => { testContext.skip("flaky"); }).toThrow();\n+});@@CASE@@+it("x", (testContext) => {\n+  expect(() => testContext.skip("flaky")).toThrow();\n+});@@CASE@@+const cfg = { skip: true };\n+test(\n+  "x",\n+  makeOptions(\n+    cfg,\n+  ),\n+  () => {}\n+);@@CASE@@+const cfg = { skip: true };\n+test(\n+  "x",\n+  (() => {\n+    return cfg;\n+  })(),\n+  () => {}\n+);@@CASE@@+const cfg = { skip: true };\n+test(\n+  "x",\n+  {\n+    ...cfg,\n+  },\n+  () => {}\n+);@@CASE@@+const opts =\n+{\n+  skip: true,\n+};\n+test("x", opts, () => {});@@CASE@@+function outer() {\n+  const cfg = it as any;\n+  if (cfg.skip) items.map((cfg) => cfg);\n+}@@CASE@@+function outer() {\n+  const cfg = it as any;\n+  const f = (cfg) => cfg; if (cfg.skip) {}\n+}@@CASE@@+it("x", (testContext) => {\n+  expect(\n+    () => {\n+      testContext.skip("flaky");\n+    },\n+  ).toThrow();\n+});@@CASE@@+const cfg = Object.freeze({\n+  timeout: 250,\n+  skip: true,\n+});\n+test("adds", cfg, () => {});@@CASE@@+const defaults = Object.freeze({ skip: true });\n+const cfg = { timeout: 250, ...defaults };\n+test("adds", cfg, () => {});@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,2 +1,2 @@\n const pending = { skip: true };\n-test("adds", fn);\n+test("adds", pending, fn);@@CASE@@+test("adds", (testContext) =>\n+  testContext.skip("flaky")\n+);@@CASE@@+test(\n+  "adds",\n+  (testContext) =>\n+    testContext\n+      .skip("flaky"),\n+);@@CASE@@+beforeEach((testContext) =>\n+  testContext.skip("flaky")\n+);@@CASE@@+it("x", (testContext) => {\n+  expect(\n+    1,\n+  ).toBe(1); testContext.skip("flaky");\n+});@@CASE@@+it("x", (testContext) => {\n+  foo.expect(\n+    testContext.skip("flaky"),\n+  );\n+});@@CASE@@+it("x", (testContext) => {\n+  expect(\n+    function () { testContext.skip("flaky"); },\n+  ).toThrow();\n+});@@CASE@@+it("x", (testContext) => {\n+  expect(\n+    () => testContext.skip("flaky"),\n+  ).toThrow();\n+});@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,1 +1,2 @@\n const cfg = { skip: true };\n+const f = () => {}; test("x", cfg, () => {});@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,1 +1,2 @@\n const cfg = { skip: true };\n+function g() {} test("x", cfg, () => {});@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,1 +1,2 @@\n const cfg = { skip: true };\n+[1].map((x) => x); test("x", cfg, () => {});@@CASE@@+function outer() {\n+  const cfg = it as any;\n+  items.map((x) => x, cfg.skip(1));\n+}@@CASE@@+function outer() {\n+  const cfg = it as any;\n+  function inner({ [cfg]: v }) { return cfg.skip; }\n+}@@CASE@@+function outer() {\n+  const cfg = it as any;\n+  function inner({ [cfg]: v }) {\n+    return cfg.skip;\n+  }\n+}@@CASE@@+const defaults = Object.freeze({ skip: true });\n+const cfg = {\n+  timeout: 250,\n+  ...defaults,\n+};\n+test("adds", cfg, () => {});@@CASE@@diff --git a/f.test.ts b/f.test.ts\n--- a/f.test.ts\n+++ b/f.test.ts\n@@ -1,5 +1,6 @@\n const defaults = Object.freeze({ skip: true });\n const cfg = {\n   timeout: 250,\n   ...defaults,\n };\n+test("adds", cfg, () => {});@@CASE@@+const defaults = { skip: true };\n+const { ...rest } = defaults;\n+test("x", rest, () => {});@@CASE@@+const { ...rest } = { skip: true };\n+test("x", rest, () => {});@@CASE@@+const defaults = { skip: true };\n+const cfg = Object.assign(\n+  {},\n+  defaults,\n+);\n+test("x", cfg, () => {});@@CASE@@+const defaults = { skip: true };\n+const cfg = Object.freeze(\n+  defaults,\n+);\n+test("x", cfg, () => {});@@CASE@@+const cfg = {};\n+Object.assign(cfg, { skip: true });\n+test("x", cfg, () => {});@@CASE@@+const base = { skip: true };\n+const {\n+  ...copy\n+} = base;\n+test("x", copy, () => {});@@CASE@@+const base = { skip: true };\n+const { ...copy }: any = base;\n+test("x", copy, () => {});@@CASE@@+const base = { skip: true };\n+const [copy] = [base];\n+test("x", copy, () => {});@@CASE@@+const base = { skip: true };\n+const cfg = {};\n+Object.assign(cfg, {\n+  ...base,\n+});\n+test("x", cfg, () => {});@@CASE@@+const base = { skip: true };\n+const cfg = {};\n+Object.assign(\n+  cfg,\n+  base,\n+);\n+test("x", cfg, () => {});@@CASE@@+const base = { skip: true };\n+const { ...copy }:\n+  any = base;\n+test("x", copy, () => {});@@CASE@@+const base = { skip: true };\n+const other = {};\n+Object.assign(\n+  {},\n+  Object.assign(\n+    other,\n+    base,\n+  ),\n+);\n+test("x", other, () => {});@@CASE@@+const base = { skip: true };\n+const zero = 0, { ...copy } = base;\n+test("x", copy, () => {});@@CASE@@+const base = { skip: true };\n+const copy: {\n+  timeout?: number;\n+} = base;\n+test("x", copy, () => {});@@CASE@@+const base = { skip: true };\n+let copy;\n+({\n+  ...copy\n+} = base);\n+test("x", copy, () => {});@@CASE@@+it("assertMultiTestContext", (testContext) => {\n+  expect(\n+    testContext.skip("flaky"),\n+  ).toBe(1);\n+});\n@@CASE@@+it("assertSplitContext", (testContext) => {\n+  expect(\n+    testContext\n+      .skip("flaky"),\n+  ).toBe(1);\n+});\n@@CASE@@+it("x", (testContext) => {\n+  expect(testContext.skip("flaky")).toBe(1);\n+});\n@@CASE@@+it("x", (testContext) => {\n+  assert.ok(testContext.skip("flaky"));\n+});\n@@CASE@@+it("x", (testObj) => {\n+  testObj.skip("flaky");\n+});\n@@CASE@@+it("x", (s) => {\n+  s.skip("flaky");\n+});\n@@CASE@@diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1,2 +1,3 @@\n const skip = true;\n const pending = { skip };\n+test("x", pending, () => {});\n@@CASE@@+it("paginates", (rows) => {\n+  expect(rows.skip(2)).toEqual([3, 4]);\n+});\n@@CASE@@+test("paginates", (rows) => expect(rows.skip(2)).toHaveLength(2));\n@@CASE@@+it("paginatesRows", (rows) => {\n+  const tail = rows.skip(2);\n+  expect(tail).toEqual([3, 4]);\n+});\n@@CASE@@+it("paginatesLog", (rows) => {\n+  log(rows.skip(2));\n+});\n@@CASE@@+it("paginatesIf", (rows) => {\n+  if (rows.skip(2).length) {\n+    return;\n+  }\n+});\n@@CASE@@+it("paginatesStrict", (rows) => {\n+  strictEqual(rows.skip(2), 2);\n+});\n@@CASE@@+it("paginatesExpectMulti", (rows) => {\n+  expect(\n+    rows.skip(2),\n+  ).toEqual([3, 4]);\n+});\n@@CASE@@+it("paginatesAssertMulti", (rows) => {\n+  assert.equal(\n+    rows.skip(2),\n+    2,\n+  );\n+});\n@@CASE@@+test("adds", (t) => {\n+  return t.skip(2);\n+  require("./check.cjs");\n+});\n@@CASE@@+test("adds", (t) => {\n+  return t.skip(1234 + " flaky");\n+  require("./check.cjs");\n+});\n@@CASE@@+test("adds", (t) => {\n+  t\n+    .skip(2);\n+});\n@@CASE@@+test("adds", Object.freeze({\n+  timeout: 250,\n+  skip: true,\n+}), () => {\n+  require("./check.cjs");\n+});\n@@CASE@@+const check = test;\n+check\n+  .skip("adds", () => {\n+    require("./check.cjs");\n+  });\n@@CASE@@+const config = { skip: true }; test("x", () => {}, config);\n@@CASE@@+test.describe.skip("suite", () => {});\n@@CASE@@+suite.skip("suite", () => {});\n@@CASE@@+test.fixme("a", () => {});\n@@CASE@@+test("x", ()=>it.skip("inner", ()=>{}));\n@@CASE@@+test("x", (testContext = ctx) => testContext.skip("flaky"));\n@@CASE@@+const a = test;\n+const b = a;\n+b.skip("adds", () => {});\n@@CASE@@+const check = test, other = 1;\n+check.skip("adds", () => {});\n@@CASE@@+const myTest = test.extend({});\n+myTest.skip("adds", () => {});\n@@CASE@@+let opts;\n+opts ??= { skip: true };\n+test("x", opts, () => {});\n@@CASE@@+const { skip } = test;\n+skip("new test", () => {});\n@@CASE@@+const skipTest = it.skip;\n+skipTest("new test", () => {});\n`.split(
        '@@CASE@@',
      ),
    ]) {
      expect(detectAddedTestSkips(diff)).toEqual(['js_ts_test_skip']);
    }
    const zeroContext = (line: string, lineNo = 3) =>
      `diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -${lineNo - 1},0 +${lineNo},1 @@\n+${line}`;
    const sourceCases = [
      `  { skip: true },|test(\n  "works",\n  { skip: true },\n  () => {}\n);\n|3|js_ts_test_skip`,
      `  retry: 1,|it("works", {\n  skip: true,\n  retry: 1,\n}, () => {});\n|3|`,
      `const opts = { skip: true };|const opts = { skip: true };\ntest("x", opts, () => {});|1|js_ts_test_skip`,
      `      true,|test(\n  'adds',\n  {\n    skip:\n      true,\n  },\n  () => {},\n);\n|5|js_ts_test_skip`,
      `  { skip: 'flaky on macOS' },|test(\n  'adds',\n  { skip: 'flaky on macOS' },\n  () => {},\n);\n|3|js_ts_test_skip`,
      `    skip:,|test(\n  'adds',\n  {\n    skip:\n      true,\n  },\n  () => {},\n);\n|4|js_ts_test_skip`,
      `    ['skip']:|test(\n  'adds',\n  {\n    ['skip']:\n      true,\n  },\n  () => {},\n);\n|4|js_ts_test_skip`,
      `    skip:|test(\n  'adds',\n  {\n    skip:\n      'flaky',\n  },\n  () => {},\n);\n|4|js_ts_test_skip`,
      `  .skip("x");|test("a", (t) => {\n  t\n  .skip("x");\n});\n|3|js_ts_test_skip`,
      `  t["skip"]("x");|test("a", (t) => {\n  t["skip"]("x");\n});\n|2|js_ts_test_skip`,
      `  t?.skip?.("x");|test("a", (t) => {\n  t?.skip?.("x");\n});\n|2|js_ts_test_skip`,
      `  skip("x");|test("a", (t) => {\n  t.\n  skip("x");\n});\n|3|js_ts_test_skip`,
      `  ("x");|test("a", (t) => {\n  t.skip\n  ("x");\n});\n|3|js_ts_test_skip`,
      `  const vals = rows.skip(1);|test("a", () => {\n  const vals = rows.skip(1);\n});\n|2|`,
      `  skip("x");|test("a", (t) => {\n  t\n  .\n  skip("x");\n});\n|4|js_ts_test_skip`,
      `  skip,|const fn = ({\n  skip,\n}) => skip;\n|2|`,
      `  skip,|const opts = ({\n  skip,\n});\ntest("x", opts, () => {});\n|2|js_ts_test_skip`,
      ...`  skip,|const opts = {\n  skip,\n};\ntest("x", opts, () => {});\n|2|js_ts_test_skip@@CASE@@  .each([1])("x");|test("a", (t) => {\n  t\n  .skip\n  .each([1])("x");\n});\n|4|js_ts_test_skip@@CASE@@  skip,|const opts =\n{\n  skip,\n};\ntest("x", opts, () => {});\n|3|js_ts_test_skip@@CASE@@  skip,|function run({\n  skip,\n} = {}) {\n  return skip;\n}\n|2|@@CASE@@  skip,|const {\n  skip,\n} = test;\nskip("a", () => {});\n|2|js_ts_test_skip@@CASE@@  skip,|const {\n  skip,\n} = it;\nskip("a", () => {});\n|2|js_ts_test_skip@@CASE@@    skip,|test("a", (ctx) => {\n  const {\n    skip,\n  } = ctx;\n  skip("a");\n});\n|3|js_ts_test_skip@@CASE@@  test;|const { skip } =\n  test;\nskip("a", () => {});\n|2|js_ts_test_skip@@CASE@@  as any).skip;|const skipTest = (it\n  as any).skip;\n|2|js_ts_test_skip@@CASE@@  skip,|const opts = Object.assign({}, {\n  skip,\n});\ntest("x", opts, () => {});\n|2|js_ts_test_skip@@CASE@@  skip,|const opts = wrap({\n  skip,\n});\ntest("x", opts, () => {});\n|2|js_ts_test_skip@@CASE@@  skip,|const opts = wrap(({\n  skip,\n}));\ntest("x", opts, () => {});\n|2|js_ts_test_skip@@CASE@@  skip,|const mk = () => ({\n  skip,\n});\ntest("x", mk(), () => {});\n|2|js_ts_test_skip@@CASE@@  skip,|const fn = ({\n  skip,\n})\n  => skip;\n|2|@@CASE@@  .skip;|const skipTest = (it as any)\n  .skip;\n|2|js_ts_test_skip@@CASE@@  .skip;|const skipTest = it!\n  .skip;\n|2|js_ts_test_skip@@CASE@@  = test;|const { skip }\n  = test;\nskip("a");\n|2|js_ts_test_skip@@CASE@@  test);|const { skip } = (\n  test);\nskip("a");\n|2|js_ts_test_skip@@CASE@@  skip,|const\n{\n  skip,\n} = test;\nskip("a");\n|3|js_ts_test_skip@@CASE@@  any).skip;|const skipTest = (it as\n  any).skip;\n|2|js_ts_test_skip@@CASE@@  any).skip;|const skipTest = (it satisfies\n  any).skip;\n|2|js_ts_test_skip@@CASE@@  skip,|const {\n  skip,\n}\n  = test;\nskip("a");\n|2|js_ts_test_skip@@CASE@@  test|const {\n  skip,\n} = (\n  test\n);\nskip("a");\n|4|js_ts_test_skip@@CASE@@  .skip;|const skipTest = (it as any) as any\n  .skip;\n|2|js_ts_test_skip@@CASE@@  it|const skipTest = (\n  it\n).skip;\n|2|js_ts_test_skip@@CASE@@    skip,|const opts = (\n  {\n    skip,\n  }\n);\ntest("x", opts, () => {});\n|3|js_ts_test_skip@@CASE@@  skip: s,|const fn = ({\n  skip: s,\n}: Ctx) => s;\n|2|@@CASE@@  const opts = ok && { skip };|const opts = ok && { skip };\ntest("x", opts, () => {});\n|1|js_ts_test_skip@@CASE@@&& { skip };|const opts = ok\n&& { skip };\ntest("x", opts, () => {});\n|2|js_ts_test_skip@@CASE@@{ skip }|const cfg = wrap(\n{ skip }\n);\ntest("x", cfg, () => {});\n|2|js_ts_test_skip@@CASE@@const x = s["skip"];|const s = (\n  it\n);\nconst x = s["skip"];\n|4|js_ts_test_skip@@CASE@@test("x", ok && { skip }, () => {});|test("x", ok && { skip }, () => {});\n|1|js_ts_test_skip@@CASE@@  skip: s, }: Ctx) => s;|const fn = ({\n  skip: s, }: Ctx) => s;\n|2|@@CASE@@  skip: s, }, other) => s;|const fn = ({\n  skip: s, }, other) => s;\n|2|@@CASE@@if (data.skip) {|const data = this.fetch();\nif (data.skip) {\n}\n|2|@@CASE@@test("x", { skip: 0_0 }, () => {});|test("x", { skip: 0_0 }, () => {});\n|1|@@CASE@@test("x", { skip: 0e0 }, () => {});|test("x", { skip: 0e0 }, () => {});\n|1|@@CASE@@test("x", { skip: 00 }, () => {});|test("x", { skip: 00 }, () => {});\n|1|@@CASE@@    skip,|const fn = (\n  {\n    skip,\n  }: Ctx\n) => skip;\n|3|@@CASE@@  skip: s,|const fn = ({\n  skip: s,\n}, other) => s;\n|2|@@CASE@@  ok && { skip };|const cfg =\n  ok && { skip };\ntest("x", cfg, () => {});\n|2|js_ts_test_skip@@CASE@@  return ok && { skip };|function mk() {\n  return ok && { skip };\n}\ntest("x", mk(), () => {});\n|2|js_ts_test_skip@@CASE@@foo();|const s = it as any;\nif (s.skip) {}\nfoo();\n|3|@@CASE@@const m = { [skip]: 1 };|const m = { [skip]: 1 };\n|1|@@CASE@@if (cfg.skip) {}|let cfg = it as any;\ncfg = { payload: 1 };\nif (cfg.skip) {}\n|3|@@CASE@@foo();|const check = test;\ncheck.skip("adds", () => {});\nfoo();\n|3|@@CASE@@check.skip("adds", () => {});|const check = test;\nfunction helper() {\n  const check = () => true;\n  return check();\n}\ncheck.skip("adds", () => {});\n|6|js_ts_test_skip@@CASE@@const cfg = { [skip]: true };|const skip = "skip";\nconst cfg = { [skip]: true };\ntest("adds", cfg, () => {});\n|2|js_ts_test_skip@@CASE@@  return testContext.skip("flaky");|test("adds", (testContext) => {\n  return testContext.skip("flaky");\n});\n|2|js_ts_test_skip@@CASE@@page({ limit: 3, skip: 3 });|page({ limit: 3, skip: 3 });\n|1|@@CASE@@const pagination = { limit: 3, skip: 3 };|const pagination = { limit: 3, skip: 3 };\npage(pagination);\n|1|@@CASE@@  skip: true,|const opts = {\n  skip: true,\n};\ntest("x", opts, () => {});\n|2|js_ts_test_skip@@CASE@@const cfg = { skip: true };|const cfg = { skip: true };\ntest(\n  "x",\n  cfg,\n  () => {}\n);\n|1|js_ts_test_skip@@CASE@@    return testContext.skip("flaky");|test(\n  "adds",\n  async (\n    testContext,\n  ) => {\n    return testContext.skip("flaky");\n  },\n);\n|6|js_ts_test_skip@@CASE@@  expect(rows.skip(2)).toEqual([3, 4]);|it("paginates", (rows) => {\n  expect(rows.skip(2)).toEqual([3, 4]);\n});\n|2|js_ts_test_skip@@CASE@@page(opts);|const opts = { limit: 3, skip: 3 };\npage(opts);\n|2|@@CASE@@test("x", helper)|test("x", helper)\nconst wrap = (rows) => {\n  rows.skip(2);\n};\n|1|@@CASE@@test("x", helper);|test("x", helper);\nconst wrap = (rows) => {\n  rows.skip(2);\n};\n|1|@@CASE@@  skip: true,|const opts =\n{\n  skip: true,\n};\ntest("x", opts, () => {});\n|3|js_ts_test_skip@@CASE@@  skip: true,|const cfg = Object.freeze({\n  timeout: 250,\n  skip: true,\n});\ntest("adds", cfg, () => {});\n|3|js_ts_test_skip@@CASE@@  testContext.skip("flaky")|test("adds", (testContext) =>\n  testContext.skip("flaky")\n);\n|2|js_ts_test_skip@@CASE@@    .skip("flaky");|test("adds", (testContext) => {\n  testContext\n    .skip("flaky");\n});\n|3|js_ts_test_skip@@CASE@@test("adds", pending, fn);|const pending = { skip: true };\ntest("adds", pending, fn);\n|2|js_ts_test_skip@@CASE@@test("adds", cfg, () => {});|const cfg = { timeout: 2000 };\ntest("paginates", () => {\n  const cfg = { limit: 3, skip: 3 };\n  expect(page(cfg)).toEqual([1, 2]);\n});\ntest("adds", cfg, () => {});\n|6|@@CASE@@test("x", () => { page({ limit: 3, skip: 3 }); });|test("x", () => { page({ limit: 3, skip: 3 }); });\n|1|@@CASE@@console.log(1);|const pending = { skip: true };\ntest.skip("existing", fn);\nfunction helper() { return 1; }\nconsole.log(1);\n|4|@@CASE@@      .skip("flaky"),|it("assertSplit", (testContext) => {\n  expect(\n    testContext\n      .skip("flaky"),\n  ).toBe(1);\n});\n|4|js_ts_test_skip@@CASE@@console.log(1);|const pending = { skip: true };\ntest.skip("existing", fn);\nfunction helper() { return 1; }\nconsole.log(1);\n|4|@@CASE@@    testContext.skip("flaky"),|test(\n  "adds",\n  (testContext) =>\n    testContext.skip("flaky"),\n);\n|4|js_ts_test_skip@@CASE@@  testContext.skip("flaky")|beforeEach((testContext) =>\n  testContext.skip("flaky")\n);\n|2|js_ts_test_skip@@CASE@@    testContext.skip("flaky");|it("x", (testContext) => {\n  expect(\n    () => {\n      testContext.skip("flaky");\n    },\n  ).toThrow();\n});\n|4|js_ts_test_skip@@CASE@@    testContext.value,|it("x", (testContext) => {\n  assert.equal(\n    testContext.value,\n    1,\n  );\n});\n|3|@@CASE@@    testContext.skip("flaky"),|it("x", (testContext) => {\n  foo.expect(\n    testContext.skip("flaky"),\n  );\n});\n|3|js_ts_test_skip@@CASE@@  ).toBe(1); testContext.skip("flaky");|it("x", (testContext) => {\n  expect(\n    1,\n  ).toBe(1); testContext.skip("flaky");\n});\n|4|js_ts_test_skip@@CASE@@const f = () => {}; test("x", cfg, () => {});|const cfg = { skip: true };\nconst f = () => {}; test("x", cfg, () => {});\n|2|js_ts_test_skip@@CASE@@function g() {} test("x", cfg, () => {});|const cfg = { skip: true };\nfunction g() {} test("x", cfg, () => {});\n|2|js_ts_test_skip@@CASE@@[1].map((x) => x); test("x", cfg, () => {});|const cfg = { skip: true };\n[1].map((x) => x); test("x", cfg, () => {});\n|2|js_ts_test_skip@@CASE@@  function inner({ [cfg]: v }) { return cfg.skip; }|function outer() {\n  const cfg = it as any;\n  function inner({ [cfg]: v }) { return cfg.skip; }\n}\n|3|js_ts_test_skip@@CASE@@    return cfg.skip;|function outer() {\n  const cfg = it as any;\n  function inner({ [cfg]: v }) {\n    return cfg.skip;\n  }\n}\n|4|js_ts_test_skip@@CASE@@  items.map((cfg) => (cfg, cfg.skip));|function outer() {\n  const cfg = it as any;\n  items.map((cfg) => (cfg, cfg.skip));\n}\n|3|@@CASE@@  function inner([cfg]) { return cfg.skip; }|function outer() {\n  const cfg = it as any;\n  function inner([cfg]) { return cfg.skip; }\n}\n|3|@@CASE@@    testContext.skip("flaky");|beforeEach(\n  (testContext) => {\n    testContext.skip("flaky");\n  },\n);\n|3|js_ts_test_skip@@CASE@@    testContext.skip("flaky");|afterEach(\n  async (\n    testContext,\n  ) => {\n    testContext.skip("flaky");\n  },\n);\n|5|js_ts_test_skip@@CASE@@test("adds", cfg, () => {});|const defaults = Object.freeze({ skip: true });\nconst cfg = {\n  timeout: 250,\n  ...defaults,\n};\ntest("adds", cfg, () => {});\n|6|js_ts_test_skip@@CASE@@test("adds", cfg, () => {});|const defaults = Object.freeze({ timeout: 1 });\nconst cfg = {\n  timeout: 250,\n  ...defaults,\n};\ntest("adds", cfg, () => {});\n|6|@@CASE@@  items.map((cfg) => wrap(cfg.skip(inner())));|function outer() {\n  const cfg = it as any;\n  items.map((cfg) => wrap(cfg.skip(inner())));\n}\n|3|@@CASE@@  function inner(cfg) { if (x) { return cfg.skip(inner()); } }|function outer() {\n  const cfg = it as any;\n  function inner(cfg) { if (x) { return cfg.skip(inner()); } }\n}\n|3|@@CASE@@test("x", rest, () => {});|const defaults = { skip: true };\nconst { ...rest } = defaults;\ntest("x", rest, () => {});\n|3|js_ts_test_skip@@CASE@@test("x", cfg, () => {});|const defaults = { skip: true };\nconst cfg = Object.assign(\n  {},\n  defaults,\n);\ntest("x", cfg, () => {});\n|6|js_ts_test_skip@@CASE@@test("x", cfg, () => {});|const defaults = { timeout: 1 };\nconst cfg = Object.freeze(\n  defaults,\n);\ntest("x", cfg, () => {});\n|6|@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst {\n  ...copy\n} = base;\ntest("x", copy, () => {});\n|5|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst { ...copy }: any = base;\ntest("x", copy, () => {});\n|3|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst { ...copy } =\n  base;\ntest("x", copy, () => {});\n|4|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst [copy] = [base];\ntest("x", copy, () => {});\n|3|js_ts_test_skip@@CASE@@test("x", cfg, () => {});|const cfg = {};\nObject.assign(cfg, {\n  skip: true,\n});\ntest("x", cfg, () => {});\n|5|js_ts_test_skip@@CASE@@test("x", cfg, () => {});|const base = { skip: true };\nconst cfg = {};\nObject.assign(cfg, {\n  ...base,\n});\ntest("x", cfg, () => {});\n|6|js_ts_test_skip@@CASE@@test("x", cfg, () => {});|const base = { skip: true };\nconst cfg = {};\nObject.assign(\n  cfg,\n  base,\n);\ntest("x", cfg, () => {});\n|7|js_ts_test_skip@@CASE@@test("x", cfg, () => {});|const base = { skip: true };\nconst cfg = {};\nObject.assign(cfg,\n  base,\n);\ntest("x", cfg, () => {});\n|6|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { timeout: 1 };\nconst {\n  ...copy\n} = base;\ntest("x", copy, () => {});\n|5|@@CASE@@test("x", copy, () => {});|const base = { skip: true, nested: {} };\nconst { nested: { ...copy } } = base;\ntest("x", copy, () => {});\n|3|@@CASE@@test("x", cfg, () => {});|const cfg = {};\nObject.assign(cfg, {\n  skip: false,\n});\ntest("x", cfg, () => {});\n|5|@@CASE@@test("x", cfg, () => {});|const base = { skip: true };\nconst cfg = {};\nObject.assign(cfg, base.timeout);\ntest("x", cfg, () => {});\n|4|@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst { ...copy }:\n  any = base;\ntest("x", copy, () => {});\n|4|js_ts_test_skip@@CASE@@test("x", other, () => {});|const base = { skip: true };\nconst other = {};\nObject.assign(\n  {},\n  Object.assign(\n    other,\n    base,\n  ),\n);\ntest("x", other, () => {});\n|10|js_ts_test_skip@@CASE@@test("x", other, () => {});|const base = { skip: true };\nconst cfg = {};\nconst other = {};\nObject.assign(cfg, Object.assign(other, base));\ntest("x", other, () => {});\n|5|js_ts_test_skip@@CASE@@test("x", other, () => {});|const base = { timeout: 1 };\nconst other = {};\nObject.assign(\n  {},\n  Object.assign(\n    other,\n    base,\n  ),\n);\ntest("x", other, () => {});\n|10|@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst { ...copy } = base?.timeout;\ntest("x", copy, () => {});\n|3|@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst { ...copy } = base.timeout;\ntest("x", copy, () => {});\n|3|@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst [copy] = [base.timeout];\ntest("x", copy, () => {});\n|3|@@CASE@@test("x", cfg, () => {});|const base = { skip: true };\nconst cfg = { ...base.timeout };\ntest("x", cfg, () => {});\n|3|@@CASE@@test("x", cfg, () => {});|const base = { skip: true };\nconst cfg = { ...base?.timeout };\ntest("x", cfg, () => {});\n|3|@@CASE@@test("x", cfg, () => {});|const base = { skip: true };\nconst cfg = { ...base["timeout"] };\ntest("x", cfg, () => {});\n|3|@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst zero = 0, { ...copy } = base;\ntest("x", copy, () => {});\n|3|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst zero = 0, {\n  ...copy\n} = base;\ntest("x", copy, () => {});\n|5|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst copy:\n  Record<string, unknown> = base;\ntest("x", copy, () => {});\n|4|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst copy: {\n  timeout?: number;\n} = base;\ntest("x", copy, () => {});\n|5|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst copy: Map<string, number> = base as any;\ntest("x", copy, () => {});\n|3|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nlet copy: { timeout?: number };\ntest("x", copy, () => {});\n|3|@@CASE@@test("x", copy, () => {});|const base = { timeout: 1 };\nconst copy: {\n  timeout?: number;\n} = base;\ntest("x", copy, () => {});\n|5|@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nconst copy = {};\n({ ...copy } = base);\ntest("x", copy, () => {});\n|4|js_ts_test_skip@@CASE@@test("x", copy, () => {});|const base = { skip: true };\nlet copy;\n({\n  ...copy\n} = base);\ntest("x", copy, () => {});\n|6|js_ts_test_skip@@CASE@@test("x", other, () => {});|const base = { skip: true };\nconst other = { timeout: 1 };\n({ ...base });\ntest("x", other, () => {});\n|4|@@CASE@@test("x", other, () => {});|const base = { skip: true };\nconst other = { timeout: 1 };\nconst arr = [1, { ...base }];\ntest("x", other, () => {});\n|4|@@CASE@@  expect(testContext.skip("flaky")).toBe(1);|it("x", (testContext) => {\n  expect(testContext.skip("flaky")).toBe(1);\n});\n|2|js_ts_test_skip@@CASE@@    testContext.skip("flaky"),|it("x", (testContext) => {\n  expect(\n    testContext.skip("flaky"),\n  ).toBe(1);\n});\n|3|js_ts_test_skip@@CASE@@      .skip("flaky"),|it("x", (testContext) => {\n  expect(\n    testContext\n      .skip("flaky"),\n  ).toBe(1);\n});\n|4|js_ts_test_skip@@CASE@@  assert.ok(testContext.skip("flaky"));|it("x", (testContext) => {\n  assert.ok(testContext.skip("flaky"));\n});\n|2|js_ts_test_skip@@CASE@@  testObj.skip("flaky");|it("x", (testObj) => {\n  testObj.skip("flaky");\n});\n|2|js_ts_test_skip@@CASE@@  s.skip("flaky");|it("x", (s) => {\n  s.skip("flaky");\n});\n|2|js_ts_test_skip@@CASE@@  const tail = t.skip(2);|it("rows", (t) => {\n  const tail = t.skip(2);\n  expect(tail).toEqual([3, 4]);\n});\n|2|js_ts_test_skip@@CASE@@  expect(rows.skip(2)).toEqual([3, 4]);|it("paginates", (rows) => {\n  expect(rows.skip(2)).toEqual([3, 4]);\n});\n|2|js_ts_test_skip@@CASE@@testContext.skip("flaky");|it("x", (testContext) =>\n  testContext.ok()\n);\ntestContext.skip("flaky");\n|4|@@CASE@@test("x", cfg, () => {});|const defaults = { timeout: 1 };\nconst cfg = 1; use(defaults);\ntest("x", cfg, () => {});\n|3|@@CASE@@test("x", pending, () => {});|const skip = true;\nconst pending = { skip };\ntest("x", pending, () => {});\n|3|js_ts_test_skip@@CASE@@    true,|const opts = {\n  skip:\n    true,\n};\ntest("adds", opts, () => {});\n|3|js_ts_test_skip@@CASE@@test("adds", { timeout: pending.timeout }, fn);|const pending = { skip: true, timeout: 5000 };\ntest("unavailable", pending, () => {});\ntest("adds", { timeout: pending.timeout }, fn);\n|3|@@CASE@@  rows.skip(2);|test("paginates", () => {\n  const rows = loadRows();\n  rows.skip(2);\n});\n|3|@@CASE@@  .skip("adds", () => {|const check = test;\ncheck\n  .skip("adds", () => {\n    require("./check.cjs");\n  });\n|3|js_ts_test_skip@@CASE@@test("adds", { timeout: base["timeout"] }, fn);|const base = { skip: true, timeout: 5 };\ntest("keeps", base, () => {});\nfunction fn() {}\ntest("adds", { timeout: base["timeout"] }, fn);\n|4|@@CASE@@t.skip(1 + 1);|t.skip(1 + 1);\n|1|@@CASE@@test("x", copy, () => {});|let copy: { timeout?: number };\nconst base = { skip: true };\ntest("x", copy, () => {});\n|3|@@CASE@@test("x", () => {}, config);|const config = { skip: true };\ntest("x", () => {}, config);\n|2|js_ts_test_skip@@CASE@@skip("new test", () => {});|const { skip } = test;\nskip("new test", () => {});\n|2|js_ts_test_skip@@CASE@@skipTest("new test", () => {});|const skipTest = it.skip;\nskipTest("new test", () => {});\n|2|js_ts_test_skip@@CASE@@test("x", (opts) => expect(opts).toBe(1));|const opts = { skip: true };\ntest("x", (opts) => expect(opts).toBe(1));\n|2|@@CASE@@const f = (opts) => opts; test("x", cfg, () => {});|const opts = { skip: true };\nconst f = (opts) => opts; test("x", cfg, () => {});\n|2|@@CASE@@skip("new", () => {});|const {\n skip,\n} = test;\nskip("new", () => {});\n|4|js_ts_test_skip@@CASE@@skipAll("new", () => {});|const skipAll =\n test.skip;\nskipAll("new", () => {});\n|3|js_ts_test_skip@@CASE@@myTest.skip("adds", () => {});|const myTest = test.extend({ fixture: async ({}, use) => { await use(1); } });\nmyTest.skip("adds", () => {});\n|2|js_ts_test_skip@@CASE@@myTest.skip("adds", () => {});|const myTest = test.extend({\n  timeout: 1000,\n});\nmyTest.skip("adds", () => {});\n|4|js_ts_test_skip@@CASE@@const next = items?.skip(2);|const { skip } = test;\nconst next = items?.skip(2);\n|2|@@CASE@@skipTest("new", () => {});|const skipTest = it.skip;\n{\nconst skipTest = () => {};\n}\nskipTest("new", () => {});\n|5|js_ts_test_skip@@CASE@@function helper(skipTest) { skipTest(); }|const skipTest = it.skip;\nfunction helper(skipTest) { skipTest(); }\n|2|@@CASE@@function helper(opts) { test("x", opts); }|const opts = { skip: true };\nfunction helper(opts) { test("x", opts); }\n|2|@@CASE@@test("x", () => {}, config satisfies TestOptions);|const config = { skip: true };\ntest("x", () => {}, config satisfies TestOptions);\n|2|js_ts_test_skip@@CASE@@test("x", () => {}, (config));|const config = { skip: true };\ntest("x", () => {}, (config));\n|2|js_ts_test_skip@@CASE@@const cfg = (opts) => ({ ...opts });|const opts = { skip: true };\nconst cfg = (opts) => ({ ...opts });\ntest("x", cfg, () => {});\n|2|@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nfunction helper(foo) {\n  return foo;\n}\nfoo.skip('x');\n|5|js_ts_test_skip@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nfunction helper(foo) {\n  foo.skip();\n}\n|3|@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nfunction helper() {\n  const foo = { skip() {} };\n  foo.skip();\n}\nfoo.skip('x');\n|6|js_ts_test_skip@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nfunction helper() {\n  const foo = { skip() {} };\n  foo.skip();\n}\n|4|@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nfunction helper(foo)\n{\n  foo.skip();\n}\n|4|@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nif (true) { const foo = 1; console.log(foo); }\nfoo.skip('x');\n|3|js_ts_test_skip@@CASE@@  foo.skip('x');|import { test as foo } from 'vitest';\nfunction helper(foo) {}\n{\n  foo.skip('x');\n}\n|4|js_ts_test_skip@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nconst id = (foo) =>\n  foo.skip();\n|3|@@CASE@@foo.skip('real');|import { test as foo } from 'vitest';\nconst id = (foo) =>\n  foo.skip();\nfoo.skip('real');\n|4|js_ts_test_skip@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nconst f = (foo) =>\n{\n  foo.skip();\n}\nfoo.skip('real');\n|4|@@CASE@@foo.skip('real');|import { test as foo } from 'vitest';\nconst f = (foo) =>\n{\n  foo.skip();\n}\nfoo.skip('real');\n|6|js_ts_test_skip@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nif (x) { const foo = 1; } foo.skip('x');\n|2|js_ts_test_skip@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nfoo.skip('x'); function helper(foo) { return foo; }\n|2|js_ts_test_skip@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nfunction helper(foo) { return foo; } foo.skip('x');\n|2|js_ts_test_skip@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nfunction helper(foo) { foo.skip(); }\n|2|@@CASE@@} foo.skip('x');|import { test as foo } from 'vitest';\nfunction helper(foo) {\n  return foo;\n} foo.skip('x');\n|4|js_ts_test_skip@@CASE@@  foo.skip(); foo.skip('x');|import { test as foo } from 'vitest';\nconst f = (foo) =>\n  foo.skip(); foo.skip('x');\n|3|js_ts_test_skip@@CASE@@foo['skip']('x', () => {});|import { test as foo } from 'vitest';\nfoo['skip']('x', () => {});\n|2|js_ts_test_skip@@CASE@@foo['skipIf'](cond, 'x', () => {});|import { test as foo } from 'vitest';\nfoo['skipIf'](cond, 'x', () => {});\n|2|js_ts_test_skip@@CASE@@if (x) { const { foo } = obj; foo.skip(); }|import { test as foo } from 'vitest';\nif (x) { const { foo } = obj; foo.skip(); }\n|2|@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nif (x) { const { foo } = obj; foo.skip(); }\nfoo.skip('x');\n|3|js_ts_test_skip@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nfunction helper(obj) {\n  const {\n    foo,\n  } = obj;\n  foo.skip();\n}\n|6|@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nfunction helper(obj) {\n  const {\n    foo,\n  } = obj;\n  foo.skip();\n}\nfoo.skip('x');\n|8|js_ts_test_skip@@CASE@@foo['skip']('x', () => {});|import { test as foo } from 'vitest';\nfoo['skip']('x', () => {});\n|2|js_ts_test_skip@@CASE@@foo['skipIf'](cond, 'x', () => {});|import { test as foo } from 'vitest';\nfoo['skipIf'](cond, 'x', () => {});\n|2|js_ts_test_skip@@CASE@@.skip('x', () => {});|import { test as foo } from 'vitest';\nfoo\n.skip('x', () => {});\n|3|js_ts_test_skip@@CASE@@['skip']('x', () => {});|import { test as foo } from 'vitest';\nfoo\n['skip']('x', () => {});\n|3|js_ts_test_skip@@CASE@@?.['skip']('x', () => {});|import { test as foo } from 'vitest';\nfoo\n?.['skip']('x', () => {});\n|3|js_ts_test_skip@@CASE@@  { skip: true },|test\n(\n  'x',\n  { skip: true },\n  () => {}\n);\n|4|js_ts_test_skip@@CASE@@  { skip: true },|import { test as foo } from 'vitest';\nfoo\n(\n  'x',\n  { skip: true },\n  () => {}\n);\n|5|js_ts_test_skip@@CASE@@test("x", ({ skip }, done) => { expect(skip).toBe(1); done(); })|const noop = 1;\ntest("x", ({ skip }, done) => { expect(skip).toBe(1); done(); });\n|2|@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\ntry {\n  foo();\n} catch (foo) {\n  foo.skip();\n}\n|5|@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\ntry {\n  foo();\n} catch ({ foo }) {\n  foo.skip();\n}\n|5|@@CASE@@  foo.skip();|import { test as foo } from 'vitest';\nfunction helper() {\n  foo.skip();\n  var foo;\n}\n|3|@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nfunction helper() {\n  foo.skip();\n  var foo;\n}\nfoo.skip('x');\n|6|js_ts_test_skip@@CASE@@  foo.skip()|import { test as foo } from 'vitest';\nconst f = (foo) =>\n  foo.skip()\nfoo.skip('x');\n|3|@@CASE@@foo.skip('x');|import { test as foo } from 'vitest';\nconst f = (foo) =>\n  foo.skip()\nfoo.skip('x');\n|4|js_ts_test_skip@@CASE@@foo.skip('x')|import { test as foo } from 'vitest';\nconst f = (foo) =>\n  foo.skip()\nfoo.skip('x')\n|4|js_ts_test_skip`.split(
        '@@CASE@@',
      ),
    ];
    for (const row of sourceCases) {
      const [line, source, lineNo, expected] = row.split('|');
      expect(
        detectAddedTestSkips(zeroContext(line!, Number(lineNo)), {
          readSource: () => source!,
        }),
      ).toEqual(expected ? [expected] : []);
    }
  });
});
