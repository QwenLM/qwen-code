// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionMonitorTaskStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { DaemonAvailabilityContext } from '../../daemon/availability-context';
import type {
  DaemonAvailability,
  DaemonAvailabilityState,
} from '../../daemon/availability';

const { actions, clipboardSpy } = vi.hoisted(() => ({
  actions: {
    getTasks: vi.fn(),
    cancelTask: vi.fn(),
  },
  clipboardSpy: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
}));

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: clipboardSpy,
}));

const { MonitorTaskDetail } = await import('./MonitorTaskDetail');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function makeMonitorTask(
  overrides: Partial<DaemonSessionMonitorTaskStatus> = {},
): DaemonSessionMonitorTaskStatus {
  const now = Date.now();
  return {
    kind: 'monitor',
    id: 'mon-1',
    label: 'Watch CI checks',
    description: 'Watch CI checks',
    status: 'running',
    startTime: now - 45_000,
    runtimeMs: 45_000,
    command: 'gh pr checks 20309 --watch',
    cwd: '/home/user/git/qwen-code',
    pid: 5120,
    eventCount: 12,
    lastEventTime: now - 10_000,
    maxEvents: 100,
    idleTimeoutMs: 300_000,
    droppedLines: 0,
    recentEvents: [
      { at: now - 25_000, line: 'Lint & Static: passed' },
      { at: now - 10_000, line: 'Linux unit shard 1/2: FAILED timeout' },
    ],
    ...overrides,
  };
}

function makeAvailabilityController(initial: DaemonAvailabilityState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const controller: DaemonAvailability = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    assertAvailable: () => {},
    getGeneration: () => 0,
    reportFailure: () => {},
  };
  const setState = (next: DaemonAvailabilityState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return { controller, setState };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mount(
  task: DaemonSessionMonitorTaskStatus,
  opts: {
    language?: WebShellLanguage;
    availability?: DaemonAvailability;
  } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const render = (next: DaemonSessionMonitorTaskStatus) => {
    const inner = (
      <I18nProvider language={opts.language ?? 'en'}>
        <MonitorTaskDetail task={next} />
      </I18nProvider>
    );
    act(() => {
      root.render(
        opts.availability ? (
          <DaemonAvailabilityContext.Provider value={opts.availability}>
            {inner}
          </DaemonAvailabilityContext.Provider>
        ) : (
          inner
        ),
      );
    });
  };
  render(task);
  return { container, render };
}

function findButton(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll('button')).find((button) =>
    button.textContent?.includes(label),
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  actions.getTasks.mockReset();
  actions.cancelTask.mockReset();
  clipboardSpy.mockReset();
  vi.useRealTimers();
});

