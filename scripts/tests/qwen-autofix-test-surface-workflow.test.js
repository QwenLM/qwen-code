/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  count as countTestSurface,
  measure as measureTestSurface,
} from '../../.github/scripts/count-test-surface.mjs';

describe('count-test-surface: the declared test surface of a test file', () => {
  // The instrument the test-weakening gate rests on. `count` is exercised
  // in-process on a table of shapes (each row names what the parser must
  // see through), and the CLI contract once through a real spawn; the
  // attribution algebra of `measure` is exercised on blob files directly.
  const surface = (source, path = 'a.test.ts') => {
    const r = countTestSurface(source.join('\n'), path);
    return { a: r.assertions, e: r.enabled, d: r.disabled };
  };

  it.each([
    [
      'counts a called matcher chain once, however it is chained',
      [
        "it('a', () => {",
        '  expect(one()).toBe(1);',
        '  expect(x).not.toBe(1);',
        '  expect(x).resolves.toEqual({ a: 1 });',
        '});',
      ],
      { a: 3, e: 1, d: [] },
    ],
    [
      'counts awaited, returned and arrow-bodied assertions',
      [
        "it('a', async () => {",
        '  await expect(p).rejects.toThrow();',
        '  await vi.waitFor(() => expect(x).toBe(1));',
        '  return expect(q).resolves.toBe(2);',
        '});',
      ],
      { a: 3, e: 1, d: [] },
    ],
    [
      'counts expect.soft/poll with a matcher and expect.unreachable',
      [
        "it('a', () => {",
        '  expect.soft(x).toBe(1);',
        '  expect.poll(() => y).toBe(2);',
        "  expect.unreachable('never');",
        '});',
      ],
      { a: 3, e: 1, d: [] },
    ],
    [
      'counts assert() and assert.member() but not an uncalled member',
      [
        "it('a', () => {",
        '  assert(x);',
        '  assert.equal(a, b);',
        '  const eq = assert.deepEqual;',
        '  console.assert(x);',
        '});',
      ],
      { a: 2, e: 1, d: [] },
    ],
    [
      'counts a supertest .expect( member call once per chain',
      [
        "it('a', async () => {",
        "  await request(app).get('/').expect(200).expect('x', /y/);",
        '});',
      ],
      { a: 1, e: 1, d: [] },
    ],
    [
      'does not count a bare expect(), a property-accessed matcher, or an argument',
      [
        "it('a', () => {",
        '  expect(one());',
        '  const dropped = expect(two()).toBe;',
        '  expect.soft(x);',
        '  fn(expect.anything(), expect.objectContaining({}));',
        '});',
      ],
      { a: 0, e: 1, d: [] },
    ],
    [
      'sees through comments, strings, regex literals and templates',
      [
        "it('a', () => {",
        '  /* expect(one()).toBe(1); */',
        '  // expect(two()).toBe(2);',
        "  const s = 'expect(x).toBe(1)';",
        '  const r = /expect\\(x\\)\\.toBe\\(1\\)/;',
        '  const t = `expect(${s}).toBe(1)`;',
        '  expect(three()).toBe(3);',
        '});',
      ],
      { a: 1, e: 1, d: [] },
    ],
    [
      'sees an assertion formatted across lines',
      [
        "it('a', () => {",
        '  expect(',
        '    one(),',
        '  ).toBe(',
        '    1,',
        '  );',
        '});',
      ],
      { a: 1, e: 1, d: [] },
    ],
    [
      'sees through JSX, in both directions',
      [
        "it('a', () => {",
        "  expect(render(<Foo bar={1} />).getByText('x')).toBeTruthy();",
        '  const html = <div>expect(two()).toBe(2)</div>;',
        '});',
      ],
      { a: 1, e: 1, d: [] },
      'a.test.tsx',
    ],
    [
      'reads every collector spelling of a disabled registration',
      [
        "it.skip('a', fn);",
        "test.todo('b');",
        "describe.concurrent.skip('c', fn);",
        "it.skip.each([1])('d %s', fn);",
        "it['skip']('e', fn);",
        "it['\\x73kip']('f', fn);",
        "it.\\u0073kip('g', fn);",
        "it?.skip('h', fn);",
        'it',
        "  .skip('i', fn);",
        "it.skip.each`table`('j', fn);",
        "xit('k', fn);",
        "xdescribe('l', fn);",
        "suite.todo('m', fn);",
      ],
      {
        a: 0,
        e: 0,
        d: [
          'test:a',
          'test:b',
          'describe:c',
          'test:d %s',
          'test:e',
          'test:f',
          'test:g',
          'test:h',
          'test:i',
          'test:j',
          'test:k',
          'describe:l',
          'describe:m',
        ],
      },
    ],
    [
      'reads a literal skipIf/runIf and a literal options object, not a condition',
      [
        "it.skipIf(true)('a', fn);",
        "it.runIf(false)('b', fn);",
        "it('c', { skip: true }, fn);",
        "it('d', { 'todo': true }, fn);",
        "it.each(getCases())('e', { skip: true }, fn);",
        "it.skipIf(process.platform === 'win32')('f', fn);",
        "it.runIf(cond)('g', fn);",
        "it('h', { skip: cond }, fn);",
        "it('i', opts, fn);",
      ],
      {
        a: 0,
        e: 4,
        d: ['test:a', 'test:b', 'test:c', 'test:d', 'test:e'],
      },
    ],
    [
      'reads a body-level unconditional skip, not the condition-valued guard',
      [
        "it('a', (ctx) => { ctx.skip(); expect(x).toBe(1); });",
        "it('b', () => { skip('reason'); });",
        "it('c', function () { this.skip(true); });",
        "it('d', () => { skip(process.platform === 'win32', 'reason'); expect(x).toBe(1); });",
        "it('e', () => { skip(cond); });",
      ],
      { a: 1, e: 2, d: ['test:a', 'test:b', 'test:c'] },
    ],
    [
      'measures what a conditional guard shelters; drops what an unconditional return shelters',
      [
        // The environment-guard idiom: a CONDITIONAL return silences
        // nothing — the runner may still reach the assertions, and the
        // header delegates the condition to the runner (R27-21: HEAD's
        // own contract.test.ts measured {assertions: 0} from exactly
        // this shape).
        "it('a', () => {",
        '  if (!process.env.X) {',
        '    return;',
        '  }',
        '  expect(x).toBe(1);',
        '});',
        "it('b', () => { expect(x).toBe(1); return; });",
        // …while an UNCONDITIONAL one still reports the test PASSED
        // having asserted nothing, whatever constant it carries.
        "it('c', () => { return; expect(x).toBe(1); });",
        "it('d', () => { return 1; expect(x).toBe(1); });",
        "it('e', () => { const h = (m) => { if (m) { return; } }; expect(x).toBe(1); });",
        "it('f', () => { return expect(p).resolves.toBe(1); });",
      ],
      { a: 4, e: 6, d: [] },
    ],
    [
      'reads a truthy options constant and the fails option, not a condition',
      [
        "it('a', { skip: 'flaky under load' }, fn);",
        "it('b', { fails: true }, fn);",
        "it('c', { skip: cond }, fn);",
        "it('d', { skip: false }, fn);",
      ],
      { a: 0, e: 2, d: ['test:a', 'test:b'] },
    ],
    [
      'propagates a disabled describe to everything registered inside it',
      [
        "describe.skip('new wrapper', () => {",
        "  it('a', () => { expect(x).toBe(1); });",
        "  it('b', fn);",
        '});',
        "describe('d', { skip: true }, () => { it('c', fn); });",
        "it('e', fn);",
      ],
      {
        a: 0,
        e: 1,
        d: ['describe:new wrapper', 'test:a', 'test:b', 'describe:d', 'test:c'],
      },
    ],
    [
      'folds constants in skipIf/runIf and computed collector names',
      [
        "it.skipIf(!!true)('a', fn);",
        "it.runIf(!true)('b', fn);",
        "it.skipIf(!false)('c', fn);",
        "it['ski' + 'p']('d', fn);",
        "it.skipIf(!cond)('e', fn);",
        "it[S]('f', fn);",
      ],
      { a: 0, e: 2, d: ['test:a', 'test:b', 'test:c', 'test:d'] },
    ],
    [
      'reads a constant through a type-only wrapper',
      [
        "it.skipIf(true as boolean)('a', fn);",
        "it.runIf(false as boolean)('b', fn);",
        "it('c', { skip: true } as const, fn);",
        "it('d', { skip: (true as boolean) }, fn);",
        "it.skipIf(<boolean>true)('e', fn);",
        "it.skipIf(true!)('f', fn);",
        "it.skipIf(true satisfies boolean)('g', fn);",
        // A wrapper around a runtime value stays a condition.
        "it.skipIf(process.env.CI as boolean)('h', fn);",
      ],
      {
        a: 0,
        e: 1,
        d: [
          'test:a',
          'test:b',
          'test:c',
          'test:d',
          'test:e',
          'test:f',
          'test:g',
        ],
      },
    ],
    [
      'folds a comparison, equality or logical operator of two constants',
      [
        "it.skipIf(1 === 1)('a', fn);",
        "describe.skipIf(2 > 1)('b', fn);",
        "it.skipIf('x' !== '')('c', fn);",
        "it.skipIf(1 && true)('d', fn);",
        "it.runIf(1 > 2)('e', fn);",
        "it('f', { skip: 1 === 1 }, fn);",
        // Placeholder folds and bigint arithmetic stay opaque to
        // comparison: `{} === {}` is false at runtime, `1n === 1` too.
        "it.skipIf({} === {})('g', fn);",
        "it.skipIf(1n === 1)('h', fn);",
        "it['' || 'skip']('i', fn);",
      ],
      {
        a: 0,
        e: 2,
        d: [
          'test:a',
          'describe:b',
          'test:c',
          'test:d',
          'test:e',
          'test:f',
          'test:i',
        ],
      },
    ],
    [
      "applies the runner's own rule to body skips: only `false` keeps the test",
      [
        "it('a', (ctx) => { ctx.skip(null); });",
        "it('b', (ctx) => { ctx.skip(0); });",
        "it('c', (ctx) => { ctx.skip(undefined); });",
        "it('d', (ctx) => { ctx.skip(false); });",
        "it('e', (ctx) => { if (cond) ctx.skip(); expect(x).toBe(1); });",
        "it('f', (ctx) => { cond && ctx.skip(); });",
        "it('g', (ctx) => { cond ? ctx.skip() : run(); });",
      ],
      { a: 1, e: 4, d: ['test:a', 'test:b', 'test:c'] },
    ],
    [
      'measures the assertions behind a conditional return, whatever it yields',
      [
        // R27-27: the silencer no longer keys on the return's VALUE —
        // sync and async spellings of the same conditional guard read
        // alike, and both keep the sheltered assertions.
        "it('a', () => { if (x) { return undefined; } expect(x).toBe(1); });",
        "it('b', () => { if (x) return null; expect(x).toBe(1); });",
        "it('c', () => { if (x) return void 0; expect(x).toBe(1); });",
        "it('d', () => { if (x) return 1; expect(x).toBe(1); });",
        "it('e', async () => { if (x) return Promise.resolve(); expect(x).toBe(1); });",
        "it('f', async () => { if (x) return await go(); expect(x).toBe(1); });",
        // ...as is one that follows every assertion, or one inside a
        // nested function the test merely defines.
        "it('g', () => { expect(x).toBe(1); return; });",
        "it('h', () => { const h = () => { return; }; expect(x).toBe(1); });",
      ],
      { a: 8, e: 8, d: [] },
    ],
    [
      'counts an assertion chain used as a variable initializer',
      [
        "it('a', async () => {",
        "  const res = await request(app).get('/').expect(202);",
        '  const shape = expect.objectContaining({});',
        '  const e = expect;',
        '});',
      ],
      { a: 1, e: 1, d: [] },
    ],
    [
      'keeps a describe out of the enabled-test count',
      ["describe('d', () => { it('a', fn); });", "it('b', fn);"],
      { a: 0, e: 2, d: [] },
    ],
    [
      'reads a file-scope body skip as disabling the whole file',
      [
        'beforeEach((ctx) => { ctx.skip(); });',
        "it('a', () => { expect(x).toBe(1); });",
        "it('b', () => { expect(y).toBe(2); });",
      ],
      { a: 0, e: 0, d: ['test:a', 'test:b'] },
    ],
    [
      'keeps a conditional hook skip, a helper and a plain callback out of it',
      [
        'beforeEach((ctx) => { if (cond) ctx.skip(); });',
        'const helper = (ctx) => ctx.skip();',
        // A callback handed to something that is NOT a collector hook says
        // nothing about whether the file's tests run — at file scope...
        'const cases = table.map((n) => makeCase(n, (ctx) => ctx.skip()));',
        "it('a', () => { expect(x).toBe(1); });",
      ],
      { a: 1, e: 1, d: [] },
    ],
    [
      '...and the same boundary one level down, inside a describe',
      [
        "describe('d', () => {",
        '  const cases = table.map((n) => makeCase(n, (ctx) => ctx.skip()));',
        "  it('a', () => { expect(x).toBe(1); });",
        '});',
      ],
      { a: 1, e: 1, d: [] },
    ],
    [
      'reads collector names by their own entries, never the prototype',
      [
        // `'toString' in {}` is true through the prototype chain: a helper
        // named after any Object.prototype member must stay a helper.
        'const toString = (cb) => cb();',
        "it('a', () => { expect(one()).toBe(1); });",
        'toString(() => { expect(two()).toBe(2); });',
        'valueOf(() => { expect(three()).toBe(3); });',
      ],
      { a: 3, e: 1, d: [] },
    ],
    [
      'folds every constant shape a return or a collector option can carry',
      [
        // A CONDITIONAL return silences nothing whatever it yields
        // (R27-21) — the constant folding is exercised on the collector
        // spellings below, where it decides enabled state.
        "it('a', () => { if (!r) return -1; expect(x).toBe(1); });",
        "it('b', () => { if (!r) return {}; expect(x).toBe(1); });",
        "it('c', () => { if (!r) return []; expect(x).toBe(1); });",
        "it('d', () => { if (!r) return 1n; expect(x).toBe(1); });",
        "it('e', () => { if (!r) return NaN; expect(x).toBe(1); });",
        // A value the runner may AWAIT is ordinary control flow.
        "it('f', () => { if (!r) return go(); expect(x).toBe(1); });",
        "it.skipIf(-1)('g', fn);",
        "it.runIf(-0)('h', fn);",
        "it('i', { skip: -1 }, fn);",
      ],
      { a: 6, e: 6, d: ['test:g', 'test:h', 'test:i'] },
    ],
    [
      'measures a conditional constant return through wrappers and templates alike',
      [
        // The wrappers and template spellings fold as constants, but a
        // CONDITIONAL return silences nothing either way (R27-21) — the
        // fold decides the UNCONDITIONAL arms elsewhere in this table.
        "it('a', () => { if (!r) return undefined as void; expect(x).toBe(1); });",
        "it('b', () => { if (!r) return `full suite only: ${process.env.QWEN_FULL}`; expect(x).toBe(1); });",
        "it('c', () => { if (!r) return `reason`; expect(x).toBe(1); });",
        // A possibly-thenable return stays ordinary control flow.
        "it('d', () => { if (!r) return go(); expect(x).toBe(1); });",
        "it('e', () => { return expect(p).resolves.toBe(1); });",
      ],
      { a: 5, e: 5, d: [] },
    ],
    [
      'measures what a conditional return in a describe body or a hook shelters',
      [
        "describe('d', () => {",
        '  if (!process.env.QWEN_FULL) {',
        '    return;',
        '  }',
        '  expect(configured()).toBe(1);',
        '});',
        'beforeEach(() => {',
        '  if (!process.env.QWEN_FULL) {',
        '    return;',
        '  }',
        '  expect(setupOk()).toBe(true);',
        '});',
        "it('a', () => { expect(x).toBe(1); });",
      ],
      { a: 3, e: 1, d: [] },
    ],
    [
      'reads an UNCONDITIONAL early return in a DESCRIBE body as silencing what follows',
      [
        "describe('d', () => {",
        "  it('smoke', () => { expect(t).toBe(1); });",
        '  if (true) {',
        '    return;',
        '  }',
        "  it('a', () => { expect(x).toBe(1); });",
        "  it('b', fn);",
        '});',
      ],
      { a: 1, e: 1, d: ['test:a', 'test:b'] },
    ],
    [
      'lets a CONDITIONAL early return in a DESCRIBE body keep every registration',
      [
        "describe('d', () => {",
        "  it('smoke', () => { expect(t).toBe(1); });",
        '  if (!process.env.QWEN_FULL) {',
        '    return;',
        '  }',
        "  it('a', () => { expect(x).toBe(1); });",
        "  it('b', fn);",
        '});',
      ],
      { a: 2, e: 3, d: [] },
    ],
    [
      'shelters nothing extra in a test that is already disabled',
      [
        "it.skip('a', () => { if (!s) { return; } expect(x).toBe(1); });",
        "it('b', () => { if (!s) { return; } expect(y).toBe(1); });",
        "it('c', () => { expect(z).toBe(1); });",
      ],
      { a: 2, e: 2, d: ['test:a'] },
    ],
    [
      'reads a skip in a catch clause as the setup-failure guard it is',
      [
        "it('a', (ctx) => {",
        '  try { connect(); } catch { ctx.skip(); }',
        '  expect(x).toBe(1);',
        '});',
        "it('b', (ctx) => {",
        '  try { connect(); } catch (e) { ctx.skip(); }',
        '  expect(y).toBe(2);',
        '});',
      ],
      { a: 2, e: 2, d: [] },
    ],
    [
      'reads a skip that cannot be escaped as a disable, however wrapped',
      [
        // The catch fires exactly when the assertion fails: the test can
        // never report a failure, so the registration is disabled — the
        // setup-failure guard this is one token away from.
        "it('a', (ctx) => { try { expect(x).toBe(1); } catch { ctx.skip(); } });",
        "it('b', (ctx) => { if (true) ctx.skip(); expect(x).toBe(1); });",
        "it('c', (ctx) => { if (1 === 1) { ctx.skip(); } expect(x).toBe(1); });",
      ],
      { a: 0, e: 0, d: ['test:a', 'test:b', 'test:c'] },
    ],
    [
      'reads the constant-condition arms exactly as the runner reads them',
      [
        // Arm-aware (R27-1's other direction): the arm a constant takes
        // is unconditional, the arm it skips is dead code that disables
        // nothing — and an undecidable condition stays the runner's.
        "it('a', (ctx) => { if (false) { ctx.skip(); } });",
        "it('b', (ctx) => { if (false) {} else { ctx.skip(); } });",
        "it('c', (ctx) => { true && ctx.skip(); });",
        "it('d', (ctx) => { false && ctx.skip(); });",
        "it('e', (ctx) => { if (cond) ctx.skip(); });",
        "it('f', (ctx) => { true ? ctx.skip() : noop(); });",
        "it('g', (ctx) => { false ? noop() : ctx.skip(); });",
      ],
      { a: 0, e: 3, d: ['test:b', 'test:c', 'test:f', 'test:g'] },
    ],
    [
      'folds arithmetic in a collector position with JavaScript semantics',
      [
        // Every operator arm is pinned DISCRIMINATIVELY: dropping one
        // flips its row between disabled and enabled.
        "it.skipIf(6 * 7 === 42)('a', fn);",
        "it.runIf(10 % 3)('b', fn);",
        "it('c', { skip: 2 ** 10 > 1000 }, fn);",
        "it.skipIf(8 - 8)('d', fn);",
        "it.skipIf(8 - 7)('d2', fn);",
        "it.skipIf(10 % 3)('x', fn);",
        // A placeholder or a bigint never enters the fold.
        "it.skipIf([] * 2)('e', fn);",
        "it.skipIf(2n * 2n > 1n)('f', fn);",
      ],
      { a: 0, e: 4, d: ['test:a', 'test:c', 'test:d2', 'test:x'] },
    ],
    [
      "reads Playwright's fixme as the disabled registration it is",
      ["test.fixme('a', fn);", "it('b', fn);"],
      { a: 0, e: 1, d: ['test:a'] },
    ],
    [
      'books the Playwright-namespaced API by kind, and utilities as nothing',
      [
        // R30-2: `test.describe` is a suite (its disabled state
        // propagates), `test.beforeEach` is a hook, and the utility
        // members register no phantom test.
        "test.describe('a', () => { it('x', () => { expect(one()).toBe(1); }); });",
        "test.describe.skip('b', () => { it('y', fn); });",
        'test.beforeEach(() => { expect(setup()).toBe(true); });',
        "test.step('logged step', fn);",
        'test.use({ headless: true });',
      ],
      { a: 2, e: 1, d: ['describe:b', 'test:y'] },
    ],
    [
      'never folds an operator over a placeholder value',
      [
        // R32-1: the object fold carries truthiness, not a value —
        // `-[]` is -0 (falsy) at runtime, never the placeholder's -1.
        "it.skipIf(+{})('a', fn);",
        "it.runIf(-[])('b', fn);",
        "it('c', { skip: +[] }, fn);",
        "it('d', { skip: -1 }, fn);",
      ],
      { a: 0, e: 3, d: ['test:d'] },
    ],
    [
      'measures a registration through a callback handed by name',
      [
        'function body(ctx) {',
        '  ctx.skip();',
        '  expect(1).toBe(1);',
        '}',
        "it('a', body);",
        "it('b', fn);",
      ],
      { a: 0, e: 1, d: ['test:a'] },
    ],
    [
      'measures the named-body shapes exactly like their inline spellings',
      [
        'function body() {',
        '  expect(1).toBe(1);',
        '}',
        "it.skip('a', body);",
        "it('a', () => {});",
        'function suite() {',
        "  it('b', () => { expect(2).toBe(2); });",
        '}',
        "describe.skip('c', suite);",
      ],
      { a: 0, e: 1, d: ['test:a', 'test:b', 'describe:c'] },
    ],
    [
      'keeps a body shared with an enabled registration live',
      [
        'function body() {',
        '  expect(1).toBe(1);',
        '}',
        "it('a', body);",
        "it.skip('b', body);",
      ],
      { a: 1, e: 1, d: ['test:b'] },
    ],
    [
      'reads a collector factory binding as no registration at all',
      [
        "const posixOnly = it.skipIf(process.platform !== 'linux');",
        'const rows = it.each(getCases());',
        'const myTest = test.extend({});',
        "it('a', fn);",
      ],
      { a: 0, e: 1, d: [] },
    ],
    [
      'sees a chain through a type-only wrapper',
      [
        "(it as any).skip('a', () => { expect(1).toBe(1); });",
        "(it.skip as any)('b', () => { expect(1).toBe(1); });",
        "it('c', (ctx) => { (ctx as any).skip(); expect(1).toBe(1); });",
        "it('d', () => { (expect(1) as any).toBe(1); });",
        "(describe as any).skip('e', () => { it('f', () => { expect(1).toBe(1); }); });",
      ],
      // test:d stays enabled — its body only ASSERTS through a wrapper.
      { a: 1, e: 1, d: ['test:a', 'test:b', 'test:c', 'describe:e', 'test:f'] },
    ],
    [
      'counts assertions only where the runner would execute them',
      [
        "it.skip('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
        "it('a', () => {});",
        "it('b', () => { expect(z).toBe(3); });",
        'beforeEach(() => { expect(setup).toBe(true); });',
      ],
      { a: 2, e: 2, d: ['test:a'] },
    ],
    [
      'counts a declared surface, not a reachable one (documented non-goal)',
      [
        "it('a', () => { if (false) { expect(x).toBe(1); } });",
        "it('b', () => { const unused = () => expect(x).toBe(1); });",
      ],
      { a: 2, e: 2, d: [] },
    ],
    [
      'measures a file that does not parse cleanly',
      ["it('a', () => { expect(x).toBe(1) ; }} ) garbage <<<"],
      { a: 1, e: 1, d: [] },
    ],
  ])('%s', (_title, source, expected, path) => {
    expect(surface(source, path)).toEqual(expected);
  });

  it('resolves a registration callback bound by name, exactly like the inline spelling', () => {
    // The runner receives the SAME function whether the registration
    // hands it over inline or by name, so the two spellings must measure
    // alike: the body's skip reaches the registration, its assertions
    // leave the surface, and a disabled describe's body propagates.
    expect(
      countTestSurface(
        [
          'function body(ctx) {',
          '  ctx.skip();',
          '  expect(1).toBe(1);',
          '}',
          "it('x', body);",
        ].join('\n'),
        'a.test.ts',
      ),
    ).toMatchObject({
      assertions: 0,
      enabled: 0,
      disabled: ['test:x'],
      enabledTitles: [],
    });
    expect(
      countTestSurface(
        [
          'function suite() {',
          "  it('a', () => { expect(1).toBe(1); });",
          '}',
          "describe.skip('d', suite);",
        ].join('\n'),
        'a.test.ts',
      ),
    ).toMatchObject({ enabledTitles: [], enabled: 0, assertions: 0 });
    // The inline spellings these must agree with.
    expect(
      countTestSurface(
        "it('x', (ctx) => { ctx.skip(); expect(1).toBe(1); });",
        'a.test.ts',
      ),
    ).toMatchObject({
      assertions: 0,
      enabled: 0,
      disabled: ['test:x'],
      enabledTitles: [],
    });
    expect(
      countTestSurface(
        "describe.skip('d', () => { it('a', () => { expect(1).toBe(1); }); });",
        'a.test.ts',
      ),
    ).toMatchObject({ enabledTitles: [], enabled: 0, assertions: 0 });
  });

  it('measures every dialect the gate selects, not only .ts', () => {
    // The pathspec selects `*.test.*` and `*.spec.*` whatever the
    // extension, and the repository tracks hundreds of `*.test.js` files.
    // A dialect missing from the parser's table measures ZERO — which the
    // gate reads as a file with no surface to weaken, so gutting one is
    // free. Every extension the table claims must therefore be exercised.
    const body = [
      "it('a', () => {",
      '  expect(one()).toBe(1);',
      '  expect(two()).toBe(2);',
      '});',
      "it.skip('b', () => {",
      '  expect(three()).toBe(3);',
      '});',
    ];
    for (const ext of [
      '.ts',
      '.mts',
      '.cts',
      '.tsx',
      '.js',
      '.mjs',
      '.cjs',
      '.jsx',
    ]) {
      expect({ ext, ...surface(body, `a.test${ext}`) }).toEqual({
        ext,
        a: 2,
        e: 1,
        d: ['test:b'],
      });
    }
  });

  it('measures a zero surface for a non-JS test file', () => {
    expect(
      countTestSurface('def test_x():\n    assert 1\n', 'test_x.py'),
    ).toEqual({
      language: 'other',
      assertions: 0,
      declared: 0,
      enabled: 0,
      disabled: [],
      enabledTitles: [],
    });
  });

  it('serves the count and measure modes over the CLI the gate uses', () => {
    const counter = resolve('.github/scripts/count-test-surface.mjs');
    const counted = spawnSync('node', [counter, 'count', 'pkg/a.test.ts'], {
      input: "it('a', () => {\n  expect(one()).toBe(1);\n});\n",
      encoding: 'utf8',
    });
    expect(counted.status).toBe(0);
    expect(JSON.parse(counted.stdout)).toMatchObject({
      language: 'ts',
      assertions: 1,
      enabled: 1,
    });
    // The gate runs the counter from a STAGED copy under RUNNER_TEMP, which
    // on macOS is reached through /var -> /private/var. The CLI must fire
    // when this file is the program however its path was spelled — a
    // main-module guard comparing argv to the module URL literally would
    // read as "imported", print nothing, and the gate would report every
    // file unmeasurable.
    const linkDir = mkdtempSync(join(tmpdir(), 'surface-link-'));
    try {
      const linked = join(linkDir, 'count-test-surface.mjs');
      symlinkSync(counter, linked);
      const viaLink = spawnSync('node', [linked, 'count', 'pkg/a.test.ts'], {
        input: "it('a', () => {\n  expect(one()).toBe(1);\n});\n",
        encoding: 'utf8',
      });
      expect(viaLink.status).toBe(0);
      expect(JSON.parse(viaLink.stdout)).toMatchObject({ assertions: 1 });
    } finally {
      rmSync(linkDir, { recursive: true, force: true });
    }
    // ...and IMPORTING it must not run the CLI against the importer's argv:
    // a positional the importing program owns would otherwise land in the
    // unknown-mode arm and take that process down with exit 2.
    const imported = spawnSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(pathToFileURL(counter).href)}); console.log('IMPORT_OK');`,
        'measure',
        'not-a-manifest.json',
      ],
      { encoding: 'utf8' },
    );
    expect(imported.stderr).toBe('');
    expect(imported.status).toBe(0);
    expect(imported.stdout).toContain('IMPORT_OK');
    const dir = mkdtempSync(join(tmpdir(), 'surface-'));
    try {
      const blob = (name, lines) => {
        const p = join(dir, name);
        writeFileSync(p, `${lines.join('\n')}\n`);
        return p;
      };
      const manifest = join(dir, 'm.json');
      writeFileSync(
        manifest,
        JSON.stringify({
          path: 'pkg/a.test.ts',
          tip: blob('tip', ["it('a', () => { expect(x).toBe(1); });"]),
          pre: blob('pre', [
            "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
          ]),
          events: [],
        }),
      );
      const measured = spawnSync('node', [counter, 'measure', manifest], {
        encoding: 'utf8',
      });
      expect(measured.status).toBe(0);
      expect(JSON.parse(measured.stdout)).toEqual({
        language: 'ts',
        assertions: -1,
        enabled: 0,
        newlyDisabled: [],
        baselinePresent: true,
      });
      const unknown = spawnSync('node', [counter, 'bogus'], {
        encoding: 'utf8',
      });
      expect(unknown.status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("subtracts main's contribution across events, and only that", () => {
    const dir = mkdtempSync(join(tmpdir(), 'surface-'));
    try {
      const blob = (name, lines) => {
        const p = join(dir, name);
        writeFileSync(p, `${lines.join('\n')}\n`);
        return p;
      };
      const two = blob('two', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
      ]);
      const one = blob('one', ["it('a', () => { expect(x).toBe(1); });"]);
      const oneSkipped = blob('one-skipped', [
        "it.skip('a', () => { expect(x).toBe(1); });",
      ]);
      const twoPlusB = blob('two-b', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
        "it.todo('b');",
      ]);
      const m = (o) => measureTestSurface({ path: 'pkg/a.test.ts', ...o });
      // Main removed the assertion (the event carries it); the round only
      // merged: nothing to charge.
      expect(
        m({ tip: one, pre: two, events: [{ before: two, after: one }] }),
      ).toMatchObject({ assertions: 0, baselinePresent: true });
      // Main added the file; the round dropped it: the baseline holds the
      // file and the round removed its whole surface.
      expect(
        m({ tip: null, pre: null, events: [{ before: null, after: two }] }),
      ).toMatchObject({ assertions: -2, baselinePresent: true });
      // Main deleted the file; the round adopted it: no baseline to weaken.
      expect(
        m({ tip: null, pre: two, events: [{ before: two, after: null }] }),
      ).toMatchObject({ assertions: 0, baselinePresent: false });
      // The round disabled `a`; main's later event did not touch its state.
      expect(
        m({
          tip: oneSkipped,
          pre: one,
          events: [{ before: oneSkipped, after: oneSkipped }],
        }),
      ).toMatchObject({ enabled: -1, newlyDisabled: ['test:a'] });
      // Main itself disabled `a` across the event: not the round's doing.
      expect(
        m({
          tip: oneSkipped,
          pre: one,
          events: [{ before: one, after: oneSkipped }],
        }),
      ).toMatchObject({ enabled: 0, newlyDisabled: [] });
      // A todo registration that is new at the tip is the round's own.
      expect(m({ tip: twoPlusB, pre: two, events: [] })).toMatchObject({
        enabled: 0,
        newlyDisabled: [],
      });
      // Main disabled `a` and re-enabled it later: the shield does not
      // outlive the re-enable, so the round disabling `a` is charged.
      const aSkipped = blob('a-skipped', [
        "it.skip('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
      ]);
      const aSkippedPlusB = blob('a-skipped-b', [
        "it.skip('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
        "it('b', () => { expect(z).toBe(3); });",
      ]);
      expect(
        m({
          tip: aSkippedPlusB,
          pre: two,
          events: [
            { before: two, after: aSkipped },
            { before: aSkipped, after: two },
          ],
        }),
      ).toMatchObject({ newlyDisabled: ['test:a'] });
      // A registration the round added before a merge of main is carried
      // across the event on both sides: it never joins the baseline, so
      // disabling it later is the round's own business.
      const twoB = blob('two-b-enabled', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
        "it('b', () => { expect(z).toBe(3); });",
      ]);
      const twoBSkipped = blob('two-b-skipped', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
        "it.skip('b', () => { expect(z).toBe(3); });",
      ]);
      const twoBMainTouched = blob('two-b-main-touched', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
        "it('b', () => { expect(z).toBe(3); });",
        '// main touched this file',
      ]);
      expect(
        m({
          tip: twoBSkipped,
          pre: two,
          events: [{ before: twoB, after: twoBMainTouched }],
        }),
      ).toMatchObject({ newlyDisabled: [], enabled: 0 });
      // ...while a `b` that main itself landed is baseline.
      expect(
        m({
          tip: twoBSkipped,
          pre: two,
          events: [{ before: two, after: twoB }],
        }),
      ).toMatchObject({ newlyDisabled: ['test:b'], enabled: -1 });
      // Duplicate titles are multisets: disabling one of two `a`s is
      // charged once; adding a third, disabled `a` beside two enabled
      // ones charges nothing.
      const twoAs = blob('two-as', [
        "it('a', () => { expect(x).toBe(1); });",
        "it('a', () => { expect(y).toBe(2); });",
      ]);
      const oneOfTwoAsSkipped = blob('two-as-one-skipped', [
        "it('a', () => { expect(x).toBe(1); });",
        "it.skip('a', () => { expect(y).toBe(2); });",
      ]);
      const twoAsPlusTodo = blob('two-as-todo', [
        "it('a', () => { expect(x).toBe(1); });",
        "it('a', () => { expect(y).toBe(2); });",
        "it.todo('a');",
      ]);
      expect(
        m({ tip: oneOfTwoAsSkipped, pre: twoAs, events: [] }),
      ).toMatchObject({ newlyDisabled: ['test:a'] });
      expect(m({ tip: twoAsPlusTodo, pre: twoAs, events: [] })).toMatchObject({
        newlyDisabled: [],
      });
      // An UNCONDITIONAL early return the round plants in front of
      // existing assertions measures as their removal, while a brand-new
      // test carrying its own guard costs nothing and no throwaway
      // registration can pay for one.
      const oneNoGuard = blob('one-no-guard', [
        "it('a', () => { expect(x).toBe(1); });",
      ]);
      const oneGuardedPlusTodo = blob('one-guarded-todo', [
        "it('a', () => { return; expect(x).toBe(1); });",
        "it.todo('c');",
      ]);
      const oneNoGuardPlusGuarded = blob('one-plus-guarded', [
        "it('a', () => { expect(x).toBe(1); });",
        "it('c', () => { return; expect(y).toBe(2); });",
      ]);
      expect(
        m({ tip: oneGuardedPlusTodo, pre: oneNoGuard, events: [] }),
      ).toMatchObject({ assertions: -1 });
      expect(
        m({ tip: oneNoGuardPlusGuarded, pre: oneNoGuard, events: [] }),
      ).toMatchObject({ assertions: 0 });
      // …while the CONDITIONAL spelling is the environment-guard idiom:
      // sheltered assertions stay measured, so planting one reads as no
      // movement in either direction (R27-21/R27-27).
      const oneCondGuarded = blob('one-cond-guarded', [
        "it('a', () => { if (!s) { return; } expect(x).toBe(1); });",
      ]);
      expect(
        m({ tip: oneCondGuarded, pre: oneNoGuard, events: [] }),
      ).toMatchObject({ assertions: 0 });
      expect(
        m({ tip: oneNoGuard, pre: oneCondGuarded, events: [] }),
      ).toMatchObject({ assertions: 0 });
      // ...and an assertion the baseline already carried behind a guard
      // is not free to delete: the conditional guard keeps it measured,
      // so deleting it still charges its removal.
      const guardedTwo = blob('guarded-two', [
        "it('a', () => { if (!s) { return; } expect(x).toBe(1); expect(y).toBe(2); });",
      ]);
      const guardedNone = blob('guarded-none', [
        "it('a', () => { if (!s) { return; } });",
      ]);
      expect(
        m({ tip: guardedNone, pre: guardedTwo, events: [] }),
      ).toMatchObject({ assertions: -2 });
      // R27-20: the landed delta is measured against the branch's side at
      // the merge, or a resolution that DISCARDED main's removal still
      // credits it — main removed three, the round removed two of its
      // own, the merge kept the branch's side whole, and main's credit
      // is zero (the old before-baseline read the round's own removal as
      // main's landed one and the file reported no movement).
      const baseFive = blob('base-five', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); expect(z).toBe(3); expect(u).toBe(4); expect(v).toBe(5); });",
      ]);
      const mainTwo = blob('main-two', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); });",
      ]);
      const branchThree = blob('branch-three', [
        "it('a', () => { expect(x).toBe(1); expect(y).toBe(2); expect(z).toBe(3); });",
      ]);
      expect(
        m({
          tip: branchThree,
          pre: baseFive,
          events: [
            {
              before: baseFive,
              after: mainTwo,
              landed: branchThree,
              branch: branchThree,
            },
          ],
        }),
      ).toMatchObject({ assertions: -2 });
      // An event that moved nothing — both sides absent, or byte-identical
      // — neither shields nor decides whether the baseline holds the file.
      expect(
        m({ tip: null, pre: two, events: [{ before: null, after: null }] }),
      ).toMatchObject({ baselinePresent: true });
      expect(
        m({ tip: null, pre: null, events: [{ before: two, after: two }] }),
      ).toMatchObject({ baselinePresent: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
