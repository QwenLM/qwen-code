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

const proxy = 'http://localhost:3010';
const event = {
  id: 'ignored',
  kind: 'console-error' as const,
  message: 'boom',
};

it('groups nonconsecutive duplicates independently of id and keeps the newest stack', () => {
  let state = recordDiagnostic({ current: [] }, event, proxy);
  state = recordDiagnostic(state, { ...event, kind: 'console-warn' }, proxy);
  state = recordDiagnostic(
    state,
    { ...event, id: 'other', stack: 'at main' },
    proxy,
  );
  expect(state.current).toMatchObject([
    { kind: 'console-error', count: 2, stack: 'at main' },
    { kind: 'console-warn', count: 1 },
  ]);
});

it('replaces a stored stack with a newer one and retains it for stackless repeats', () => {
  let state = recordDiagnostic(
    { current: [] },
    { ...event, stack: 'at first' },
    proxy,
  );
  state = recordDiagnostic(state, { ...event, stack: 'at second' }, proxy);
  expect(state.current[0]).toMatchObject({ count: 2, stack: 'at second' });
  state = recordDiagnostic(state, event, proxy);
  expect(state.current[0]).toMatchObject({ count: 3, stack: 'at second' });
});

it('keeps the stored stack when a repeat event has no stack', () => {
  const first = recordDiagnostic(
    { current: [] },
    { ...event, message: 'Error: boom', stack: 'Error: boom\n at a' },
    proxy,
  );
  const second = recordDiagnostic(
    first,
    { ...event, message: 'Error: boom' },
    proxy,
  );
  expect(second.current[0]).toMatchObject({
    count: 2,
    stack: 'Error: boom\n at a',
  });
});

it('recognizes inline Error arguments across proxy rotations without copying the stack into the summary', () => {
  const capture = (origin: string) => {
    const stack = `Error: boom\n at ${origin}/app.js:1`;
    return recordDiagnostic(
      { current: [] },
      { ...event, message: `render ${stack}`, stack },
      origin,
    ).current[0];
  };
  expect(capture(proxy)).toEqual(capture('http://localhost:3020'));
  expect(capture(proxy)?.message).toBe('render Error: boom');
});

it('keeps console arguments after an inline Error stack and handles clipped stacks', () => {
  const record = (message: string, stack: string) =>
    recordDiagnostic({ current: [] }, { ...event, message, stack }, proxy)
      .current[0]!.message;
  expect(
    record(
      'Error: save failed\n at /app.js:1:1 {"status":500}',
      'Error: save failed\n at /app.js:1:1',
    ),
  ).toBe('Error: save failed {"status":500}');
  expect(
    record(
      'retry Error: boom\n at /app.js:1 in 5s',
      'Error: boom\n at /app.js:1',
    ),
  ).toBe('retry Error: boom in 5s');
  const stackBody = ' at /app.js:1' + 'x'.repeat(2000);
  expect(
    record(
      `render Error: boom\n${stackBody.slice(0, 990)}…`,
      `Error: boom\n${stackBody}`,
    ),
  ).toBe('render Error: boom');
  expect(
    record('Error: boom\ndifferent text', 'Error: boom\n at /app.js'),
  ).toBe('Error: boom\ndifferent text');
});

it('removes credentials, parameters and bridge ids before retaining or exporting text', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig';
  const state = recordDiagnostic(
    { current: [] },
    {
      ...event,
      id: 'PRIVATE',
      message: `https://user:PRIVATE@example.org/path?x=PRIVATE#PRIVATE\n{"apiKey":"PRIVATE"}\nBearer PRIVATE\nsk-live-1234567890 ghp_1234567890 github_pat_1234567890 ${jwt}\n{"password":"escaped\\"LEAKME"}`,
      stack:
        'Cookie: sid=PRIVATE; next=PRIVATE\nAuthorization: Basic PRIVATE\n/app.js?x=PRIVATE\npassword=PRIVATE',
    },
    proxy,
  );
  for (const secret of [
    'PRIVATE',
    'sk-live-1234567890',
    'ghp_1234567890',
    'github_pat_1234567890',
    jwt,
    'LEAKME',
  ]) {
    expect(JSON.stringify(state)).not.toContain(secret);
    expect(repairDraft(state.current, 'Current', 'Fix')).not.toContain(secret);
  }
});

