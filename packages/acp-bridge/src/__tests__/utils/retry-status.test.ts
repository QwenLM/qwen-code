/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import type { ChannelFactory } from '../../channel.js';
import type { BridgeEvent } from '../../eventBus.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

const RETRY_NOTIFY = 'qwen/notify/session/retry-status';

async function collectSnapshot(
  bridge: ReturnType<typeof makeBridge>,
  sessionId: string,
): Promise<BridgeEvent[]> {
  const abort = new AbortController();
  const iter = bridge.subscribeEvents(sessionId, {
    signal: abort.signal,
    lastEventId: 0,
    snapshot: true,
  });
  const collected: BridgeEvent[] = [];
  for await (const event of iter) {
    collected.push(event);
    if (event.type === 'session_snapshot') break;
  }
  abort.abort();
  return collected;
}

function makeCapturingBridge() {
  let capturedConn: AgentSideConnection | undefined;
  const channelFactory: ChannelFactory = async () => {
    const handle = makeChannel();
    capturedConn = handle.agentConnection;
    return handle.channel;
  };
  return {
    bridge: makeBridge({ channelFactory }),
    getConn: () => capturedConn!,
  };
}

describe('retry status notifications', () => {
  it('stores live retryStatus, publishes retry_status, and exposes it on session summary', async () => {
    const { bridge, getConn } = makeCapturingBridge();
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    void getConn().extNotification(RETRY_NOTIFY, {
      v: 1,
      sessionId: session.sessionId,
      active: true,
      attempt: 3,
      maxRetries: 10,
      delayMs: 252_000,
      retryAt: 1_900_000_000_000,
      statusCode: 503,
      errorMessage: 'upstream overloaded',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(bridge.getSessionSummary(session.sessionId).retryStatus).toEqual({
      attempt: 3,
      maxRetries: 10,
      delayMs: 252_000,
      retryAt: 1_900_000_000_000,
      statusCode: 503,
      errorMessage: 'upstream overloaded',
    });

    const activeEvents = await collectSnapshot(bridge, session.sessionId);
    expect(activeEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'retry_status',
          data: {
            sessionId: session.sessionId,
            active: true,
            attempt: 3,
            maxRetries: 10,
            delayMs: 252_000,
            retryAt: 1_900_000_000_000,
            statusCode: 503,
            errorMessage: 'upstream overloaded',
          },
        }),
      ]),
    );

    void getConn().extNotification(RETRY_NOTIFY, {
      v: 1,
      sessionId: session.sessionId,
      active: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const summary = bridge.getSessionSummary(session.sessionId);
    expect(summary.retryStatus).toBeUndefined();
    expect('retryStatus' in summary).toBe(false);
    const clearedEvents = await collectSnapshot(bridge, session.sessionId);
    expect(clearedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'retry_status',
          data: { sessionId: session.sessionId, active: false },
        }),
      ]),
    );

    await bridge.shutdown();
  });

  it('clears retryStatus when an automatic turn ends', async () => {
    const { bridge, getConn } = makeCapturingBridge();
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    void getConn().extNotification(RETRY_NOTIFY, {
      v: 1,
      sessionId: session.sessionId,
      active: true,
      attempt: 1,
      maxRetries: 5,
      delayMs: 5_000,
      retryAt: 1_900_000_000_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      bridge.getSessionSummary(session.sessionId).retryStatus,
    ).toBeDefined();

    void getConn().extNotification('_qwencode/end_turn', {
      sessionId: session.sessionId,
      reason: 'done',
      source: 'background_notification',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(
      bridge.getSessionSummary(session.sessionId).retryStatus,
    ).toBeUndefined();
    await bridge.shutdown();
  });

  it('drops malformed or foreign-session retry notifications', async () => {
    const { bridge, getConn } = makeCapturingBridge();
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    for (const params of [
      {
        v: 1,
        sessionId: 'ghost-session',
        active: true,
        attempt: 1,
        maxRetries: 5,
        delayMs: 1_000,
        retryAt: 100,
      },
      {
        v: 2,
        sessionId: session.sessionId,
        active: true,
        attempt: 1,
        maxRetries: 5,
        delayMs: 1_000,
        retryAt: 100,
      },
      {
        v: 1,
        sessionId: session.sessionId,
        active: true,
        attempt: 1,
        maxRetries: 5,
        delayMs: 1_000,
      },
      {
        v: 1,
        sessionId: session.sessionId,
        active: 'yes',
      },
    ]) {
      void getConn().extNotification(RETRY_NOTIFY, params);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(
      bridge.getSessionSummary(session.sessionId).retryStatus,
    ).toBeUndefined();
    const events = await collectSnapshot(bridge, session.sessionId);
    expect(events.some((event) => event.type === 'retry_status')).toBe(false);
    await bridge.shutdown();
  });
});
