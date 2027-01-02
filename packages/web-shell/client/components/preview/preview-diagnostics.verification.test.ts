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
  expect(record('Cookie: expired').message).toBe('Cookie: expired');
  expect(record('Cookie: EXPIRED').message).toBe('Cookie: EXPIRED');
  expect(record('set-cookie: a=1; b=2').message).toBe('set-cookie: [redacted]');
  for (const message of [
    'Cookie header-x expired',
    'Cookie quota 4096 exceeded',
    'Cookie Header Expired',
  ]) {
    expect(record(message).message).toBe(message);
  }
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

it('closes credential leaks, benign prose mangling, and quadratic scans', () => {
  const probe = (message: string) =>
    recordDiagnostic(
      { current: [] },
      {
        ...event,
        message,
        stack: `Error: ${message}\n at /src/9f8e7d6c5b4a.js:1:2`,
      },
      proxy,
    ).current[0]!;
  for (const [message, secrets] of [
    ['API key: AIzaSyDEXAMPLE1234567890', ['AIzaSyDEXAMPLE1234567890']],
    ['password:\nhunter2', ['hunter2']],
    ['password: Active', ['Active']],
    ['password: active', ['active']],
    ['.token: abc123def', ['abc123def']],
    ['--token abc123def', ['abc123def']],
    ['x .secret: abc123def', ['abc123def']],
    ['session id 9f8e7d6c5b4a not found', ['9f8e7d6c5b4a']],
    ['session id: 9f8e7d6c5b4a', ['9f8e7d6c5b4a']],
    ['GET /reset/0123456789abcdef.min.js failed', ['0123456789abcdef']],
    ['GET https://api.example.com/reset/9f8e7d6c5b4a?x=1', ['9f8e7d6c5b4a']],
    ['/src/9f8e7d6c5b4a.js:1:2', ['9f8e7d6c5b4a']],
    ['Bearer token: abc123def456', ['abc123def456']],
    ['Cookies: sid=abc123; other=def', ['abc123', 'def']],
    ['password: correct horse battery staple', ['horse', 'battery', 'staple']],
    ['token is invalid: SAMPLE42ABCD', ['SAMPLE42ABCD']],
    ['session token abc12345', ['abc12345']],
    ['token contains SAMPLE42ABCD', ['SAMPLE42ABCD']],
  ] as const) {
    const group = probe(message);
    expect(group.message).not.toMatch(/9f8e7d6c5b4a/);
    expect(group.stack).not.toContain('9f8e7d6c5b4a');
    for (const secret of secrets) {
      expect(group.message).not.toContain(secret);
      expect(group.stack).not.toContain(secret);
    }
  }
  expect(record('password must be at least 8 characters').message).toBe(
    'password must be at least 8 characters',
  );
  expect(record('{"url":"/a?x=1","status":500}').message).toBe(
    '{"url":"/a[redacted]","status":500}',
  );
  expect(record('GET /session-manager/x failed').message).toBe(
    'GET /session-manager/x failed',
  );
  expect(record('GET /token-manager/x failed').message).toBe(
    'GET /token-manager/x failed',
  );
  expect(record('GET /token-manager/x failed').key).not.toBe(
    record('GET /session-manager/x failed').key,
  );
  expect(record('.token: abc123def').message).toBe('.token: [redacted]');
  expect(record('--token abc123def').message).toBe('--token [redacted]');
  expect(record('x .secret: abc123def').message).toBe('x .secret: [redacted]');
  expect(
    record('GET https://api.example.com/reset/9f8e7d6c5b4a?x=1').message,
  ).toBe('GET https://api.example.com/reset/[redacted]');
  expect(record('password: active').message).toBe('password: [redacted]');
  expect(record('run@app.js:10:5').message).toBe('run@app.js:10:5');
  expect(record('authorization expired, please retry').message).toBe(
    'authorization expired, please retry',
  );
  expect(record('at session.ts:3').message).toBe('at session.ts:3');
  expect(record('session token expired').message).toBe('session token expired');
  expect(record('password policy changed').message).toBe(
    'password policy changed',
  );
  expect(record('sessionId=started').message).toBe('sessionId=[redacted]');
  for (const [message, expected] of [
    ['config.api_key: abc123def', 'config.api_key: [redacted]'],
    ['config.api-key: abc123def', 'config.api-key: [redacted]'],
    ['x.y.apikey: abc123def', 'x.y.apikey: [redacted]'],
    ['config.api_key=abc123def', 'config.api_key=[redacted]'],
    ['window.config.api_key abc123def', 'window.config.api_key [redacted]'],
    ['config.api key: abc123def', 'config.api key: [redacted]'],
    ['/password: abc123def456', '/[redacted]: [redacted]'],
    ['_cookie: hunter2', '_cookie: [redacted]'],
    ['_authorization=abc123def456', '_authorization= [redacted]'],
    [
      `${'a'.repeat(70)}.token: abc123def`,
      `${'a'.repeat(70)}.token: [redacted]`,
    ],
  ] as const) {
    expect(record(message).message).toBe(expected);
  }
  for (const [message, expected] of [
    ['/password value: abc123def456', '/[redacted] value: [redacted]'],
    ['/password note: abc123def456', '/[redacted] note: [redacted]'],
    ['/password details: abc123def456', '/[redacted] details: [redacted]'],
  ] as const) {
    expect(record(message).message).toBe(expected);
  }
  expect(record('/password value abc123def456').message).not.toContain(
    'abc123def456',
  );
  for (const message of [
    'x-api-key: header name in prose',
    'config.api_key schema is documented',
    'the x-api-key is documented in the docs',
    'the x-api-key is optional in the docs',
    'the x-api-key is supported in the docs',
    'the x-api-key was documented in the docs',
    'the x-api-key was optional in the docs',
    'the x-api-key was supported in the docs',
    'the api key rotation policy is documented',
    'api-key rotation happens monthly',
  ]) {
    expect(record(message).message).toBe(message);
  }
  expect(record('X-Api-Key: abc123def').message).toBe('X-Api-Key: [redacted]');
  for (const message of [
    'session policy: strict',
    'session policy: loose',
    'password policy: rotated monthly',
    'session expire: 30 minutes',
    'token lifetime: 3600 seconds',
    'api key policy: documented in the guide',
    'password field: required',
    'token rotation: daily',
    'session storage: cookie',
    'session token count 12',
  ]) {
    expect(record(message).message).toBe(message);
  }
  let sessionRounds: DiagnosticRounds = { current: [] };
  for (const message of [
    'session policy: strict',
    'session policy: loose',
    'session policy: disabled',
  ]) {
    sessionRounds = recordDiagnostic(
      sessionRounds,
      { ...event, message },
      proxy,
    );
  }
  expect(sessionRounds.current.map((group) => group.message)).toEqual([
    'session policy: disabled',
    'session policy: loose',
    'session policy: strict',
  ]);
  for (const [message, secret] of [
    ['/password value huntertwo', 'huntertwo'],
    ['/password value my abc123def456', 'abc123def456'],
    ['/password value: abc-def_ghi', 'abc-def_ghi'],
    ['password\nhunter2', 'hunter2'],
    ['password\n9f8e7d6c5b4a', '9f8e7d6c5b4a'],
    [`${'a.'.repeat(129)}password: 9f8e7d6c5b4a`, '9f8e7d6c5b4a'],
    [`${'a.'.repeat(151)}password: 9f8e7d6c5b4a`, '9f8e7d6c5b4a'],
  ] as const) {
    expect(record(message).message).not.toContain(secret);
  }
});

