/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MonitorRegistry,
  type MonitorTaskRegistration,
} from './monitorRegistry.js';

function subscriptionTask(
  overrides: Partial<MonitorTaskRegistration> = {},
): MonitorTaskRegistration {
  return {
    monitorId: 'sub-1',
    command: 'MCP events: tracker / issue.created',
    description: 'new issues',
    status: 'running',
    startTime: Date.now(),
    abortController: new AbortController(),
    eventCount: 0,
    lastEventTime: 0,
    maxEvents: 3,
    idleTimeoutMs: 0,
    droppedLines: 0,
    outputFile: '/tmp/sub-1.log',
    source: { type: 'mcp_events', server: 'tracker', event: 'issue.created' },
    ...overrides,
  };
}

describe('MonitorRegistry for tasks that are not shell monitors', () => {
  let registry: MonitorRegistry;
  const notified = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    notified.mockReset();
    registry = new MonitorRegistry();
    registry.setNotificationCallback(notified);
  });

  afterEach(() => {
    registry.abortAll({ notify: false });
    vi.useRealTimers();
  });

  it('tells a status subscriber whether a notice of the cancellation follows', () => {
    const notices: boolean[] = [];
    registry.setStatusChangeCallback((entry) => {
      if (entry?.status === 'cancelled') notices.push(!entry.notified);
    });
    for (const notify of [true, false]) {
      registry.register(subscriptionTask());
      registry.cancel('sub-1', { notify });
    }
    expect(notices).toEqual([true, false]);
    expect(notified).toHaveBeenCalledOnce();
  });

  it('runs no idle timer when idleTimeoutMs is 0', () => {
    const task = registry.register(subscriptionTask());

    expect(task.idleTimer).toBeUndefined();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(task.status).toBe('running');
    expect(notified).not.toHaveBeenCalled();
  });

  it("sends the caller's text as an interim notification and keeps no event line", () => {
    const task = registry.register(subscriptionTask());

    registry.emitNotice('sub-1', 'MCP events "new issues": 2 unread.');

    expect(notified).toHaveBeenCalledTimes(1);
    const [display, model, meta] = notified.mock.calls[0];
    expect(display).toBe('MCP events "new issues": 2 unread.');
    expect(model).toContain(
      '<summary>MCP events &quot;new issues&quot;: 2 unread.</summary>',
    );
    expect(model).not.toContain('<result>');
    expect(meta).toMatchObject({ status: 'running', eventCount: 1 });
    expect(task.recentEvents).toEqual([]);
  });

  it('counts notices toward maxEvents and stops the task at the limit', () => {
    const task = registry.register(subscriptionTask());

    for (let i = 0; i < 3; i++) registry.emitNotice('sub-1', `notice ${i}`);

    expect(task.status).toBe('completed');
    expect(task.error).toBe('Max events reached');
    expect(task.abortController.signal.aborted).toBe(true);
    // Three notices and the terminal notification.
    expect(notified).toHaveBeenCalledTimes(4);
    registry.emitNotice('sub-1', 'late');
    expect(notified).toHaveBeenCalledTimes(4);
  });

  it('keeps the event notification of a shell monitor as it was', () => {
    registry.register(
      subscriptionTask({ monitorId: 'mon-1', source: undefined }),
    );

    registry.emitEvent('mon-1', 'a line');

    const [display, model] = notified.mock.calls[0];
    expect(display).toBe('Monitor "new issues" event #1: a line');
    expect(model).toContain(
      '<summary>Monitor "new issues" emitted event #1.</summary>\n<result>a line</result>\n</task-notification>',
    );
  });
});
