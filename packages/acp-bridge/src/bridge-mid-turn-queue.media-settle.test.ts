/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { SessionNotFoundError } from './bridgeErrors.js';
import type { BridgeEvent } from './eventBus.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

describe('createAcpSessionBridge — mid-turn message queue (media and settle promotion)', () => {
  it('promotes an undrained media message at settle with its blocks', async () => {
    const prompts: unknown[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(req.prompt);
        await new Promise<void>((r) => {
          releases.push(r);
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const t1 = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 't1' }],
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
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'leftover media',
        undefined,
        'media-leftover',
        { content: [image] },
      ),
    ).toEqual({ accepted: true, messageId: 'media-leftover' });

    // The turn settles without draining: the message promotes into the FIFO
    // and must keep its media blocks.
    releases[0]!();
    await t1;
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toEqual([
      { type: 'text', text: 'leftover media' },
      image,
    ]);
    releases[1]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('degrades expired media at settle without skipping later messages', async () => {
    const prompts: unknown[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(req.prompt);
        await new Promise<void>((resolve) => releases.push(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = bridge.sendPrompt(
      session.sessionId,
      { sessionId: session.sessionId, prompt: [{ type: 'text', text: 't1' }] },
      undefined,
      { clientId: session.clientId },
    );
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const reference = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1),
      'image/png',
      { clientId: session.clientId },
    );
    bridge.enqueueMidTurnMessage(
      session.sessionId,
      'expired attachment',
      { clientId: session.clientId },
      'expired-media',
      { content: [reference] },
    );
    bridge.enqueueMidTurnMessage(
      session.sessionId,
      'still runs',
      { clientId: session.clientId },
      'normal-message',
    );
    await bridge.removeSessionAttachment(
      session.sessionId,
      reference.attachmentId,
      {
        clientId: session.clientId,
      },
    );

    releases[0]!();
    await first;
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toEqual([
      {
        type: 'text',
        text: 'expired attachment\n[Attachment is no longer available]',
      },
    ]);
    releases[1]!();
    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(prompts[2]).toEqual([{ type: 'text', text: 'still runs' }]);
    releases[2]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('keeps resolvable siblings when one reference is removed before settle', async () => {
    // The settle-time degrade must drop only the removed reference: the
    // sibling the store still holds reaches the model instead of being
    // swallowed by a wholesale marker.
    const prompts: unknown[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(req.prompt);
        await new Promise<void>((resolve) => releases.push(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = bridge.sendPrompt(
      session.sessionId,
      { sessionId: session.sessionId, prompt: [{ type: 'text', text: 't1' }] },
      undefined,
      { clientId: session.clientId },
    );
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const kept = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1, 2),
      'image/png',
      { clientId: session.clientId },
    );
    const removed = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(3, 4),
      'image/png',
      { clientId: session.clientId },
    );
    bridge.enqueueMidTurnMessage(
      session.sessionId,
      'two images',
      { clientId: session.clientId },
      'mixed-media',
      { content: [removed, kept] },
    );
    await bridge.removeSessionAttachment(
      session.sessionId,
      removed.attachmentId,
      {
        clientId: session.clientId,
      },
    );

    releases[0]!();
    await first;
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toEqual([
      {
        type: 'text',
        text: 'two images\n[Attachment is no longer available]',
      },
      {
        type: 'image',
        data: 'AQI=',
        mimeType: 'image/png',
        _meta: {
          'qwen.daemon.attachmentContext':
            expect.stringContaining('"absolutePath":'),
        },
      },
    ]);
    releases[1]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('keeps a resolvable sibling when one reference dies between admission and dispatch', async () => {
    const prompts: unknown[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(req.prompt);
        await new Promise<void>((resolve) => releases.push(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = bridge.sendPrompt(
      session.sessionId,
      { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'p1' }] },
      undefined,
      { clientId: session.clientId, promptId: 'prompt-p1' },
    );
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const kept = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1, 2),
      'image/png',
      { clientId: session.clientId },
    );
    const removed = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(3, 4),
      'image/png',
      { clientId: session.clientId },
    );
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'm1',
        { clientId: session.clientId },
        'mid-m1',
      ),
    ).toEqual({ accepted: true, messageId: 'mid-m1' });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'm2',
        { clientId: session.clientId },
        'mid-m2',
        { content: [removed, kept] },
      ),
    ).toEqual({ accepted: true, messageId: 'mid-m2' });

    releases[0]!();
    await first;
    // m1 promoted to running; m2 admitted queued behind it.
    await vi.waitFor(() => expect(prompts).toHaveLength(2));

    await bridge.removeSessionAttachment(
      session.sessionId,
      removed.attachmentId,
      {
        clientId: session.clientId,
      },
    );

    releases[1]!();
    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    // The dispatch-time degrade drops only the dead reference; the stored
    // sibling still reaches the model.
    expect(prompts[2]).toEqual([
      {
        type: 'text',
        text: 'm2\n[Attachment is no longer available]',
      },
      {
        type: 'image',
        data: 'AQI=',
        mimeType: 'image/png',
        _meta: {
          'qwen.daemon.attachmentContext':
            expect.stringContaining('"absolutePath":'),
        },
      },
    ]);
    releases[2]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('degrades media removed between admission and dispatch in place, keeping FIFO order and one terminal', async () => {
    const prompts: unknown[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(req.prompt);
        await new Promise<void>((resolve) => releases.push(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const events: BridgeEvent[] = [];
    const sub = (async () => {
      for await (const ev of bridge.subscribeEvents(session.sessionId)) {
        events.push(ev);
      }
    })();
    sub.catch(() => {});

    const first = bridge.sendPrompt(
      session.sessionId,
      { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'p1' }] },
      undefined,
      { clientId: session.clientId, promptId: 'prompt-p1' },
    );
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const reference = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1),
      'image/png',
      { clientId: session.clientId },
    );
    // Two undrained messages: at settle the first promotes to running and
    // this one is admitted QUEUED behind it — the window in which its media
    // can disappear after admission but before dispatch.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'm1',
        { clientId: session.clientId },
        'mid-m1',
      ),
    ).toEqual({ accepted: true, messageId: 'mid-m1' });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'm2',
        { clientId: session.clientId },
        'mid-m2',
        { content: [reference] },
      ),
    ).toEqual({ accepted: true, messageId: 'mid-m2' });

    releases[0]!();
    await first;
    await vi.waitFor(() => expect(prompts).toHaveLength(2));

    await bridge.removeSessionAttachment(
      session.sessionId,
      reference.attachmentId,
      {
        clientId: session.clientId,
      },
    );
    // An ordinary prompt admitted after the media message must stay behind it.
    const p3 = bridge.sendPrompt(
      session.sessionId,
      { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'p3' }] },
      undefined,
      { clientId: session.clientId, promptId: 'prompt-p3' },
    );

    releases[1]!();
    // The degraded prompt keeps its FIFO position instead of re-admitting at
    // the tail behind p3.
    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(prompts[2]).toEqual([
      {
        type: 'text',
        text: 'm2\n[Attachment is no longer available]',
      },
    ]);
    releases[2]!();
    await vi.waitFor(() => expect(prompts).toHaveLength(4));
    expect(prompts[3]).toEqual([{ type: 'text', text: 'p3' }]);
    releases[3]!();
    await p3;
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );

    // One terminal per promptId, and the degraded turn completes normally —
    // a re-admitted fallback would publish turn_error then a second terminal.
    const terminalsFor = (promptId: string) =>
      events.filter(
        (e) =>
          (e.type === 'turn_complete' || e.type === 'turn_error') &&
          e.promptId === promptId,
      );
    await vi.waitFor(() => {
      for (const promptId of ['prompt-p1', 'mid-m1', 'mid-m2', 'prompt-p3']) {
        const terms = terminalsFor(promptId);
        expect(terms).toHaveLength(1);
        expect(terms[0]?.type).toBe('turn_complete');
      }
      // No second admission: exactly one started event for the degraded turn.
      expect(
        events.filter(
          (e) => e.type === 'pending_prompt_started' && e.promptId === 'mid-m2',
        ),
      ).toHaveLength(1);
    });

    await bridge.shutdown();
  });

  it('degrades in place on a fully detached session instead of racing the deferred close', async () => {
    const prompts: unknown[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        prompts.push(req.prompt);
        await new Promise<void>((resolve) => releases.push(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = bridge.sendPrompt(
      session.sessionId,
      { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'p1' }] },
      undefined,
      { clientId: session.clientId, promptId: 'prompt-p1' },
    );
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const reference = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1),
      'image/png',
      { clientId: session.clientId },
    );
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'm1',
        { clientId: session.clientId },
        'detached-m1',
      ),
    ).toEqual({ accepted: true, messageId: 'detached-m1' });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'm2',
        { clientId: session.clientId },
        'detached-m2',
        { content: [reference] },
      ),
    ).toEqual({ accepted: true, messageId: 'detached-m2' });

    // Fully detached from here: no attached clients and no subscribers.
    await bridge.detachClient(session.sessionId, session.clientId);

    releases[0]!();
    await first;
    // m1 promoted to running, m2 admitted queued behind it.
    await vi.waitFor(() => expect(prompts).toHaveLength(2));

    // Media disappears between admission and dispatch (async arm).
    await bridge.removeSessionAttachment(
      session.sessionId,
      reference.attachmentId,
    );

    releases[1]!();
    // The degraded prompt must still reach the child — a re-admitted
    // fallback loses the race with the deferred close-on-prompt-complete
    // on a detached session and is swallowed by `session_closing`.
    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(prompts[2]).toEqual([
      {
        type: 'text',
        text: 'm2\n[Attachment is no longer available]',
      },
    ]);
    releases[2]!();
    await vi.waitFor(() =>
      expect(() => bridge.getSessionSummary(session.sessionId)).toThrow(
        SessionNotFoundError,
      ),
    );
    await bridge.shutdown();
  });

  it('promotes every undrained message at settle', async () => {
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          releases.push(r);
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const send = (text: string) =>
      bridge
        .sendPrompt(
          session.sessionId,
          { sessionId: session.sessionId, prompt: [{ type: 'text', text }] },
          undefined,
          { clientId: session.clientId },
        )
        .catch(() => {});
    const t1 = send('t1');
    await new Promise((r) => setTimeout(r, 10));
    const admission = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'leftover',
      { clientId: session.clientId },
      'leftover-public',
      { rejectIfIdle: true },
    );
    expect(admission).toEqual({
      accepted: true,
      messageId: 'leftover-public',
    });
    releases[0]!();
    await t1;

    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([
      expect.objectContaining({
        promptId: admission.messageId,
        text: 'leftover',
        originatorClientId: session.clientId,
      }),
    ]);
    releases[1]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('promotes messages after their client detaches without reapplying the cap', async () => {
    const prompts: string[] = [];
    const goalApprovalMeta: unknown[] = [];
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async (req) => {
        goalApprovalMeta.push(req._meta?.['qwen.goalProposalApproval']);
        prompts.push(
          (req.prompt[0] as { text?: string } | undefined)?.text ?? '',
        );
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxPendingPromptsPerSession: 1,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      },
      undefined,
      { clientId: session.clientId, promptId: 'first-id' },
    );
    await vi.waitFor(() => expect(prompts).toEqual(['first']));

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'follow up',
        { clientId: session.clientId },
        'webui-follow-up',
      ),
    ).toEqual({ accepted: true, messageId: 'webui-follow-up' });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'follow up',
        { clientId: session.clientId },
        'webui-follow-up',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'webui-follow-up',
      duplicate: true,
    });
    await bridge.detachClient(session.sessionId, session.clientId);

    releases[0]!();
    await first;
    await vi.waitFor(() => expect(prompts).toEqual(['first', 'follow up']));
    expect(goalApprovalMeta).toEqual([true, undefined]);
    expect(bridge.getMidTurnMessages(session.sessionId)).toEqual({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: ['webui-follow-up'],
    });
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([
      expect.objectContaining({
        promptId: 'webui-follow-up',
        text: 'follow up',
        state: 'running',
      }),
    ]);
    releases[1]!();
    await vi.waitFor(() => {
      expect(() => bridge.getSessionSummary(session.sessionId)).toThrow(
        SessionNotFoundError,
      );
    });
    expect(prompts).toEqual(['first', 'follow up']);
    await bridge.shutdown();
  });

  it('removes a promoted message through the shared mid-turn API', async () => {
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
    const first = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    await vi.waitFor(() => expect(prompts).toEqual(['first']));
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'follow up',
        { clientId: session.clientId },
        'promoted-delete',
      ),
    ).toEqual({ accepted: true, messageId: 'promoted-delete' });

    releases[0]!();
    await first;
    await vi.waitFor(() => expect(prompts).toEqual(['first', 'follow up']));
    const attached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      bridge.removeMidTurnMessage(session.sessionId, 'promoted-delete', {
        clientId: attached.clientId,
      }),
    ).toEqual({ removed: true });
    expect(
      bridge.getMidTurnMessages(session.sessionId, {
        clientId: session.clientId,
      }).settledMessageIds,
    ).toContain('promoted-delete');

    releases[1]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('does not remove an ordinary pending prompt through the mid-turn API', async () => {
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
    const first = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const ordinary = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'ordinary queued prompt' }],
      },
      undefined,
      { clientId: session.clientId, promptId: 'ordinary-pending' },
    );

    expect(
      bridge.removeMidTurnMessage(session.sessionId, 'ordinary-pending', {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: false });
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ promptId: 'ordinary-pending' }),
      ]),
    );

    releases[0]!();
    await first;
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!();
    await ordinary;
    await bridge.shutdown();
  });

  it('keeps the queue across a back-to-back prompt FIFO, clearing only at true idle', async () => {
    const releases: Array<() => void> = [];
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          releases.push(r);
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const send = (text: string, promptId: string) =>
      bridge
        .sendPrompt(
          session.sessionId,
          { sessionId: session.sessionId, prompt: [{ type: 'text', text }] },
          undefined,
          { clientId: session.clientId, promptId },
        )
        .catch(() => {});

    const abort = new AbortController();
    const iter = bridge.subscribeEvents(session.sessionId, {
      signal: abort.signal,
    });
    const injected = (async () => {
      for await (const event of iter) {
        if (event.type === 'mid_turn_message_injected') return event;
      }
      throw new Error('no mid_turn_message_injected observed');
    })();

    const p1 = send('p1', 'prompt-1');
    await new Promise((r) => setTimeout(r, 10));
    const p2 = send('p2', 'prompt-2'); // queued behind p1 ⇒ pendingPromptCount = 2
    expect(
      await handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
        sessionId: session.sessionId,
      }),
    ).toEqual({ messages: [], items: [], hasQueuedPrompt: true });
    expect(
      bridge.enqueueMidTurnMessage(session.sessionId, 'x', {
        clientId: session.clientId,
      }),
    ).toEqual({
      accepted: true,
      messageId: expect.any(String),
    });

    releases[0]!(); // settle p1 — session still busy (p2 pending), so NOT idle
    await new Promise((r) => setTimeout(r, 10));
    // Survived the p1→p2 boundary: the clear only fires at true idle.
    expect(
      await handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
        sessionId: session.sessionId,
      }),
    ).toEqual({
      messages: ['x'],
      items: [
        {
          messageId: expect.any(String),
          displayText: 'x',
          content: [{ type: 'text', text: 'x' }],
        },
      ],
      hasQueuedPrompt: false,
    });
    expect((await injected).promptId).toBe('prompt-2');

    releases[1]!();
    await Promise.all([p1, p2]);
    abort.abort();
    await bridge.shutdown();
  });
});
