/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { externalDelivery } from './__fixtures__/hosted-external-text-fixture.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { runHostedExternalText } from './hosted-external-text.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { parseHostedInput } from './hosted-input.js';

vi.mock('./hosted-harness-model.js', () => ({
  runHostedHarnessTextTurn: vi.fn(),
}));

const runTurn = vi.mocked(runHostedHarnessTextTurn);
const { target, snapshot } = externalDelivery();
const { text } = snapshot;
const signal = new AbortController().signal;

beforeEach(() => {
  runTurn.mockReset();
  runTurn.mockResolvedValue({
    text: 'ok',
    parts: [{ text: 'ok' }],
    model: 'test-model',
  });
});

it('blocks recovery before even asking for the snapshot', async () => {
  const take = vi.fn(async () => ({ target, snapshot }));
  await expect(
    runHostedExternalText(target, '.', signal, 'recovery', take),
  ).rejects.toThrow('blocked');
  expect(take).not.toHaveBeenCalled();
  expect(runTurn).not.toHaveBeenCalled();
});

it('does not retry a refused take or call the model', async () => {
  const take = vi.fn().mockRejectedValue(new Error('already taken'));
  await expect(
    runHostedExternalText(target, '.', signal, 'fresh', take),
  ).rejects.toThrow('already taken');
  expect(take).toHaveBeenCalledTimes(1);
  expect(runTurn).not.toHaveBeenCalled();
});

it('forwards a direct host-catalog model with frozen context and reasoning without local-only pinning', async () => {
  const modelSelection = {
    modelId: 'model-c-unlisted',
    revision: 7,
    contextWindowSize: 65536,
    hostCatalog: true,
    reasoningEfforts: ['low', 'high'],
    reasoningEffort: 'high',
  };
  const d = externalDelivery(modelSelection);
  await runHostedExternalText(
    d.target,
    '/work',
    signal,
    'fresh',
    async () => d,
  );
  expect(runTurn).toHaveBeenCalledTimes(1);
  expect(runTurn).toHaveBeenCalledWith(
    expect.objectContaining({
      cwd: '/work',
      sessionId: d.target.sessionId,
      promptId: d.target.promptId,
      modelSelection,
      history: [],
      prompt: '',
      maxRounds: 1,
      attachmentParts: [
        { text: 'Attached file "dir/a.txt" (text/plain):' },
        { text: d.snapshot.text },
      ],
    }),
  );
  const options = runTurn.mock.calls[0][0] as Record<string, unknown>;
  for (const key of [
    'hooks',
    'toolTurn',
    'prepareModel',
    'userMessages',
    'commitCompression',
    'modelScope',
    'memory',
  ])
    expect(options[key]).toBeUndefined();
});

it('ignores caller-only keys when comparing the SQL target', async () => {
  const d = externalDelivery();
  const withCallerExtra = { ...d.target, callerNote: 'not-a-sql-key' };
  await runHostedExternalText(
    withCallerExtra,
    '.',
    signal,
    'fresh',
    async () => ({
      target: d.target,
      snapshot: d.snapshot,
    }),
  );
  expect(runTurn).toHaveBeenCalledTimes(1);
});

it.each<[keyof typeof target, unknown]>([
  ['modelSelection', { modelId: target.modelId, revision: target.revision }],
  ['modelSelection', { ...target.modelSelection, hostCatalog: false }],
  ['modelSelection', { ...target.modelSelection, hostCatalog: 'yes' }],
  ['modelSelection', { ...target.modelSelection, contextWindowSize: -1 }],
  [
    'modelSelection',
    { ...target.modelSelection, reasoningEffort: 'bogus-tier' },
  ],
  [
    'modelSelection',
    { ...target.modelSelection, reasoningEfforts: ['low', 'low'] },
  ],
  ['path', { length: 3 }],
  ['sha256', 'invalid'],
  ['messageId', [target.messageId]],
  ['requestDigest', [target.requestDigest]],
  ['sha256', [target.sha256]],
  ['scopeRevision', [target.scopeRevision]],
])('blocks malformed %s before take (%#)', async (field, value) => {
  const take = vi.fn(async () => ({ target, snapshot }));
  const input = { ...target, [field]: value };
  await expect(
    runHostedExternalText(input, '.', signal, 'fresh', take),
  ).rejects.toThrow('blocked');
  expect(take).not.toHaveBeenCalled();
  expect(runTurn).not.toHaveBeenCalled();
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
  {
    target: {
      ...target,
      modelSelection: { ...target.modelSelection, hostCatalog: false },
    },
    snapshot,
  },
  {
    target: {
      ...target,
      modelSelection: { ...target.modelSelection, contextWindowSize: 12345 },
    },
    snapshot,
  },
  { target: { ...target, extraTargetKey: true }, snapshot },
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
    expect(runTurn).not.toHaveBeenCalled();
  },
);
