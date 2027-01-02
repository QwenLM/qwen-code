/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, MonitorTask } from '@qwen-code/qwen-code-core';
import { describe, expect, it } from 'vitest';
import { buildSessionTasksStatus } from './tasksSnapshot.js';

function monitorTask(overrides: Partial<MonitorTask> = {}): MonitorTask {
  return {
    kind: 'monitor',
    id: 'mon_events',
    monitorId: 'mon_events',
    description: 'watch CI',
    status: 'running',
    startTime: 1_000,
    abortController: new AbortController(),
    outputFile: '/tmp/mon-events.log',
    outputOffset: 0,
    notified: false,
    command: 'gh run watch',
    eventCount: 2,
    lastEventTime: 1_500,
    maxEvents: 100,
    idleTimeoutMs: 300_000,
    droppedLines: 0,
    recentEvents: [
      { at: 1_100, line: 'started' },
      { at: 1_500, line: 'passed' },
    ],
    ...overrides,
  };
}

function serialize(
  monitor: MonitorTask,
  includeMonitorEvents?: boolean,
): Record<string, unknown> {
  const config = {
    getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
    getBackgroundShellRegistry: () => ({ getAll: () => [] }),
    getMonitorRegistry: () => ({ getAll: () => [monitor] }),
    getWorkflowRunRegistry: () => ({ list: () => [] }),
  } as unknown as Config;
  const snapshot = buildSessionTasksStatus(
    'session-1',
    config,
    2_000,
    [],
    includeMonitorEvents === undefined ? {} : { includeMonitorEvents },
  );
  return snapshot.tasks.find(
    (task) => task.kind === 'monitor',
  ) as unknown as Record<string, unknown>;
}

describe('buildSessionTasksStatus monitor recentEvents gate', () => {
  it('omits settled monitor events unless includeMonitorEvents is requested', () => {
    const settled = monitorTask({ status: 'completed', endTime: 2_000 });
    const defaultTask = serialize(settled);
    expect(defaultTask).not.toHaveProperty('recentEvents');

    const optInTask = serialize(settled, true);
    expect(optInTask['recentEvents']).toEqual(settled.recentEvents);
  });

  it('keeps running monitor events in the default snapshot while not copying the source array', () => {
    const running = monitorTask();
    const task = serialize(running);
    expect(task['recentEvents']).toEqual(running.recentEvents);
    expect(task['recentEvents']).not.toBe(running.recentEvents);
  });
});
