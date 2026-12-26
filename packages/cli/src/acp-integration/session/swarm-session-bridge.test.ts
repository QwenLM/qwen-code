/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';

vi.mock('@qwen-code/qwen-code-core/tools/swarm-activation.js', () => ({
  SwarmActivation: {
    maybeReactivateOnResume: vi.fn().mockResolvedValue({
      activated: false,
      reason: 'no_persisted_swarm',
      manager: null,
      toolsRegistered: [],
    }),
  },
}));
vi.mock('@qwen-code/qwen-code-core/agents/swarm/types.js', () => ({
  SwarmEventType: {
    SWARM_UPDATED: 'swarm_updated',
    SWARM_APPROVAL_REQUEST: 'swarm_approval_request',
    SWARM_COORDINATOR_WAKE: 'swarm_coordinator_wake',
    SWARM_MEMBER_STATE_CHANGE: 'swarm_member_state_change',
    SWARM_BOARD_MESSAGE: 'swarm_board_message',
  },
}));

import {
  SwarmEventType,
  type SwarmCoordinatorWakeEvent,
  type SwarmEventMap,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { SwarmManager } from '@qwen-code/qwen-code-core/agents/swarm/swarm-manager.js';
import {
  bindSwarmManagerToSession,
  buildSwarmWakeNotification,
  coalescePendingSwarmWake,
  emitSwarmUpdatedExtNotification,
  routeSwarmApprovalRequest,
  SwarmSessionController,
  type SwarmManagerEventSource,
  type SwarmWakeQueueEntry,
} from './swarm-session-bridge.js';

const mkWake = (
  swarmId: string,
  latestSeq: number,
  fromAgents: string[],
): SwarmCoordinatorWakeEvent => ({
  swarmId,
  sessionId: 'sess-1',
  latestSeq,
  unreadCount: 1,
  fromAgents,
  reason: 'mention',
  summary: `s${latestSeq}`,
  ts: latestSeq * 1000,
});

describe('swarm-session-bridge', () => {
  it('builds kind:peer wake notification and coalesces bursts per swarm', () => {
    const first = buildSwarmWakeNotification(mkWake('sw-1', 3, ['worker-a']));
    expect(first).toMatchObject({
      kind: 'peer',
      taskId: 'swarm:sw-1:3:mention',
    });
    const queue: SwarmWakeQueueEntry[] = [first];
    expect(
      coalescePendingSwarmWake(queue, mkWake('sw-1', 5, ['verifier'])),
    ).toBe(true);
    expect(queue).toHaveLength(1);
    expect(queue[0].taskId).toBe('swarm:sw-1:3:mention');
    expect(queue[0].swarmWake).toMatchObject({
      latestSeq: 5,
      fromAgents: ['worker-a', 'verifier'],
    });
    expect(
      coalescePendingSwarmWake(queue, mkWake('sw-2', 1, ['worker-b'])),
    ).toBe(false);
  });

  it('gives a stall wake at an already-delivered head its own taskId', () => {
    const mention = buildSwarmWakeNotification(
      mkWake('sw-1', 12, ['worker-a']),
    );
    const stall = buildSwarmWakeNotification({
      ...mkWake('sw-1', 12, []),
      reason: 'stall',
    });
    // The queue dedupes on taskId, so a reused id is accepted without ever
    // reaching the coordinator.
    expect(mention.taskId).toBe('swarm:sw-1:12:mention');
    expect(stall.taskId).toBe('swarm:sw-1:12:stall');
  });

  it('routes SWARM_APPROVAL_REQUEST strictly to owning session and cancels on error', async () => {
    const requestPermissionQueued = vi.fn().mockResolvedValue({
      outcome: {
        outcome: 'selected',
        optionId: ToolConfirmationOutcome.ProceedOnce,
      },
    });
    const respond = vi.fn().mockResolvedValue(undefined);
    const deps = {
      sessionId: 'sess-1',
      configSessionId: 'sess-1',
      signal: new AbortController().signal,
      resolveToolMetadata: () => ({
        title: 'Write file',
        kind: 'edit' as const,
      }),
      toPermissionOptions: () => [
        {
          optionId: ToolConfirmationOutcome.ProceedOnce,
          name: 'Allow',
          kind: 'allow_once' as const,
        },
      ],
      buildPermissionRequestContent: () => [],
      resolvePermissionOutcome: () => ({
        outcome: ToolConfirmationOutcome.ProceedOnce,
      }),
      requestPermissionQueued,
      finishApprovalToolCall: vi.fn().mockResolvedValue(undefined),
      logError: vi.fn(),
    };
    const mkReq = (sessionId: string, callId: string, resp = respond) => ({
      swarmId: 'sw-1',
      sessionId,
      memberName: 'worker-a',
      memberColor: 'cyan',
      agentId: 'agent-a',
      callId,
      toolName: 'edit',
      toolInput: { file_path: 'a.ts' },
      confirmationDetails: {
        type: 'info' as const,
        title: 'Edit',
        prompt: 'Allow?',
      },
      respond: resp,
      timestamp: 1000,
    });

    await routeSwarmApprovalRequest(mkReq('sess-other', 'c1'), deps);
    expect(requestPermissionQueued).not.toHaveBeenCalled();

    await routeSwarmApprovalRequest(mkReq('sess-1', 'c2'), deps);
    const sent = requestPermissionQueued.mock.calls[0][0];
    expect(sent.toolCall.title).toBe('[worker-a] Write file');
    expect(sent.toolCall._meta).toMatchObject({
      swarmApproval: true,
      swarmId: 'sw-1',
      swarmMemberName: 'worker-a',
    });
    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.ProceedOnce, {
      answers: undefined,
    });

    // The worker reads its answer out of the respond payload, so an answered
    // ask_user_question must forward the answers and not only the outcome.
    const answerRespond = vi.fn().mockResolvedValue(undefined);
    await routeSwarmApprovalRequest(mkReq('sess-1', 'c4', answerRespond), {
      ...deps,
      resolvePermissionOutcome: () => ({
        outcome: ToolConfirmationOutcome.ProceedOnce,
        answers: { '0': 'yes' },
      }),
    });
    expect(answerRespond).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      { answers: { '0': 'yes' } },
    );

    const respondFail = vi.fn().mockResolvedValue(undefined);
    requestPermissionQueued.mockRejectedValueOnce(new Error('channel closed'));
    await routeSwarmApprovalRequest(mkReq('sess-1', 'c3', respondFail), deps);
    expect(respondFail).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
  });

  it('binds swarm_updated, approval, and coordinator wake and unbinds via off()', () => {
    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const wakeListeners = new Set<(e: SwarmCoordinatorWakeEvent) => void>();
    const manager: SwarmManagerEventSource = {
      getSwarmId: () => 'sw-1',
      on<E extends keyof SwarmEventMap>(
        e: E,
        fn: (p: SwarmEventMap[E]) => void,
      ) {
        const set = listeners.get(e) ?? new Set();
        set.add(fn as (p: unknown) => void);
        listeners.set(e, set);
      },
      off<E extends keyof SwarmEventMap>(
        e: E,
        fn: (p: SwarmEventMap[E]) => void,
      ) {
        listeners.get(e)?.delete(fn as (p: unknown) => void);
      },
      onCoordinatorWake: (cb) => {
        wakeListeners.add(cb);
        return () => wakeListeners.delete(cb);
      },
    };
    const extNotification = vi.fn().mockResolvedValue(undefined);
    const onCoordinatorWake = vi.fn();
    const onApprovalRequest = vi.fn();
    const unbind = bindSwarmManagerToSession(manager, {
      sessionId: 'sess-1',
      isDisposed: () => false,
      sendSwarmUpdatedNotification: (p) =>
        emitSwarmUpdatedExtNotification({ extNotification }, p),
      onApprovalRequest,
      onCoordinatorWake,
    });

    for (const fn of listeners.get(SwarmEventType.SWARM_UPDATED) ?? []) {
      fn({
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        head: 2,
        revision: 3,
        reason: 'board',
        ts: 1,
      });
    }
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.swarmUpdated,
      {
        sessionId: 'sess-1',
        swarmId: 'sw-1',
        head: 2,
        revision: 3,
      },
    );
    for (const fn of wakeListeners) fn(mkWake('sw-1', 2, ['w1']));
    expect(onCoordinatorWake).toHaveBeenCalledOnce();

    // Counted before unbind and with the raw manager event dispatched, so
    // retargeting the approval subscription to another event type fails here.
    const approvalListeners = listeners.get(
      SwarmEventType.SWARM_APPROVAL_REQUEST,
    );
    expect(approvalListeners?.size).toBe(1);
    const approvalEvent = { swarmId: 'sw-1', sessionId: 'sess-1' };
    for (const fn of approvalListeners ?? []) fn(approvalEvent);
    expect(onApprovalRequest).toHaveBeenCalledWith(approvalEvent);

    unbind();
    expect(listeners.get(SwarmEventType.SWARM_UPDATED)?.size).toBe(0);
    expect(listeners.get(SwarmEventType.SWARM_APPROVAL_REQUEST)?.size).toBe(0);
    expect(wakeListeners.size).toBe(0);
  });
});

