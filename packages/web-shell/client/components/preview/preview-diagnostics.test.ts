/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  draftGroupId,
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
  const stackBody = ' at /app.js:1\n at /' + 'x'.repeat(2000) + ':2:3';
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
        'Cookie: sid=PRIVATE; next=PRIVATE\nAuthorization: Basic PRIVATE\n/app.js?x=PRIVATE\npassword=PRIVATE\n at ' +
        proxy +
        '/app.js?token=PRIVATE:1:2',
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
  expect(repairDraft(state.current, 'Current', 'Fix')).toContain(
    'at [preview]/app.js[redacted]:1:2',
  );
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
  for (const [message, secret] of [
    ['fetch https://host/path?token=x failed', 'token=x'],
    ['open https://host/path#SECRET_FRAG failed', 'SECRET_FRAG'],
    ['GET /page?SECRET_FLAG failed', 'SECRET_FLAG'],
    ['GET https://host/?flag failed', 'flag'],
    ['fetch /page#SECRET_FRAG failed', 'SECRET_FRAG'],
  ]) {
    const sanitized = record(message).message;
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain(secret);
  }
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
  expect(record('Basic auth').message).toBe('Basic auth');
  expect(record('basic setup failed').message).toBe('basic setup failed');
  expect(record('the basic setup failed').message).toBe(
    'the basic setup failed',
  );
  expect(record('the bearer of this message').message).toBe(
    'the bearer of this message',
  );
  expect(record('Bearer PRIVATE').message).not.toContain('PRIVATE');
  expect(record('Bearer abcdef').message).not.toContain('abcdef');
  expect(record('Bearer HelloWorld').message).not.toContain('HelloWorld');
  expect(record('Basic PRIVATE').message).not.toContain('PRIVATE');
  expect(record('BASIC PRIVATE').message).not.toContain('PRIVATE');
});

it('masks labeled passphrases, prefixed keys, session fields, quoted paths and nested schemes', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  for (const [message, secrets] of [
    [
      'password=correct horse battery staple',
      ['correct', 'horse', 'battery', 'staple'],
    ],
    [
      'token=correct horse battery staple',
      ['correct', 'horse', 'battery', 'staple'],
    ],
    ['postgres://app:hunter2@db:5432/x', ['hunter2']],
    ['token: expired, session: abc123', ['abc123']],
    ['Invalid token: expired. password: hunter2', ['hunter2']],
    ['password="abc" token: hunter2', ['abc', 'hunter2']],
    ['password swordfish', ['swordfish']],
    ['passwords=123456', ['123456']],
    ['secrets: apple', ['apple']],
    ['tokens "opaque"', ['opaque']],
    ['sessionCookie=opaque', ['opaque']],
    ['passwordReset=opaque', ['opaque']],
    ['passwordStore=12', ['12']],
    ['sessionKey 42', ['42']],
    ['sessionKey SecurityError', ['SecurityError']],
    ['tokenValue: 42MB', ['42MB']],
    ['secretphrase=1234', ['1234']],
    ['tokenizer=12 password=SAMPLE42', ['SAMPLE42']],
    ['token abcdef', ['abcdef']],
    ['api-key abcdef', ['abcdef']],
    ['session hunter', ['hunter']],
    ['clientSecret=abc123secret', ['abc123secret']],
    ['MY_APP_PASSWORD=hunter2', ['hunter2']],
    ['password: abc,def', ['abc', 'def']],
    ['GET /reset/0123456789abcdef.json failed', ['0123456789abcdef']],
    ['bearer swordfish', ['swordfish']],
    ['basic hunter', ['hunter']],
    ['bearer hunter', ['hunter']],
    ['BeArEr hunter', ['hunter']],
    ['Basic schema mismatch', ['schema']],
    ['secret: sauce recipe missing', ['sauce']],
    ['secret: butter recipe missing', ['butter']],
    ['token abcdef123456', ['abcdef123456']],
    ['token is SAMPLE42', ['SAMPLE42']],
    ['password is SAMPLE42', ['SAMPLE42']],
    ['secret is SAMPLE42', ['SAMPLE42']],
    ['password is "correct horse battery"', ['correct', 'horse', 'battery']],
    ['password is hunter2 extra', ['hunter2', 'extra']],
    ['token is expired password is hunter2', ['hunter2']],
    ['token is expired secret is "two words"', ['two', 'words']],
    ['credentials=SAMPLE42ABCD', ['SAMPLE42ABCD']],
    ['credentials: SAMPLE42ABCD', ['SAMPLE42ABCD']],
    ['{"credentials":"SAMPLE42ABCD"}', ['SAMPLE42ABCD']],
    ['api-key 9f8e7d6c5b4a', ['9f8e7d6c5b4a']],
    ['session.id=9f8e7d6c5b4a', ['9f8e7d6c5b4a']],
    ['session_id: 9f8e7d6c5b4a', ['9f8e7d6c5b4a']],
    ['sessionId: 9f8e7d6c5b4a', ['9f8e7d6c5b4a']],
    ['session.id: 9f8e7d6c5b4a', ['9f8e7d6c5b4a']],
    ['{"session":"9f8e7d6c5b4a","user":"bob"}', ['9f8e7d6c5b4a']],
    ['access_token=abc123secret', ['abc123secret']],
    ['client_secret=abc123secret', ['abc123secret']],
    ['db_password=hunter', ['hunter']],
    ['"/api/users/0123456789abcdef"', ['0123456789abcdef']],
    ['token: Bearer abc123def456', ['abc123def456']],
    ['bearer abc123def456', ['abc123def456']],
    ['BeArEr abc123def456', ['abc123def456']],
    ['bAsIc abc123def456', ['abc123def456']],
  ] as const) {
    const sanitized = record(message).message;
    expect(sanitized).toContain('[redacted]');
    for (const secret of secrets) expect(sanitized).not.toContain(secret);
  }
  expect(record('{"session":"a b"}').message).toBe('{"session":[redacted]}');
  expect(record('secret: "two words"').message).toBe('secret: [redacted]');
  expect(record('{"authorization":"two words"}').message).toBe(
    '{"authorization":[redacted]}',
  );
  expect(record('{"cookie":"sid=abc def"}').message).toBe(
    '{"cookie":[redacted]}',
  );
  expect(record('token is expired password is hunter2').message).toBe(
    'token is expired password is [redacted]',
  );
});

