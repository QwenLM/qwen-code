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

const mkWake = (swarmId: string, latestSeq: number, fromAgents: string[]) => ({
  swarmId,
  sessionId: 'sess-1',
  latestSeq,
  unreadCount: 1,
  fromAgents,
  reason: 'mention' as const,
  summary: `s${latestSeq}`,
  ts: latestSeq * 1000,
});

describe('Swarm Coordinator wake notifications & approvals', () => {
  afterEach(() => unregisterLeader());

  it('marks Swarm wakes as protected, coalesces per swarm, and detaches Config subscription', () => {
    const first = formatSwarmCoordinatorWakeNotification(
      mkWake('sw-1', 3, ['worker-a']),
    );
    expect(first).toMatchObject({ kind: 'peer', persisted: true });
    expect(isProtectedNotification(first)).toBe(true);
    expect(
      isProtectedNotification({
        kind: 'peer',
        persisted: false,
        displayText: 'x',
        modelText: 'x',
        sendMessageType: SendMessageType.Notification,
      }),
    ).toBe(false);

    const queue: QueuedNotification[] = [first];
    const second = formatSwarmCoordinatorWakeNotification(
      mkWake('sw-1', 5, ['worker-a', 'verifier']),
    );
    expect(coalesceNotificationInQueue(queue, second)).toBe(true);
    expect(queue).toHaveLength(1);
    expect(queue[0]!.displayText).toContain('#5');
    expect(queue[0]!.modelText).toContain('<latest-seq>5</latest-seq>');
    expect(
      coalesceNotificationInQueue(
        queue,
        formatSwarmCoordinatorWakeNotification(mkWake('sw-2', 1, ['worker-b'])),
      ),
    ).toBe(false);

    let wakeCb: ((event: Record<string, unknown>) => void) | null = null;
    const detach = vi.fn();
    const config = {
      getSwarmManager: () => ({
        onCoordinatorWake: (cb: (e: Record<string, unknown>) => void) => {
          wakeCb = cb;
          return detach;
        },
      }),
      onSwarmManagerChange: vi.fn(),
    } as unknown as Config;
    const admitted: QueuedNotification[] = [];
    const unsubscribe = subscribeSwarmCoordinatorWakes(config, (item) =>
      admitted.push(item),
    );
    wakeCb!(mkWake('sw-1', 2, ['worker-a']));
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.kind).toBe('peer');
    unsubscribe();
    expect(detach).toHaveBeenCalled();
    expect(config.onSwarmManagerChange).toHaveBeenLastCalledWith(
      null,
      expect.any(Function),
    );

    // Partial Config test doubles without Swarm methods must not throw on mount/unmount.
    const noopUnsub = subscribeSwarmCoordinatorWakes({} as Config, () => {});
    expect(() => noopUnsub()).not.toThrow();
  });

  it('queues badged worker approvals directly (unaffected by unregisterLeader) and resolves respond', async () => {
    const emitter = new EventEmitter();
    const config = {
      getSwarmManager: () => ({
        on: emitter.on.bind(emitter),
        off: emitter.off.bind(emitter),
      }),
      onSwarmManagerChange: vi.fn(),
    } as unknown as Config;
    const ref: { current: ForwardedApproval | null } = { current: null };
    function Harness() {
      const { currentApproval } = useSwarmApprovals(config);
      ref.current = currentApproval;
      return (
        <Text>{currentApproval ? currentApproval.details.title : 'none'}</Text>
      );
    }

    const { lastFrame, unmount } = render(<Harness />);
    expect(lastFrame()).toBe('none');
    unregisterLeader();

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
    expect(ref.current).toMatchObject({
      teammateName: 'writer-1',
      teammateColor: 'cyan',
    });

    await act(async () => {
      await ref.current!.details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    });
    expect(respond).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
    expect(lastFrame()).toBe('none');
    unmount();
  });
});
