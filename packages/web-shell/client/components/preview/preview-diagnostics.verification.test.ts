/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  recordDiagnostic,
  repairDraft,
  type DiagnosticRounds,
} from './preview-diagnostics';

const proxy = 'http://127.0.0.1:4173';
const event = { id: 'x', kind: 'console-error' as const };
const record = (message: string, stack?: string) =>
  recordDiagnostic(
    { current: [] },
    { ...event, message, ...(stack === undefined ? {} : { stack }) },
    proxy,
  ).current[0]!;

it('masks credential-shaped tails after cookie and authorization prose', () => {
  for (const [message, expected] of [
    ['Cookie header is SAMPLE42ABCD', 'Cookie header is [redacted]'],
    ['authorization is SAMPLE42ABCD', 'authorization is [redacted]'],
    ['Session cookie is SAMPLE42ABCD', 'Session cookie is [redacted]'],
    ['Credential header is SAMPLE42ABCD', 'Credential header is [redacted]'],
    [
      'the response cookie is SAMPLE42ABCD',
      'the response cookie is [redacted]',
    ],
    ['Cookie header was SAMPLE42ABCD', 'Cookie header was [redacted]'],
    ['token header is SAMPLE42ABCD', 'token header is [redacted]'],
  ] as const) {
    expect(record(message).message).toBe(expected);
  }
});

it('drops location-less frames from summaries and prefers located WebKit frames', () => {
  const nativeStack = `SyntaxError: bad\n    at JSON.parse (<anonymous>)\n    at ${proxy}/app.js:10:8`;
  const native = record(nativeStack, nativeStack);
  expect(native.message).toBe('SyntaxError: bad');
  expect(repairDraft([native], 'Current', 'Fix')).toContain(
    'at [preview]/app.js:10:8',
  );

  const evalStack = `@\neval code@\neval@[native code]\nglobal code@${proxy}/app.js:7:7`;
  const wrapped = record(`Error: gamma-eval\n${evalStack}`, evalStack);
  expect(wrapped.message).toBe('Error: gamma-eval');
  const draft = repairDraft([wrapped], 'Current', 'Fix');
  expect(draft).toContain('global code@[preview]/app.js:7:7');
  expect(draft).not.toMatch(/group-[0-9a-f]{8} @/);
});

it('keeps benign credential words and plain prose readable', () => {
  for (const message of [
    'Failed to parse session cookie',
    'Session restored',
    'token budget exhausted',
    'secret sauce missing',
    'session id abcdef',
    'tokeniser:12',
    'secretaries:5',
    'passwordlessly:12',
    'sessionizer:12',
    'tokenizers:12',
    'secretarial:5',
    'tokenization:12',
  ]) {
    expect(record(message).message).toBe(message);
  }
});

it('masks long numeric credential values while keeping short config values', () => {
  for (const key of [
    'passwordBudget',
    'tokenBudget',
    'passwordLimit',
    'sessionTimeout',
    'secretStorage',
  ]) {
    expect(record(`${key}: 4111111111111111`).message).toBe(
      `${key}: [redacted]`,
    );
    expect(record(`${key} 4111111111111111`).message).toBe(`${key} [redacted]`);
    expect(record(JSON.stringify({ [key]: '4111111111111111' })).message).toBe(
      `{"${key}":[redacted]}`,
    );
  }
  for (const message of [
    'sessionTimeout: 30000',
    'sessionTimeout: 30000ms',
    'sessionStorage=42',
    'sessionStorage: 42MB',
  ]) {
    expect(record(message).message).toBe(message);
  }
});

it('keeps Cookie labels and distinct CJK prose readable', () => {
  expect(record('Cookie: expired').message).toBe('Cookie: [redacted]');
  expect(record('set-cookie: a=1; b=2').message).toBe('set-cookie: [redacted]');
  let state: DiagnosticRounds = { current: [] };
  for (const message of ['Cookie 已被禁用', 'Cookie 已过期']) {
    state = recordDiagnostic(state, { ...event, message }, proxy);
  }
  expect(state.current.map((group) => group.message)).toEqual([
    'Cookie 已过期',
    'Cookie 已被禁用',
  ]);
  expect(state.current[0]!.key).not.toBe(state.current[1]!.key);
});