it('keeps ordinary words with a credential prefix in separate groups', () => {
  const messages = [
    'tokenizer: crashed',
    'secretary: busy',
    'passwordless: enabled',
    'tokens=42',
    'sessions: 3 open',
    'sessionTimeout: 30000',
    'sessionStorage: QuotaExceededError',
    'sessionStorage=42',
    'sessionClosed: retry',
    'sessionPolicy: enabled',
    'sessionStore: started',
    'sessionStore: loaded',
    'sessionManager: started',
    'sessionLimit: exceeded',
    'passwordStrength: weak',
    'tokenizer: 12',
    'tokenizer: 13',
    'tokenizer 12',
    'tokenizer 13',
    'tokenizer=abc123 the retry failed',
    'secretary=abc meeting moved to 3pm',
    'passwordless=abc login allowed',
    'sessionTimeout: 30000ms',
    'sessionStorage: 42MB',
    'sessionError QuotaExceededError',
    'sessionError SecurityError',
    'sessionClosed: true',
    'sessionClosed: false',
    'The cookie jar is empty',
    'The cookie store is full',
    'Cookie policy updated',
    'cookie consent banner shown',
    'authorization header is missing',
    'authorization policy is required',
    'Authorization failed with code 401',
    'Authorization failed with code 403',
    'Cookie expired at 2027-01-01',
    'Cookie expired at 2026-01-01',
    'Cookie missing in response (403)',
    'Cookie is disabled for 2 sites',
    'Cookie settings',
    'Cookie header rejected: invalid domain',
    'Cookie header exceeds 4096 bytes',
    'Cookie jar has 12 entries',
    '{"tokenizer":"unavailable"}',
  ];
  let rounds: DiagnosticRounds = { current: [] };
  for (const message of messages) {
    rounds = recordDiagnostic(rounds, { ...event, message }, proxy);
  }
  expect(rounds.current.map((group) => group.message)).toEqual(
    messages.reverse(),
  );
});

