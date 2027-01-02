/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  formatWorkflowErrorMessage,
  stringifyWorkflowResult,
  truncateWorkflowText,
} from './workflow-result-format.js';

describe('workflow result formatting', () => {
  it('retains the message of an Error created in a different VM realm', () => {
    const failure: unknown = runInContext(
      'new Error("disk full")',
      createContext({}),
    );
    expect(failure).not.toBeInstanceOf(Error);
    expect(Object.prototype.toString.call(failure)).toBe('[object Error]');
    expect(stringifyWorkflowResult(failure)).toBe('Error: disk full');
  });

  it('retains nested VM Error messages in compact and pretty results', () => {
    const failure: unknown = runInContext(
      'new Error("disk full")',
      createContext({}),
    );
    for (const pretty of [false, true]) {
      expect(
        JSON.parse(stringifyWorkflowResult({ errors: [failure] }, pretty)),
      ).toEqual({ errors: ['Error: disk full'] });
    }
  });

  it('retains nested causes and AggregateError reasons across VM realms', () => {
    const withCause: unknown = runInContext(
      `new Error('outer', { cause: new Error('inner', { cause: new TypeError('root') }) })`,
      createContext({}),
    );
    const causeText = stringifyWorkflowResult(withCause);
    expect(causeText).toContain('Error: outer');
    expect(causeText).toContain('Error: inner');
    expect(causeText).toContain('TypeError: root');
    expect(causeText).not.toMatch(/\n\s+at /);
    const aggregate: unknown = runInContext(
      `new AggregateError([new Error('first'), new Error('second')], 'batch')`,
      createContext({}),
    );
    const aggregateText = stringifyWorkflowResult(aggregate);
    expect(aggregateText).toContain('AggregateError: batch');
    expect(aggregateText).toContain('Error: first');
    expect(aggregateText).toContain('Error: second');
    expect(aggregateText).not.toMatch(/\n\s+at /);
  });

  it('bounds cyclic, deep, and wide error graphs without stacks', () => {
    const cyclic = new Error('loop');
    (cyclic as Error & { cause?: unknown }).cause = cyclic;
    const cyclicText = stringifyWorkflowResult(cyclic);
    expect(cyclicText).toContain('Error: loop');
    expect(cyclicText).toContain('[circular error]');
    expect(cyclicText.length).toBeLessThan(500);
    let deep = new Error('leaf');
    for (let i = 0; i < 20; i++) {
      deep = new Error(`level-${i}`, { cause: deep });
    }
    const deepText = stringifyWorkflowResult(deep);
    expect(deepText).toContain('level-19');
    expect(deepText).toContain('level-18');
    expect(deepText).toContain('level-17');
    expect(deepText).not.toContain('level-16');
    const wide = new AggregateError(
      Array.from({ length: 20 }, (_, i) => new Error(`inner-${i}`)),
      'wide',
    );
    const wideText = stringifyWorkflowResult(wide);
    expect(wideText).toContain('inner-4');
    expect(wideText).not.toContain('inner-5');
    expect(wideText).toContain('+15 more');
  });

  it('keeps ordinary extracted messages unchanged and appends nested reasons', () => {
    expect(formatWorkflowErrorMessage(new Error('plain'))).toBe('plain');
    expect(formatWorkflowErrorMessage('raw')).toBe('raw');
    expect(
      formatWorkflowErrorMessage(
        new AggregateError([new Error('one')], 'outer'),
      ),
    ).toBe('outer (errors: Error: one)');
  });

  it('renders a messageless Error without its runtime stack', () => {
    expect(stringifyWorkflowResult(new Error())).toBe('Error: ');
  });

  it('preserves Map keys, Set values, and nested VM Errors', () => {
    const result: unknown = runInContext(
      `({ failed: new Map([[1, new Error('numeric key')], ['1', new Set(['string key'])]]) })`,
      createContext({}),
    );
    expect(JSON.parse(stringifyWorkflowResult(result))).toEqual({
      failed: [
        [1, 'Error: numeric key'],
        ['1', ['string key']],
      ],
    });
  });

  it('keeps the fallback for a circular result containing an Error', () => {
    const result: { error: Error; self?: unknown } = {
      error: new Error('disk full'),
    };
    result.self = result;
    expect(stringifyWorkflowResult(result)).toBe(
      '(workflow returned a non-JSON-serializable value of type object)',
    );
  });

  it('renders an Error without a stack using its name and message', () => {
    const error = new TypeError('invalid input');
    error.stack = undefined;
    expect(stringifyWorkflowResult(error)).toBe('TypeError: invalid input');
  });

  it('shares result semantics between compact notifications and pretty tool results', () => {
    for (const pretty of [false, true]) {
      expect(stringifyWorkflowResult(undefined, pretty)).toBe(
        '(workflow returned no value)',
      );
      expect(stringifyWorkflowResult('plain', pretty)).toBe('plain');
      expect(stringifyWorkflowResult(null, pretty)).toBe('null');
      expect(stringifyWorkflowResult(1n, pretty)).toContain(
        'non-JSON-serializable',
      );
    }
    expect(stringifyWorkflowResult({ ok: true })).toBe('{"ok":true}');
    expect(stringifyWorkflowResult({ ok: true }, true)).toBe(
      '{\n  "ok": true\n}',
    );
  });

  it('includes the marker in the cap and never splits a Unicode pair', () => {
    const text =
      'x'.repeat(399 - '… (truncated)'.length) + '🙂' + 'tail'.repeat(20);
    const preview = truncateWorkflowText(text, 400);
    expect(preview).toHaveLength(399);
    expect(preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(preview).toMatch(/… \(truncated\)$/);
    expect(truncateWorkflowText('hello', 400)).toBe('hello');
  });
});
