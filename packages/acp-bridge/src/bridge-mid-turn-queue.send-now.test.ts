/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import type { ContentBlock, PromptRequest } from '@agentclientprotocol/sdk';
import { InvalidClientIdError } from './bridgeErrors.js';
import type { BridgeEvent } from './eventBus.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import {
  MID_TURN_GOAL_HANDOFF_METHOD,
  MID_TURN_SEND_NOW_METHOD,
  MID_TURN_QUEUE_DRAIN_METHOD,
} from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  deferred,
  hangingPromptFactory,
} from './internal/bridge-test-helpers.js';
import { SessionAttachmentStore } from './session/sessionAttachments.js';

/**
 * `enqueueMidTurnMessage` backs the web-shell mid-turn drain: the browser
 * pushes a message typed during a turn, the ACP child drains it via
 * `craft/drainMidTurnQueue` (answered by BridgeClient.extMethod). The accept
 * gate is the exactly-once linchpin: accepted requests are daemon-owned, and a
 * caller-supplied id makes retries idempotent.
 */
describe('createAcpSessionBridge — mid-turn message queue (send-now and closing)', () => {
  it('reports each accepted human prompt and queued message once before delivery', async () => {
    const hold = deferred<void>();
    const handle = makeChannel({
      promptImpl: async (req) => {
        if ((req.prompt[0] as { text?: string }).text === 'working') {
          await hold.promise;
        }
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxPendingPromptsPerSession: 8,
    });
    const { sessionId, clientId } = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      clientId: 'registered-client',
    });
    if (!clientId) throw new Error('The bridge did not register a client.');
    const send = (
      text: string,
      context?: Parameters<typeof bridge.sendPrompt>[3],
    ) =>
      bridge.sendPrompt(
        sessionId,
        { sessionId, prompt: [{ type: 'text', text }] },
        undefined,
        context,
      );
    const reports = () =>
      handle.agent.extMethodCalls.filter(
        ({ method }) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted,
      );
    const turn = send('working');
    const pending = [turn];
    try {
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      pending.push(send('queued prompt', { userPrompt: true }));
      const channelWorkflowOrigin = {
        channelName: 'channel',
        chatId: 'chat',
        senderId: 'sender',
        userInitiated: true as const,
      };
      pending.push(
        send('polled task', {
          channelPrompt: true,
          userPrompt: true,
          channelWorkflowOrigin,
        }),
      );
      const attendanceKeys = ['a'.repeat(64)];
      pending.push(
        send('channel message', {
          channelPrompt: true,
          channelWorkflowOrigin,
          channelAttendance: attendanceKeys,
        }),
        send('explicit mention via bound relay', {
          channelPrompt: true,
          channelAttendance: 'human',
        }),
      );
      await expect(
        bridge.reportChannelUserMessageAccepted?.(
          sessionId,
          'unknown',
          attendanceKeys,
        ),
      ).rejects.toBeInstanceOf(InvalidClientIdError);
      await expect(
        bridge.reportChannelUserMessageAccepted?.(
          sessionId,
          clientId,
          attendanceKeys,
        ),
      ).resolves.toBe(true);
      pending.push(
        send('automated channel work', {
          channelPrompt: true,
          channelWorkflowOrigin,
        }),
      );
      pending.push(
        send('peer message', {
          userPrompt: true,
          promptSource: { sessionId: 'peer', workspaceCwd: WS_A },
        }),
      );

      expect(bridge.enqueueMidTurnMessage(sessionId, '  ').accepted).toBe(
        false,
      );
      bridge.enqueueMidTurnMessage(
        sessionId,
        'delegated',
        undefined,
        undefined,
        { queueOnly: true },
      );
      expect(
        bridge.enqueueMidTurnMessage(
          sessionId,
          'steer',
          { clientId },
          'steer-1',
        ).accepted,
      ).toBe(true);
      expect(
        bridge.enqueueMidTurnMessage(
          sessionId,
          'steer',
          { clientId },
          'steer-1',
        ),
      ).toMatchObject({ duplicate: true });
      const expected = [false, true, false, true, false].map((keyed) => ({
        method: SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted,
        params: { sessionId, ...(keyed ? { attendanceKeys } : {}) },
      }));
      await vi.waitFor(() => expect(reports()).toEqual(expected));
      expect(handle.agent.promptCalls).toHaveLength(1);

      hold.resolve();
      await Promise.all(pending);
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(8));
      expect(reports()).toEqual(expected);
    } finally {
      hold.resolve();
      await Promise.allSettled(pending);
      await bridge.shutdown();
    }
  });

  it('owns and promotes a request without a caller-supplied id', async () => {
    const { factory, release } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const result = bridge.enqueueMidTurnMessage(session.sessionId, 'later');
    expect(result).toEqual({
      accepted: true,
      messageId: expect.any(String),
    });
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([
      expect.objectContaining({ promptId: result.messageId, text: 'later' }),
    ]);
    await new Promise((r) => setTimeout(r, 10));
    release();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });

  it('asks the agent to deliver queued input only on send-now', async () => {
    const firstTurn = deferred<void>();
    const handle = makeChannel({
      promptImpl: async (req: PromptRequest) => {
        if ((req.prompt[0] as { text?: string }).text === 'work') {
          await firstTurn.promise;
        }
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'work' }],
    });
    await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
    const requests = () =>
      handle.agent.extMethodCalls.filter(
        (call) => call.method === MID_TURN_SEND_NOW_METHOD,
      );
    const client = { clientId: session.clientId };

    // Nothing waits yet, and queue-only steering is not the user's to send.
    expect(bridge.sendMidTurnMessagesNow(session.sessionId, client)).toEqual({
      requested: false,
    });
    bridge.enqueueMidTurnMessage(
      session.sessionId,
      'delegated',
      undefined,
      undefined,
      { queueOnly: true },
    );
    expect(bridge.sendMidTurnMessagesNow(session.sessionId, client)).toEqual({
      requested: false,
    });
    expect(() =>
      bridge.sendMidTurnMessagesNow(session.sessionId, {
        clientId: 'not-bound',
      }),
    ).toThrow(InvalidClientIdError);

    // Typing alone keeps tool-boundary delivery.
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'steer',
        client,
        'typed-1',
      ),
    ).toEqual({ accepted: true, messageId: 'typed-1' });
    await new Promise((r) => setTimeout(r, 10));
    expect(requests()).toEqual([]);

    expect(bridge.sendMidTurnMessagesNow(session.sessionId, client)).toEqual({
      requested: true,
    });
    await vi.waitFor(() =>
      expect(requests()).toEqual([
        {
          method: MID_TURN_SEND_NOW_METHOD,
          params: { sessionId: session.sessionId },
        },
      ]),
    );

    // The agent's send-now drain takes the user's message and leaves the
    // queue-only steering for the tool boundary.
    await expect(
      handle.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
        sessionId: session.sessionId,
        userInputOnly: true,
      }),
    ).resolves.toMatchObject({ messages: ['steer'] });
    await expect(
      handle.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
        sessionId: session.sessionId,
      }),
    ).resolves.toMatchObject({ messages: ['delegated'] });

    firstTurn.resolve();
    await turn;
    await bridge.shutdown();
  });

  it.each([
    ['forwards it once the drain has answered', 'resolved'],
    ['drops it when the input is gone by then', 'removed'],
    ['forwards it once the failed drain has requeued its input', 'rejected'],
  ] as const)(
    'holds a send-now request while a drain resolves attachments: %s',
    async (_label, outcome) => {
      const firstTurn = deferred<void>();
      const order: string[] = [];
      const handle = makeChannel({
        promptImpl: async (req: PromptRequest) => {
          if ((req.prompt[0] as { text?: string }).text === 'work') {
            await firstTurn.promise;
          }
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: (method) => {
          if (method === MID_TURN_SEND_NOW_METHOD) order.push('send-now');
          return {};
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const turn = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'work' }],
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      const client = { clientId: session.clientId };
      const requests = () =>
        handle.agent.extMethodCalls.filter(
          (call) => call.method === MID_TURN_SEND_NOW_METHOD,
        );
      const resolveSpy = vi.spyOn(
        SessionAttachmentStore.prototype,
        'resolveContent',
      );
      const gate =
        deferred<
          Awaited<ReturnType<SessionAttachmentStore['resolveContent']>>
        >();
      resolveSpy.mockReturnValueOnce(gate.promise);
      try {
        bridge.enqueueMidTurnMessage(session.sessionId, 'first', client, 'm1');
        const drain = handle.agentConnection
          .extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
            sessionId: session.sessionId,
          })
          .finally(() => {
            order.push('drain answered');
          });
        await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalled());
        bridge.enqueueMidTurnMessage(session.sessionId, 'second', client, 'm2');
        expect(
          bridge.sendMidTurnMessagesNow(session.sessionId, client),
        ).toEqual({ requested: true });
        await new Promise((r) => setTimeout(r, 10));
        // The drain took `first` but has not answered: the child would read a
        // request with no drain out as `second` still being queued.
        expect(requests()).toEqual([]);
        if (outcome === 'removed') {
          expect(
            bridge.removeMidTurnMessage(session.sessionId, 'm2', client),
          ).toEqual({ removed: true });
        }

        if (outcome === 'rejected') {
          gate.reject(new Error('attachment read failed'));
          await expect(drain).rejects.toThrow();
          const queue = bridge.getMidTurnMessages(session.sessionId, client);
          expect(queue.messages.map((message) => message.messageId)).toEqual([
            'm1',
            'm2',
          ]);
          expect(queue.settledMessageIds).not.toContain('m1');
        } else {
          gate.resolve([]);
          await expect(drain).resolves.toMatchObject({ messages: ['first'] });
        }
        await new Promise((r) => setTimeout(r, 10));
        if (outcome === 'removed') {
          expect(requests()).toEqual([]);
        } else {
          await vi.waitFor(() => expect(requests()).toHaveLength(1));
          expect(order).toEqual(['drain answered', 'send-now']);
        }
      } finally {
        resolveSpy.mockRestore();
        firstTurn.resolve();
        await turn;
        await bridge.shutdown();
      }
    },
  );

  it('drops a held send-now request when its turn ends first', async () => {
    const firstTurn = deferred<void>();
    const secondTurn = deferred<void>();
    const handle = makeChannel({
      promptImpl: async (req: PromptRequest) => {
        const text = (req.prompt[0] as { text?: string }).text;
        if (text === 'work') await firstTurn.promise;
        if (text === 'second') await secondTurn.promise;
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'work' }],
    });
    await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
    const client = { clientId: session.clientId };
    const requests = () =>
      handle.agent.extMethodCalls.filter(
        (call) => call.method === MID_TURN_SEND_NOW_METHOD,
      );
    const resolveSpy = vi.spyOn(
      SessionAttachmentStore.prototype,
      'resolveContent',
    );
    const gate =
      deferred<Awaited<ReturnType<SessionAttachmentStore['resolveContent']>>>();
    resolveSpy.mockReturnValueOnce(gate.promise);
    try {
      bridge.enqueueMidTurnMessage(session.sessionId, 'first', client, 'm1');
      const drain = handle.agentConnection.extMethod(
        MID_TURN_QUEUE_DRAIN_METHOD,
        { sessionId: session.sessionId },
      );
      await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalled());
      bridge.enqueueMidTurnMessage(session.sessionId, 'second', client, 'm2');
      expect(bridge.sendMidTurnMessagesNow(session.sessionId, client)).toEqual({
        requested: true,
      });

      // The turn ends before the drain answers: `second` runs as the next
      // turn, and input queued in that turn was never sent now.
      firstTurn.resolve();
      await turn;
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(2));
      bridge.enqueueMidTurnMessage(session.sessionId, 'third', client, 'm3');
      gate.resolve([]);
      await drain;
      await new Promise((r) => setTimeout(r, 10));
      expect(requests()).toEqual([]);
    } finally {
      resolveSpy.mockRestore();
      firstTurn.resolve();
      secondTurn.resolve();
      await bridge.shutdown();
    }
  });

  it('drops a scheduled send-now callback after the old turn ends', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const secondStarted = deferred<void>();
    const handle = makeChannel({
      promptImpl: async (req) => {
        if ((req.prompt[0] as { text?: string }).text === 'work') {
          await first.promise;
        } else {
          secondStarted.resolve();
          await second.promise;
        }
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const { sessionId, clientId } = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
    });
    const client = { clientId };
    const turn = bridge.sendPrompt(sessionId, {
      sessionId,
      prompt: [{ type: 'text', text: 'work' }],
    });
    const gate = deferred<ContentBlock[]>();
    const resolveContent = vi.spyOn(
      SessionAttachmentStore.prototype,
      'resolveContent',
    );
    try {
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      resolveContent.mockClear();
      resolveContent.mockReturnValueOnce(gate.promise);
      bridge.enqueueMidTurnMessage(sessionId, 'first', client, 'm1');
      const drain = handle.agentConnection.extMethod(
        MID_TURN_QUEUE_DRAIN_METHOD,
        { sessionId },
      );
      await vi.waitFor(() => expect(resolveContent).toHaveBeenCalledOnce());
      bridge.enqueueMidTurnMessage(sessionId, 'second', client, 'm2');
      expect(bridge.sendMidTurnMessagesNow(sessionId, client)).toEqual({
        requested: true,
      });
      gate.resolve([]);
      await drain;
      // The answer scheduled the callback. Settle and start the next turn
      // before setImmediate can forward it.
      first.resolve();
      await turn;
      await secondStarted.promise;
      bridge.enqueueMidTurnMessage(sessionId, 'unrelated input', client, 'm3');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        handle.agent.extMethodCalls.filter(
          ({ method }) => method === MID_TURN_SEND_NOW_METHOD,
        ),
      ).toEqual([]);
      await handle.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
        sessionId,
      });
      second.resolve();
      await vi.waitFor(() =>
        expect(bridge.getPendingPrompts(sessionId)).toEqual([]),
      );
    } finally {
      resolveContent.mockRestore();
      gate.resolve([]);
      first.resolve();
      second.resolve();
      await bridge.shutdown();
    }
  });

  it.each(['direct promotion', 'ordinary prompt queued first'] as const)(
    'waits for the prompt promoted after a Goal handoff RPC starts (%s)',
    async (order) => {
      const first = deferred<void>();
      const ordinary = deferred<void>();
      const ordinaryStarted = deferred<void>();
      const promoted = deferred<void>();
      const promotedStarted = deferred<void>();
      const handle = makeChannel({
        promptImpl: async (req) => {
          const text = (req.prompt[0] as { text?: string }).text;
          if (text === 'work') {
            await first.promise;
          } else if (text === 'ordinary') {
            ordinaryStarted.resolve();
            await ordinary.promise;
          } else {
            promotedStarted.resolve();
            await promoted.promise;
          }
          return { stopReason: 'end_turn' };
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const { sessionId, clientId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const turn = bridge.sendPrompt(sessionId, {
          sessionId,
          prompt: [{ type: 'text', text: 'work' }],
        });
        await vi.waitFor(() =>
          expect(handle.agent.promptCalls).toHaveLength(1),
        );
        bridge.enqueueMidTurnMessage(
          sessionId,
          'correction',
          { clientId },
          'm1',
        );
        const settled = vi.fn();
        const wait = handle.agentConnection
          .extMethod(MID_TURN_GOAL_HANDOFF_METHOD, { sessionId })
          .then(settled);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const queued =
          order === 'ordinary prompt queued first'
            ? bridge.sendPrompt(sessionId, {
                sessionId,
                prompt: [{ type: 'text', text: 'ordinary' }],
              })
            : undefined;
        first.resolve();
        await turn;
        if (queued) {
          await ordinaryStarted.promise;
          expect(settled).not.toHaveBeenCalled();
          ordinary.resolve();
          await queued;
        }
        await promotedStarted.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        promoted.resolve();
        await wait;
        expect(settled).toHaveBeenCalledOnce();
      } finally {
        first.resolve();
        ordinary.resolve();
        promoted.resolve();
        await bridge.shutdown();
      }
    },
  );

  it('settles a Goal handoff withdrawn during attachment resolution', async () => {
    const reading = deferred<void>();
    const attachments = deferred<ContentBlock[]>();
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const resolveContent = vi.spyOn(
      SessionAttachmentStore.prototype,
      'resolveContent',
    );
    try {
      const { sessionId, clientId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
      });
      bridge.enqueueMidTurnMessage(sessionId, 'correction', { clientId }, 'm1');
      resolveContent.mockImplementationOnce(() => {
        reading.resolve();
        return attachments.promise;
      });
      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId,
        source: 'goal',
        reason: 'cancelled',
        promptId: `${sessionId}########1`,
      });
      await reading.promise;
      const wait = handle.agentConnection.extMethod(
        MID_TURN_GOAL_HANDOFF_METHOD,
        { sessionId },
      );
      expect(
        bridge.removeMidTurnMessage(sessionId, 'm1', { clientId }),
      ).toEqual({
        removed: true,
      });
      attachments.resolve([{ type: 'text', text: 'correction' }]);
      await wait;
      expect(handle.agent.promptCalls).toEqual([]);
    } finally {
      resolveContent.mockRestore();
      attachments.resolve([]);
      await bridge.shutdown();
    }
  });

  it('cancels an approval a turn the child ended left open', async () => {
    let permission: Promise<unknown> | undefined;
    const asked = deferred<void>();
    const handle = makeChannel({
      promptImpl: async (req: PromptRequest) => {
        // A send-now interrupt ends the turn from inside the child, which
        // stops waiting on its approval request.
        permission = handle.agentConnection.requestPermission({
          sessionId: req.sessionId,
          toolCall: { toolCallId: 'write-1', title: 'write' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        });
        await asked.promise;
        return { stopReason: 'cancelled' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const events: BridgeEvent[] = [];
    const collection = (async () => {
      for await (const event of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      }))
        events.push(event);
    })();
    try {
      const turn = bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'work' }],
      });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === 'permission_request')).toBe(true),
      );
      asked.resolve();
      await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' });
      await expect(permission).resolves.toMatchObject({
        outcome: { outcome: 'cancelled' },
      });
    } finally {
      abort.abort();
      await collection.catch(() => {});
      await bridge.shutdown();
    }
  });

  it('logs a send-now request an older agent rejects and keeps the queue', async () => {
    const firstTurn = deferred<void>();
    const handle = makeChannel({
      promptImpl: async (req: PromptRequest) => {
        if ((req.prompt[0] as { text?: string }).text === 'work') {
          await firstTurn.promise;
        }
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: (method) => {
        if (method === MID_TURN_SEND_NOW_METHOD) {
          throw RequestError.methodNotFound(method);
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = bridge.sendPrompt(session.sessionId, {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'work' }],
    });
    await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
    const client = { clientId: session.clientId };
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'steer',
        client,
        'typed-1',
      );
      // Advisory: the answer does not wait for the agent.
      expect(bridge.sendMidTurnMessagesNow(session.sessionId, client)).toEqual({
        requested: true,
      });
      await vi.waitFor(() =>
        expect(stderrSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            `[mid-turn] session=${JSON.stringify(session.sessionId)} send-now request failed`,
          ),
        ),
      );
      // The message still waits for the tool boundary.
      await expect(
        handle.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
          sessionId: session.sessionId,
        }),
      ).resolves.toMatchObject({ messages: ['steer'] });
    } finally {
      stderrSpy.mockRestore();
    }

    firstTurn.resolve();
    await turn;
    await bridge.shutdown();
  });

  it('rejects admission while the session is closing', async () => {
    const closeStarted = deferred<void>();
    const closeGate = deferred<Record<string, unknown>>();
    const handle = makeChannel({
      extMethodImpl: async (method) => {
        if (method !== 'qwen/control/session/close') return {};
        closeStarted.resolve();
        return closeGate.promise;
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const close = bridge.closeSession(session.sessionId);
    await closeStarted.promise;
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'too late',
        { clientId: session.clientId },
        'closing-message',
      ),
    ).toEqual({ accepted: false });

    closeGate.resolve({});
    await close;
    await bridge.shutdown();
  });

  it('never promotes a queued mid-turn message once the session is closing', async () => {
    const releases: Array<() => void> = [];
    const closeStarted = deferred<void>();
    const closeGate = deferred<Record<string, unknown>>();
    const handle = makeChannel({
      promptImpl: async () => {
        await new Promise<void>((r) => {
          releases.push(r);
        });
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (method) => {
        if (method !== 'qwen/control/session/close') return {};
        closeStarted.resolve();
        return closeGate.promise;
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const send = bridge
      .sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'occupy the turn' }],
        },
        undefined,
        { clientId: session.clientId },
      )
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    const admission = bridge.enqueueMidTurnMessage(
      session.sessionId,
      'queued behind the turn',
      { clientId: session.clientId },
      'closing-queued',
      { rejectIfIdle: true },
    );
    expect(admission).toEqual({ accepted: true, messageId: 'closing-queued' });

    const close = bridge.closeSession(session.sessionId);
    await closeStarted.promise;
    // The turn settles while the session is closing: nothing the queue still
    // holds may be promoted into the FIFO.
    releases[0]!();
    await send;
    await new Promise((r) => setTimeout(r, 10));

    expect(releases).toHaveLength(1);
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]);
    // The message stays queued (the teardown will discard it): a promotion
    // attempt would splice it and the closing sendPrompt gate would drop it,
    // vanishing it from every ring.
    expect(bridge.getMidTurnMessages(session.sessionId)).toEqual({
      messages: [
        expect.objectContaining({
          messageId: 'closing-queued',
          text: 'queued behind the turn',
        }),
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });

    closeGate.resolve({});
    await close;
    await bridge.shutdown();
  });

  it('promotes a stable-id request that reaches an idle session', async () => {
    const { factory, release } = hangingPromptFactory();
    const bridge = makeBridge({ channelFactory: factory });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'late request',
        { clientId: session.clientId },
        'client-mid-late',
      ),
    ).toEqual({ accepted: true, messageId: 'client-mid-late' });
    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'late request',
        { clientId: session.clientId },
        'client-mid-late',
      ),
    ).toEqual({
      accepted: true,
      messageId: 'client-mid-late',
      duplicate: true,
    });
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([
      expect.objectContaining({
        promptId: 'client-mid-late',
        text: 'late request',
      }),
    ]);

    await new Promise((r) => setTimeout(r, 10));
    release();
    await vi.waitFor(() =>
      expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
    );
    await bridge.shutdown();
  });
});