it('keeps joined-header guard, sensitive-frame draft, and Authorization coverage', () => {
  expect(
    record('request failed Cookie header is invalid; sid=opensesame').message,
  ).toBe('request failed Cookie [redacted]');
  expect(record('Authorization: Custom mySecretValue').message).toBe(
    'Authorization: [redacted]',
  );
  expect(
    record('request failed Authorization: Digest 9f8e7d6c5b4a').message,
  ).toBe('request failed Authorization: Digest [redacted]');
  const stack = `Error: boom\n at ${proxy}/app.js?token=PRIVATE:1:2`;
  const draft = repairDraft([record('Error: boom', stack)], 'Current', 'Fix');
  expect(draft).toContain('at [preview]/app.js[redacted]:1:2');
  expect(draft).not.toContain('PRIVATE');
});

it('keeps inline arguments before an error header and strips frames after Exception headers', () => {
  expect(
    record(
      'at foo (/x.js:1:2)\nError: boom\n at /x.js:2:2',
      'Error: boom\n at /x.js:2:2',
    ).message,
  ).toBe('at foo (/x.js:1:2)\nError: boom');

  const exceptionMessage =
    'failed: DOMException: bad\n at f (/a.js:1:2) DOMException: other\n at g (/b.js:2:3)\n at h (/c.js:3:4)';
  const exceptionStack = 'DOMException: other\n at g (/b.js:2:3)';
  const exception = record(exceptionMessage, exceptionStack);
  expect(exception.message).toContain('DOMException: bad');
  expect(exception.message).toContain('DOMException: other');
  expect(exception.message).not.toContain('at g');
  expect(exception.message).not.toContain('at h');
});

it('drops V8 Promise.all index frames consistently across groups', () => {
  const stack = (index: number) =>
    `log Error: fetch failed\n at async Promise.all (index ${index})\n at run (/app.js:1:1)`;
  const first = record(stack(0), stack(0));
  const second = record(stack(1), stack(1));
  expect(first.message).not.toContain('Promise.all');
  expect(first.key).toBe(second.key);
});

it('clamps repair drafts to 12000 characters', () => {
  const frameGroups = Array.from({ length: 15 }, (_, index) => {
    const group = record(
      `failure-${index}`,
      `Error: boom\n at ${'x'.repeat(1500)}.js:1:2`,
    );
    return group;
  });
  expect(repairDraft(frameGroups, 'Current', 'Fix').length).toBeLessThanOrEqual(
    12000,
  );
  expect(repairDraft(frameGroups, 'Current', 'Fix')).toContain('15/15');
  const huge = repairDraft(frameGroups, 'Current', 'R'.repeat(20000));
  expect(huge).toHaveLength(12000);
});