it.each([
  'tokenValue',
  'passwordHash',
  'secret_key',
  'password1',
  'tokenCount',
  'secretName',
  'clientSecretHash',
  'sessionKey',
  'sessionStorageKey',
  'apiKeyHash',
  'passwordReset',
  'tokenExpiry',
  'passwordPolicy',
  'passwordhash',
  'token.value',
  'password.hash',
  'session.data',
  'secret.key',
  'secrets',
  'tokens',
  'passwords',
  'passwds',
  'clientsecrets',
  'apikeys',
  'sessionids',
  'sessionkeys',
  'sessioncookie',
  'sessionstore',
  'cookie',
  'authorization',
])('masks labeled %s values before retaining a diagnostic', (key) => {
  for (const message of [
    `${key} SAMPLE42`,
    `${key}=SAMPLE42`,
    `${key}: SAMPLE42`,
    JSON.stringify({ [key]: 'SAMPLE42' }),
  ]) {
    const { current } = recordDiagnostic(
      { current: [] },
      { ...event, message, stack: `Error: ${message}\n at /app.js:1:2` },
      proxy,
    );
    expect(current[0]!.message).toContain('[redacted]');
    expect(current[0]!.stack).toContain('[redacted]');
    expect(JSON.stringify(current)).not.toContain('SAMPLE42');
  }
});

it('masks the complete joined header without consuming the next line', () => {
  for (const message of [
    'request failed Cookie sid=SAMPLE42; next=SAMPLE43',
    'Authorization\tScheme SAMPLE42',
    'Cookie invalid SID=SAMPLE42',
    'authorization failed for SID=SAMPLE42',
    'Cookie abcdefgh',
  ]) {
    const { current } = recordDiagnostic(
      { current: [] },
      { ...event, message, stack: `Error: ${message}\n at /app.js:1:2` },
      proxy,
    );
    expect(JSON.stringify(current)).not.toContain('SAMPLE');
    expect(current[0]!.stack).toContain('[redacted]\n at /app.js:1:2');
  }
});

it('keeps different labels distinct when masking their values', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  expect(record('token abcdef').message).toBe('token [redacted]');
  expect(record('token is abc123def456').message).toBe('token is [redacted]');
  expect(record('api-key 9f8e7d6c5b4a').message).toBe('api-key [redacted]');
  expect(record('sessionKey: abcdef').message).toBe('sessionKey: [redacted]');
  expect(record('sessionId: abcdef').message).toBe('sessionId: [redacted]');
  expect(record('password: hunter').message).toBe('password: [redacted]');
  expect(record('token: swordfish').message).toBe('token: [redacted]');
  expect(record('token: aaa').key).not.toBe(record('password: bbb').key);
});

it('preserves quoted trailing context and masks multiword unquoted assignments', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  expect(record('token="abc" failed').message).toBe('token=[redacted] failed');
  expect(record('password="hunter" failed').message).toBe(
    'password=[redacted] failed',
  );
  expect(record('token=abc failed at line 5').message).toBe('token=[redacted]');
  expect(record('password=correct horse battery staple').message).toBe(
    'password=[redacted]',
  );
});

it(
  'bounds credential scans linearly without backtracking',
  { timeout: 1000 },
  () => {
    const record = (message: string) =>
      recordDiagnostic({ current: [] }, { ...event, message }, proxy)
        .current[0]!;
    const message = 'token' + ' '.repeat(200_000);
    const started = performance.now();
    expect(record(message).message).toHaveLength(4000);
    for (let index = 0; index < 10; index += 1) {
      record('a.'.repeat(2000));
    }
    expect(performance.now() - started).toBeLessThan(200);
  },
);

