/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { EventEmitter } from 'node:events';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import {
  getLeader,
  unregisterLeader,
  type ForwardedApproval,
} from '@qwen-code/qwen-code-core/agents/team/leaderPermissionBridge.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  coalesceNotificationInQueue,
  formatSwarmCoordinatorWakeNotification,
  isProtectedNotification,
  subscribeSwarmCoordinatorWakes,
  type QueuedNotification,
} from './use-llm-stream-notifications.js';
import { useSwarmApprovals } from './use-swarm-approvals.js';

describe('Swarm Coordinator wake notifications', () => {
  it('marks Swarm wake notifications as protected persisted peer notifications and coalesces per swarm', () => {
    const first = formatSwarmCoordinatorWakeNotification({
      swarmId: 'sw-1',
      sessionId: 'sess-1',
      latestSeq: 3,
      unreadCount: 1,
      fromAgents: ['worker-a'],
      reason: 'mention',
      summary: 'Implemented auth fix',
      ts: 1000,
    });
    expect(first.kind).toBe('peer');
    expect(first.persisted).toBe(true);
    expect(isProtectedNotification(first)).toBe(true);
    expect(
      isProtectedNotification({
        kind: 'peer',
        persisted: false,
        displayText: 'ephemeral',
        modelText: 'ephemeral',
        sendMessageType: SendMessageType.Notification,
      }),
    ).toBe(false);

    const queue: QueuedNotification[] = [first];
    const second = formatSwarmCoordinatorWakeNotification({
      swarmId: 'sw-1',
      sessionId: 'sess-1',
      latestSeq: 5,
      unreadCount: 3,
      fromAgents: ['worker-a', 'verifier'],
      reason: 'mention',
      summary: 'Verified pass',
      ts: 2000,
    });
    expect(coalesceNotificationInQueue(queue, second)).toBe(true);
    expect(queue).toHaveLength(1);
    expect(queue[0]!.displayText).toContain('#5');
    expect(queue[0]!.modelText).toContain('<latest-seq>5</latest-seq>');

    const otherSwarm = formatSwarmCoordinatorWakeNotification({
      swarmId: 'sw-2',
      sessionId: 'sess-1',
      latestSeq: 1,
      unreadCount: 1,
      fromAgents: ['worker-b'],
      reason: 'all',
      summary: 'Other swarm',
      ts: 3000,
    });
    expect(coalesceNotificationInQueue(queue, otherSwarm)).toBe(false);
  });

  it('subscribes coordinator wakes via Config and detaches on unsubscribe', () => {
    let wakeCb: ((event: Record<string, unknown>) => void) | null = null;
    const detach = vi.fn();
    const manager = {
      onCoordinatorWake: (cb: (event: Record<string, unknown>) => void) => {
        wakeCb = cb;
        return detach;
      },
    };
    const config = {
      getSwarmManager: () => manager,
      onSwarmManagerChange: vi.fn(),
    } as unknown as Config;
    const admitted: QueuedNotification[] = [];
    const unsubscribe = subscribeSwarmCoordinatorWakes(config, (item) =>
      admitted.push(item),
    );
    expect(config.onSwarmManagerChange).toHaveBeenCalledWith(
      expect.any(Function),
    );
    wakeCb!({
      swarmId: 'sw-1',
      sessionId: 'sess-1',
      latestSeq: 2,
      unreadCount: 1,
      fromAgents: ['worker-a'],
      reason: 'mention',
      summary: 'Done',
      ts: 1000,
    });
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.kind).toBe('peer');
    unsubscribe();
    expect(detach).toHaveBeenCalled();
    expect(config.onSwarmManagerChange).toHaveBeenLastCalledWith(
      null,
      expect.any(Function),
    );
  });
});

describe('useSwarmApprovals', () => {
  afterEach(() => {
    unregisterLeader();
  });

  it('registers leaderPermissionBridge, badges worker approvals, and resolves respond on confirm', async () => {
    const emitter = new EventEmitter();
    const fakeManager = {
      on: emitter.on.bind(emitter),
      off: emitter.off.bind(emitter),
    };
    const config = {
      getSwarmManager: () => fakeManager,
      onSwarmManagerChange: vi.fn(),
    } as unknown as Config;

    const latestApprovalRef: { current: ForwardedApproval | null } = {
      current: null,
    };

    function Harness() {
      const { currentApproval } = useSwarmApprovals(config);
      latestApprovalRef.current = currentApproval;
      return (
        <Text>{currentApproval ? currentApproval.details.title : 'none'}</Text>
      );
    }

    const { lastFrame, unmount } = render(<Harness />);
    expect(getLeader()).not.toBeNull();
    expect(lastFrame()).toBe('none');

    const respond = vi.fn(async () => {});
    act(() => {
      emitter.emit('swarm_approval_request', {
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        memberName: 'writer-1',
        memberColor: 'cyan',
        agentId: 'a1',
        callId: 'c1',
        toolName: 'run_shell_command',
        toolInput: { command: 'npm test' },
        confirmationDetails: {
          type: 'info',
          title: 'Run shell command',
          prompt: 'npm test',
        },
        respond,
        timestamp: 1000,
      });
    });

    expect(lastFrame()).toBe('[writer-1] Run shell command');
    expect(latestApprovalRef.current?.teammateName).toBe('writer-1');
    expect(latestApprovalRef.current?.teammateColor).toBe('cyan');

    await act(async () => {
      await latestApprovalRef.current!.details.onConfirm(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });

    expect(respond).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
    expect(lastFrame()).toBe('none');

    unmount();
    expect(getLeader()).toBeNull();
  });
});
