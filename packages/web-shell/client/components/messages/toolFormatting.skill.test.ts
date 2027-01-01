/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import {
  getToolDescription,
  getToolResultSummary,
  getToolSummaryDescription,
} from './toolFormatting';

const call: ACPToolCall = {
  callId: '1',
  toolName: 'Skill',
  status: 'completed',
  rawOutput: 'Review changes',
};

it.each([
  'AKIA',
  'ASIA',
  'glpat-',
  'xoxb-',
  'ghp_',
  'github_pat_',
  'npm_',
  'AIza',
  'rk_live_',
  'sk_test_',
  'key_live_',
  'pk_test_',
  'sk-proj-',
  'eyJ',
])('screens %s credentials in both fields before clipping', (prefix) => {
  const value = prefix + 'A'.repeat(20);
  const tool = {
    ...call,
    args: { skill: `ns:${value}` },
    rawOutput: `Use ${value} for uploads`,
  };
  expect(getToolResultSummary(tool)).toBe('');
  expect(getToolDescription(tool)).toBe('');
  expect(getToolSummaryDescription(tool)).toBe('');
});

it.each([
  'password reset',
  'ｐａｓｓｗｏｒｄ: hunter2',
  'secret value',
  'token value',
  'access_token: abcdef123456',
  'api_token: abcdef123456',
  'id_token: abcdef',
  'TOKEN_abc123def456',
  '我的token: abcdef123456',
  'accessToken: abcdef123456',
  'refreshToken: abcdef',
  'authToken: abcdef123456',
  'idToken: abc123',
  'myToken: abcdef',
  'accessTokens: abcdef123456',
  'x2token: abc',
  'tokenizer benchmark notes',
  'Bearer abc',
  'authorization Basic YWJjZGVm',
  'Authorization: Basic YWJjZGVm',
  'Basic YWRtaW46c2VjcmV0',
  'Calls the API with Basic YWRtaW46c2VjcmV0',
  'Basic dXNlcjpwYXNz',
  'Basic abcd1234',
  'Basic andaandaandaandaandaanda',
  'Basic ' + 'a'.repeat(20),
  'Ｂａｓｉｃ ｄＸＮｌｃｊｐｗＹＸＮｚ',
  'NTLM TlRMTVNTUAAB',
  'Use NTLM TlRMTVNTUAABAAAA',
  'Negotiate YIIF...',
  'digest username abc',
  'credential hunter2',
  'passwd hunter2',
  'cookie session abc',
  'private key abc123',
  '-----BEGIN RSA PRIVATE KEY-----',
  'api key',
  'api-key',
  'api_key',
  'sk-test',
  'SKILL.md',
  'a'.repeat(32),
  'a '.repeat(513),
  'a\u202eb',
  '/repo/private',
  'C:\\Users',
  'text\nbody',
  'review: /home/example',
  'No skills matched the query "abc".',
  'Passphrase is revy-lacuna',
  'Recovery codes 1234 5678 9012 3456',
  'Auth: Basic abcdefgh',
  'Your OTP is 123456',
  'verification code 481920',
  'seed phrase: abandon ability able',
  'Login admin pass: hunter2',
  'p4ssw0rd: hunter2',
  'PIN 4821 unlocks the card',
  'PIN 4821 (do not share)',
  'PIN 4821 works with the app',
  'PIN 2026 unlocks the card',
  'Your PIN is 4821',
  'The alarm pin 2024 opens the safe',
  '密码: hunter2',
  'SSN 123-45-6789 on file',
  'SSN 123456789',
  'SSN 123 45 6789',
  'OTP for the corporate account is 481920',
  "Result:'the private query'",
  'TOTP 481920 for login',
  'TOTP 1999',
  'MFA 2030',
  'Your OTP is 2024',
  '2FA code 2025',
  'Your OTP 481920 for the 2025 policy',
  'otp 481920 for 2025 roadmap',
  'Your OTP 2024 is under review',
  'OTP 2024 pending review',
  'OTP 2025 quarterly review',
  `OTP ${'x'.repeat(21)} 481920`,
  'OTP for the backup mobile 481920',
  'OTP 2024, 2025',
  'MFA roadmap 2024, 4819 release',
  'OTP 481920, 2025 release notes',
  'OTP code 2024 release notes',
  'TOTP 2024 code review',
  `verificationCode${' '.repeat(18)}481920`,
  'securityCode for the mobile app is 481920',
  '2FA 481920',
  'Auth code 481920',
  'auth-code 481920',
  'one-time code 481920',
  'one-time-code 481920',
  'MFA 481920',
  'Authenticator code 481920',
  'authenticator-code 481920',
  'VerificationCode 481920',
  'verification-code 481920',
  'security_code 481920',
  'access-code 481920',
  'confirmation_code 481920',
  'AccessCode 481920',
  'key_live_9f8e7d6c5b4a3210_fedcba0987654321',
  'your code is 481920',
  'seed: abandon ability able',
  'recovery seed: abandon ability able',
  '验证码 481920',
  '手机动态码 481920',
  '4111.1111.1111.1111',
  '1234.5678.9012.3456',
  'code 1 2 3 4 5 6 7 8',
  '1234 5678 9012 3456',
  'Order 123456789012 confirmed',
])('omits suspect output %#', (rawOutput) => {
  expect(
    getToolResultSummary({ ...call, rawOutput, args: { query: 'abc' } }),
  ).toBe('');
});