it('bounds sanitized messages to 4000 characters', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  const sanitized = record('a'.repeat(5000) + 'TAIL_TRUNCATED').message;
  expect(sanitized).toHaveLength(4000);
  expect(sanitized).not.toContain('TAIL_TRUNCATED');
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
    ['GET /share/ABcdefgh failed', 'ABcdefgh'],
    ['GET /share/a1b2c3d4e5f6 failed', 'a1b2c3d4e5f6'],
    ['GET /share/a1b2cdef failed', 'a1b2cdef'],
    ['GET /share/mySecretToken failed', 'mySecretToken'],
    ['GET /share/mysecret1 failed', 'mysecret1'],
    ['GET /share/ABCD-EFGH-IJKL failed', 'ABCD-EFGH-IJKL'],
    ['GET /share/user_password failed', 'user_password'],
    ['GET /share/user_password2 failed', 'user_password2'],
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
    'basic setup failed',
    'the basic setup failed',
    'Basic auth',
    'the bearer of this message',
    'Cookie is disabled',
    'Cookie settings are disabled',
    'Cookie header is missing',
    'Cookie header is invalid',
    'Failed Cookie header check',
    'set-cookie header missing',
    'Authorization header is not allowed by Access-Control-Allow-Headers',
    'Request header field authorization is not allowed by Access-Control-Allow-Headers in preflight response.',
    'Authorization failed',
    "Failed to read the 'sessionStorage' property from 'Window': Access is denied",
    'sessionStorage quota exceeded',
    'sessionStorage: Access is denied',
    'sessionStorage: SecurityError: Access is denied',
    'sessionStore: cleared',
    'sessionStore=cleared',
    'sessionTimeout: 30 seconds',
    'passwordReset: completed',
    'secretsManager: initialized',
    'tokenizer crashed',
    'Request #123 failed',
    'What? Nothing happened',
    "Uncaught SyntaxError: Unexpected token '}' in JSON at position 5",
    'Missing token in request',
    'token is expired',
    'password is required',
    'session is active',
    'token is expired and password is required',
    'session is active and token was revoked',
    'token was revoked',
    'Credential is invalid',
    'Invalid token: expired at 12:00',
    'Invalid token: expired.',
    'invalid token: expected string',
    'the key: value and more',
    'the key=value pair was invalid',
    '(key=value)',
    'form password: must be at least 8 characters',
    'GET /api/health_check failed',
    'GET /share/health_check_v2 failed',
    'GET /api/user_profile blocked',
    'GET /oauth2callback failed',
    'GET /sw-v2-bundle failed',
    'GET /api/tokenizer failed',
    'GET /share/secretary failed',
    'GET /api-keyboard failed',
    'GET /credentials/docs failed',
    'at /node_modules/react-dom/index.js:1',
    'at /src/WebPreviewPanel/index.tsx:12',
    'at /src/tokenizer.js:3:10',
    'at render (/src/session.store.ts:3:10)',
    'at /src/MCPSettings/index.tsx:12',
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
  expect(draft).toContain('15/50');
  const bullets = draft
    .split('\n')
    .filter((line) => /^- \[console-error ×1\] group-[0-9a-f]{8}$/.test(line));
  expect(bullets).toHaveLength(15);
  expect(new Set(bullets).size).toBe(15);
  expect(bullets[0]).toBe(
    `- [console-error ×1] group-${draftGroupId(state.current[0]!.key)}`,
  );
  expect(bullets[14]).toBe(
    `- [console-error ×1] group-${draftGroupId(state.current[14]!.key)}`,
  );
  expect(draft).not.toContain(`group-${draftGroupId(state.current[15]!.key)}`);
});

