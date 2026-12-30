/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import {
  expectWithinLatencyBudget,
  runWithinLatencyBudget,
} from './latency-budget.js';

describe('expectWithinLatencyBudget', () => {
  afterEach(() => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
  });

  it('enforces the budget where the number means something', () => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
    expect(() => expectWithinLatencyBudget(10, 100)).not.toThrow();
    expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
  });

  it('skips the budget on the shared pool', () => {
    // The pool runs identical work 5x apart depending on which host it lands
    // on (#10490), so a bound measured there is a coin flip, not a signal.
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    expect(() => expectWithinLatencyBudget(1762, 1000)).not.toThrow();
  });

  it('treats an empty value as not set', () => {
    // The workflow renders '' on the hosted lanes rather than omitting the key.
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '';
    expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
  });

  it('treats values that read as off as enforcing', () => {
    // '0' and 'false' are truthy strings; a raw truthiness gate would skip
    // every budget for them — the opposite of the boolean reflex.
    for (const value of ['0', 'false']) {
      process.env['QWEN_SKIP_LATENCY_BUDGETS'] = value;
      expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
    }
  });

  it('keeps asserting on the pool when the duration is the property', () => {
    // 19 of the 34 quarantined sites keep a relaxed bound instead of
    // skipping. The test is not "has no other expect()" — that reading was
    // too narrow, and it left complexity guards asserting only things a
    // quadratic regression still satisfies (a 1.5s busy-spin mutant in
    // budgetGapDisclosures passed every surviving assertion). The test is
    // whether the duration *is* the property: a complexity or ReDoS bound, a
    // close that must not hang. Those keep a bound wide enough for a
    // 5x-contended host and far too tight for a quadratic regression — 20x
    // where the lane allows it and the bound still sits under the
    // regression's own cost; a lower multiple where a shorter per-test
    // timeout or the regression's own cost decides the outcome first.
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    expect(() =>
      expectWithinLatencyBudget(1500, 100, { poolMultiplier: 20 }),
    ).not.toThrow();
    expect(() =>
      expectWithinLatencyBudget(2500, 100, { poolMultiplier: 20 }),
    ).toThrow();
  });

  it('keeps the full bound off the pool even when poolMultiplier is passed', () => {
    // The multiplier relaxes only the pool lane. Applied unconditionally, it
    // would widen every local and hosted bound too — so off the pool the
    // option must not move the bound: 1500 breaches the 100 ms budget but
    // sits inside 100 × 20.
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
    expect(() =>
      expectWithinLatencyBudget(1500, 100, { poolMultiplier: 20 }),
    ).toThrow();
  });
});

