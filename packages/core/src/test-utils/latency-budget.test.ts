/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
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
        'export function nativeBlock(pidFile) {',
        '  const childScript = "import(\'node:fs\').then(fs=>{fs.writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},1000);});";',
        '  spawnSync(process.execPath, ["-e", childScript, pidFile], { stdio: "ignore" });',
        '}',
        'export function exitEarly() {',
        '  process.exit(2);',
        '}',
        'export function throwBoom() {',
        '  const err = new RangeError("boom");',
        '  throw err;',
        '}',
        'export function throwWithCause() {',
        '  const inner = new TypeError("inner");',
        '  const outer = new Error("outer", { cause: inner });',
        '  outer.code = "E_OUTER";',
        '  throw outer;',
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

  it('keeps the default startup floor above small call budgets', async () => {
    // Omitting both timeoutMs and startupTimeoutMs must still allow a 250ms
    // top-level import to finish under the 10s default startup floor.
    const result = await runWithinLatencyBudget<number, [number, number]>(
      { moduleUrl: slowImportPath, exportName: 'add', args: [20, 22] },
      50,
    );
    expect(result).toBe(42);
  });

  it('skips worker isolation on the pool and returns live values when neither poolMultiplier nor timeoutMs is set', async () => {
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    const result = await runWithinLatencyBudget<number, [number, number]>(
      { moduleUrl: fixturePath, exportName: 'add', args: [3, 4] },
      1,
    );
    expect(result).toBe(7);

    const liveFn = await runWithinLatencyBudget<() => number>(
      { moduleUrl: fixturePath, exportName: 'returnUncloneable' },
      1,
    );
    expect(typeof liveFn).toBe('function');
    expect(liveFn()).toBe(7);
  });

  it('terminates a synchronous infinite loop in bounded time using the budget as default deadline', async () => {
    const startedAt = performance.now();
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: fixturePath, exportName: 'spinForever' },
        150,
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
    const pidFile = join(fixtureDir, 'native-block.pid');
    const unrefSpy = vi.spyOn(Worker.prototype, 'unref');
    const startedAt = performance.now();
    try {
      await expect(
        runWithinLatencyBudget(
          {
            moduleUrl: fixturePath,
            exportName: 'nativeBlock',
            args: [pidFile],
          },
          150,
          { timeoutMs: 150 },
        ),
      ).rejects.toThrow(
        /did not finish within 150ms \(worker termination pending; unref'd\)/,
      );
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect(unrefSpy).toHaveBeenCalledTimes(1);
    } finally {
      unrefSpy.mockRestore();
      if (existsSync(pidFile)) {
        const childPid = Number(readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(childPid) && childPid > 0) {
          try {
            process.kill(childPid);
          } catch {
            // Already exited.
          }
        }
        rmSync(pidFile, { force: true });
      }
    }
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

  it('rejects relative non-URL module paths and bare drive-relative paths with TypeError', async () => {
    for (const badPath of ['./relative-fixture.mjs', 'C:relative.mjs']) {
      await expect(
        runWithinLatencyBudget(
          { moduleUrl: badPath, exportName: 'add' },
          1_000,
        ),
      ).rejects.toThrow(TypeError);
    }
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    await expect(
      runWithinLatencyBudget(
        { moduleUrl: 'C:relative.mjs', exportName: 'add' },
        1_000,
      ),
    ).rejects.toThrow(TypeError);
    if (process.platform !== 'win32') {
      for (const winPath of ['C:\\repo\\x.mjs', 'C:/repo/x.mjs']) {
        await expect(
          runWithinLatencyBudget(
            { moduleUrl: winPath, exportName: 'add' },
            1_000,
          ),
        ).rejects.toThrow(TypeError);
      }
    }
  });

  it('propagates errors thrown inside the worker with class, code, cause, name, and message intact', async () => {
    const boomError = await runWithinLatencyBudget(
      { moduleUrl: fixturePath, exportName: 'throwBoom' },
      1_000,
    ).catch((err: unknown) => err);
    expect(boomError).toBeInstanceOf(RangeError);
    expect(boomError).toMatchObject({ name: 'RangeError', message: 'boom' });

    const causeError = await runWithinLatencyBudget(
      { moduleUrl: fixturePath, exportName: 'throwWithCause' },
      1_000,
    ).catch((err: unknown) => err);
    expect(causeError).toBeInstanceOf(Error);
    expect(causeError).toMatchObject({ message: 'outer', code: 'E_OUTER' });
    expect((causeError as Error & { cause?: unknown }).cause).toBeInstanceOf(
      TypeError,
    );
    expect((causeError as Error & { cause?: Error }).cause?.message).toBe(
      'inner',
    );

    const missingError = await runWithinLatencyBudget(
      {
        moduleUrl: join(fixtureDir, 'does-not-exist.mjs'),
        exportName: 'add',
      },
      1_000,
    ).catch((err: unknown) => err);
    expect(missingError).toMatchObject({ code: 'ERR_MODULE_NOT_FOUND' });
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
    ).rejects.toThrow(TypeError);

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

  it('rejects non-positive, non-finite, or overflowing budgets, deadlines, and startupTimeoutMs in both lanes', async () => {
    for (const badValue of [
      0,
      -10,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 31,
    ]) {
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
    for (const badPoolBudget of [0, -10, Number.NaN, 2 ** 31]) {
      await expect(
        runWithinLatencyBudget(
          { moduleUrl: fixturePath, exportName: 'add', args: [1, 2] },
          badPoolBudget,
        ),
      ).rejects.toThrow(RangeError);
    }
    for (const badPoolStartup of [0, -1, 2 ** 31]) {
      await expect(
        runWithinLatencyBudget(
          { moduleUrl: fixturePath, exportName: 'add', args: [1, 2] },
          1_000,
          { startupTimeoutMs: badPoolStartup },
        ),
      ).rejects.toThrow(RangeError);
    }
  });
});
