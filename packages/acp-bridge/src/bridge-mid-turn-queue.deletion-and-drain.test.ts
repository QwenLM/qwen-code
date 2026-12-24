/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import { InvalidClientIdError, SessionNotFoundError } from './bridgeErrors.js';
import type { BridgeEvent } from './eventBus.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  deferred,
  hangingPromptFactory,
} from './internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — mid-turn message queue (deletion and drain)', () => {
  it('rejects a whitespace-only message even while busy', async () => {
    const { factory, release } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const promptPromise = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'x' }],
        },
        undefined,
        { clientId: session.clientId },
      )
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.enqueueMidTurnMessage(session.sessionId, '   ')).toEqual({
      accepted: false,
    });
    release();
    await promptPromise;
    await bridge.shutdown();
  });

  it('throws SessionNotFoundError for an unknown session', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    expect(() => bridge.enqueueMidTurnMessage('nope', 'hi')).toThrow(
      SessionNotFoundError,
    );
    await bridge.shutdown();
  });

  it('lets another attached client remove an undrained session message', async () => {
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

    const admission = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'remove me',
      { clientId: session.clientId },
    );
    expect(admission).toEqual({
      accepted: true,
      messageId: expect.any(String),
    });
    const attached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      bridge.removeMidTurnMessage(session.sessionId, admission.messageId!, {
        clientId: attached.clientId,
      }),
    ).toEqual({ removed: true });
    expect(
      bridge.removeMidTurnMessage(session.sessionId, admission.messageId!, {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: false });

    release();
    await promptPromise;
    await bridge.shutdown();
  });

  it('keeps uploaded attachments after deleting a mid-turn message', async () => {
    const { factory, release } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const prompt = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      },
      undefined,
      { clientId: session.clientId },
    );
    const reference = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1, 2, 3),
      'image/png',
      { clientId: session.clientId },
    );
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'remove image',
        { clientId: session.clientId },
        'media-delete-mid-turn',
        { content: [reference] },
      ),
    ).toEqual({ accepted: true, messageId: 'media-delete-mid-turn' });

    expect(
      bridge.removeMidTurnMessage(session.sessionId, 'media-delete-mid-turn', {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: true });
    expect(
      await bridge.readSessionAttachment(
        session.sessionId,
        reference.attachmentId,
        {
          clientId: session.clientId,
        },
      ),
    ).toEqual({ data: Buffer.from([1, 2, 3]), mimeType: 'image/png' });

    release();
    await prompt;
    await bridge.shutdown();
  });

  it('still delivers a message whose deletion missed while a failing drain held it', async () => {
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
    const context = { clientId: session.clientId };
    const prompt = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'go' }],
        },
        undefined,
        context,
      )
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    const reference = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1, 2, 3),
      'image/png',
      context,
    );
    expect(
      bridge.enqueueMidTurnMessage(session.sessionId, 'first', context, 'u1', {
        content: [reference],
      }),
    ).toEqual({ accepted: true, messageId: 'u1' });
    expect(
      bridge.enqueueMidTurnMessage(session.sessionId, 'second', context, 'u2'),
    ).toEqual({ accepted: true, messageId: 'u2' });
    let deleteAnswer: unknown;
    const readFile = vi
      .spyOn(fsp, 'readFile')
      .mockImplementationOnce(async () => {
        // A delete or an edit lands while the drain reads an attachment, and
        // that read then fails.
        deleteAnswer = bridge.removeMidTurnMessage(
          session.sessionId,
          'u2',
          context,
        );
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      });
    try {
      await expect(
        handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
          sessionId: session.sessionId,
          userInputOnly: true,
        }),
      ).rejects.toBeDefined();
    } finally {
      readFile.mockRestore();
    }
    // The client was told the message is no longer its to change, so it is
    // delivered as that answer says rather than dropped.
    expect(deleteAnswer).toEqual({ removed: false });
    const next = await handle.agentConnection.extMethod(
      'craft/drainMidTurnQueue',
      { sessionId: session.sessionId },
    );
    expect(next['messages']).toEqual(['first', 'second']);

    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('acks a same-id retry whose attachment reference is dead', async () => {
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
    const reference = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1, 2, 3),
      'image/png',
      { clientId: session.clientId },
    );
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'look at this',
        { clientId: session.clientId },
        'retry-after-media-gone',
        { content: [reference] },
      ),
    ).toEqual({ accepted: true, messageId: 'retry-after-media-gone' });
    expect(
      bridge.removeMidTurnMessage(session.sessionId, 'retry-after-media-gone', {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: true });
    // Deleting the queued message keeps the upload, so remove it too: the
    // retried reference must be genuinely dead for the ordering below to be
    // at stake.
    expect(
      await bridge.removeSessionAttachment(
        session.sessionId,
        reference.attachmentId,
        { clientId: session.clientId },
      ),
    ).toBe(true);

    // The removal settled the id; a same-id retry must hit the settled ring
    // and ack, not throw session_attachment_gone (410). Hoisting the
    // reference validation above the rings — validating inputs first — turns
    // this into a 410 for a message the daemon already owns and settled.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'look at this',
        { clientId: session.clientId },
        'retry-after-media-gone',
        { content: [reference] },
      ),
    ).toEqual({
      accepted: true,
      messageId: 'retry-after-media-gone',
      duplicate: true,
    });

    release();
    await promptPromise;
    await bridge.shutdown();
  });

  it('declines a dead attachment reference before the idle verdict', async () => {
    const { factory } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const reference = await bridge.storeSessionAttachment(
      session.sessionId,
      Uint8Array.of(1, 2, 3),
      'image/png',
      { clientId: session.clientId },
    );
    expect(
      await bridge.removeSessionAttachment(
        session.sessionId,
        reference.attachmentId,
        { clientId: session.clientId },
      ),
    ).toBe(true);

    // Nothing is running, so the cheap verdict would answer
    // `{ accepted: false, reason: 'session_idle' }` and send the client to the
    // ordinary prompt route — which validates references too, so the message
    // would dead-end two hops later behind a verdict that was never the real
    // cause. The decline runs first.
    expect(() =>
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'look at this',
        { clientId: session.clientId },
        'dead-reference-idle',
        { rejectIfIdle: true, content: [reference] },
      ),
    ).toThrowError(
      expect.objectContaining({ code: 'session_attachment_gone' }),
    );
    await bridge.shutdown();
  });

  it('does not recreate a deleted stable id when its admission is retried', async () => {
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

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'delete me',
        { clientId: session.clientId },
        'stable-deleted',
      ),
    ).toEqual({ accepted: true, messageId: 'stable-deleted' });
    const attached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(
      bridge.removeMidTurnMessage(session.sessionId, 'stable-deleted', {
        clientId: attached.clientId,
      }),
    ).toEqual({ removed: true });

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'delete me',
        { clientId: session.clientId },
        'stable-deleted',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'stable-deleted',
      duplicate: true,
    });
    expect(
      bridge.getMidTurnMessages(session.sessionId, {
        clientId: session.clientId,
      }),
    ).toEqual({
      messages: [],
      settledMessageIds: ['stable-deleted'],
      promotedMessageIds: [],
    });
    await vi.waitFor(() => {
      expect(
        events.some(
          (event) =>
            event.type === 'pending_prompt_added' &&
            event.promptId === 'stable-deleted',
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === 'pending_prompt_completed' &&
            event.promptId === 'stable-deleted' &&
            (event.data as { state?: string }).state === 'removed',
        ),
      ).toBe(true);
    });

    abort.abort();
    await collecting;
    release();
    await promptPromise;
    await bridge.shutdown();
  });

  it('mints distinct stable ids so two same-text messages remove independently', async () => {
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

    const first = bridge.enqueueMidTurnMessage(session.sessionId, 'same text', {
      clientId: session.clientId,
    });
    const second = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'same text',
      { clientId: session.clientId },
    );
    expect(first.messageId).toEqual(expect.any(String));
    expect(second.messageId).toEqual(expect.any(String));
    // A reused or unstable id would couple the two entries; each admission must
    // mint its own so a removal addresses exactly one of them.
    expect(first.messageId).not.toBe(second.messageId);

    expect(
      bridge.removeMidTurnMessage(session.sessionId, second.messageId!, {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: true });
    // The first entry survives its sibling's removal and is independently
    // removable by its own id.
    expect(
      bridge.removeMidTurnMessage(session.sessionId, first.messageId!, {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: true });
    expect(
      bridge.removeMidTurnMessage(session.sessionId, first.messageId!, {
        clientId: session.clientId,
      }),
    ).toEqual({ removed: false });

    release();
    await promptPromise;
    await bridge.shutdown();
  });

  it('moves visible messages across multiple rows with their media before the child drains them', async () => {
    const done = deferred<void>();
    const handle = makeChannel({
      promptImpl: async () => {
        await done.promise;
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const { sessionId, clientId } = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
    });
    const turn = bridge.sendPrompt(sessionId, {
      sessionId,
      prompt: [{ type: 'text', text: 'go' }],
    });
    try {
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      const client = { clientId };
      const image = {
        type: 'image' as const,
        data: 'AQID',
        mimeType: 'image/png',
      };
      bridge.enqueueMidTurnMessage(sessionId, 'first', client, 'a');
      bridge.enqueueMidTurnMessage(sessionId, 'same', client, 'b', {
        content: [image],
      });
      bridge.enqueueMidTurnMessage(sessionId, 'internal', undefined, 'hidden', {
        queueOnly: true,
      });
      bridge.enqueueMidTurnMessage(sessionId, 'same', client, 'c');
      bridge.enqueueMidTurnMessage(sessionId, 'last', client, 'd');
      const move = (id: string, target: string, position: 'before' | 'after') =>
        bridge.reorderMidTurnMessages(sessionId, id, target, position, client);
      expect(() =>
        bridge.reorderMidTurnMessages(sessionId, 'b', 'd', 'after', {
          clientId: 'unbound',
        }),
      ).toThrow(InvalidClientIdError);
      expect(move('a', 'c', 'before')).toEqual({ reordered: false });
      expect(move('b', 'hidden', 'after')).toEqual({ reordered: false });
      expect(move('hidden', 'a', 'before')).toEqual({ reordered: false });
      expect(move('b', 'd', 'after')).toEqual({ reordered: true });
      expect(move('b', 'd', 'after')).toEqual({ reordered: false });
      expect(move('d', 'a', 'before')).toEqual({ reordered: true });
      expect(move('d', 'a', 'before')).toEqual({ reordered: false });
      expect(bridge.getMidTurnMessages(sessionId, client).messages).toEqual([
        { messageId: 'd', text: 'last' },
        { messageId: 'a', text: 'first' },
        { messageId: 'c', text: 'same' },
        { messageId: 'b', text: 'same', content: [image] },
      ]);
      expect(
        bridge
          .getSessionReplaySnapshot(sessionId)
          ?.liveJournal.filter(
            (event) => event.type === 'mid_turn_messages_reordered',
          ),
      ).toMatchObject([{ data: { sessionId } }, { data: { sessionId } }]);
      await expect(
        handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
          sessionId,
        }),
      ).resolves.toMatchObject({
        items: [
          { messageId: 'd' },
          { messageId: 'a' },
          { messageId: 'hidden', queueOnly: true },
          { messageId: 'c' },
          { messageId: 'b', content: [{ type: 'text', text: 'same' }, image] },
        ],
      });
      expect(move('c', 'b', 'after')).toEqual({ reordered: false });
    } finally {
      done.resolve();
      await turn;
      await bridge.shutdown();
    }
  });

  it('drains the queue through the child connection; a second drain is empty', async () => {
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

    bridge.enqueueMidTurnMessage(session.sessionId, 'm1');
    bridge.enqueueMidTurnMessage(session.sessionId, 'm2');

    // The child pulls them via the ext-method the real Session calls between
    // tool batches — exercising bridge queue ⇄ BridgeClient.extMethod end to end.
    const drained = await handle.agentConnection.extMethod(
      'craft/drainMidTurnQueue',
      { sessionId: session.sessionId },
    );
    expect(drained).toEqual({
      messages: ['m1', 'm2'],
      items: [
        {
          messageId: expect.any(String),
          displayText: 'm1',
          content: [{ type: 'text', text: 'm1' }],
        },
        {
          messageId: expect.any(String),
          displayText: 'm2',
          content: [{ type: 'text', text: 'm2' }],
        },
      ],
      hasQueuedPrompt: false,
    });
    // Spliced out, so the next batch's drain is empty.
    expect(
      await handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
        sessionId: session.sessionId,
      }),
    ).toEqual({ messages: [], items: [], hasQueuedPrompt: false });

    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('drains media blocks as structured items alongside the text', async () => {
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
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'see this',
        { clientId: session.clientId },
        'media-1',
        { content: [image, { type: 'text', text: 'sneaky' }] },
      ),
    ).toEqual({ accepted: true, messageId: 'media-1' });
    // Empty text is admitted when media blocks are present.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        '   ',
        { clientId: session.clientId },
        'media-2',
        { content: [image] },
      ),
    ).toEqual({ accepted: true, messageId: 'media-2' });
    // No text AND no media stays rejected.
    expect(
      bridge.enqueueMidTurnMessage(session.sessionId, '', undefined, 'nope', {
        content: [],
      }),
    ).toEqual({ accepted: false });
    // Same-id retry with the SAME payload is idempotent...
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'see this',
        { clientId: session.clientId },
        'media-1',
        { content: [image, { type: 'text', text: 'ignored' }] },
      ),
    ).toEqual({
      accepted: true,
      messageId: 'media-1',
      duplicate: true,
    });
    // ...but a same-id retry with DIFFERENT media is rejected, so the
    // original attachments can never be silently swapped.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'see this',
        { clientId: session.clientId },
        'media-1',
        { content: [{ ...image, data: 'T1RIRVI=' }] },
      ),
    ).toEqual({ accepted: false });

    const drained = await handle.agentConnection.extMethod(
      'craft/drainMidTurnQueue',
      { sessionId: session.sessionId },
    );
    expect(drained).toEqual({
      messages: ['see this', ''],
      items: [
        {
          messageId: 'media-1',
          displayText: 'see this',
          // Text blocks from `content` are dropped — the text rides `message`.
          content: [{ type: 'text', text: 'see this' }, image],
        },
        { messageId: 'media-2', displayText: '', content: [image] },
      ],
      hasQueuedPrompt: false,
    });

    release?.();
    await prompt;
    await bridge.shutdown();
  });

  it('promotes a media message into the prompt FIFO with its blocks', async () => {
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
    const image = {
      type: 'image',
      data: 'aW1n',
      mimeType: 'image/png',
    } as const;

    // Idle session: the message is promoted straight into the FIFO.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'with media',
        undefined,
        'media-promo-1',
        { content: [image] },
      ),
    ).toEqual({ accepted: true, messageId: 'media-promo-1' });
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).toEqual([{ type: 'text', text: 'with media' }, image]);
    releases[0]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );

    // Image-only promotion keeps the prompt media-only.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        '',
        undefined,
        'media-promo-2',
        { content: [image] },
      ),
    ).toEqual({ accepted: true, messageId: 'media-promo-2' });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toEqual([image]);
    releases[1]!();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('ignores legacy audio when matching a promoted mid-turn retry', async () => {
    const done = deferred<void>();
    const handle = makeChannel({
      promptImpl: async () => {
        await done.promise;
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
          prompt: [
            { type: 'text', text: 'listen' },
            { type: 'audio', data: 'YXVkaW8=', mimeType: 'audio/wav' },
          ],
        },
        undefined,
        { promptId: 'promoted-audio' },
      )
      .catch(() => {});
    await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'listen',
        undefined,
        'promoted-audio',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'promoted-audio',
      duplicate: true,
    });

    done.resolve();
    await prompt;
    await bridge.shutdown();
  });
});