describe('MonitorTaskDetail enhancements', () => {
  it('polls independently every 3 seconds, respects daemonAvailability, and stops timers once terminal', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    const { controller, setState } = makeAvailabilityController('available');

    const initial = makeMonitorTask();
    const updated: DaemonSessionMonitorTaskStatus = {
      ...initial,
      eventCount: 13,
      runtimeMs: 48_000,
      lastEventTime: t0 + 3_000,
      recentEvents: [
        ...(initial.recentEvents ?? []),
        { at: t0 + 3_000, line: 'Linux unit shard 2/2: passed' },
      ],
    };
    const completed: DaemonSessionMonitorTaskStatus = {
      ...updated,
      status: 'completed',
      endTime: t0 + 6_000,
      exitCode: 0,
    };

    actions.getTasks
      .mockResolvedValueOnce({
        v: 1,
        sessionId: 'session-1',
        now: t0 + 3_000,
        tasks: [updated],
      })
      .mockResolvedValueOnce({
        v: 1,
        sessionId: 'session-1',
        now: t0 + 6_000,
        tasks: [completed],
      });

    const { container } = mount(initial, { availability: controller });
    // Fresh snapshot prop on mount: no synchronous extra getTasks call.
    expect(actions.getTasks).not.toHaveBeenCalled();

    // Smooth 1-second timer advances before the 3s poll.
    expect(container.textContent).toContain('45s');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(container.textContent).toContain('46s');
    expect(actions.getTasks).not.toHaveBeenCalled();

    // At 3s, independent poll runs and updates event stream & quota.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(actions.getTasks).toHaveBeenCalledTimes(1);
    expect(actions.getTasks).toHaveBeenCalledWith({
      silent: true,
      includeMonitorEvents: true,
    });
    expect(container.textContent).toContain('13 / 100');
    expect(container.textContent).toContain('Linux unit shard 2/2: passed');

    // Pause when daemon is unavailable; no poll runs while offline.
    act(() => {
      setState('unavailable');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(actions.getTasks).toHaveBeenCalledTimes(1);

    // Recovering availability triggers an immediate refresh -> terminal -> timers stop.
    await act(async () => {
      setState('available');
      await Promise.resolve();
    });
    expect(actions.getTasks).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-status="completed"]')?.textContent,
    ).toBe('Completed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('displays parity metadata, accessible quota bar, idle countdown, and filterable/copyable event stream', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    clipboardSpy.mockResolvedValue(undefined);

    const task = makeMonitorTask({
      eventCount: 85,
      maxEvents: 100,
      lastEventTime: t0 - 20_000,
      idleTimeoutMs: 120_000,
    });
    const { container } = mount(task);

    // Parity metadata
    expect(container.textContent).toContain('Started');
    expect(container.textContent).toContain('Ended');
    expect(container.textContent).toContain('/home/user/git/qwen-code');
    expect(
      container.querySelector('button[aria-label="Copy Command"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Copy Working dir"]'),
    ).not.toBeNull();

    // Quota progress bar >= 80% uses warning tone and has an accessible name
    const quotaFill = container.querySelector('[data-tone="warning"]');
    expect(quotaFill).not.toBeNull();
    expect(
      container.querySelector('[role="progressbar"][aria-label="Event quota"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('85 / 100 (85%)');

    // Idle timeout countdown: 120s - 20s = 100s = 1m 40s left
    expect(
      container.querySelector('[data-monitor-idle-countdown="true"]')
        ?.textContent,
    ).toContain('1m 40s left');

    // Filter events with highlight
    const filterInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter events…"]',
    );
    expect(filterInput).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(filterInput, 'failed');
      filterInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('1/2 events');
    const mark = container.querySelector('mark');
    expect(mark?.textContent).toBe('FAILED');

    const eventsRegion = container.querySelector(
      '[role="region"][aria-label="Recent events"]',
    );
    expect(eventsRegion).not.toBeNull();
    expect(eventsRegion?.getAttribute('tabindex')).toBe('0');

    // Copy filtered events
    const copyBtn = findButton(container, 'Copy events');
    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    expect(clipboardSpy.mock.calls[0]![0]).toContain('FAILED timeout');
    expect(clipboardSpy.mock.calls[0]![0]).not.toContain('Lint & Static');
  });

  it('computes the idle countdown from daemon timestamps rather than browser/daemon clock difference', () => {
    vi.useFakeTimers();
    const daemonNow = 1_700_000_000_000;
    // Browser clock is offset one hour ahead of the daemon clock.
    vi.setSystemTime(daemonNow + 3_600_000);
    const task = makeMonitorTask({
      startTime: daemonNow - 45_000,
      runtimeMs: 45_000,
      eventCount: 12,
      lastEventTime: daemonNow - 20_000,
      maxEvents: 100,
      idleTimeoutMs: 120_000,
    });
    const { container } = mount(task);
    expect(
      container.querySelector('[data-monitor-idle-countdown="true"]')
        ?.textContent,
    ).toContain('1m 40s left');
  });

  it('degrades gracefully when connected to an older daemon without recentEvents and localizes in zh-CN', () => {
    const legacyTask = makeMonitorTask({
      eventCount: 5,
      recentEvents: undefined,
      maxEvents: undefined,
      idleTimeoutMs: undefined,
      cwd: undefined,
    });
    const { container } = mount(legacyTask, { language: 'zh-CN' });
    expect(container.textContent).toContain('实时事件流');
    expect(container.textContent).toContain(
      '当前 Daemon 版本未提供事件缓冲，升级后可查看最近事件流。',
    );
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(
      container.querySelector('[data-monitor-idle-countdown="true"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('工作目录');
  });

  it.each(['running', 'failed'] as const)(
    'says who reads the events of an MCP subscription (%s)',
    async (status) => {
      actions.getTasks.mockRejectedValue(new Error('502 gateway timeout'));
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { container } = mount(
          makeMonitorTask({
            status,
            eventCount: 4,
            recentEvents: undefined,
            source: { type: 'mcp_events', server: 'tracker', event: 'created' },
          }),
        );
        await flush();
        expect(container.textContent).toContain(
          'The agent reads them with the mcp_events tool.',
        );
        expect(container.textContent).not.toContain('Upgrade the daemon');
        expect(container.textContent).not.toContain('Could not load');
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it('loads settled monitor events on demand when the initial snapshot omitted them', async () => {
    const settled = makeMonitorTask({
      status: 'completed',
      endTime: Date.now(),
      recentEvents: undefined,
    });
    const withEvents = {
      ...settled,
      recentEvents: [{ at: 1_500, line: 'settled event line' }],
    };
    actions.getTasks.mockResolvedValueOnce({
      v: 1,
      sessionId: 'session-1',
      now: Date.now(),
      tasks: [withEvents],
    });
    const { container } = mount(settled);
    await flush();
    expect(actions.getTasks).toHaveBeenCalledWith({
      silent: true,
      includeMonitorEvents: true,
    });
    expect(container.textContent).toContain('settled event line');
  });

  it('stops a monitor, refreshes silently, and never resurrects terminal state', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const task = makeMonitorTask({ startTime: 1_699_999_995_000 });
    actions.cancelTask.mockResolvedValue({ cancelled: true });
    actions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 1_700_000_001_000,
      tasks: [{ ...task, status: 'cancelled', endTime: 1_700_000_001_000 }],
    });
    const { container, render } = mount(task);

    const stopButton = findButton(container, 'Stop');
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(actions.cancelTask).toHaveBeenCalledWith('mon-1', 'monitor');
    expect(actions.getTasks).toHaveBeenCalledWith({
      silent: true,
      includeMonitorEvents: true,
    });
    expect(container.textContent).toContain('Stopped');
    expect(findButton(container, 'Stop')).toBeUndefined();

    // A stale running prop must not revive the stopped monitor.
    render({ ...task });
    expect(container.textContent).toContain('Stopped');
    expect(findButton(container, 'Stop')).toBeUndefined();
  });

  it('keeps the Stop button with clear feedback when cancel is refused or fails', async () => {
    const task = makeMonitorTask();
    actions.cancelTask.mockResolvedValueOnce({ cancelled: false });
    const refused = mount(task);
    await act(async () => {
      findButton(refused.container, 'Stop')?.click();
      await Promise.resolve();
    });
    expect(refused.container.textContent).toContain('Task already stopped');
    expect(findButton(refused.container, 'Stop')?.disabled).toBe(false);

    actions.cancelTask.mockRejectedValueOnce(new Error('network'));
    const failed = mount(task);
    await act(async () => {
      findButton(failed.container, 'Stop')?.click();
      await Promise.resolve();
    });
    expect(failed.container.textContent).toContain('Failed to cancel task');
    expect(findButton(failed.container, 'Stop')?.disabled).toBe(false);
  });

  it('keeps the stopped state and stays quiet when the post-cancel refresh rejects', async () => {
    const task = makeMonitorTask();
    actions.cancelTask.mockResolvedValue({ cancelled: true });
    actions.getTasks.mockRejectedValue(new Error('refresh failed'));
    const { container } = mount(task);
    await act(async () => {
      findButton(container, 'Stop')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(actions.getTasks).toHaveBeenCalledWith({
      silent: true,
      includeMonitorEvents: true,
    });
    expect(container.textContent).toContain('Stopped');
    expect(container.textContent).not.toContain('Failed to cancel task');
  });

  it('prevents overlapping polls, drops stale responses after task switches, and keeps terminal state', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    const firstPoll = deferred<{
      v: 1;
      sessionId: string;
      now: number;
      tasks: DaemonSessionMonitorTaskStatus[];
    }>();
    actions.getTasks.mockImplementationOnce(() => firstPoll.promise);
    const taskA = makeMonitorTask({ id: 'mon-a', description: 'Task A' });
    const { container, render } = mount(taskA);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(actions.getTasks).toHaveBeenCalledTimes(1);

    // Second tick while the first request is in flight must not overlap.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(actions.getTasks).toHaveBeenCalledTimes(1);

    // Switch tasks before the stale response resolves.
    const taskB = makeMonitorTask({
      id: 'mon-b',
      description: 'Task B',
      recentEvents: [{ at: t0, line: 'B event' }],
    });
    actions.getTasks.mockResolvedValueOnce({
      v: 1,
      sessionId: 'session-1',
      now: t0 + 6_000,
      tasks: [
        { ...taskA, description: 'Task A refreshed', eventCount: 99 },
        taskB,
      ],
    });
    render(taskB);
    firstPoll.resolve({
      v: 1,
      sessionId: 'session-1',
      now: t0 + 5_000,
      tasks: [{ ...taskA, description: 'Stale A should not win' }],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Task B');
    expect(container.textContent).not.toContain('Stale A should not win');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    // Second poll proves the interval re-armed after the task switch.
    expect(actions.getTasks).toHaveBeenCalledTimes(2);
    expect(actions.getTasks).toHaveBeenLastCalledWith({
      silent: true,
      includeMonitorEvents: true,
    });
  });

  it('never resurrects a terminal monitor when an in-flight poll resolves with stale running status', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    const inFlightPoll = deferred<{
      v: 1;
      sessionId: string;
      now: number;
      tasks: DaemonSessionMonitorTaskStatus[];
    }>();
    actions.getTasks.mockImplementationOnce(() => inFlightPoll.promise);
    const runningTask = makeMonitorTask({
      id: 'mon-term',
      status: 'running',
      description: 'Monitor settling mid-poll',
    });
    const { container, render } = mount(runningTask);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(actions.getTasks).toHaveBeenCalledTimes(1);

    // Task settles while the poll is still in flight.
    render(
      makeMonitorTask({
        id: 'mon-term',
        status: 'completed',
        endTime: t0 + 3_500,
        description: 'Monitor settling mid-poll',
      }),
    );
    expect(findButton(container, 'Stop')).toBeUndefined();

    // Stale running response arrives late; terminal state must win.
    inFlightPoll.resolve({
      v: 1,
      sessionId: 'session-1',
      now: t0 + 3_000,
      tasks: [runningTask],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findButton(container, 'Stop')).toBeUndefined();
    expect(container.textContent).toContain('Completed');
  });

  it('preserves loaded settled events when parent list snapshots omit recentEvents', async () => {
    const t0 = 1_700_000_000_000;
    const settledFromList = makeMonitorTask({
      id: 'mon-preserve',
      status: 'completed',
      endTime: t0,
      eventCount: 1,
      recentEvents: undefined,
    });
    const settledWithEvents: DaemonSessionMonitorTaskStatus = {
      ...settledFromList,
      recentEvents: [{ at: t0 - 1_000, line: 'kept-event-line' }],
    };
    actions.getTasks.mockResolvedValueOnce({
      v: 1,
      sessionId: 'session-1',
      now: t0,
      tasks: [settledWithEvents],
    });

    const { container, render } = mount(settledFromList);
    await flush();
    expect(container.textContent).toContain('kept-event-line');
    expect(actions.getTasks).toHaveBeenCalledTimes(1);

    // Parent background list poll re-renders with a fresh object omitting recentEvents.
    render({ ...settledFromList, runtimeMs: settledFromList.runtimeMs + 100 });
    await flush();
    expect(container.textContent).toContain('kept-event-line');
    expect(container.textContent).not.toContain(
      'This daemon version does not expose the event buffer',
    );
    expect(actions.getTasks).toHaveBeenCalledTimes(1);
  });

  it('shows a retry affordance when loading settled monitor events fails transiently', async () => {
    const t0 = 1_700_000_000_000;
    const settled = makeMonitorTask({
      id: 'mon-retry',
      status: 'completed',
      endTime: t0,
      eventCount: 2,
      recentEvents: undefined,
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      actions.getTasks
        .mockRejectedValueOnce(new Error('502 gateway timeout'))
        .mockResolvedValueOnce({
          v: 1,
          sessionId: 'session-1',
          now: t0,
          tasks: [
            {
              ...settled,
              recentEvents: [{ at: t0 - 500, line: 'recovered-event-line' }],
            },
          ],
        });

      const { container } = mount(settled);
      await flush();
      expect(container.textContent).toContain(
        'Could not load recent monitor events.',
      );
      expect(container.textContent).not.toContain(
        'This daemon version does not expose the event buffer',
      );

      const retryBtn = findButton(container, 'Try again');
      expect(retryBtn).toBeDefined();
      await act(async () => {
        retryBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('recovered-event-line');
      expect(actions.getTasks).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not duplicate the command when description equals command', () => {
    const task = makeMonitorTask({
      description: 'tail -f pane.log',
      command: 'tail -f pane.log',
    });
    const { container } = mount(task);
    expect(container.textContent).toContain('Monitor');
    expect(
      (container.textContent ?? '').split('tail -f pane.log').length - 1,
    ).toBe(1);
  });

  it('pauses auto-follow when scrolled up, and scrolls on rotated 50-event snapshots with stable row identity', async () => {
    const t0 = 1_700_000_000_000;
    const events = Array.from({ length: 50 }, (_, i) => ({
      at: t0 + i * 100,
      line: `event-${i}`,
    }));
    const task = makeMonitorTask({
      eventCount: 50,
      lastEventTime: t0 + 4_900,
      recentEvents: events,
    });
    const { container, render } = mount(task);
    const region = container.querySelector<HTMLElement>(
      '[role="region"][aria-label="Recent events"]',
    );
    expect(region).not.toBeNull();
    Object.defineProperty(region!, 'scrollHeight', {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(region!, 'clientHeight', {
      configurable: true,
      value: 200,
    });
    const followBtn = findButton(container, 'Auto-follow')!;
    expect(followBtn.getAttribute('aria-pressed')).toBe('true');

    // Within bottom slop: remains following.
    region!.scrollTop = 790;
    act(() => {
      region!.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(followBtn.getAttribute('aria-pressed')).toBe('true');

    // Scrolled away: pauses.
    region!.scrollTop = 100;
    act(() => {
      region!.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(followBtn.getAttribute('aria-pressed')).toBe('false');
    act(() => {
      followBtn.click();
    });
    expect(followBtn.getAttribute('aria-pressed')).toBe('true');
    expect(region!.scrollTop).toBe(1000);

    // Stable row identity before rotation.
    const rowBefore = Array.from(region!.children).find((row) =>
      row.textContent?.includes('event-10'),
    );
    expect(rowBefore).toBeDefined();

    // Same-length rotated snapshot must still scroll and keep surviving rows.
    region!.scrollTop = 0;
    render({
      ...task,
      eventCount: 52,
      recentEvents: [
        ...events.slice(2),
        { at: t0 + 5_000, line: 'event-50' },
        { at: t0 + 5_100, line: 'event-51' },
      ],
    });
    expect(region!.scrollTop).toBe(1000);
    const rowAfter = Array.from(region!.children).find((row) =>
      row.textContent?.includes('event-10'),
    );
    expect(rowAfter).toBe(rowBefore);
  });

  it('skips fetching settled monitor events when eventCount is 0', async () => {
    const settledEmpty = makeMonitorTask({
      status: 'completed',
      endTime: Date.now(),
      eventCount: 0,
      recentEvents: undefined,
    });
    const { container } = mount(settledEmpty);
    await flush();
    expect(actions.getTasks).not.toHaveBeenCalled();
    expect(container.textContent).toContain('No events emitted yet.');
  });

  it('preserves ticked duration on optimistic stop and avoids duplicate getTasks on legacy daemons', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    const legacyRunning = makeMonitorTask({
      startTime: t0 - 10_000,
      runtimeMs: 10_000,
      eventCount: 3,
      recentEvents: undefined,
    });
    actions.cancelTask.mockResolvedValue({ cancelled: true });
    actions.getTasks.mockRejectedValue(new Error('transient refresh error'));

    const { container } = mount(legacyRunning);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(container.textContent).toContain('12s');

    await act(async () => {
      findButton(container, 'Stop')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Must not jump backward to the pre-tick 10s value when post-cancel refresh fails.
    expect(container.textContent).toContain('12s');
    expect(container.textContent).toContain('Stopped');
    // Must issue only the single post-cancel refresh, not a duplicate settled-events fetch.
    expect(actions.getTasks).toHaveBeenCalledTimes(1);
    expect(actions.getTasks).toHaveBeenCalledWith({
      silent: true,
      includeMonitorEvents: true,
    });
  });
});