describe('runWithinLatencyBudget', () => {
  let fixtureDir = '';
  let fixturePath = '';
  let slowImportPath = '';
  let hangingImportPath = '';

  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'qwen-latency-budget-'));
    fixturePath = join(fixtureDir, 'fixture.mjs');
    slowImportPath = join(fixtureDir, 'slow-import.mjs');
    hangingImportPath = join(fixtureDir, 'hanging-import.mjs');

    writeFileSync(
      fixturePath,
      [
        'import { spawnSync } from "node:child_process";',
        'export default function defaultDouble(n) { return n * 2; }',
        'export function add(a, b) { return a + b; }',
        'export function returnPlainObject(label) { return { label, count: 2 }; }',
        'export function returnUncloneable() { return () => 7; }',
        'export async function slowReturn(ms) {',
        '  await new Promise((resolve) => setTimeout(resolve, ms));',
        '  return "done";',
        '}',
        'export function spinForever() {',
        '  while (true) {}',
        '}',
        'export function catastrophicRegex() {',
        '  return /^(a+)+$/.test("a".repeat(40) + "!");',
        '}',
        'export function nativeBlock() {',
        '  spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });',
        '}',
        'export function exitEarly() {',
        '  process.exit(2);',
        '}',
        'export function throwBoom() {',
        '  const err = new RangeError("boom");',
        '  throw err;',
        '}',
        'export const notAFunction = 42;',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      slowImportPath,
      [
        'await new Promise((resolve) => setTimeout(resolve, 250));',
        'export function add(a, b) { return a + b; }',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      hangingImportPath,
      [
        'await new Promise(() => {});',
        'export function add(a, b) { return a + b; }',
      ].join('\n'),
      'utf8',
    );
  });

  afterAll(() => {
    if (fixtureDir) {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
  });

  afterEach(() => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
  });

  it('returns the result and excludes slow module startup from the call budget', async () => {
    // Top-level import waits ~250ms, well above the 50ms budget; passing
    // deterministically proves import/startup time is excluded.
    const result = await runWithinLatencyBudget<number, [number, number]>(
      { moduleUrl: slowImportPath, exportName: 'add', args: [20, 22] },
      50,
      { timeoutMs: 1_000 },
    );
    expect(result).toBe(42);
  });

  it('fails with the post-return assertion when the call returns past the active budget', async () => {
    await expect(
      runWithinLatencyBudget<string, [number]>(
        { moduleUrl: fixturePath, exportName: 'slowReturn', args: [120] },
        50,
        { timeoutMs: 1_000 },
      ),
    ).rejects.toThrow(/expected \d+(?:\.\d+)? to be less than 50/);
  });

  it('applies poolMultiplier when QWEN_SKIP_LATENCY_BUDGETS is enabled', async () => {
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    const result = await runWithinLatencyBudget<string, [number]>(
      { moduleUrl: fixturePath, exportName: 'slowReturn', args: [120] },
      50,
      { poolMultiplier: 10 },
    );
    expect(result).toBe('done');
    await expect(
      runWithinLatencyBudget<string, [number]>(
        { moduleUrl: fixturePath, exportName: 'slowReturn', args: [600] },
        50,
        { poolMultiplier: 10 },
      ),
    ).rejects.toThrow(/did not finish within 500ms/);
  });

  it('skips worker isolation on the pool when neither poolMultiplier nor timeoutMs is set', async () => {
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    const result = await runWithinLatencyBudget<number, [number, number]>(
      { moduleUrl: fixturePath, exportName: 'add', args: [3, 4] },
      1,
    );
    expect(result).toBe(7);
  });

  it('terminates a synchronous infinite loop in bounded time', async () => {
    const startedAt = performance.now();
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'spinForever' },
        150,
        { timeoutMs: 150 },
      ),
    ).rejects.toThrow(/did not finish within 150ms \(worker terminated\)/);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('terminates catastrophic regex backtracking in bounded time', async () => {
    const startedAt = performance.now();
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'catastrophicRegex' },
        150,
        { timeoutMs: 150 },
      ),
    ).rejects.toThrow(/did not finish within 150ms \(worker terminated\)/);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('settles in bounded time and unrefs the worker on an uninterruptible native block', async () => {
    const startedAt = performance.now();
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'nativeBlock' },
        150,
        { timeoutMs: 150 },
      ),
    ).rejects.toThrow(
      /did not finish within 150ms \(worker termination pending; unref'd\)/,
    );
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('terminates a worker whose top-level import hangs past startupTimeoutMs', async () => {
    const startedAt = performance.now();
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: hangingImportPath, exportName: 'add', args: [1, 2] },
        50,
        { startupTimeoutMs: 150 },
      ),
    ).rejects.toThrow(/did not finish loading within 150ms/);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('honors explicit timeoutMs even when QWEN_SKIP_LATENCY_BUDGETS skips the assertion', async () => {
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    const startedAt = performance.now();
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'spinForever' },
        1_000,
        { timeoutMs: 150 },
      ),
    ).rejects.toThrow(/did not finish within 150ms \(worker terminated\)/);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('supports URL objects, file:// strings, data: URL strings, and default exports', async () => {
    const fileUrl = pathToFileURL(fixturePath);
    const dataUrl = 'data:text/javascript,export function add(a,b){return a+b}';
    expect(
      await runWithinLatencyBudget<number, [number, number]>(
        { moduleUrl: fileUrl, exportName: 'add', args: [5, 6] },
        1_000,
      ),
    ).toBe(11);
    expect(
      await runWithinLatencyBudget<number, [number, number]>(
        { moduleUrl: fileUrl.href, exportName: 'add', args: [7, 8] },
        1_000,
      ),
    ).toBe(15);
    expect(
      await runWithinLatencyBudget<number, [number]>(
        { moduleUrl: fixturePath, args: [9] },
        1_000,
      ),
    ).toBe(18);
    expect(
      await runWithinLatencyBudget<number, [number, number]>(
        { moduleUrl: dataUrl, exportName: 'add', args: [1, 2] },
        1_000,
      ),
    ).toBe(3);

    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    expect(
      await runWithinLatencyBudget<number, [number, number]>(
        { moduleUrl: dataUrl, exportName: 'add', args: [1, 2] },
        1_000,
      ),
    ).toBe(3);
  });

  it('rejects relative non-URL module paths with TypeError', async () => {
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: './relative-fixture.mjs', exportName: 'add' },
        1_000,
      ),
    ).rejects.toThrow(TypeError);
  });

  it('propagates errors thrown inside the worker with name and message intact', async () => {
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'throwBoom' },
        1_000,
      ),
    ).rejects.toMatchObject({ name: 'RangeError', message: 'boom' });
  });

  it('clones plain return values and rejects uncloneable args or returns in worker mode', async () => {
    expect(
      await runWithinLatencyBudget<{ label: string; count: number }, [string]>(
        {
          moduleUrl: fixturePath,
          exportName: 'returnPlainObject',
          args: ['ok'],
        },
        1_000,
      ),
    ).toEqual({ label: 'ok', count: 2 });
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'returnUncloneable' },
        1_000,
      ),
    ).rejects.toMatchObject({ name: 'DataCloneError' });
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'add', args: [() => 1, 2] },
        1_000,
      ),
    ).rejects.toMatchObject({ name: 'DataCloneError' });
  });

  it('rejects cleanly when the requested export is not a function in both lanes', async () => {
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'notAFunction' },
        1_000,
      ),
    ).rejects.toThrow(/is not a function/);

    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'notAFunction' },
        1_000,
      ),
    ).rejects.toThrow(TypeError);
  });

  it('rejects when the worker exits unexpectedly before returning', async () => {
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'exitEarly' },
        1_000,
      ),
    ).rejects.toThrow(/exited unexpectedly with code 2/);
  });

  it('rejects non-positive or non-finite budgets, deadlines, and startupTimeoutMs', async () => {
    for (const badValue of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        runWithinLatencyBudget(
          { moduleUrl: fixturePath, exportName: 'add', args: [1, 2] },
          badValue,
        ),
      ).rejects.toThrow(RangeError);
      await expect(
        runWithinLatencyBudget(
          { moduleUrl: fixturePath, exportName: 'add', args: [1, 2] },
          badValue,
          { timeoutMs: 1_000 },
        ),
      ).rejects.toThrow(RangeError);
      await expect(
        runWithinLatencyBudget(
          { moduleUrl: fixturePath, exportName: 'add', args: [1, 2] },
          1_000,
          { timeoutMs: badValue },
        ),
      ).rejects.toThrow(RangeError);
      await expect(
        runWithinLatencyBudget(
          { moduleUrl: fixturePath, exportName: 'add', args: [1, 2] },
          1_000,
          { startupTimeoutMs: badValue },
        ),
      ).rejects.toThrow(RangeError);
    }
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'add', args: [1, 2] },
        100,
        { poolMultiplier: 0 },
      ),
    ).rejects.toThrow(RangeError);
  });
});