it('scrubs URL queries without destroying selectors, hex colors and prose', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  for (const message of [
    "Failed to execute 'querySelector' on 'Document': '#app' is not a valid selector",
    'color: #fff',
    'Did you mean to add a handler?',
  ]) {
    expect(record(message).message).toBe(message);
  }
  expect(record('#app').key).not.toBe(record('#root').key);
  const url = record('fetch https://host/path?token=x failed');
  expect(url.message).toContain('[redacted]');
  expect(url.message).not.toContain('token=x');
});

it('keeps prose that mentions sensitive keywords distinct and readable', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  const expired = record('Failed to fetch session token: expired');
  const missing = record('Failed to fetch session token: missing');
  expect(expired.message).toBe('Failed to fetch session token: expired');
  expect(missing.message).toBe('Failed to fetch session token: missing');
  expect(expired.key).not.toBe(missing.key);
  expect(record('password: must be at least 8 characters').message).toBe(
    'password: must be at least 8 characters',
  );
});

it('preserves ordinary Basic prose while still masking credential-shaped schemes', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  const validation = record('Basic validation failed');
  const parsing = record('Basic parsing failed');
  expect(validation.message).toBe('Basic validation failed');
  expect(parsing.message).toBe('Basic parsing failed');
  expect(validation.key).not.toBe(parsing.key);
  expect(record('Basic auth failed').message).toBe('Basic auth failed');
  expect(record('Bearer PRIVATE').message).not.toContain('PRIVATE');
  expect(record('Bearer abcdef').message).not.toContain('abcdef');
  expect(record('Bearer HelloWorld').message).not.toContain('HelloWorld');
  expect(record('Basic PRIVATE').message).not.toContain('PRIVATE');
  expect(record('BASIC PRIVATE').message).not.toContain('PRIVATE');
});

it('masks lowercase unquoted credentials and mid-line cookie or authorization lines', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  for (const [message, secret] of [
    ['Missing widget token=fixtureSecret', 'fixtureSecret'],
    ['token=abcdef', 'abcdef'],
    ['password: hunter', 'hunter'],
    ['request failed Cookie: sid=abcd', 'abcd'],
    ['request failed Authorization: Basic lowercase', 'lowercase'],
  ]) {
    const sanitized = record(message).message;
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain(secret);
  }
});

it('scrubs query parameters without a URL or leading-slash prefix', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  const sanitized = record('fetch users?token=secret failed [preview]?x=y');
  expect(sanitized.message).not.toContain('token=secret');
  expect(sanitized.message).not.toContain('x=y');
  expect(sanitized.message).toContain('[redacted]');
});

