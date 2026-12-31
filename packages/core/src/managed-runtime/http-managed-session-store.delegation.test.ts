/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createHttpManagedSessionStores,
  ManagedSessionStoreHttpError,
} from './http-managed-session-store.js';
import type { ManagedSessionKey } from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: '550e8400-e29b-41d4-a716-446655440012',
};
const WRITER_ID = '11111111-1111-4111-8111-111111111111';
const DISPATCHED = {
  state: 'dispatched',
  targetSessionId: '0d7f3c2e-5b6a-4e1f-8a9b-abcdef012345',
  targetTurnId: 'turn-9',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });

/** Dispatches once against a Store that gives `answers` in turn. */
async function dispatch(answers: Array<() => Response>) {
  const bodies: unknown[] = [];
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/writers:acquire') || url.endsWith('/writers:renew'))
      return json({
        writerGeneration: 3,
        leaseUntil: Date.now() + 60_000,
        journalRevision: 0,
        committedSequence: 0,
        lastCommitDigest: null,
        activationEpoch: 0,
      });
    if (!url.endsWith('/delegations:dispatch')) return json({}, 404);
    bodies.push(JSON.parse(String(init?.body)));
    return answers[Math.min(bodies.length, answers.length) - 1]!();
  });
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:8080',
    sessionKey: SESSION_KEY,
    writerId: WRITER_ID,
    writerToken: 'a'.repeat(32),
    fetchFn,
  });
  try {
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const answer = await stores
      .delegationsDispatch('delegation-1')
      .catch((error: unknown) => error);
    return { answer, bodies };
  } finally {
    await stores.stopLocal();
  }
}

describe('dispatching a delegation', () => {
  it('names the record under the writer grant and returns the target', async () => {
    const { answer, bodies } = await dispatch([() => json(DISPATCHED)]);
    expect(answer).toEqual(DISPATCHED);
    expect(bodies).toEqual([
      {
        workspaceId: SESSION_KEY.workspaceId,
        writerId: WRITER_ID,
        writerGeneration: 3,
        childRunId: 'delegation-1',
      },
    ]);
  });

  it.each(['refused', 'cancelled'])('returns a %s answer', async (state) => {
    const refusal = { state, code: 'not_found', message: 'No such Workspace.' };
    expect((await dispatch([() => json(refusal)])).answer).toEqual(refusal);
  });

  it('asks again after a lost answer or an unsettled dispatch', async () => {
    const { answer, bodies } = await dispatch([
      () => {
        throw new TypeError('lost answer');
      },
      () => json({ error: { code: 'delegation_unsettled' } }, 503),
      () => json(DISPATCHED),
    ]);
    expect(answer).toEqual(DISPATCHED);
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(bodies).toHaveLength(3);
  });

  it('does not repeat a call the control plane rejects', async () => {
    const { answer, bodies } = await dispatch([
      () => json({ error: { code: 'delegation_conflict' } }, 409),
    ]);
    expect(answer).toBeInstanceOf(ManagedSessionStoreHttpError);
    expect(answer).toMatchObject({ status: 409 });
    expect(bodies).toHaveLength(1);
  });

  it.each([
    {},
    { state: 'dispatched', targetSessionId: DISPATCHED.targetSessionId },
    { ...DISPATCHED, targetSessionId: '' },
    { state: 'refused' },
    { state: 'cancelled', code: '' },
    { ...DISPATCHED, state: 'pending' },
  ])('fails closed on an answer it cannot read (%#)', async (body) => {
    expect((await dispatch([() => json(body)])).answer).toMatchObject({
      message: expect.stringMatching(
        /^Managed Session Store: (invalid delegation answer|\w+ must be a non-empty string)\.$/,
      ),
    });
  });
});
