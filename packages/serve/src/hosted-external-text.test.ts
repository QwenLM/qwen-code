/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { externalDelivery } from './hosted-external-text-fixture.js';
import { expect, it, vi } from 'vitest';
import { runHostedExternalText } from './hosted-external-text.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { parseHostedInput } from './hosted-input.js';

vi.mock('./hosted-harness-model.js', () => ({
  runHostedHarnessTextTurn: vi.fn(),
}));

const { target, snapshot } = externalDelivery();
const { text } = snapshot;
const signal = new AbortController().signal;

it('blocks recovery before even asking for the snapshot', async () => {
  const take = vi.fn(async () => ({ target, snapshot }));
  await expect(
    runHostedExternalText(target, '.', signal, 'recovery', take),
  ).rejects.toThrow('blocked');
  expect(take).not.toHaveBeenCalled();
  expect(runHostedHarnessTextTurn).not.toHaveBeenCalled();
});

it('never treats the pointer or snapshot as ordinary prompt content', () => {
  expect(() => parseHostedInput([snapshot])).toThrow();
  expect(() =>
    parseHostedInput([
      {
        type: 'external-text-ref/1',
        messageId: target.messageId,
        requestDigest: target.requestDigest,
      },
    ]),
  ).toThrow();
});

it.each([
  { target: { ...target, actor: 'other' }, snapshot },
  { target: { ...target, turnId: 'other' }, snapshot },
  { target: { ...target, revision: 2 }, snapshot },
  { target, snapshot: { ...snapshot, type: 'resource' } },
  { target, snapshot: { ...snapshot, type: 'image' } },
  { target, snapshot: { ...snapshot, text: text.replace('A3', 'A4') } },
  { target, snapshot: { ...snapshot, extra: true } },
  { target, snapshot: { ...snapshot, scopeRevision: 'c'.repeat(64) } },
])(
  'rejects invalid or mismatched delivery %# before model work',
  async (delivery) => {
    await expect(
      runHostedExternalText(target, '.', signal, 'fresh', async () => delivery),
    ).rejects.toThrow('Invalid');
    expect(runHostedHarnessTextTurn).not.toHaveBeenCalled();
  },
);
