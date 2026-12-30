/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { ContentBlock, PromptResponse } from '@agentclientprotocol/sdk';
import type { BridgeEvent } from './eventBus.js';
import {
  MID_TURN_SEND_NOW_METHOD,
  MID_TURN_QUEUE_DRAIN_METHOD,
} from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { deferred } from './internal/bridge-test-helpers.js';
import { SessionAttachmentStore } from './session/sessionAttachments.js';

describe('createAcpSessionBridge — mid-turn message queue (goal handoff)', () => {
  /**
   * A Goal turn runs inside the child via `prompt()` directly, so the bridge
   * never sees a `session/prompt` RPC for it and `pendingPromptCount` stays 0
   * for its whole duration. The child still drains this queue between tool
   * batches, so the session is busy: without the `goalTurnActive` check every
   * mid-turn insert during a Goal turn would be refused as idle — while the
   * client enables the affordance precisely because a Goal turn is non-idle.
   */
  it('accepts a rejectIfIdle insert while a child-driven Goal turn runs', async () => {
    const handle = makeChannel({});
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    await handle.agentConnection.extNotification('_qwencode/start_turn', {
      sessionId: session.sessionId,
      source: 'goal',
    });

    expect(
      bridge.enqueueMidTurnMessage(
        session.sessionId,
        'insert me',
        { clientId: session.clientId },
        'goal-insert',
        { rejectIfIdle: true },
      ),
    ).toEqual({ accepted: true, messageId: 'goal-insert' });
    // Queued for the child's drain, NOT promoted into a prompt of its own.
    expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]);
    expect(
      bridge.getMidTurnMessages(session.sessionId, {
        clientId: session.clientId,
      }).messages,
    ).toEqual([
      expect.objectContaining({ messageId: 'goal-insert', text: 'insert me' }),
    ]);

    await bridge.shutdown();
  });

  it.each([
    { label: 'valid', reason: 'end_turn' },
    { label: 'empty', reason: '' },
    { label: 'oversized', reason: 'x'.repeat(129) },
  ])(
    'promotes what the ending Goal turn never drained ($label reason)',
    async ({ reason }) => {
      const response = deferred<PromptResponse>();
      const handle = makeChannel({ promptImpl: () => response.promise });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

        await handle.agentConnection.extNotification('_qwencode/start_turn', {
          sessionId: session.sessionId,
          source: 'goal',
        });
        expect(
          bridge.enqueueMidTurnMessage(
            session.sessionId,
            'never drained',
            { clientId: session.clientId },
            'goal-undrained',
            { rejectIfIdle: true },
          ),
        ).toEqual({ accepted: true, messageId: 'goal-undrained' });
        expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]);
        expect(handle.agent.promptCalls).toHaveLength(0);

        // A Goal turn owns no prompt slot, so its end is the only signal that can
        // settle what its last drain missed, even if the reason is malformed.
        await handle.agentConnection.extNotification('_qwencode/end_turn', {
          sessionId: session.sessionId,
          reason,
          source: 'goal',
          promptId: `${session.sessionId}########1`,
        });

        await vi.waitFor(() => {
          expect(bridge.getPendingPrompts(session.sessionId)).toEqual([
            expect.objectContaining({
              promptId: 'goal-undrained',
              text: 'never drained',
            }),
          ]);
          expect(handle.agent.promptCalls).toHaveLength(1);
        });
        expect(
          bridge.getMidTurnMessages(session.sessionId, {
            clientId: session.clientId,
          }).messages,
        ).toEqual([]);

        response.resolve({ stopReason: 'end_turn' });
        await vi.waitFor(() =>
          expect(bridge.getPendingPrompts(session.sessionId)).toEqual([]),
        );
      } finally {
        response.resolve({ stopReason: 'end_turn' });
        await bridge.shutdown();
      }
    },
  );

  it('clears an autonomous Goal approval when Send now promotes queued input', async () => {
    const turnId = 'goal-turn';
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === MID_TURN_SEND_NOW_METHOD) {
          await handle.agentConnection.extNotification('_qwencode/end_turn', {
            sessionId: params['sessionId'],
            source: 'goal',
            reason: 'cancelled',
            promptId: `${params['sessionId']}########1`,
            turnId,
          });
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId, clientId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
        turnId,
      });
      const permission = handle.agentConnection
        .requestPermission({
          sessionId,
          toolCall: { toolCallId: 'goal-write', title: 'write' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          _meta: { goalTurnId: turnId },
        })
        .catch(() => undefined);
      await vi.waitFor(() =>
        expect(bridge.getSessionPendingPermissionIds(sessionId)).toHaveLength(
          1,
        ),
      );
      expect(
        bridge.enqueueMidTurnMessage(
          sessionId,
          'change course',
          { clientId },
          'goal-follow-up',
          { rejectIfIdle: true },
        ),
      ).toEqual({ accepted: true, messageId: 'goal-follow-up' });
      expect(bridge.sendMidTurnMessagesNow(sessionId, { clientId })).toEqual({
        requested: true,
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      expect(handle.agent.promptCalls[0]?.prompt).toEqual([
        { type: 'text', text: 'change course' },
      ]);
      expect(bridge.getSessionPendingPermissionIds(sessionId)).toEqual([]);
      await expect(permission).resolves.toMatchObject({
        outcome: { outcome: 'cancelled' },
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it.each(['RPC', 'guarded RPC', 'newer Goal'] as const)(
    'clears the lost Goal approval on %s',
    async (replacement) => {
      const handle = makeChannel();
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const { sessionId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const startGoal = (turnId: string) =>
          handle.agentConnection.extNotification('_qwencode/start_turn', {
            sessionId,
            source: 'goal',
            turnId,
          });
        const ask = (turnId: string, callId: string) =>
          handle.agentConnection.requestPermission({
            sessionId,
            toolCall: { toolCallId: callId, title: 'write' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
            _meta: { goalTurnId: turnId },
          });
        await startGoal('lost-goal');
        const oldApproval = ask('lost-goal', 'old-write');
        const pendingIds = () =>
          bridge.getSessionPendingPermissionIds(sessionId);
        await vi.waitFor(() => expect(pendingIds()).toHaveLength(1));

        if (replacement !== 'newer Goal') {
          const assertCanDispatch =
            replacement === 'guarded RPC' ? vi.fn() : undefined;
          await bridge.sendPrompt(
            sessionId,
            { sessionId, prompt: [{ type: 'text', text: 'continue' }] },
            undefined,
            { assertCanDispatch },
          );
          if (assertCanDispatch)
            expect(assertCanDispatch).toHaveBeenCalledTimes(2);
        } else {
          await startGoal('new-goal');
        }
        expect(pendingIds()).toEqual([]);
        await expect(oldApproval).resolves.toMatchObject({
          outcome: { outcome: 'cancelled' },
        });

        const lateApproval = vi.fn();
        void ask('lost-goal', 'late-write').then(lateApproval);
        await vi.waitFor(() =>
          expect(lateApproval).toHaveBeenCalledWith(
            expect.objectContaining({ outcome: { outcome: 'cancelled' } }),
          ),
        );
        expect(pendingIds()).toEqual([]);

        if (replacement === 'newer Goal') {
          const newApproval = ask('new-goal', 'new-write');
          await vi.waitFor(() => expect(pendingIds()).toHaveLength(1));
          const activeIds = pendingIds();
          await startGoal('new-goal');
          await handle.agentConnection.extNotification('_qwencode/end_turn', {
            sessionId,
            source: 'goal',
            reason: 'cancelled',
            promptId: 'old-prompt',
            turnId: 'lost-goal',
          });
          expect(pendingIds()).toEqual(activeIds);
          await handle.agentConnection.extNotification('_qwencode/end_turn', {
            sessionId,
            source: 'goal',
            reason: 'cancelled',
            promptId: 'new-prompt',
            turnId: 'new-goal',
          });
          await expect(newApproval).resolves.toMatchObject({
            outcome: { outcome: 'cancelled' },
          });
        }
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('keeps the running Goal queue and approvals when a guarded prompt never reaches ACP', async () => {
    const sentNow = vi.fn();
    const handle = makeChannel({
      extMethodImpl: async (method) => {
        if (method === MID_TURN_SEND_NOW_METHOD) sentNow();
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const reading = deferred<void>();
    const attachments = deferred<ContentBlock[]>();
    const resolveContent = vi.spyOn(
      SessionAttachmentStore.prototype,
      'resolveContent',
    );
    try {
      const { sessionId, clientId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const goalTurnId = 'live-goal';
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
        turnId: goalTurnId,
      });
      const ask = (toolCallId: string) =>
        handle.agentConnection.requestPermission({
          sessionId,
          toolCall: { toolCallId, title: 'write' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          _meta: { goalTurnId },
        });
      const pendingIds = () => bridge.getSessionPendingPermissionIds(sessionId);
      const allow = {
        outcome: { outcome: 'selected', optionId: 'allow' },
      } as const;
      const existingApproval = ask('before');
      await vi.waitFor(() => expect(pendingIds()).toHaveLength(1));
      const [existingId] = pendingIds();
      bridge.enqueueMidTurnMessage(sessionId, 'draining', { clientId }, 'slow');
      resolveContent.mockImplementationOnce(() => {
        reading.resolve();
        return attachments.promise;
      });
      const drain = handle.agentConnection.extMethod(
        MID_TURN_QUEUE_DRAIN_METHOD,
        {
          sessionId,
        },
      );
      await reading.promise;
      expect(
        bridge.enqueueMidTurnMessage(
          sessionId,
          'still queued',
          { clientId },
          'goal-input',
          { rejectIfIdle: true },
        ),
      ).toEqual({ accepted: true, messageId: 'goal-input' });

      const request = vi.fn(() =>
        bridge.sendMidTurnMessagesNow(sessionId, { clientId }),
      );
      const assertCanDispatch = vi
        .fn()
        .mockImplementationOnce(() => queueMicrotask(request))
        .mockImplementation(() => {
          throw new Error('Dispatch revoked before the ACP write');
        });
      await expect(
        bridge.sendPrompt(
          sessionId,
          { sessionId, prompt: [{ type: 'text', text: 'continue' }] },
          undefined,
          { assertCanDispatch },
        ),
      ).rejects.toThrow('Dispatch revoked before the ACP write');
      expect(assertCanDispatch).toHaveBeenCalledTimes(2);
      expect(request).toHaveReturnedWith({ requested: true });
      expect(sentNow).not.toHaveBeenCalled();
      expect(handle.agent.promptCalls).toEqual([]);
      expect(bridge.getSessionSummary(sessionId)?.hasActivePrompt).toBe(true);
      expect(
        bridge.getMidTurnMessages(sessionId, { clientId }).messages,
      ).toEqual([
        expect.objectContaining({
          messageId: 'goal-input',
          text: 'still queued',
        }),
      ]);
      expect(pendingIds()).toEqual([existingId]);
      expect(bridge.respondToPermission(existingId!, allow)).toBe(true);
      await expect(existingApproval).resolves.toMatchObject(allow);

      const laterApproval = ask('after');
      await vi.waitFor(() => expect(pendingIds()).toHaveLength(1));
      expect(bridge.respondToPermission(pendingIds()[0]!, allow)).toBe(true);
      await expect(laterApproval).resolves.toMatchObject(allow);
      attachments.resolve([]);
      await expect(drain).resolves.toMatchObject({ messages: ['draining'] });
      await vi.waitFor(() => expect(sentNow).toHaveBeenCalledOnce());
    } finally {
      resolveContent.mockRestore();
      attachments.resolve([]);
      await bridge.shutdown();
    }
  });

  it('promotes Goal input when the Goal ends before a refused guarded prompt settles', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const started = deferred<void>();
    const attachments = deferred<ContentBlock[]>();
    const resolveContent = vi.spyOn(
      SessionAttachmentStore.prototype,
      'resolveContent',
    );
    try {
      const { sessionId, clientId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const turnId = 'finishing-goal';
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
        turnId,
      });
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId)?.hasActivePrompt).toBe(true),
      );
      bridge.enqueueMidTurnMessage(sessionId, 'undrained', { clientId }, 'm1');
      resolveContent.mockImplementationOnce(() => {
        started.resolve();
        return attachments.promise;
      });
      const refused = bridge.sendPrompt(
        sessionId,
        { sessionId, prompt: [{ type: 'text', text: 'refused' }] },
        undefined,
        {
          assertCanDispatch() {
            throw new Error('Dispatch revoked');
          },
        },
      );
      await started.promise;
      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId,
        source: 'goal',
        turnId,
        reason: 'end_turn',
        promptId: `${sessionId}########1`,
      });
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId)?.hasActivePrompt).toBe(
          false,
        ),
      );
      expect(
        bridge.getMidTurnMessages(sessionId, { clientId }).messages,
      ).toHaveLength(1);
      expect(handle.agent.promptCalls).toEqual([]);
      attachments.resolve([]);
      await expect(refused).rejects.toThrow('Dispatch revoked');
      await vi.waitFor(() =>
        expect(handle.agent.promptCalls.map(({ prompt }) => prompt)).toEqual([
          [{ type: 'text', text: 'undrained' }],
        ]),
      );
    } finally {
      resolveContent.mockRestore();
      attachments.resolve([]);
      await bridge.shutdown();
    }
  });

  it('publishes a preempted Goal terminal once and keeps the newer Goal active', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const abort = new AbortController();
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const terminals: BridgeEvent[] = [];
      const collecting = (async () => {
        for await (const event of bridge.subscribeEvents(sessionId, {
          signal: abort.signal,
        })) {
          if (event.type === 'turn_complete' || event.type === 'turn_error')
            terminals.push(event);
        }
      })();
      const startGoal = (turnId: string) =>
        handle.agentConnection.extNotification('_qwencode/start_turn', {
          sessionId,
          source: 'goal',
          turnId,
        });
      const endGoal = (
        turnId: string,
        promptId: string,
        subscriptionQuota?: Record<string, string | number>,
      ) =>
        handle.agentConnection.extNotification('_qwencode/end_turn', {
          sessionId,
          source: 'goal',
          reason: 'cancelled',
          turnId,
          promptId,
          ...(subscriptionQuota ? { subscriptionQuota } : {}),
        });

      await startGoal('preempted');
      await bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'ordinary' }],
      });
      await startGoal('next-goal');
      await endGoal('preempted', 'preempted-prompt');
      await endGoal('preempted', 'preempted-prompt');
      await vi.waitFor(() =>
        expect(terminals).toContainEqual(
          expect.objectContaining({
            promptId: 'preempted-prompt',
            data: expect.objectContaining({ stopReason: 'cancelled' }),
          }),
        ),
      );
      expect(bridge.getSessionSummary(sessionId)?.hasActivePrompt).toBe(true);
      const quota = {
        type: 'subscription_quota',
        memberType: 'plus',
        resetAt: 1800000000,
      };
      await endGoal('next-goal', 'next-goal-prompt', quota);
      await endGoal('next-goal', 'next-goal-prompt', quota);
      await startGoal('invalid');
      await endGoal('invalid', 'invalid-prompt', { type: 'unknown' });
      await vi.waitFor(() =>
        expect(terminals.at(-1)).toMatchObject({
          type: 'turn_complete',
          promptId: 'invalid-prompt',
          data: { stopReason: 'cancelled' },
        }),
      );
      expect(terminals.at(-2)).toMatchObject({
        type: 'turn_error',
        promptId: 'next-goal-prompt',
        data: {
          sessionId,
          subscriptionQuota: quota,
          code: 'goal_subscription_quota',
        },
      });
      await vi.waitFor(() =>
        expect(
          terminals
            .map((event) => event.promptId)
            .filter(
              (id) => id === 'preempted-prompt' || id === 'next-goal-prompt',
            ),
        ).toEqual(['preempted-prompt', 'next-goal-prompt']),
      );
      abort.abort();
      await collecting;
    } finally {
      abort.abort();
      await bridge.shutdown();
    }
  });
});
