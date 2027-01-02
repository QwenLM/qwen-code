/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  handleSessionTurnStatus,
  SessionTurnLedger,
  truncateTurnText,
} from './session-turn-status.js';

const ID = '11111111-1111-4111-8111-11111111111a';

describe('handleSessionTurnStatus', () => {
  it('returns null when no settled turn exists and matches by promptId', async () => {
    const ledger = new SessionTurnLedger();
    const host = {
      isLive: (id: string) => id === ID,
      findTurnResult: (id: string, promptId?: string) =>
        ledger.find(id, promptId),
    };

    expect(await handleSessionTurnStatus({ sessionId: ID }, host)).toEqual({
      v: 1,
      sessionId: ID,
      turnResult: null,
    });

    ledger.record(ID, {
      promptId: 'p-1',
      state: 'completed',
      stopReason: 'end_turn',
      startedAt: 100,
      endedAt: 200,
      promptText: 'hi',
      resultText: 'hello',
    });
    ledger.record(ID, {
      promptId: 'p-2',
      state: 'cancelled',
      stopReason: 'cancelled',
      cancelReason: 'user',
      startedAt: 300,
      cancelledAt: 350,
      endedAt: 360,
    });

    // Without promptId, returns latest settled turn.
    expect(
      await handleSessionTurnStatus({ sessionId: ID.toUpperCase() }, host),
    ).toMatchObject({
      v: 1,
      sessionId: ID,
      turnResult: { promptId: 'p-2', state: 'cancelled', cancelReason: 'user' },
    });

    // With promptId, returns exact matching turn.
    expect(
      await handleSessionTurnStatus({ sessionId: ID, promptId: 'p-1' }, host),
    ).toMatchObject({
      v: 1,
      sessionId: ID,
      turnResult: { promptId: 'p-1', state: 'completed', resultText: 'hello' },
    });

    // Unknown promptId returns null.
    expect(
      await handleSessionTurnStatus({ sessionId: ID, promptId: 'p-99' }, host),
    ).toEqual({
      v: 1,
      sessionId: ID,
      turnResult: null,
    });
  });

  it('truncates long prompt/result texts', () => {
    const long = 'x'.repeat(20_000);
    const sliced = truncateTurnText(long);
    expect(sliced.truncated).toBe(true);
    expect(sliced.text?.length).toBe(16_384);
  });

  it.each([
    [{}],
    [{ sessionId: '' }],
    [{ sessionId: ID, promptId: '' }],
    [{ sessionId: ID, promptId: 42 }],
    [{ sessionId: '22222222-2222-4222-8222-222222222222' }],
  ])('rejects invalid params %j', async (params) => {
    const host = {
      isLive: (id: string) => id === ID,
      findTurnResult: () => null,
    };
    await expect(handleSessionTurnStatus(params, host)).rejects.toMatchObject({
      code: -32602,
    });
  });
});