it.each([
  'Task-based workflow',
  'Risk-based review',
  'Delegated to command: review',
  'Basic workflow notes',
  'Basic usage of the tool',
  'Basic Usage: run the linter',
  'digest algorithm notes',
  'Use sk- as the prefix',
  'task-based_workflow',
  'Shipped on 2024-07-24',
  'Ticket 12345678 closed',
  'Ticket 12345678901 closed',
  '2024-07-24T12:34:56Z',
  'Order 1234 5678 9012 queued',
  'pass: 42, fail: 0',
  'Pin 2026 roadmap items',
  'OTP is a standard abbreviation',
  'MFA policy 2024 rollout',
  'TOTP enrollment 2024 guide',
  'OTP 2024 release notes',
  'OTP 2024 review',
  'MFA roadmap 2025',
  'OTP release notes for 2024',
  'TOTP 2024 annual report',
  'MFA roadmap 2024 and 2025',
  'TOTP 2024 annual report, 2025 edition',
  'OTP release notes 2024, 2025',
  'TOTP 2024 and 2025 annual report',
  'MFA roadmap 2024-2025',
  'OTP release notes for 2024 and 2025',
  'MFA roadmap 2024, 2025, 2026',
  'OTP 2024 and 2025 release notes',
  '2FA is required on login',
  'AccessCode enum migration notes',
  'securityCode field rename',
  'verificationCode helper extracted',
  'Ｒｅｖｉｅｗ changes',
  `Read the user's notes; review changes.`,
])('keeps ordinary punctuation: %s', (rawOutput) => {
  expect(getToolResultSummary({ ...call, rawOutput })).toBe(rawOutput);
});

it.each([
  "'private query'",
  '’private query’',
  "('private query')",
  '["private query"]',
])('omits quoted queries when replay has no input (%s)', (quote) => {
  expect(
    getToolResultSummary({
      ...call,
      rawOutput: `No skills matched ${quote}`,
    }),
  ).toBe('');
});

it.each([
  'Authorization: Basic YWJjZGVm',
  'password: hunter2',
  'Your OTP is 123456',
  'SSN 123-45-6789 on file',
  'Recovery codes 1234 5678 9012 3456',
  'seed phrase: abandon ability able',
  'PIN 4821 unlocks the card',
  'Your PIN is 4821',
  'The alarm pin 2024 opens the safe',
  '密码: hunter2',
  'SSN 123456789',
  'SSN 123 45 6789',
  'OTP for the corporate account is 481920',
  'access_token: abcdef123456',
  'TOKEN_abc123def456',
  '我的token: abcdef123456',
  'accessToken: abcdef123456',
  'x2token: abc',
])('screens credential-shaped Skill identifiers: %s', (value) => {
  expect(getToolDescription({ ...call, args: { skill: value } })).toBe('');
});

it.each(['"', '“', '‘'])(
  'omits a quoted query beyond the preview window (%s)',
  (quote) => {
    const rawOutput = `${'Safe review summary '.repeat(4)}${quote}private query`;
    expect(rawOutput.indexOf(quote)).toBeGreaterThan(64);
    expect(getToolResultSummary({ ...call, rawOutput })).toBe('');
  },
);

it('keeps the bundled review description bounded', () => {
  const rawOutput =
    'Review local changes, files or PRs for correctness, security and performance. Use --resume only for interrupted reviews at an unmoved head (a re-review after new commits is a plain `/review <pr-number>`).';
  expect(getToolResultSummary({ ...call, rawOutput })).toBe(
    rawOutput.slice(0, 64) + '...',
  );
});

it('normalizes Unicode composition when screening echoes', () => {
  expect(
    getToolResultSummary({
      ...call,
      args: { query: 'Café' },
      rawOutput: 'Cafe\u0301',
    }),
  ).toBe('');
  expect(
    getToolResultSummary({
      ...call,
      args: { query: 'Cafe\u0301' },
      rawOutput: 'Café',
    }),
  ).toBe('');
});

