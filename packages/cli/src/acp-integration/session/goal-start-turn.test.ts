/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitGoalStartTurn } from './goal-start-turn.js';

describe('emitGoalStartTurn', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('falls back to start_turn notification when the host never answers the request', async () => {
    vi.useFakeTimers();
    const extMethod = vi.fn(() => new Promise<unknown>(() => {}));
    const extNotification = vi.fn(async () => {});
    const client = {
      extMethod,
      extNotification,
    } as unknown as AgentSideConnection;

    const emitted = emitGoalStartTurn(client, 'session-1', 'turn-1', String);
    const settled = vi.fn();
    void emitted.then(settled);

    await vi.advanceTimersByTimeAsync(11_999);
    expect(extNotification).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await emitted;
    expect(extNotification).toHaveBeenCalledWith('_qwencode/start_turn', {
      sessionId: 'session-1',
      source: 'goal',
      turnId: 'turn-1',
    });
  });

  it('does not send the legacy notification when the host accepts the request', async () => {
    const extMethod = vi.fn(async () => ({ accepted: true }));
    const extNotification = vi.fn(async () => {});
    const client = {
      extMethod,
      extNotification,
    } as unknown as AgentSideConnection;

    await emitGoalStartTurn(client, 'session-1', 'turn-1', String);

    expect(extMethod).toHaveBeenCalledWith('_qwencode/start_turn', {
      sessionId: 'session-1',
      source: 'goal',
      turnId: 'turn-1',
    });
    expect(extNotification).not.toHaveBeenCalled();
  });
});
