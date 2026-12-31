/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { ChannelFactory } from '../channel/channel.js';
import type { BridgeEvent } from '../eventBus.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';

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

function makeCapturingBridge(options?: Parameters<typeof makeChannel>[0]) {
  let capturedConn: AgentSideConnection | undefined;
  const channelFactory: ChannelFactory = async () => {
    const handle = makeChannel(options);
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

  it('keeps active retryStatus when a queued prompt terminal is published', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { bridge, getConn } = makeCapturingBridge({
      promptImpl: async (req) => {
        if ((req.prompt[0] as { text?: string }).text === 'blocker') {
          started();
          await gate;
        }
        return { stopReason: 'end_turn' };
      },
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const events: BridgeEvent[] = [];
    const abort = new AbortController();
    const done = (async () => {
      try {
        for await (const event of bridge.subscribeEvents(session.sessionId, {
          signal: abort.signal,
        })) {
          events.push(event);
        }
      } catch {
        // Subscription aborted after assertions.
      }
    })();
    const running = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'blocker' }],
      },
      undefined,
      { promptId: 'running-retry' },
    );
    running.catch(() => {});
    const queued = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'queued retry' }],
      },
      undefined,
      { promptId: 'queued-retry' },
    );
    queued.catch(() => {});
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toHaveLength(2),
    );
    await startedGate;
    void getConn().extNotification(RETRY_NOTIFY, {
      v: 1,
      sessionId: session.sessionId,
      active: true,
      attempt: 2,
      maxRetries: 5,
      delayMs: 1_000,
      retryAt: 1_900_000_000_000,
      statusCode: 503,
      errorMessage: 'upstream overloaded',
    });
    await vi.waitFor(() => {
      expect(
        bridge.getSessionSummary(session.sessionId).retryStatus,
      ).toMatchObject({ attempt: 2 });
    });
    expect(
      bridge.removePendingPrompt(session.sessionId, 'queued-retry'),
    ).toEqual({ removed: true });
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === 'turn_complete' && event.promptId === 'queued-retry',
        ),
      ).toBe(true),
    );
    expect(
      bridge.getSessionSummary(session.sessionId).retryStatus,
    ).toMatchObject({ attempt: 2 });
    expect(
      events.some(
        (event) =>
          event.type === 'retry_status' &&
          (event.data as { active?: boolean }).active === false,
      ),
    ).toBe(false);

    release();
    await expect(running).resolves.toEqual({ stopReason: 'end_turn' });
    await expect(queued).rejects.toBeDefined();
    abort.abort();
    await done;
    await bridge.shutdown();
  });
});
