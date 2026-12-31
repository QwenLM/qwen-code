/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import type { BridgeEvent } from './eventBus.js';
import { MID_TURN_RECONCILIATION_RING_SIZE } from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  deferred,
  sendActiveWorkSnapshot,
  activeWorkInitializeResponse,
  hangingPromptFactory,
} from './internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — mid-turn message queue (rings and admission modes)', () => {
  it('answers a retry from the promoted ring after the promoted prompt completes', async () => {
    // An ambiguous HTTP retry of a stable id that was already promoted and has
    // since completed (id no longer pending, only in the promoted ring) must
    // be answered from the ring — falling through to the idle promote branch
    // would run the message a second time.
    const prompts: string[] = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(
          (req.prompt[0] as { text?: string } | undefined)?.text ?? '',
        );
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'promote once',
        { clientId: session.clientId },
        'stable-promoted',
      ),
    ).toEqual({ accepted: true, messageId: 'stable-promoted' });
    await vi.waitFor(() => expect(prompts).toEqual(['promote once']));
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'promote once',
        { clientId: session.clientId },
        'stable-promoted',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'stable-promoted',
      duplicate: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(prompts).toEqual(['promote once']);
    await bridge.shutdown();
  });

  it('answers an image-only retry from the promoted ring without running it twice', async () => {
    const prompts: unknown[] = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(req.prompt);
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const image = {
      type: 'image' as const,
      data: 'AQID',
      mimeType: 'image/png',
    };

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        '',
        { clientId: session.clientId },
        'stable-image-promoted',
        { content: [image] },
      ),
    ).toEqual({ accepted: true, messageId: 'stable-image-promoted' });
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        '',
        { clientId: session.clientId },
        'stable-image-promoted',
        { content: [image] },
      ),
    ).toEqual({
      accepted: true,
      messageId: 'stable-image-promoted',
      duplicate: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompts).toHaveLength(1);
    await bridge.shutdown();
  });

  it('promotes multiple undrained messages at settle in FIFO order', async () => {
    const prompts: string[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(
          (req.prompt[0] as { text?: string } | undefined)?.text ?? '',
        );
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const anchor = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'go' }],
        },
        undefined,
        { clientId: session.clientId },
      )
      .catch(() => {});
    await vi.waitFor(() => expect(prompts).toEqual(['go']));

    const m1 = bridge.enqueueMidTurnMessage(session.sessionId, 'leftover one');
    const m2 = bridge.enqueueMidTurnMessage(session.sessionId, 'leftover two');
    const m3 = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'leftover three',
    );

    releases[0]!();
    await anchor;
    for (const expected of [
      ['go', 'leftover one'],
      ['go', 'leftover one', 'leftover two'],
      ['go', 'leftover one', 'leftover two', 'leftover three'],
    ]) {
      await vi.waitFor(() => expect(prompts).toEqual(expected));
      const release = releases[prompts.length - 1];
      if (release) release();
    }
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    expect(bridge.getMidTurnMessages(session.sessionId)).toEqual({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [m1.messageId, m2.messageId, m3.messageId],
    });
    await bridge.shutdown();
  });

  it('bounds the settled ring across many removals', async () => {
    // rememberMidTurnId (shared by remove and promote) must evict the oldest
    // ids; a long session's many deletions must not grow the ring unboundedly.
    const { factory, release } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const promptPromise = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'go' }],
        },
        undefined,
        { clientId: session.clientId },
      )
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 10));

    const total = MID_TURN_RECONCILIATION_RING_SIZE + 1;
    for (let i = 0; i < total; i++) {
      expect(
        bridge.enqueueMidTurnMessage(
          session.sessionId,
          `m${i}`,
          { clientId: session.clientId },
          `ring-${i}`,
        ).accepted,
      ).toBe(true);
      expect(
        bridge.removeMidTurnMessage(session.sessionId, `ring-${i}`, {
          clientId: session.clientId,
        }),
      ).toEqual({ removed: true });
    }

    const snapshot = bridge.getMidTurnMessages(session.sessionId, {
      clientId: session.clientId,
    });
    expect(snapshot.settledMessageIds).toHaveLength(
      MID_TURN_RECONCILIATION_RING_SIZE,
    );
    expect(snapshot.settledMessageIds).not.toContain('ring-0');
    expect(snapshot.settledMessageIds).toContain(`ring-${total - 1}`);

    release();
    await promptPromise;
    await bridge.shutdown();
  });

  it('bounds the promoted ring across many idle promotions', async () => {
    const handle = makeChannel({
      promptImpl: async () => ({ stopReason: 'end_turn' }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const burstSize = 20;
    const bursts = Math.ceil(
      (MID_TURN_RECONCILIATION_RING_SIZE + 1) / burstSize,
    );
    for (let burst = 0; burst < bursts; burst++) {
      for (let i = 0; i < burstSize; i++) {
        expect(
          bridge.enqueueMidTurnMessage(
            session.sessionId,
            `p-${burst}-${i}`,
            { clientId: session.clientId },
            `p-${burst}-${i}`,
          ).accepted,
        ).toBe(true);
      }
      await vi.waitFor(() => {
        expect(bridge.getMidTurnMessages(session.sessionId).messages).toEqual(
          [],
        );
        expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]);
      });
    }

    const snapshot = bridge.getMidTurnMessages(session.sessionId);
    expect(snapshot.promotedMessageIds).toHaveLength(
      MID_TURN_RECONCILIATION_RING_SIZE,
    );
    expect(snapshot.promotedMessageIds).not.toContain('p-0-0');
    expect(snapshot.promotedMessageIds).toContain(
      `p-${bursts - 1}-${burstSize - 1}`,
    );
    await bridge.shutdown();
  });

  it('rejects mid-turn admission while a conditional close is being confirmed', async () => {
    // `closing` is false for the whole confirmation round trip; the gate must
    // cover `activeWorkCloseInFlight` like `sendPrompt` does, or a message
    // acked and promoted in that window is dropped by the teardown it raced.
    const closeRequested = deferred<void>();
    const closeResponse = deferred<Record<string, unknown>>();
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
        closeRequested.resolve();
        return closeResponse.promise;
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionReapIntervalMs: 0,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'already owned',
        undefined,
        'stable-owned',
      ),
    ).toEqual({ accepted: true, messageId: 'stable-owned' });
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await sendActiveWorkSnapshot(handle, 1, [
      { sessionId: session.sessionId, holds: [] },
    ]);

    const detached = bridge
      .detachClient(session.sessionId, session.clientId)
      .catch(() => undefined);
    await closeRequested.promise;

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'already owned',
        undefined,
        'stable-owned',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'stable-owned',
      duplicate: true,
    });
    expect(
      bridge.enqueueMidTurnMessage(session.sessionId, 'race the teardown'),
    ).toEqual({ accepted: false });
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]);

    closeResponse.resolve({ closed: true, holds: [] });
    await detached;
    await vi.waitFor(() => expect(bridge.sessionCount).toBe(0));
    await bridge.shutdown();
  });

  it('publishes pending_prompt_started for a promoted message that starts immediately', async () => {
    // The settle-window case: the POST lands after the turn settled, so the
    // message is promoted and starts without a queued phase. Only the started
    // event tells the originator to render the user message (its own stream
    // echo is suppressed and no client-side row exists).
    const prompts: string[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(
          (req.prompt[0] as { text?: string } | undefined)?.text ?? '',
        );
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const events: BridgeEvent[] = [];
    const collecting = (async () => {
      for await (const event of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      })) {
        events.push(event);
      }
    })();

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'settled late',
        { clientId: session.clientId },
        'late-started',
      ),
    ).toEqual({ accepted: true, messageId: 'late-started' });

    await vi.waitFor(() => expect(prompts).toEqual(['settled late']));
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === 'pending_prompt_started' &&
            event.promptId === 'late-started' &&
            (event.data as { text?: string }).text === 'settled late' &&
            event.originatorClientId === session.clientId,
        ),
      ).toBe(true),
    );
    // An immediate start never queues: the added event would be unpaired.
    expect(
      events.filter(
        (event) =>
          event.type === 'pending_prompt_added' &&
          event.promptId === 'late-started',
      ),
    ).toEqual([]);

    releases[0]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    abort.abort();
    await collecting;
    await bridge.shutdown();
  });

  it('rejects a queueOnly enqueue on an idle session instead of promoting', async () => {
    // Live steering passes `queueOnly`: an idle session must hand the next
    // turn back to the caller instead of running a bare promoted prompt.
    let promptCalls = 0;
    const handle = makeChannel({
      promptImpl: async () => {
        promptCalls++;
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'steering',
        { clientId: session.clientId },
        'steer-idle',
        { queueOnly: true },
      ),
    ).toEqual({ accepted: false, reason: 'session_idle' });
    expect(promptCalls).toBe(0);
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]);
    expect(
      bridge.getMidTurnMessages(session.sessionId).promotedMessageIds,
    ).toEqual([]);

    // The default path still promotes on idle.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'steering',
        { clientId: session.clientId },
        'steer-idle',
      ),
    ).toEqual({ accepted: true, messageId: 'steer-idle' });
    await vi.waitFor(() => expect(promptCalls).toBe(1));
    await bridge.shutdown();
  });

  it('rejects a public enqueue on idle only when rejectIfIdle is set', async () => {
    let promptCalls = 0;
    const handle = makeChannel({
      promptImpl: async () => {
        promptCalls++;
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'public message',
        { clientId: session.clientId },
        'public-idle',
        { rejectIfIdle: true },
      ),
    ).toEqual({ accepted: false, reason: 'session_idle' });
    expect(promptCalls).toBe(0);
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]);
    await bridge.shutdown();
  });

  it('still queues a queueOnly enqueue while the session is busy', async () => {
    const release = deferred<void>();
    const prompts: string[] = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push((req.prompt[0] as { text?: string }).text ?? '');
        if (prompts.length === 1) await release.promise;
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const events: BridgeEvent[] = [];
    const collecting = (async () => {
      for await (const event of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      })) {
        events.push(event);
      }
    })();
    let fallback: Promise<unknown> | undefined;
    const onSettledWithoutDrain = vi.fn(() => {
      fallback = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'steer busy' }],
        },
        undefined,
        { promptId: 'steer-next' },
      );
    });
    const prompt = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'go' }],
        },
        undefined,
        { clientId: session.clientId },
      )
      .catch(() => {});
    await vi.waitFor(() => expect(prompts).toEqual(['go']));

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'steer busy',
        undefined,
        'steer-busy',
        { queueOnly: true, onSettledWithoutDrain },
      ),
    ).toEqual({ accepted: true, messageId: 'steer-busy' });
    expect(bridge.getMidTurnMessages(session.sessionId).messages).toEqual([]);
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'ordinary after steering',
        { clientId: session.clientId },
        'ordinary-after-steering',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'ordinary-after-steering',
    });

    release.resolve();
    await prompt;
    await vi.waitFor(() =>
      expect(onSettledWithoutDrain).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() =>
      expect(prompts).toEqual(['go', 'steer busy', 'ordinary after steering']),
    );
    await fallback;
    expect(
      bridge.getMidTurnMessages(session.sessionId).promotedMessageIds,
    ).toEqual(['ordinary-after-steering']);
    expect(
      events.filter(
        (event) =>
          (event.type === 'pending_prompt_added' ||
            event.type === 'pending_prompt_started') &&
          event.promptId === 'steer-next',
      ),
    ).toEqual([]);
    const steeringUserEvents = events.filter(
      (event) =>
        event.type === 'session_update' &&
        event.promptId === 'steer-next' &&
        (event.data as { update?: { sessionUpdate?: string } }).update
          ?.sessionUpdate === 'user_message_chunk',
    );
    expect(steeringUserEvents).toHaveLength(1);
    expect(steeringUserEvents[0]).toMatchObject({
      data: { update: { content: { text: 'steer busy' } } },
    });
    expect(steeringUserEvents[0]?.originatorClientId).toBeUndefined();
    abort.abort();
    await collecting;
    await bridge.shutdown();
  });

  it('keeps anonymous enqueues off the shared queue surface', async () => {
    // Live steering enqueues without a client id: its raw delegation prompt
    // must not reach other attached clients through the added event or the
    // reconciliation snapshot, while UI enqueues stay fully visible.
    const { factory, release } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const promptPromise = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'go' }],
        },
        undefined,
        { clientId: session.clientId },
      )
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    const abort = new AbortController();
    const events: BridgeEvent[] = [];
    const collecting = (async () => {
      for await (const event of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      })) {
        events.push(event);
      }
    })();

    const anonymous = bridge.enqueueMidTurnMessage(
      session.sessionId,
      '<realtime_delegation>internal steering</realtime_delegation>',
    );
    expect(anonymous.accepted).toBe(true);
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'from the ui',
        { clientId: session.clientId },
        'ui-visible',
      ),
    ).toEqual({ accepted: true, messageId: 'ui-visible' });

    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === 'pending_prompt_added' &&
            event.promptId === 'ui-visible',
        ),
      ).toBe(true),
    );
    expect(
      events.filter(
        (event) =>
          event.type === 'pending_prompt_added' &&
          event.promptId === anonymous.messageId,
      ),
    ).toEqual([]);
    expect(bridge.getMidTurnMessages(session.sessionId).messages).toEqual([
      { messageId: 'ui-visible', text: 'from the ui' },
    ]);

    abort.abort();
    await collecting;
    release();
    await promptPromise;
    await bridge.shutdown();
  });
});
