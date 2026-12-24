/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { InvalidClientIdError, SessionNotFoundError } from './bridgeErrors.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { hangingPromptFactory } from './internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — mid-turn message queue (surface and bounds)', () => {
  it('switches session-update attribution between queued turns and clears it at idle', async () => {
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const iter = bridge.subscribeEvents(session.sessionId, {
      signal: abort.signal,
    });
    const updates = (async () => {
      const observed: Array<{ text: string; promptId?: string }> = [];
      for await (const event of iter) {
        if (event.type !== 'session_update') continue;
        const update = (
          event.data as {
            update?: { content?: { text?: string } };
          }
        ).update;
        const text = update?.content?.text;
        if (!text?.startsWith('agent-')) continue;
        observed.push({ text, promptId: event.promptId });
        if (observed.length === 3) return observed;
      }
      throw new Error('session update stream ended early');
    })();

    const p1 = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'p1' }],
      },
      undefined,
      { clientId: session.clientId, promptId: 'prompt-1' },
    );
    await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
    await handle.agentConnection.sessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'agent-one' },
      },
    });

    const p2 = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'p2' }],
      },
      undefined,
      { clientId: session.clientId, promptId: 'prompt-2' },
    );
    releases[0]!();
    await p1;
    await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(2));
    await handle.agentConnection.sessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'agent-two' },
      },
    });

    releases[1]!();
    await p2;
    await handle.agentConnection.sessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'agent-idle' },
      },
    });

    await expect(updates).resolves.toEqual([
      { text: 'agent-one', promptId: 'prompt-1' },
      { text: 'agent-two', promptId: 'prompt-2' },
      { text: 'agent-idle', promptId: undefined },
    ]);
    abort.abort();
    await bridge.shutdown();
  });

  it('rejects a non-member client id (mirrors /prompt and /btw authorization)', async () => {
    // The route forwards the client-declared id; the bridge must authorize it
    // against THIS session before queuing — a token-holding client bound to
    // another session must not push into this turn. The check runs before the
    // message validation, so it throws even on an idle session.
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(() =>
      bridge.enqueueMidTurnMessage(session.sessionId, 'sneaky', {
        clientId: 'client-not-issued',
      }),
    ).toThrow(InvalidClientIdError);
    await bridge.shutdown();
  });

  it('publishes a session-wide injection frame', async () => {
    let release: (() => void) | undefined;
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const prompt = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'go' }],
        },
        undefined,
        { clientId: session.clientId, promptId: 'prompt-mid-turn' },
      )
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 10));

    const admission = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'hi',
      { clientId: session.clientId },
      'public-mid-turn',
      { rejectIfIdle: true },
    );
    expect(admission).toEqual({
      accepted: true,
      messageId: 'public-mid-turn',
    });

    // Subscribe before the drain so the live injection frame is captured. The
    // hanging prompt publishes nothing in between, so it is the first frame.
    const abort = new AbortController();
    const iter = bridge.subscribeEvents(session.sessionId, {
      signal: abort.signal,
    });
    const drained = await handle.agentConnection.extMethod(
      'craft/drainMidTurnQueue',
      { sessionId: session.sessionId },
    );
    expect(drained).toEqual({
      messages: ['hi'],
      items: [
        {
          messageId: admission.messageId,
          displayText: 'hi',
          content: [{ type: 'text', text: 'hi' }],
        },
      ],
      hasQueuedPrompt: false,
    });

    const it = iter[Symbol.asyncIterator]();
    const next = await it.next();
    expect(next.value?.type).toBe('mid_turn_message_injected');
    expect(next.value?.promptId).toBe('prompt-mid-turn');
    expect(next.value?.originatorClientId).toBeUndefined();
    expect(next.value?.data).toMatchObject({
      messages: ['hi'],
      messageIds: [admission.messageId],
    });
    expect(
      bridge.removeMidTurnMessage(session.sessionId, admission.messageId!, {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: false });

    abort.abort();
    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('rejects past MAX_MID_TURN_QUEUE_DEPTH (20) — the DoS bound', async () => {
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

    const acceptedIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const result = bridge.enqueueMidTurnMessage(session.sessionId, `m${i}`);
      expect(result).toEqual({
        accepted: true,
        messageId: expect.any(String),
      });
      acceptedIds.push(result.messageId!);
    }
    expect(bridge.enqueueMidTurnMessage(session.sessionId, 'overflow')).toEqual(
      { accepted: false },
    );
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'stable overflow',
        { clientId: session.clientId },
        'stable-overflow',
      ),
    ).toEqual({ accepted: false });

    for (const messageId of acceptedIds) {
      bridge.removeMidTurnMessage(session.sessionId, messageId);
    }
    release();
    await promptPromise;
    await bridge.shutdown();
  });

  it('uses a caller message id idempotently', async () => {
    const { factory, release } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const prompt = bridge
      .sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      })
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 10));

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'note',
        { clientId: session.clientId },
        'client-mid-1',
      ),
    ).toEqual({ accepted: true, messageId: 'client-mid-1' });
    const attached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'different note',
        { clientId: attached.clientId },
        'client-mid-1',
      ),
    ).toEqual({ accepted: false });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'note',
        { clientId: attached.clientId },
        'client-mid-1',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'client-mid-1',
      duplicate: true,
    });

    const snapshot = bridge.getMidTurnMessages(session.sessionId);
    expect(snapshot.messages).toEqual([
      {
        messageId: 'client-mid-1',
        text: 'note',
      },
    ]);

    release();
    await prompt;
    await bridge.shutdown();
  });

  it('trims the message before queuing (drain returns the trimmed text)', async () => {
    let release: (() => void) | undefined;
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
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
    await new Promise((r) => setTimeout(r, 10));

    expect(
      bridge.enqueueMidTurnMessage(session.sessionId, '   hello   '),
    ).toEqual({ accepted: true, messageId: expect.any(String) });
    const drained = await handle.agentConnection.extMethod(
      'craft/drainMidTurnQueue',
      { sessionId: session.sessionId },
    );
    expect(drained).toEqual({
      messages: ['hello'],
      items: [
        {
          messageId: expect.any(String),
          displayText: 'hello',
          content: [{ type: 'text', text: 'hello' }],
        },
      ],
      hasQueuedPrompt: false,
    });

    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('getMidTurnMessages returns every shared message', async () => {
    let release: (() => void) | undefined;
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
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
    await new Promise((r) => setTimeout(r, 10));

    const admission = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'still waiting',
      { clientId: session.clientId },
      'client-mid-waiting',
    );
    expect(admission.accepted).toBe(true);
    const generated = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'server-generated id',
      { clientId: session.clientId },
    );
    expect(generated.accepted).toBe(true);

    expect(
      bridge.getMidTurnMessages(session.sessionId, {
        clientId: session.clientId,
      }),
    ).toEqual({
      messages: [
        {
          messageId: admission.messageId,
          text: 'still waiting',
        },
        {
          messageId: generated.messageId,
          text: 'server-generated id',
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });

    await handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
      sessionId: session.sessionId,
    });
    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('getMidTurnMessages returns attachment blocks so a refresh keeps them', async () => {
    let release: (() => void) | undefined;
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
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
    await new Promise((r) => setTimeout(r, 10));

    const image = {
      type: 'image',
      data: 'aW1n',
      mimeType: 'image/png',
    } as const;
    const resource = {
      type: 'resource',
      resource: {
        uri: 'file:///notes.txt',
        mimeType: 'text/plain',
        text: 'notes',
      },
    } as const;
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'with media',
        { clientId: session.clientId },
        'media-snap',
        { content: [image, resource] },
      ),
    ).toEqual({ accepted: true, messageId: 'media-snap' });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'with media',
        { clientId: session.clientId },
        'media-snap',
        { content: [image, resource] },
      ),
    ).toEqual({
      accepted: true,
      messageId: 'media-snap',
      duplicate: true,
    });

    expect(
      bridge.getMidTurnMessages(session.sessionId, {
        clientId: session.clientId,
      }),
    ).toEqual({
      messages: [
        {
          messageId: 'media-snap',
          text: 'with media',
          content: [image, resource],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });

    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('rejects queued inline attachments past the session byte budget', async () => {
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const busy = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      },
      undefined,
      { clientId: session.clientId },
    );
    await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));

    const half = 'x'.repeat(50 * 1024 * 1024 + 1024);
    const inline = {
      type: 'resource',
      resource: {
        uri: 'file:///large.txt',
        mimeType: 'text/plain',
        text: half,
      },
    } as const;
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'first half',
        { clientId: session.clientId },
        'inline-1',
        { content: [inline] },
      ),
    ).toEqual({ accepted: true, messageId: 'inline-1' });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'second half',
        { clientId: session.clientId },
        'inline-2',
        { content: [inline] },
      ),
    ).toEqual({ accepted: false });

    releases[0]!();
    await busy;
    await bridge.shutdown();
  });

  it('getPendingPrompts returns attachment blocks for refresh', async () => {
    let release: (() => void) | undefined;
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const image = {
      type: 'image',
      data: 'aW1n',
      mimeType: 'image/png',
    } as const;
    const resource = await bridge.storeSessionAttachment(
      session.sessionId,
      new TextEncoder().encode('notes'),
      'text/plain',
      { clientId: session.clientId },
      'notes.txt',
    );

    // Start first prompt that will hang
    bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      },
      undefined,
      { clientId: session.clientId },
    );

    // Send second prompt with media - it should be queued
    bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'with media' }, image, resource],
      },
      undefined,
      { clientId: session.clientId, promptId: 'media-prompt' },
    );

    // Wait for both prompts to be in the queue
    await new Promise((r) => setTimeout(r, 20));
    const pending = bridge.getPendingPrompts(session.sessionId);
    expect(pending).toHaveLength(2);

    const mediaEntry = pending.find((p) => p.promptId === 'media-prompt');
    expect(mediaEntry).toMatchObject({
      promptId: 'media-prompt',
      text: 'with media',
      content: [image, resource],
    });

    release?.();
    await bridge.shutdown();
  });

  it('getMidTurnMessages moves drained stable ids into the settled ring', async () => {
    // The reconciliation contract: after a drain, a client that missed the
    // SSE echo (or refreshed the page) sees its messageId under
    // `settledMessageIds` and must NOT resend the message.
    let release: (() => void) | undefined;
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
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
    await new Promise((r) => setTimeout(r, 10));

    const admission = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'note',
      { clientId: session.clientId },
      'client-mid-drained',
    );
    expect(admission.accepted).toBe(true);

    await handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
      sessionId: session.sessionId,
    });

    expect(
      bridge.getMidTurnMessages(session.sessionId, {
        clientId: session.clientId,
      }),
    ).toEqual({
      messages: [],
      settledMessageIds: [admission.messageId],
      promotedMessageIds: [],
    });

    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('getMidTurnMessages throws for unknown sessions and unbound client ids', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(() => bridge.getMidTurnMessages('nope')).toThrow(
      SessionNotFoundError,
    );
    expect(() =>
      bridge.getMidTurnMessages(session.sessionId, {
        clientId: 'not-bound-to-this-session',
      }),
    ).toThrow(InvalidClientIdError);
    await bridge.shutdown();
  });
});
