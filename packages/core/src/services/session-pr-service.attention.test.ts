/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  isPrAttention,
  readSessionPrsDetailed,
  sameSessionPrActivity,
  type PrAttention,
} from './session-pr-service.js';

const headSha = 'abcdef1';
const observedAt = '2026-12-10T00:00:00Z';
const inboxAttention: PrAttention = {
  headSha,
  observedAt,
  validUntil: '2026-12-10T00:02:00Z',
  complete: true,
  reasons: [{ kind: 'ci', key: 'ci:1', state: 'action', evidence: 'failed' }],
};
const activity = { headSha, observedAt, inboxAttention };

it('compares nested inbox changes by value', () => {
  const next = structuredClone(activity);
  expect(sameSessionPrActivity(activity, next)).toBe(true);
  next.inboxAttention.reasons[0]!.key = 'ci:2';
  expect(sameSessionPrActivity(activity, next)).toBe(false);
  expect(sameSessionPrActivity(activity, { headSha, observedAt })).toBe(false);
});

it('rejects duplicate reasons and malformed keys', () => {
  const [reason] = inboxAttention.reasons;
  for (const reasons of [[reason, reason], [{ ...reason, key: ' ' }]]) {
    expect(isPrAttention({ ...inboxAttention, reasons })).toBe(false);
  }
});

it('reads attention only for a matching activity head', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qwen-pr-attention-'));
  const file = join(dir, 'session.pr.json');
  try {
    const prs = [headSha, 'abcdef2', undefined].map((headSha, i) => ({
      number: i + 1,
      url: `https://github.com/o/r/pull/${i + 1}`,
      createdAt: observedAt,
      activity: { ...activity, headSha },
    }));
    await writeFile(file, JSON.stringify({ prs }));
    const read = await readSessionPrsDetailed(file);
    if (read.status !== 'ok') throw new Error('expected ok read');
    expect(read.prs.map((pr) => pr.activity)).toEqual([
      activity,
      undefined,
      undefined,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
