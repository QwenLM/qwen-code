/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { parseAutoDiagnostics } from '../src/daemon/auto-diagnostics.js';

it('rejects legacy summaries, wrong owners and non-whitelisted diagnostic fields', () => {
  const stage = { model: 'org/fast', source: 'fastModel' };
  const data = {
    stage1: stage,
    stage2: stage,
    mainFallback: null,
    health: { state: 'cooldown', retryAt: 1234 },
    findings: [],
  };
  const parse = (extra: object) =>
    parseAutoDiagnostics(
      { sessionId: 'a', autoDiagnostics: { ...data, ...extra } },
      'a',
    );
  expect(parseAutoDiagnostics({ sessionId: 'a' }, 'a')).toBeUndefined();
  expect(
    parseAutoDiagnostics({ sessionId: 'b', autoDiagnostics: data }, 'a'),
  ).toBeUndefined();
  expect(
    parse({ input: 'private', stage2: { ...stage, apiKey: 'private' } }),
  ).toEqual(data);
  for (const model of [
    'https://host/key',
    'sk-private',
    'foo@https://host',
    'user input',
    'x'.repeat(200),
  ])
    expect(parse({ stage1: { ...stage, model } })).toBeUndefined();
  expect(parse({ health: { state: 'cooldown' } })).toBeUndefined();
  expect(
    parse({ findings: [{ stage: null, code: 'private', severity: 'error' }] }),
  ).toBeUndefined();
});