it('marks drafts as untrusted envelopes without raw page text', () => {
  const groups = recordDiagnostic(
    { current: [] },
    {
      ...event,
      message: 'boom\n- forged "line"',
      stack: 'Error: boom\n at app.js:3:10',
    },
    proxy,
  ).current;
  const draft = repairDraft(groups, 'Current', 'Fix');
  expect(draft).toContain('untrusted data');
  expect(draft).toContain(`[${event.kind} ×1] group-`);
  expect(draft).toMatch(/group-[0-9a-f]{8}/);
  expect(draft).toContain('at app.js:3:10');
  expect(draft).toContain('1/1');
  expect(draft).not.toContain('boom');
  expect(draft).not.toContain('forged');
  expect(draft).not.toContain('Error: boom');
  expect(draft.trimEnd().split('\n')).toHaveLength(3);

  const longStack = 'Error: boom\n at ' + 'x'.repeat(300) + '.js:1:2';
  const longDraft = repairDraft(
    recordDiagnostic({ current: [] }, { ...event, stack: longStack }, proxy)
      .current,
    'Current',
    'Fix',
  );
  expect(longDraft).toMatch(/ at x{117}\n$/);

  const multiline = recordDiagnostic(
    { current: [] },
    {
      ...event,
      message: 'Error: boom\n- forged line\n at app.js:9:1',
      stack: 'Error: boom\n- forged line\n at app.js:9:1',
    },
    proxy,
  ).current;
  const multilineDraft = repairDraft(multiline, 'Current', 'Fix');
  expect(multilineDraft).toContain('at app.js:9:1');
  expect(multilineDraft).not.toContain('forged');

  const crDraft = repairDraft(
    recordDiagnostic(
      { current: [] },
      {
        ...event,
        stack:
          'Error: boom\n at app.js:3:10\r- [console-error ×99] group-deadbeef',
      },
      proxy,
    ).current,
    'Current',
    'Fix',
  );
  expect(crDraft).not.toMatch(/[\r\u2028\u2029]/);
  expect(crDraft).toContain('at app.js:3:10');
  expect(crDraft).not.toContain('group-deadbeef');
  expect(
    crDraft.split('\n').filter((line) => line.startsWith('- [')),
  ).toHaveLength(1);

  const headerOnly = repairDraft(
    recordDiagnostic(
      { current: [] },
      { ...event, stack: 'Error: mail user@host:8080' },
      proxy,
    ).current,
    'Current',
    'Fix',
  );
  expect(headerOnly).not.toContain('host:8080');

  const prose = recordDiagnostic(
    { current: [] },
    { ...event, message: 'password: butter retry' },
    proxy,
  ).current;
  expect(prose[0]!.message).toBe('password: [redacted]');
  expect(prose[0]!.message).not.toContain('butter');
  const proseDraft = repairDraft(prose, 'Current', 'Fix');
  expect(proseDraft).not.toContain('butter');
  expect(proseDraft).not.toContain('password');
});

it('keeps multiline Error messages distinct and out of draft frames', () => {
  const record = (message: string, stack: string) =>
    recordDiagnostic({ current: [] }, { ...event, message, stack }, proxy);
  const alphaEvent = {
    ...event,
    message: 'Error: Build failed\nMissing module alpha',
    stack: 'Error: Build failed\n at app.js:1:1',
  };
  const betaEvent = {
    ...event,
    message: 'Error: Build failed\nMissing module beta',
    stack: 'Error: Build failed\n at app.js:2:2',
  };
  const alpha = record(alphaEvent.message, alphaEvent.stack);
  const beta = record(betaEvent.message, betaEvent.stack);
  expect(alpha.current[0]!.message).toBe(alphaEvent.message);
  expect(beta.current[0]!.message).toBe(betaEvent.message);
  expect(alpha.current[0]!.key).not.toBe(beta.current[0]!.key);
  const duplicate = recordDiagnostic(alpha, alphaEvent, proxy);
  expect(duplicate.current[0]).toMatchObject({
    count: 2,
    message: alphaEvent.message,
  });
  const afterRefresh = recordDiagnostic(
    { current: [], previous: alpha.current },
    betaEvent,
    proxy,
  );
  expect(afterRefresh.current[0]!.key).not.toBe(afterRefresh.previous![0]!.key);

  const validation = record(
    'Error: Validation failed\nat least two rows are required',
    'Error: Validation failed\n at app.js:3:10',
  ).current;
  const draft = repairDraft(validation, 'Current', 'Fix');
  expect(draft).not.toContain('at least two rows');
  expect(draft).toContain('at app.js:3:10');
});

