/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished, vi } from 'vitest';
import { DaemonClient } from '../src/daemon/DaemonClient.js';

it('reads uncached diagnostics for the encoded session and rejects non-OK responses', async () => {
  const stage = { model: 'qwen3:14b', source: 'mainModel' };
  const data = {
    stage1: stage,
    stage2: stage,
    mainFallback: stage,
    health: { state: 'failure' },
    findings: [
      { stage: 'stage1', code: 'timeout_below_floor', severity: 'warning' },
    ],
  };
  const sessionId = 'a/b';
  const payload = { sessionId, autoDiagnostics: data };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(payload))
    .mockResolvedValueOnce(Response.json(payload, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const client = new DaemonClient({ baseUrl: 'https://d/', token: 'test' });
  expect(await client.sessionAutoDiagnostics(sessionId)).toEqual(data);
  expect(fetch).toHaveBeenCalledWith(
    'https://d/session/a%2Fb/status?autoDiagnostics=1',
    expect.objectContaining({ cache: 'no-store' }),
  );
  expect(await client.sessionAutoDiagnostics(sessionId)).toBeUndefined();
});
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
