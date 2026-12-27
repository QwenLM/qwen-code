/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { findHostedUnstartedPrompt } from './hosted-model-recovery.js';

type Event = { kind: string; payload: Record<string, unknown> };

const event = (kind: string, payload: Record<string, unknown> = {}): Event => ({
  kind,
  payload,
});
const accepted = (fields: Record<string, unknown> = {}) =>
  event('input.accepted', {
    inputId: 'prompt',
    turnId: 'prompt',
    source: 'hosted-harness',
    contentRef: {
      kind: 'managed-input',
      schemaVersion: 1,
      resourceId: 'input',
      digest: 'a'.repeat(64),
      byteLength: 10,
    },
    ...fields,
  });
const inputRecord = event('message.committed', { role: 'user' });
// A pull-mode host's claim load is refused and released before the drive load.
const host = (id: number) =>
  [
    [`claim-${id}`, 'active'],
    [`claim-${id}`, 'released'],
    [`drive-${id}`, 'active'],
  ].map(([activationId, phase]) =>
    event('activation.changed', {
      activationId,
      phase,
      workerId: `boot-${id}`,
    }),
  );
const runnable = (turnId: string | null) => ({
  status: 'runnable',
  checkpoint: { identity: { turnId } },
});

function find(
  events: Event[],
  {
    authorization = { status: 'initial' } as object,
    blocks = [{ type: 'text', text: 'hello' }] as unknown,
  } = {},
) {
  const journal = events.map((item, index) => ({
    ...item,
    sequence: index + 1,
  }));
  return findHostedUnstartedPrompt(
    {
      authority: {
        committedSequence: journal.length,
        eventsInSequenceRange: (from: number, to: number) =>
          journal.slice(from - 1, to),
        harnessRunAuthorization: async () => authorization,
      },
      resources: {
        read: async () => Buffer.from(JSON.stringify(blocks)),
      },
    } as unknown as ManagedSession,
    'prompt',
  );
}

describe('findHostedUnstartedPrompt', () => {
  const settledTurn = [
    accepted({ inputId: 'earlier', turnId: 'earlier' }),
    event('model.attempt'),
    event('tool.intent'),
    event('turn.settled'),
  ];

  it.each([
    ['only its admission', [accepted()], { status: 'initial' }],
    [
      'its input record and the first checkpoint',
      [
        accepted(),
        event('wake.requested'),
        event('checkpoint.committed'),
        inputRecord,
      ],
      runnable(null),
    ],
    [
      'an earlier Turn that did run',
      [...settledTurn, accepted(), inputRecord],
      runnable('earlier'),
    ],
    [
      'two hosts before this one',
      [...host(0), accepted(), inputRecord, ...[1, 2, 3].flatMap(host)],
      { status: 'initial' },
    ],
  ])('returns the prompt behind %s', async (_name, events, authorization) => {
    expect(await find(events, { authorization })).toBe('hello');
  });

  it.each([
    'model.attempt',
    'tool.intent',
    'context.compacted',
    'cancel.requested',
    'turn.settled',
    'a.later.kind',
  ])('refuses a Turn followed by %s', async (kind) => {
    expect(await find([accepted(), inputRecord, event(kind)])).toBeUndefined();
  });

  it.each(['assistant', 'tool', 'system'])(
    'refuses a Turn followed by a record with role %s',
    async (role) => {
      expect(
        await find([accepted(), event('message.committed', { role })]),
      ).toBeUndefined();
    },
  );

  it('refuses a Turn that took in a queued message', async () => {
    expect(await find([accepted(), inputRecord, inputRecord])).toBeUndefined();
  });

  it('refuses the fourth replacement host', async () => {
    expect(
      await find([accepted(), ...[1, 2, 3, 4].flatMap(host)]),
    ).toBeUndefined();
  });

  it('refuses a checkpoint that names the Turn or cannot run', async () => {
    for (const authorization of [runnable('prompt'), { status: 'blocked' }])
      expect(await find([accepted()], { authorization })).toBeUndefined();
  });

  it('refuses an input that is not an ordinary prompt', async () => {
    expect(await find([accepted({ source: 'automation' })])).toBeUndefined();
    expect(await find([accepted({ inputId: 'other' })])).toBeUndefined();
    expect(
      await find([accepted()], {
        blocks: [
          {
            type: 'workflow_launch',
            definition: {
              definitionId: 'workflow/audit',
              definitionRevision: 1,
              definitionDigest: 'b'.repeat(64),
            },
            script: 'return 1;',
          },
        ],
      }),
    ).toBeUndefined();
  });

  it('keeps a failed input read retryable', async () => {
    const session = {
      authority: {
        committedSequence: 1,
        eventsInSequenceRange: () => [{ ...accepted(), sequence: 1 }],
        harnessRunAuthorization: async () => ({ status: 'initial' }),
      },
      resources: {
        read: async () => {
          throw new Error('store unavailable');
        },
      },
    } as unknown as ManagedSession;
    await expect(findHostedUnstartedPrompt(session, 'prompt')).rejects.toThrow(
      'store unavailable',
    );
  });
});