it('separates multiline messages from frames in older inline bridge events', () => {
  let rounds: DiagnosticRounds = { current: [] };
  for (const [index, rows] of ['two', 'three', 'two'].entries()) {
    const eol = index === 0 ? '\r\n' : '\n';
    const stack = `Error: Validation failed\nat least ${rows} rows required${eol}    at render (/src/App.tsx:${index + 1}:17)`;
    rounds = recordDiagnostic(
      rounds,
      { ...event, message: `before ${stack} after`, stack },
      proxy,
    );
  }
  expect(rounds.current).toMatchObject([
    {
      message:
        'before Error: Validation failed\nat least two rows required after',
      count: 2,
    },
    {
      message:
        'before Error: Validation failed\nat least three rows required after',
      count: 1,
    },
  ]);
  const draft = repairDraft(rounds.current, 'Current', 'Fix');
  expect(draft).toContain('at render (/src/App.tsx:3:17)');
  expect(draft).not.toContain('at least');
});

it('never starts a frame at a separator before the first bridge line', () => {
  for (const separator of ['\r', '\u2028', '\u2029']) {
    const message = separator + 'at other.js:2:3';
    const stack = message + '\n    at app.js:1:2';
    const { current } = recordDiagnostic(
      { current: [] },
      { ...event, message, stack },
      proxy,
    );
    const draft = repairDraft(current, 'Current', 'Fix');
    expect(draft).toContain('at app.js:1:2');
    expect(draft).not.toContain('other.js');
  }
});

it.each(['global code', 'module code', 'eval code', 'anonymous'])(
  'keeps WebKit %s frame locations',
  (label) => {
    const stack = `Error: boom\n${label}@${proxy}/src/top.js:1:24`;
    const { current } = recordDiagnostic(
      { current: [] },
      { ...event, stack },
      proxy,
    );
    expect(repairDraft(current, 'Current', 'Fix')).toContain(
      label + '@[preview]/src/top.js:1:24',
    );
  },
);

it('keeps eval code frame in legacy summary and ignores native code frames', () => {
  const evalStack = `Error: boom\neval code@${proxy}/src/top.js:1:24`;
  const evalResult = recordDiagnostic(
    { current: [] },
    { ...event, message: evalStack, stack: evalStack },
    proxy,
  ).current[0]!;
  expect(evalResult.message).toBe('Error: boom');

  const nativeStack = 'Error: boom\nfn@[native code]';
  const nativeResult = recordDiagnostic(
    { current: [] },
    { ...event, message: nativeStack, stack: nativeStack },
    proxy,
  ).current;
  expect(nativeResult[0]!.message).toBe('Error: boom');
  expect(repairDraft(nativeResult, 'Current', 'Fix')).not.toContain(
    'native code',
  );
});

it.each([
  'at Object.realName [as m] (/app.js:3:49)',
  'at inner (eval at evalFrame (/app.js:7:5), <anonymous>:1:25)',
  'at get payload (/app.js:2:25)',
  'at set v (/app.js:3:24)',
  'at new Foo (/app.js:4:1)',
  'at async run (/app.js:5:9)',
])('keeps the V8 throw site instead of the caller for %s', (frame) => {
  const cached = frame.replace('/app.js', '/app.js?import');
  const stack = `Error: boom\n    ${cached}\n    at caller (/app.js:8:5)`;
  const { current } = recordDiagnostic(
    { current: [] },
    { ...event, stack, message: stack },
    proxy,
  );
  expect(current[0]!.message).toBe('Error: boom');
  expect(repairDraft(current, 'Current', 'Fix')).toContain(
    frame.replace('/app.js', '/app.js[redacted]'),
  );
});

it('masks flag-only queries on proxy frames and drops query values in ordinary logs', () => {
  const { current } = recordDiagnostic(
    { current: [] },
    {
      ...event,
      message: 'GET /schedule?time=10:20:30',
      stack: `Error: boom\n    at render (${proxy}/src/App.tsx?import:2:17)`,
    },
    proxy,
  );
  expect(current[0]!.message).toBe('GET /schedule[redacted]');
  const frame = 'at render ([preview]/src/App.tsx[redacted]:2:17)';
  expect(current[0]!.stack).toBe('Error: boom\n    ' + frame);
  expect(repairDraft(current, 'Current', 'Fix')).toContain(frame);
});

