/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MonitorNotificationMeta,
  MonitorTask,
} from '@qwen-code/qwen-code-core/services/monitorRegistry.js';
import { INTERIM_MONITOR_MIN_TURN_INTERVAL_MS } from '@qwen-code/qwen-code-core/agents/background-notice-policy.js';
import { InterimNoticeGate, queueMonitorNotice } from './monitor-notices.js';
import type { BackgroundNotificationQueueItem } from './Session.js';

const subscription = {
  id: 'mon_sub',
  description: 'new issues',
  droppedLines: 0,
  source: { type: 'mcp_events', server: 'tracker', event: 'created' },
} as MonitorTask;
const monitor = {
  id: 'mon_tail',
  description: 'tail logs',
  droppedLines: 0,
} as MonitorTask;

const meta = (
  monitorId: string,
  status: MonitorNotificationMeta['status'],
  eventCount = 1,
): MonitorNotificationMeta => ({ monitorId, status, eventCount });

function queueOf(...notices: Array<[MonitorTask, MonitorNotificationMeta]>) {
  const queue: BackgroundNotificationQueueItem[] = [];
  const continues = vi.fn(() => true);
  for (const [entry, m] of notices) {
    queueMonitorNotice(
      queue,
      entry,
      {
        displayText: `shown ${m.eventCount}`,
        modelText: `model ${m.eventCount}`,
      },
      m,
      continues,
      (item) => queue.push(item),
    );
  }
  return { queue, continues };
}

describe('queueMonitorNotice', () => {
  it('queues an MCP Events notice and keeps one per subscription, updated in place', () => {
    const { queue } = queueOf(
      [subscription, meta('mon_sub', 'running', 1)],
      [monitor, meta('mon_tail', 'completed')],
      [subscription, meta('mon_sub', 'running', 2)],
    );

    expect(queue.map((item) => [item.taskId, item.status])).toEqual([
      ['mon_sub', 'running'],
      ['mon_tail', 'completed'],
    ]);
    expect(queue[0]).toMatchObject({
      kind: 'monitor',
      displayText: 'shown 2',
      modelText: 'model 2',
      label: 'new issues',
      continuesTodoStopGuardWorkChain: true,
      structured: { description: 'new issues', eventCount: 2 },
    });
  });

  it('drops the pulses of a running monitor and queues its end', () => {
    const { queue, continues } = queueOf(
      [monitor, meta('mon_tail', 'running')],
      [monitor, meta('mon_tail', 'completed')],
    );

    expect(queue.map((item) => item.status)).toEqual(['completed']);
    expect(continues).toHaveBeenCalledTimes(1);
  });

  it('queues the end of a subscription after its pending notice', () => {
    const { queue } = queueOf(
      [subscription, meta('mon_sub', 'running')],
      [subscription, meta('mon_sub', 'completed')],
    );

    expect(queue.map((item) => item.status)).toEqual(['running', 'completed']);
  });
});

describe('InterimNoticeGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const interim = { kind: 'monitor', status: 'running' } as const;

  it('holds an interim notice until the interval since the last one has passed', () => {
    const gate = new InterimNoticeGate();
    const retry = vi.fn();

    expect(gate.holds(interim, retry)).toBe(false);
    expect(gate.holds(interim, retry)).toBe(false);
    gate.started(interim);
    vi.advanceTimersByTime(3_000);
    expect(gate.holds(interim, retry)).toBe(true);
    expect(gate.holds(interim, retry)).toBe(true);

    vi.advanceTimersByTime(INTERIM_MONITOR_MIN_TURN_INTERVAL_MS - 3_001);
    expect(retry).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(gate.holds(interim, retry)).toBe(false);
  });

  it('never holds a terminal notice, and only an interim one starts the interval', () => {
    const gate = new InterimNoticeGate();
    const retry = vi.fn();
    gate.started({ kind: 'monitor', status: 'completed' });
    expect(gate.holds(interim, retry)).toBe(false);
    gate.started(interim);

    expect(gate.holds({ kind: 'monitor', status: 'completed' }, retry)).toBe(
      false,
    );
    expect(gate.holds({ kind: 'agent', status: 'running' }, retry)).toBe(false);
    expect(retry).not.toHaveBeenCalled();
  });
});
