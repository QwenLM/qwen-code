/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cwdInit from './routes/session/initial-working-dir.js';
import * as admission from './routes/session-prompt-admission.js';
import { describe, it, expect, vi } from 'vitest';
import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';

describe('caller-supplied promptId', () => {
  const promptId = 'b6d907a6-f0ab-44e0-8f45-86ddfa28ba68';
  const prompt = [{ type: 'text', text: 'hello' }];
  function setup(session: string, bridge = fakeBridge()) {
    const app = createServeApp(baseOpts, undefined, { bridge });
    const post = (fields: Record<string, unknown>) =>
      request(app)
        .post(`/session/${session}/prompt`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt, ...fields });
    return { bridge, post };
  }

  it('advertises caller IDs on the live capabilities endpoint', async () => {
    const app = createServeApp(baseOpts, undefined, { bridge: fakeBridge() });
    const response = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .expect(200);
    expect(response.body.features).toContain('caller_prompt_id');
  });

  it('never re-enqueues a replay if its receipt disappears during preparation', async () => {
    const { bridge, post } = setup('caller-evicted');
    await post({ promptId }).expect(202);
    const prepare = vi.spyOn(cwdInit, 'resolvePromptPrimedTailUuid');
    const receipt = vi.spyOn(admission, 'findPromptReceipt');
    try {
      prepare.mockImplementationOnce(async () => {
        receipt.mockReturnValue(undefined);
        return undefined;
      });
      const response = await post({ promptId }).expect(409);
      expect(response.body.code).toBe('prompt_id_conflict');
      expect(bridge.promptCalls).toHaveLength(1);
    } finally {
      prepare.mockRestore();
      receipt.mockRestore();
    }
  });

  it('uses one ID and the original cursor for concurrent retries', async () => {
    let cursor = 0;
    const { bridge, post } = setup(
      'caller-concurrent',
      fakeBridge({
        getSessionLastEventIdImpl: () => ++cursor,
      }),
    );
    const responses = await Promise.all([
      post({ promptId }),
      post({ promptId, idempotencyKey: promptId }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([202, 202]);
    expect(responses.filter((r) => r.body.deduplicated)).toHaveLength(1);
    expect(responses[0].body.promptId).toBe(promptId);
    expect(responses[1].body).toMatchObject({
      promptId,
      lastEventId: responses[0].body.lastEventId,
      eventEpoch: responses[0].body.eventEpoch,
    });
    expect(bridge.promptCalls).toHaveLength(1);
    expect(bridge.promptCalls[0]?.context?.promptId).toBe(promptId);
    expect(bridge.promptCalls[0]?.req).not.toHaveProperty('promptId');
    const changed = await post({
      promptId,
      prompt: [{ type: 'text', text: 'different' }],
    }).expect(409);
    expect(changed.body.code).toBe('prompt_id_conflict');
    expect(bridge.promptCalls).toHaveLength(1);
  });

  it('rejects malformed IDs and contradictory keys before dispatch', async () => {
    const { bridge, post } = setup('caller-invalid');
    for (const value of [
      null,
      1,
      '',
      'current',
      '../x',
      promptId.toUpperCase(),
      promptId.replace('-44e0-', '-14e0-'),
    ]) {
      const response = await post({ promptId: value }).expect(400);
      expect(response.body.code).toBe('invalid_prompt_id');
    }
    const mismatch = await post({ promptId, idempotencyKey: 'other' }).expect(
      400,
    );
    expect(mismatch.body.code).toBe('invalid_idempotency_key');
    expect(bridge.promptCalls).toHaveLength(0);
  });

  it('fails closed on lookup errors and releases the reservation', async () => {
    let fail = true;
    const { bridge, post } = setup(
      'caller-failure',
      fakeBridge({
        getSessionTurnStatusImpl: async () => {
          if (fail) throw new Error('lookup failed');
          return undefined;
        },
      }),
    );
    await post({ promptId }).expect(500);
    expect(bridge.promptCalls).toHaveLength(0);
    fail = false;
    await post({ promptId }).expect(202);
    expect(bridge.promptCalls).toHaveLength(1);
  });

  it('rejects a key-only request colliding with a caller ID', async () => {
    const { bridge, post } = setup('caller-key-only');
    await post({ promptId }).expect(202);
    const res = await post({
      idempotencyKey: promptId,
      prompt: [{ type: 'text', text: 'another task' }],
    }).expect(409);
    expect(res.body.code).toBe('prompt_id_conflict');
    expect(bridge.promptCalls).toHaveLength(1);
  });

  it('does not reuse a cursor from a previous event epoch', async () => {
    let epoch = 'first';
    const { bridge, post } = setup(
      'caller-epoch',
      fakeBridge({
        getSessionEventEpochImpl: () => epoch,
      }),
    );
    await post({ promptId }).expect(202);
    epoch = 'second';
    const replay = await post({ promptId }).expect(409);
    expect(replay.body.code).toBe('prompt_id_conflict');
    expect(bridge.promptCalls).toHaveLength(1);
  });

  it('isolates the same ID across sessions and skips lookups on ordinary prompts', async () => {
    for (const session of ['caller-a', 'caller-b']) {
      const { bridge, post } = setup(session);
      const response = await post({}).expect(202);
      expect(response.body.promptId).not.toBe(promptId);
      expect(bridge.getSessionTurnStatusCalls).toHaveLength(0);
      await post({ promptId }).expect(202);
      expect(bridge.promptCalls).toHaveLength(2);
    }
  });

  it('does not alias a legacy key or reuse a persisted turn', async () => {
    const legacy = setup('caller-legacy');
    await legacy.post({ idempotencyKey: promptId }).expect(202);
    await legacy.post({ promptId }).expect(409);
    expect(legacy.bridge.promptCalls).toHaveLength(1);
    const { bridge, post } = setup(
      'caller-history',
      fakeBridge({
        getSessionTurnStatusImpl: async (sessionId) => ({
          sessionId,
          state: 'completed',
          promptId,
          stopReason: 'end_turn',
          resultText: 'done',
          startedAt: 1000,
          endedAt: 2000,
        }),
      }),
    );
    const res = await post({ promptId }).expect(409);
    expect(bridge.getSessionTurnStatusCalls).toEqual([
      { sessionId: 'caller-history', promptId },
    ]);
    expect(res.body.code).toBe('prompt_id_conflict');
    expect(bridge.promptCalls).toHaveLength(0);
  });
});