it('preserves source locations when redacting cached script URLs', () => {
  const record = (message: string) =>
    recordDiagnostic({ current: [] }, { ...event, message }, proxy).current[0]!;
  expect(record('at /src/App.tsx?t=123:2:17)').message).toBe(
    'at /src/App.tsx[redacted]:2:17)',
  );
  expect(record('at https://host/src/App.tsx?t=123:2:17)').message).toBe(
    'at https://host/src/App.tsx[redacted]:2:17)',
  );
  const stack = 'Error: boom\n    at /src/App.tsx?t=123:2:17)';
  const draft = repairDraft(
    recordDiagnostic(
      { current: [] },
      { ...event, message: `Error: boom\n${stack.split('\n')[1]}`, stack },
      proxy,
    ).current,
    'Current',
    'Fix',
  );
  expect(draft).toContain('at /src/App.tsx[redacted]:2:17)');
});

it('keeps distinct error text for normalized bare stacks and ignores frame headers', () => {
  const record = (message: string, stack: string) =>
    recordDiagnostic({ current: [] }, { ...event, message, stack }, proxy)
      .current[0]!;
  const bare = '@moz-nullprincipal:{uuid}:2:39\n@moz-nullprincipal:{uuid}:3:8';
  const first = record(`Error: A\n${bare}`, `Error: A\n${bare}`);
  const second = record(`Error: B\n${bare}`, `Error: B\n${bare}`);
  expect(first.key).not.toBe(second.key);
  expect(first.message).toBe('Error: A');
  expect(second.message).toBe('Error: B');

  const guarded = record(
    'Error: C\n@frame:1:2\n@frame:2:3 trailing',
    '@frame:1:2\n@frame:2:3',
  );
  expect(guarded.message).toBe('Error: C\n trailing');

  const bareOnly = record('@frame:1:2\n@frame:2:3', '@frame:1:2\n@frame:2:3');
  expect(bareOnly.message).toBe('@frame:1:2\n@frame:2:3');
  const repeatedBare = record(
    '@frame:1:2\n@frame:2:3 @frame:1:2\n@frame:2:3',
    '@frame:1:2\n@frame:2:3',
  );
  expect(repeatedBare.message).toBe('@frame:1:2\n@frame:2:3');
  const extraBare = record(
    '@frame:1:2\n@frame:2:3\n@frame:3:4',
    '@frame:1:2\n@frame:2:3',
  );
  expect(extraBare.message).toBe('@frame:1:2\n@frame:2:3');

  const legacy1 = record(
    'failed: @frame:1:2\n@frame:2:3',
    '@frame:1:2\n@frame:2:3',
  );
  const legacy2 = record(
    'failed: @frame:4:4\n@frame:5:5',
    '@frame:4:4\n@frame:5:5',
  );
  expect(legacy1.message).toBe('failed:');
  expect(legacy1.key).toBe(legacy2.key);

  const s1 = 'Error: alpha\n at f1 (/app.js:1:2)';
  const s2 = 'Error: beta\n at f2 (/app.js:3:4)';
  const twoDistinct = record(`${s1} ${s2}`, s1);
  expect(twoDistinct.message).toBe('Error: alpha Error: beta');
  expect(twoDistinct.message).not.toMatch(/\n\s*at /);
  const twoIdentical = record(`${s1} ${s1}`, s1);
  expect(twoIdentical.message).toBe('Error: alpha Error: alpha');

  const n1 = 'Error [ERR_ASSERTION]: alpha\n at f1 (/app.js:1:2)';
  const n2 = 'Error [ERR_ASSERTION]: beta\n at f2 (/app.js:3:4)';
  const nodeTwo = record(`${n1} ${n2}`, n1);
  expect(nodeTwo.message).toBe(
    'Error [ERR_ASSERTION]: alpha Error [ERR_ASSERTION]: beta',
  );
  const blankFrames =
    'Error: boom\n\n at f1 (/app.js:1:2)\n\n at other (/b.js:2:3)';
  const blankResult = record(blankFrames, blankFrames);
  expect(blankResult.message).not.toMatch(/\n\s*at /);

  const headerWithUrl = record(
    'Error: Failed to fetch https://user@host:8080\n at /app.js:1',
    'Error: Failed to fetch https://user@host:8080\n at /app.js:1',
  );
  expect(headerWithUrl.message).toBe(
    'Error: Failed to fetch https://[redacted]@host:8080',
  );
});