describe('SwarmSessionController', () => {
  it('answers a worker approval with Cancel once the session is closing', async () => {
    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const manager = {
      getSwarmId: () => 'sw-1',
      on(event: string, fn: (p: unknown) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      off(event: string, fn: (p: unknown) => void) {
        listeners.get(event)?.delete(fn);
      },
    } as unknown as SwarmManager;
    const config = {
      getSessionId: () => 'sess-1',
      getSwarmManager: () => manager,
    } as unknown as Config;

    let closing = false;
    const controller = new SwarmSessionController(
      {
        sessionId: 'sess-1',
        getConfig: () => config,
        enqueueBackgroundNotification: async () => ({ accepted: true }),
      },
      {
        client: {},
        toolCallEmitter: {
          resolveToolMetadata: () => ({ title: 'Write file' }),
        },
        isDisposed: () => closing,
        getQueue: () => [],
        enqueueLocal: () => {},
        kickDrain: () => {},
        requestPermission: vi.fn(),
        finishApproval: vi.fn(),
      },
    );

    // `closing` is set well before the session unbinds the swarm listeners, so
    // an approval arriving in that window must still be answered rather than
    // left parked until swarm teardown aborts it.
    closing = true;
    const respond = vi.fn().mockResolvedValue(undefined);
    const approvalListeners = listeners.get(
      SwarmEventType.SWARM_APPROVAL_REQUEST,
    );
    expect(approvalListeners?.size).toBe(1);
    for (const fn of approvalListeners ?? []) {
      fn({ swarmId: 'sw-1', sessionId: 'sess-1', respond });
    }
    await Promise.resolve();
    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);

    controller.dispose();
    expect(listeners.get(SwarmEventType.SWARM_APPROVAL_REQUEST)?.size).toBe(0);
  });
});
