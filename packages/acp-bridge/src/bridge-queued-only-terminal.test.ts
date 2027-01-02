/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from './eventBus.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

function blockerChannel() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handle = makeChannel({
    promptImpl: async (req) => {
      if ((req.prompt[0] as { text?: string }).text === 'blocker') {
        await gate;
      }
      return { stopReason: 'end_turn' };
    },
  });
  return { handle, release };
}

async function collectEvents(
  bridge: ReturnType<typeof makeBridge>,
  sessionId: string,
) {
  const events: BridgeEvent[] = [];
  const abort = new AbortController();
  const done = (async () => {
    try {
      for await (const event of bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      })) {
        events.push(event);
      }
    } catch {
      // The subscription is aborted after assertions.
    }
  })();
  return { events, abort, done };
}

describe('queued prompt terminal provenance', () => {
  it('marks a removed queued prompt turn_complete as queuedOnly', async () => {
    const { handle, release } = blockerChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const { events, abort, done } = await collectEvents(
      bridge,
      session.sessionId,
    );
    const running = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'blocker' }],
      },
      undefined,
      { promptId: 'prompt-running' },
    );
    running.catch(() => {});
    const queued = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'queued victim' }],
      },
      undefined,
      { promptId: 'prompt-queued' },
    );
    queued.catch(() => {});
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toHaveLength(2),
    );
    expect(
      bridge.removePendingPrompt(session.sessionId, 'prompt-queued'),
    ).toEqual({ removed: true });
    await vi.waitFor(() => {
      const terminal = events.find(
        (event) =>
          event.type === 'turn_complete' && event.promptId === 'prompt-queued',
      );
      expect(terminal?.data).toMatchObject({
        stopReason: 'cancelled',
        queuedOnly: true,
      });
    });

    release();
    await expect(running).resolves.toEqual({ stopReason: 'end_turn' });
    await expect(queued).rejects.toBeDefined();
    const control = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'normal turn' }],
      },
      undefined,
      { promptId: 'prompt-running-next' },
    );
    await expect(control).resolves.toEqual({ stopReason: 'end_turn' });
    await vi.waitFor(() => {
      const terminal = events.find(
        (event) =>
          event.type === 'turn_complete' &&
          event.promptId === 'prompt-running-next',
      );
      expect(terminal).toBeDefined();
      expect(
        (terminal?.data as Record<string, unknown>)['queuedOnly'],
      ).toBeUndefined();
    });

    abort.abort();
    await done;
    await bridge.shutdown();
  });

  it('marks a queued prompt deadline turn_error as queuedOnly', async () => {
    const { handle, release } = blockerChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const { events, abort, done } = await collectEvents(
      bridge,
      session.sessionId,
    );
    const running = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'blocker' }],
      },
      undefined,
      { promptId: 'prompt-running-deadline' },
    );
    running.catch(() => {});
    const queued = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'queued deadline' }],
      },
      undefined,
      { promptId: 'prompt-queued-deadline', deadlineMs: 30 },
    );
    queued.catch(() => {});
    await vi.waitFor(() => {
      const terminal = events.find(
        (event) =>
          event.type === 'turn_error' &&
          event.promptId === 'prompt-queued-deadline',
      );
      expect(terminal?.data).toMatchObject({
        code: 'prompt_deadline_exceeded',
        queuedOnly: true,
      });
    });

    release();
    await expect(running).resolves.toEqual({ stopReason: 'end_turn' });
    await expect(queued).rejects.toBeDefined();
    abort.abort();
    await done;
    await bridge.shutdown();
  });
});
