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
  reasons: [
    { kind: 'ci', key: 'ci:1', state: 'action', evidence: 'checks_failed' },
  ],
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

it('rejects malformed attention fields', () => {
  const [reason] = inboxAttention.reasons;
  const invalid: Array<Record<string, unknown>> = [
    { ...inboxAttention, headSha: 'xyz' },
    { ...inboxAttention, observedAt: 'nope' },
    { ...inboxAttention, validUntil: 'nope' },
    { ...inboxAttention, complete: 'yes' },
    {
      ...inboxAttention,
      reasons: [reason, reason, reason, reason, reason, reason],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, key: 'a\u202eb' }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, key: 'a\u0007b' }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, key: '' }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, key: 'x'.repeat(257) }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, kind: 'merge' }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, state: 'done' }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, evidence: 'Not a key' }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, evidence: 'a'.repeat(65) }],
    },
    {
      ...inboxAttention,
      reasons: [{ ...reason, evidence: 'unknown_key' }],
    },
    {
      ...inboxAttention,
      reasons: [null],
    },
    {
      ...inboxAttention,
      reasons: ['review'],
    },
  ];
  for (const value of invalid) expect(isPrAttention(value)).toBe(false);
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
    prs.push({
      number: 4,
      url: 'https://github.com/o/r/pull/4',
      createdAt: observedAt,
      activity: {
        ...activity,
        inboxAttention: {
          ...inboxAttention,
          reasons: [
            {
              ...inboxAttention.reasons[0]!,
              evidence: 'unknown_key' as never,
            },
          ],
        },
      },
    });
    await writeFile(file, JSON.stringify({ prs }));
    const read = await readSessionPrsDetailed(file);
    if (read.status !== 'ok') throw new Error('expected ok read');
    expect(read.prs.map((pr) => pr.activity)).toEqual([
      activity,
      undefined,
      undefined,
      undefined,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
