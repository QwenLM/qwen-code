/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  bindSwarmManagerToSession,
  buildSwarmWakeNotification,
  coalescePendingSwarmWake,
  emitSwarmUpdatedExtNotification,
  routeSwarmApprovalRequest,
  type SwarmManagerEventSource,
  type SwarmWakeQueueEntry,
} from './swarm-session-bridge.js';

describe('swarm-session-bridge', () => {
  it('builds a protected kind:peer wake notification and coalesces per-swarm bursts while preserving taskId', () => {
    const first = buildSwarmWakeNotification({
      swarmId: 'sw-1',
      sessionId: 'sess-1',
      latestSeq: 3,
      unreadCount: 1,
      fromAgents: ['worker-a'],
      reason: 'mention',
      summary: 'Parser fix ready',
      ts: 1000,
    });
    expect(first.kind).toBe('peer');
    expect(first.taskId).toBe('swarm:sw-1:3');
    expect(first.modelText).toContain('latest_seq="3"');

    const queue: SwarmWakeQueueEntry[] = [first];
    const coalesced = coalescePendingSwarmWake(queue, {
      swarmId: 'sw-1',
      sessionId: 'sess-1',
      latestSeq: 5,
      unreadCount: 3,
      fromAgents: ['verifier'],
      reason: 'mention',
      summary: 'Tests verified',
      ts: 2000,
    });

    expect(coalesced).toBe(true);
    expect(queue).toHaveLength(1);
    // Persisted delivery record depends on preserving the original taskId.
    expect(queue[0].taskId).toBe('swarm:sw-1:3');
    expect(queue[0].swarmWake?.latestSeq).toBe(5);
    expect(queue[0].swarmWake?.fromAgents).toEqual(['worker-a', 'verifier']);
    expect(queue[0].modelText).toContain('latest_seq="5"');
    expect(queue[0].modelText).toContain('Tests verified');

    // Different swarmId does not coalesce into sw-1.
    const otherCoalesced = coalescePendingSwarmWake(queue, {
      swarmId: 'sw-2',
      sessionId: 'sess-1',
      latestSeq: 1,
      unreadCount: 1,
      fromAgents: ['worker-b'],
      reason: 'all',
      summary: 'Other swarm',
      ts: 3000,
    });
    expect(otherCoalesced).toBe(false);
  });

  it('routes SWARM_APPROVAL_REQUEST strictly to the owning ACP session and resolves Cancel on error', async () => {
    const requestPermissionQueued = vi.fn().mockResolvedValue({
      outcome: {
        outcome: 'selected',
        optionId: ToolConfirmationOutcome.ProceedOnce,
      },
    });
    const finishApprovalToolCall = vi.fn().mockResolvedValue(undefined);
    const respond = vi.fn();

    const makeDeps = (sessionId: string) => ({
      sessionId,
      configSessionId: sessionId,
      signal: new AbortController().signal,
      resolveToolMetadata: () => ({
        title: 'Write file',
        kind: 'edit' as const,
      }),
      toPermissionOptions: () => [
        {
          optionId: ToolConfirmationOutcome.ProceedOnce,
          name: 'Allow once',
          kind: 'allow_once' as const,
        },
        {
          optionId: ToolConfirmationOutcome.Cancel,
          name: 'Cancel',
          kind: 'reject_once' as const,
        },
      ],
      buildPermissionRequestContent: () => [],
      resolvePermissionOutcome: () => ({
        outcome: ToolConfirmationOutcome.ProceedOnce,
      }),
      requestPermissionQueued,
      finishApprovalToolCall,
      logError: vi.fn(),
    });

    // Foreign session approval must be ignored (no cross-session leakage).
    await routeSwarmApprovalRequest(
      {
        swarmId: 'sw-1',
        sessionId: 'sess-other',
        memberName: 'worker-a',
        agentId: 'agent-a',
        callId: 'call-1',
        toolName: 'edit',
        toolInput: { file_path: 'a.ts' },
        confirmationDetails: {
          type: 'info',
          title: 'Edit a.ts',
          prompt: 'Allow?',
          onConfirm: async () => {},
        },
        respond,
        timestamp: 1000,
      },
      makeDeps('sess-1'),
    );
    expect(requestPermissionQueued).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();

    // Owning session routes permission through its own channel with worker badge.
    await routeSwarmApprovalRequest(
      {
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        memberName: 'worker-a',
        memberColor: 'cyan',
        agentId: 'agent-a',
        callId: 'call-2',
        toolName: 'edit',
        toolInput: { file_path: 'a.ts' },
        confirmationDetails: {
          type: 'info',
          title: 'Edit a.ts',
          prompt: 'Allow?',
          onConfirm: async () => {},
        },
        respond,
        timestamp: 1001,
      },
      makeDeps('sess-1'),
    );

    expect(requestPermissionQueued).toHaveBeenCalledOnce();
    const sentParams = requestPermissionQueued.mock.calls[0][0];
    expect(sentParams.sessionId).toBe('sess-1');
    expect(sentParams.toolCall.title).toBe('[worker-a] Write file');
    expect(sentParams.toolCall._meta).toMatchObject({
      swarmApproval: true,
      swarmId: 'sw-1',
      swarmMemberName: 'worker-a',
      swarmMemberColor: 'cyan',
    });
    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.ProceedOnce);
    expect(finishApprovalToolCall).toHaveBeenCalledWith(
      sentParams.toolCall,
      true,
    );

    // Channel failure must still respond Cancel so worker never hangs.
    const respondFail = vi.fn();
    requestPermissionQueued.mockRejectedValueOnce(new Error('channel closed'));
    await routeSwarmApprovalRequest(
      {
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        memberName: 'worker-a',
        agentId: 'agent-a',
        callId: 'call-3',
        toolName: 'edit',
        toolInput: {},
        confirmationDetails: {
          type: 'info',
          title: 'Edit',
          prompt: 'Allow?',
          onConfirm: async () => {},
        },
        respond: respondFail,
        timestamp: 1002,
      },
      makeDeps('sess-1'),
    );
    expect(respondFail).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
  });

  it('binds swarm_updated, swarm_approval_request, and coordinator wake and unbinds cleanly via off()', () => {
    type FullSwarmEventMap = {
      swarm_updated: {
        swarmId: string;
        sessionId: string;
        head: number;
        revision: number;
        reason:
          | 'board'
          | 'member'
          | 'plan'
          | 'title'
          | 'approval'
          | 'lifecycle';
        ts: number;
      };
      swarm_approval_request: Parameters<
        Parameters<typeof bindSwarmManagerToSession>[1]['onApprovalRequest']
      >[0];
      swarm_coordinator_wake: {
        swarmId: string;
        sessionId: string;
        latestSeq: number;
        unreadCount: number;
        fromAgents: string[];
        reason: 'mention' | 'all' | 'board' | 'stall';
        summary: string;
        ts: number;
      };
      swarm_board_message: { seq: number };
    };
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const wakeListeners = new Set<(event: unknown) => void>();
    const concreteManager = {
      getSwarmId: () => 'sw-1',
      on<E extends keyof FullSwarmEventMap>(
        event: E,
        fn: (payload: FullSwarmEventMap[E]) => void,
      ): void {
        const set = listeners.get(event) ?? new Set();
        set.add(fn as (payload: unknown) => void);
        listeners.set(event, set);
      },
      off<E extends keyof FullSwarmEventMap>(
        event: E,
        fn: (payload: FullSwarmEventMap[E]) => void,
      ): void {
        listeners.get(event)?.delete(fn as (payload: unknown) => void);
      },
      onCoordinatorWake: (cb: (event: unknown) => void) => {
        wakeListeners.add(cb);
        return () => wakeListeners.delete(cb);
      },
    };
    const manager: SwarmManagerEventSource = concreteManager;

    const extNotification = vi.fn().mockResolvedValue(undefined);
    const onApprovalRequest = vi.fn();
    const onCoordinatorWake = vi.fn();

    const unbind = bindSwarmManagerToSession(manager, {
      sessionId: 'sess-1',
      isDisposed: () => false,
      sendSwarmUpdatedNotification: (payload) =>
        emitSwarmUpdatedExtNotification({ extNotification }, payload),
      onApprovalRequest,
      onCoordinatorWake,
    });

    for (const fn of listeners.get('swarm_updated') ?? []) {
      fn({
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        head: 2,
        revision: 3,
        reason: 'board',
        ts: 100,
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

    for (const fn of wakeListeners) {
      fn({
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        latestSeq: 2,
        unreadCount: 1,
        fromAgents: ['worker-1'],
        reason: 'mention',
        summary: 'Done',
        ts: 101,
      });
    }
    expect(onCoordinatorWake).toHaveBeenCalledOnce();

    unbind();
    expect(listeners.get('swarm_updated')?.size ?? 0).toBe(0);
    expect(listeners.get('swarm_approval_request')?.size ?? 0).toBe(0);
    expect(wakeListeners.size).toBe(0);
  });
});