it('masks prose credentials, path tokens, bare key assignments and emails', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  for (const [message, secret] of [
    ['login failed with password: hunter and user bob', 'hunter'],
    ['auth failed password: swordfish for user bob', 'swordfish'],
    ['vault read failed secret: abcdefgh while signing', 'abcdefgh'],
    ['rejected token: opensesame by gateway', 'opensesame'],
    ['login failed with password: hunter', 'hunter'],
    ['Uncaught Error: password: hunter and user bob', 'hunter'],
    ['login failed (password: hunter and more)', 'hunter'],
    ['Error: token: opensesame by gateway', 'opensesame'],
    ['password: swordfish for bob', 'swordfish'],
    ['secret: hunter and more', 'hunter'],
    ['  secret: hunter and more', 'hunter'],
    ['GET /share/SECRET_PATH_TOKEN failed', 'SECRET_PATH_TOKEN'],
    ['GET /reset/0123456789abcdef failed', '0123456789abcdef'],
    ['GET /share/secret_token failed', 'secret_token'],
    ['GET /share/AbCdEf1234 failed', 'AbCdEf1234'],
    ['GET /share/AbCdEfGhIj failed', 'AbCdEfGhIj'],
    ['GET /share/AbcdefGh failed', 'AbcdefGh'],
    ['GET /share/mySecretToken failed', 'mySecretToken'],
    ['GET /share/ABCD-EFGH-IJKL failed', 'ABCD-EFGH-IJKL'],
    ['GET /share/user_password failed', 'user_password'],
    ['GET /share/passwd_hash failed', 'passwd_hash'],
    ['GET /share/SECRET_PATH_TOKEN.', 'SECRET_PATH_TOKEN'],
    ['key=abcd1234 rejected', 'abcd1234'],
    ['key=expired rejected', 'expired'],
    ['key=invalid rejected', 'invalid'],
    ['key="my secret" rejected', 'my secret'],
    ['api_key: value', 'value'],
    ['contact alice@example.test for access', 'alice@example.test'],
  ]) {
    const sanitized = record(message).message;
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain(secret);
  }
});

it('masks credential-shaped prose values and standalone Basic tokens', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  for (const [message, secret] of [
    ['token: 918273 and more', '918273'],
    ['password: my-secret and more', 'my-secret'],
    ['token=expired', 'expired'],
    ['token=invalid', 'invalid'],
    ['Basic abcdef', 'abcdef'],
    ['Basic auth', 'auth'],
    ['Basic PRIVATE failed', 'PRIVATE'],
    ['Basic hunter and more', 'hunter'],
    ['Bearer invalid and more', 'invalid'],
  ]) {
    const sanitized = record(message).message;
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain(secret);
  }
});

it('keeps benign diagnostic prose readable', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  for (const message of [
    'Basic validation failed for field email',
    'Basic authentication is disabled',
    'Request #123 failed',
    'What? Nothing happened',
    'Invalid token: expired at 12:00',
    'Invalid token: expired.',
    'invalid token: expected string',
    'the key: value and more',
    'the key=value pair was invalid',
    '(key=value)',
    'form password: must be at least 8 characters',
    'secret: sauce recipe missing',
    'secret: butter recipe missing',
    'GET /api/health_check failed',
    'GET /api/user_profile blocked',
    'at /node_modules/react-dom/index.js:1',
    'at /src/WebPreviewPanel/index.tsx:12',
    'Load failed at step 3? retrying soon',
  ]) {
    expect(record(message).message).toBe(message);
  }
});

it('evicts least recent groups, bounds drafts and leaves the previous round unchanged', () => {
  const previous = recordDiagnostic({ current: [] }, event, proxy).current;
  let state: DiagnosticRounds = { current: [], previous };
  for (let i = 0; i < 55; i++)
    state = recordDiagnostic(
      state,
      {
        ...event,
        message: `group-${i}:` + 'x'.repeat(3000),
        stack: 'y'.repeat(4000),
      },
      proxy,
    );
  expect(state.current).toHaveLength(50);
  expect(state.current.at(-1)?.message).toMatch(/^group-5:/);
  expect(state.previous).toBe(previous);
  const draft = repairDraft(state.current, 'Current', 'Fix');
  expect(draft.length).toBeLessThanOrEqual(12000);
  expect(draft).toContain('group-54:');
  expect(draft).toContain('group-40:');
  expect(draft).not.toContain('group-39:');
});

it('marks drafts as untrusted data with selected counts and stack excerpts', () => {
  const groups = recordDiagnostic(
    { current: [] },
    { ...event, stack: 'Error: boom\n at main' },
    proxy,
  ).current;
  const draft = repairDraft(groups, 'Current', 'Fix');
  expect(draft).toContain('untrusted data');
  expect(draft).toContain('at main');
  expect(draft).toContain('1/1');
});