it('screens compatibility-form echoes', () => {
  for (const [query, rawOutput] of [
    ['Cafe', 'Ｃａｆｅ'],
    ['office', 'oﬃce'],
    ['FİNANCE report', 'finance report'],
  ]) {
    expect(getToolResultSummary({ ...call, args: { query }, rawOutput })).toBe(
      '',
    );
  }
});

it('screens four-character echoes and malformed non-string outputs', () => {
  expect(
    getToolResultSummary({
      ...call,
      args: { query: 'diff' },
      rawOutput: 'Please review the diff now',
    }),
  ).toBe('');
  expect(
    getToolResultSummary({
      ...call,
      args: { query: 'abc' },
      rawOutput: 'Run abc now',
    }),
  ).toBe('Run abc now');
  for (const rawOutput of [undefined, null, 42, {}, []]) {
    const malformed = { ...call, rawOutput } as unknown as ACPToolCall;
    expect(getToolResultSummary(malformed)).toBe('');
    expect(
      getToolSummaryDescription({ ...malformed, args: { skill: 'review' } }),
    ).toBe('review');
  }
});

it.each(['args', 'query'])(
  'normalizes %s echoes but preserves incidental digits',
  (key) => {
    const summary = (value: string, rawOutput: string) =>
      getToolResultSummary({ ...call, args: { [key]: value }, rawOutput });
    expect(summary('Check  the\tdiff', 'Please CHECK the diff')).toBe('');
    expect(summary('1', 'Step 1 of 3')).toBe('Step 1 of 3');
    expect(summary('1', '1')).toBe('');
    expect(
      summary('private query made longer', 'Result: "private query..."'),
    ).toBe('');
    expect(summary('a', 'Task-based workflow')).toBe('Task-based workflow');
    expect(summary('  ', 'Review')).toBe('Review');
  },
);

it('screens punctuation-folded echoes', () => {
  expect(
    getToolResultSummary({
      ...call,
      args: { args: 'pr-23143' },
      rawOutput: 'Reviewing pr 23143 for security',
    }),
  ).toBe('');
  expect(
    getToolResultSummary({
      ...call,
      args: { args: 'private query' },
      rawOutput: "matched('private query')",
    }),
  ).toBe('');
});

it('screens provider tokens glued to underscores or words', () => {
  for (const value of [
    'ns_ghp_' + 'A'.repeat(20),
    'prefixsk-proj-' + 'A'.repeat(20),
  ]) {
    expect(getToolDescription({ ...call, args: { skill: value } })).toBe('');
    expect(getToolResultSummary({ ...call, rawOutput: value })).toBe('');
  }
  for (const value of [
    'task-based_workflow',
    'ghp_helper',
    'npm_install_packages',
    'npm_short',
  ]) {
    expect(getToolDescription({ ...call, args: { skill: value } })).toBe(value);
  }
});

it('matches safe MCP command names and core identifiers', () => {
  const name = (skill: unknown) =>
    getToolDescription({ ...call, args: { skill } });
  for (const value of [
    '.review',
    ':ns-skill',
    'ghp_helper',
    'npm_install_packages',
    'npm_short',
    'Summarize Document',
    'git/commit',
    'Summarize+Document',
    'token-usage',
    'Basic Usage: run the linter',
    'Ｒｅｖｉｅｗ',
    'a'.repeat(128),
  ])
    expect(name(value)).toBe(value);
  expect(name('a'.repeat(129))).toBe('a'.repeat(128) + '...');
  for (const value of [
    undefined,
    42,
    '../private',
    '/private/path',
    'a\nb',
    'bad"name',
    'sk-test',
    'ｓｋ-test',
  ])
    expect(name(value)).toBe('');
});

it('lets the message width determine when the bounded identifier clips', () => {
  const skill = 'review-'.repeat(10);
  expect(getToolSummaryDescription({ ...call, args: { skill } })).toBe(
    `${skill} · Review changes`,
  );
});

it('only displays successful results', () => {
  for (const status of ['failed', 'pending', 'in_progress'] as const)
    expect(getToolResultSummary({ ...call, status })).toBe('');
  expect(getToolResultSummary({ ...call, wasCancelled: true })).toBe('');
});

it('omits free text in the portable HTML renderer', () => {
  vi.stubGlobal('__QWEN_HTML_EXPORT__', true);
  try {
    expect(
      getToolSummaryDescription({ ...call, args: { skill: 'review' } }),
    ).toBe('review');
  } finally {
    vi.unstubAllGlobals();
  }
});
