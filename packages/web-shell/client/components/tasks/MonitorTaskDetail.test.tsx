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
    expect(actions.getTasks).toHaveBeenCalledWith({ silent: true });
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

  it('displays parity metadata, quota warning bar, idle timeout countdown, and filterable/copyable event stream', async () => {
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

    // Quota progress bar >= 80% uses warning tone
    const quotaFill = container.querySelector('[data-tone="warning"]');
    expect(quotaFill).not.toBeNull();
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
    expect(container.textContent).toContain('1/2 lines');
    const mark = container.querySelector('mark');
    expect(mark?.textContent).toBe('FAILED');

    // Copy filtered events
    const copyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy events'),
    );
    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    expect(clipboardSpy.mock.calls[0]![0]).toContain('FAILED timeout');
    expect(clipboardSpy.mock.calls[0]![0]).not.toContain('Lint & Static');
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
  });
});
