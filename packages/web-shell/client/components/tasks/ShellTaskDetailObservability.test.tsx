// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionShellTaskRuntime,
  DaemonSessionShellTaskStatus,
  DaemonSessionTaskRuntimeStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { DaemonAvailabilityContext } from '../../daemon/availability-context';
import type {
  DaemonAvailability,
  DaemonAvailabilityState,
} from '../../daemon/availability';

const { actions, downloadSpy } = vi.hoisted(() => ({
  actions: {
    getTaskRuntime:
      vi.fn<
        (
          taskId: string,
          options?: { tailBytes?: number },
        ) => Promise<DaemonSessionTaskRuntimeStatus>
      >(),
    cancelTask: vi.fn(),
    getTasks: vi.fn(),
  },
  downloadSpy: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
}));

vi.mock('../artifacts/artifact-download-utils', () => ({
  triggerBlobDownload: downloadSpy,
}));

const { ShellTaskDetail } = await import('./ShellTaskDetail');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function makeShellTask(
  overrides: Partial<DaemonSessionShellTaskStatus> = {},
): DaemonSessionShellTaskStatus {
  const now = Date.now();
  return {
    kind: 'shell',
    id: 'bg_1f9bc0c4',
    label: 'Watch PR #20309 CI',
    description: 'Watch PR #20309 CI',
    status: 'running',
    startTime: now - 9_660_000,
    runtimeMs: 9_660_000,
    command:
      'bash -c "node ~/.qwen/scripts/gh-pr-watch.mjs 20309 > /tmp/s4-r13-ciwatch-20309.log 2>&1"',
    cwd: '/home/user/git/qwen-code',
    pid: 4010,
    outputFile: '/tmp/shell-bg_1f9bc0c4.output',
    ...overrides,
  };
}

function runtimeResponse(
  runtime: DaemonSessionShellTaskRuntime | null,
  taskId = 'bg_1f9bc0c4',
): DaemonSessionTaskRuntimeStatus {
  return {
    v: 1,
    sessionId: 'session-1',
    taskId,
    runtime,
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
  task: DaemonSessionShellTaskStatus,
  options: {
    language?: WebShellLanguage;
    availability?: DaemonAvailability;
  } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const render = (next: DaemonSessionShellTaskStatus) => {
    const inner = (
      <I18nProvider language={options.language ?? 'en'}>
        <ShellTaskDetail task={next} />
      </I18nProvider>
    );
    act(() => {
      root.render(
        options.availability ? (
          <DaemonAvailabilityContext.Provider value={options.availability}>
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
  actions.getTaskRuntime.mockReset();
  actions.cancelTask.mockReset();
  actions.getTasks.mockReset();
  downloadSpy.mockReset();
  vi.useRealTimers();
});

describe('ShellTaskDetail observability enhancements', () => {
  it('shows the termination signal separately from the exit code', async () => {
    actions.getTaskRuntime.mockResolvedValue(runtimeResponse(null));
    const { container } = mount(
      makeShellTask({ status: 'failed', signal: 'SIGTERM', exitCode: 143 }),
    );
    await flush();
    expect(container.textContent).toContain('Signal');
    expect(container.textContent).toContain('SIGTERM');
    expect(container.textContent).toContain('143');
  });

  it('renders health strip, truncated child count, redirection hint, and still shows the quiet warning', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const children = [
      {
        pid: 4012,
        command: 'node /home/user/.qwen/scripts/gh-pr-watch.mjs 20309',
        state: 'R',
      },
      { pid: 4013, command: 'sleep 1', state: 'S' },
      { pid: 4014, command: 'sleep 2', state: 'S' },
      { pid: 4015, command: 'sleep 3', state: 'S' },
      { pid: 4016, command: 'sleep 4', state: 'S' },
    ];
    const runtime = {
      memoryBytes: 95 * 1024 * 1024,
      processState: 'R',
      cpuTimeMs: 12_000,
      childProcesses: children,
      childProcessCount: 12,
      outputRedirectedTarget: '/tmp/s4-r13-ciwatch-20309.log',
      outputBytes: 0,
      outputAgeMs: 90_000,
    };
    actions.getTaskRuntime
      .mockResolvedValueOnce(runtimeResponse(runtime))
      .mockResolvedValueOnce(
        runtimeResponse({ ...runtime, cpuTimeMs: 12_250, outputAgeMs: 90_000 }),
      );

    const { container } = mount(makeShellTask());
    await flush();

    expect(
      container.querySelector('[data-process-state="R"]')?.textContent,
    ).toContain('Running (R)');
    expect(container.textContent).toContain('95.0 MB');
    expect(container.textContent).toContain('Child processes (5 of 12)');
    expect(container.textContent).toContain('gh-pr-watch.mjs 20309');
    expect(
      container.querySelector('[data-shell-redirected-notice="true"]')
        ?.textContent,
    ).toContain('contains a stdout redirection to');
    expect(
      container.querySelector('[data-shell-redirected-notice="true"]')
        ?.textContent,
    ).toContain('/tmp/s4-r13-ciwatch-20309.log');
    // The redirection hint must not suppress the independent silence signal.
    expect(
      container.querySelector('[data-quiet-warning="true"]'),
    ).not.toBeNull();

    // Advance 1s to verify smooth 1s ticking before the 3s runtime poll.
    expect(container.textContent).toContain('2h 41m');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(
      container.querySelector('[data-cpu-metric="true"]')?.textContent,
    ).toContain('Active (+250 ms)');
  });

  it('shows the silence warning only from 60s onward and keeps the live region text stable', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_200_000;
    vi.setSystemTime(now);
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        processState: 'S',
        cpuTimeMs: 500,
        outputBytes: 128,
        outputAgeMs: 59_000,
        outputModifiedAt: now - 59_000,
        outputTail: 'waiting for upstream...',
      }),
    );

    const { container } = mount(
      makeShellTask({
        command: 'node long-job.mjs',
        startTime: now - 120_000,
        runtimeMs: 120_000,
      }),
    );
    await flush();

    expect(
      container.querySelector('[data-quiet-duration="true"]')?.textContent,
    ).toContain('59s');
    expect(container.querySelector('[data-quiet-warning="true"]')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const warning = container.querySelector('[data-quiet-warning="true"]');
    expect(warning).not.toBeNull();
    const warningText = warning?.textContent;
    expect(warningText).toContain('No new output for a while');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(
      container.querySelector('[data-quiet-warning="true"]')?.textContent,
    ).toBe(warningText);
    expect(
      container.querySelector('[data-quiet-duration="true"]')?.textContent,
    ).toContain('1m 1s');
  });

  it('computes silence from daemon-supplied outputAgeMs instead of comparing browser and daemon clocks', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_500_000;
    vi.setSystemTime(now);
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        processState: 'S',
        outputBytes: 12,
        outputTail: 'tail',
        outputAgeMs: 90_000,
        // Deliberately skewed browser-side mtime far in the past.
        outputModifiedAt: 1,
      }),
    );
    const { container } = mount(
      makeShellTask({
        command: 'node long-job.mjs',
        startTime: now - 120_000,
        runtimeMs: 120_000,
      }),
    );
    await flush();
    expect(
      container.querySelector('[data-quiet-duration="true"]')?.textContent,
    ).toContain('1m 30s');
    expect(
      container.querySelector('[data-quiet-warning="true"]'),
    ).not.toBeNull();
  });

  it('keeps independent quiet badge and warning visible alongside the redirect notice', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_600_000;
    vi.setSystemTime(now);
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        processState: 'S',
        outputBytes: 64,
        outputTail: 'npm warn something on stderr',
        outputAgeMs: 90_000,
        outputRedirectedTarget: '/tmp/build.log',
      }),
    );
    const { container } = mount(
      makeShellTask({
        command: 'npm run build > /tmp/build.log 2>&1',
        startTime: now - 120_000,
        runtimeMs: 120_000,
      }),
    );
    await flush();
    expect(
      container.querySelector('[data-shell-redirected-notice="true"]')
        ?.textContent,
    ).toContain('/tmp/build.log');
    expect(
      container.querySelector('[data-quiet-duration="true"]')?.textContent,
    ).toContain('1m 30s');
    expect(
      container.querySelector('[data-quiet-warning="true"]'),
    ).not.toBeNull();
  });

  it('normalizes CRLF line endings before sanitizing so lines render without stray \\r escapes', async () => {
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        outputBytes: 6,
        outputTail: 'a\r\nb\r\n',
      }),
    );
    const { container } = mount(makeShellTask({ status: 'completed' }));
    await flush();
    const pre = container.querySelector('pre[role="region"]');
    expect(pre).not.toBeNull();
    expect(pre!.textContent).not.toContain('\\r');
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter output…"]',
    );
    expect(input).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'b');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('1/2 lines');
  });

  it('filters and highlights output, keeps the region accessible, loads 64 KB once, and downloads the log', async () => {
    actions.getTaskRuntime
      .mockResolvedValueOnce(
        runtimeResponse({
          outputBytes: 40_000,
          outputTail: 'line 1 info\nline 2 ERROR timeout\nline 3 ok',
          outputTailTruncated: true,
        }),
      )
      .mockResolvedValueOnce(
        runtimeResponse({
          outputBytes: 40_000,
          outputTail:
            'earlier header\nline 1 info\nline 2 ERROR timeout\nline 3 ok',
          outputTailTruncated: false,
        }),
      );

    const { container } = mount(makeShellTask({ status: 'completed' }));
    await flush();

    const outputRegion = container.querySelector(
      'pre[role="region"][aria-label="Output"]',
    );
    expect(outputRegion).not.toBeNull();
    expect(outputRegion?.getAttribute('tabindex')).toBe('0');

    const filterInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter output…"]',
    );
    expect(filterInput).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(filterInput, 'error');
      filterInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('1/3 lines');
    const marks = container.querySelectorAll('mark');
    expect(marks).toHaveLength(1);
    expect(marks[0]?.textContent).toBe('ERROR');

    // Toggle auto-follow off and back on
    const followBtn = findButton(container, 'Auto-follow');
    expect(followBtn?.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      followBtn?.click();
    });
    expect(followBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(followBtn?.textContent).toContain('Follow paused');

    // Load 64 KB tail: must issue exactly one extra request, not a duplicate poll.
    const loadMoreBtn = findButton(container, 'Load 64 KB');
    await act(async () => {
      loadMoreBtn?.click();
      await Promise.resolve();
    });
    expect(actions.getTaskRuntime).toHaveBeenLastCalledWith('bg_1f9bc0c4', {
      tailBytes: 65536,
    });
    expect(actions.getTaskRuntime).toHaveBeenCalledTimes(2);
    expect(findButton(container, 'Load 64 KB')).toBeUndefined();
    expect(findButton(container, 'Try again')).toBeUndefined();

    // Download log
    const downloadBtn = findButton(container, 'Download log');
    await act(async () => {
      downloadBtn?.click();
      await Promise.resolve();
    });
    expect(actions.getTaskRuntime).toHaveBeenCalledTimes(2);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    const [blob, filename] = downloadSpy.mock.calls[0] as [Blob, string];
    expect(filename).toBe('bg_1f9bc0c4.log');
    const downloadedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    expect(downloadedText).toContain('earlier header');
  });

  it('keeps Load 64 KB when the response is still truncated and downloads with a partial marker', async () => {
    actions.getTaskRuntime
      .mockResolvedValueOnce(
        runtimeResponse({
          outputBytes: 500_000,
          outputTail: 'abc',
          outputTailTruncated: true,
        }),
      )
      .mockResolvedValueOnce(
        runtimeResponse({
          outputBytes: 500_000,
          outputTail: 'abc',
          outputTailTruncated: true,
        }),
      )
      .mockResolvedValueOnce(
        runtimeResponse({
          outputBytes: 500_000,
          outputTail: 'abc',
          outputTailTruncated: true,
        }),
      );
    const { container } = mount(makeShellTask({ status: 'completed' }));
    await flush();

    await act(async () => {
      findButton(container, 'Load 64 KB')?.click();
      await Promise.resolve();
    });
    expect(findButton(container, 'Load 64 KB')).toBeDefined();

    await act(async () => {
      findButton(container, 'Download log')?.click();
      await Promise.resolve();
    });
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    const [, filename] = downloadSpy.mock.calls[0] as [Blob, string];
    expect(filename).toBe('bg_1f9bc0c4.partial.log');
  });

  it('pauses auto-follow when scrolling away and resumes near the bottom', async () => {
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        outputBytes: 20,
        outputTail: 'a\nb\nc\nd\ne\nf',
      }),
    );
    const { container } = mount(makeShellTask({ status: 'completed' }));
    await flush();
    const pre = container.querySelector<HTMLPreElement>('pre[role="region"]');
    expect(pre).not.toBeNull();
    Object.defineProperty(pre!, 'scrollHeight', {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(pre!, 'clientHeight', {
      configurable: true,
      value: 100,
    });
    const followBtn = findButton(container, 'Auto-follow')!;
    expect(followBtn.getAttribute('aria-pressed')).toBe('true');

    // Within the bottom slop: stays following.
    pre!.scrollTop = 390;
    act(() => {
      pre!.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(followBtn.getAttribute('aria-pressed')).toBe('true');

    // Far from bottom: pauses.
    pre!.scrollTop = 100;
    act(() => {
      pre!.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(followBtn.getAttribute('aria-pressed')).toBe('false');

    // Clicking resumes and pins to bottom.
    act(() => {
      followBtn.click();
    });
    expect(followBtn.getAttribute('aria-pressed')).toBe('true');
    expect(pre!.scrollTop).toBe(500);
  });

  it('shows explicit Stopping… feedback and reverts cleanly on failure, including in zh-CN', async () => {
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        processState: 'R',
        outputRedirectedTarget: '/tmp/out.log',
        outputBytes: 0,
      }),
    );
    actions.cancelTask
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ cancelled: true });

    const { container } = mount(makeShellTask(), { language: 'zh-CN' });
    await flush();

    expect(container.textContent).toContain('运行中 (R)');
    expect(container.textContent).toContain(
      '该命令包含指向 /tmp/out.log 的 stdout 重定向',
    );

    const stopBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '停止',
    );
    expect(stopBtn).toBeDefined();

    // First click fails -> reverts to enabled Stop button with error text.
    await act(async () => {
      stopBtn?.click();
      await Promise.resolve();
    });
    expect(stopBtn?.disabled).toBe(false);
    expect(stopBtn?.textContent).toBe('停止');
    expect(container.textContent).toContain('取消任务失败');

    // Second click succeeds -> enters explicit Stopping… notice while awaiting exit.
    await act(async () => {
      stopBtn?.click();
      await Promise.resolve();
    });
    expect(stopBtn?.disabled).toBe(true);
    expect(stopBtn?.textContent).toBe('正在停止…');
    expect(
      container.querySelector('[data-shell-stopping-notice="true"]')
        ?.textContent,
    ).toContain('已发送停止信号');
  });

  it('ticks running duration smoothly every 1 second without waiting for 3s poll', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({ outputBytes: 0 }),
    );

    const { container } = mount(
      makeShellTask({
        startTime: 1_700_000_000_000 - 10_000,
        runtimeMs: 10_000,
      }),
    );
    await flush();
    expect(container.textContent).toContain('10s');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(container.textContent).toContain('11s');
    expect(actions.getTaskRuntime).toHaveBeenCalledTimes(1);
  });

  it('keeps Retry usable during background polls and shows Loading only for a user retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const backgroundPoll = deferred<DaemonSessionTaskRuntimeStatus>();
    const userRetry = deferred<DaemonSessionTaskRuntimeStatus>();
    actions.getTaskRuntime
      .mockRejectedValueOnce(new Error('boom'))
      .mockImplementationOnce(() => backgroundPoll.promise)
      .mockImplementationOnce(() => userRetry.promise);

    const { container } = mount(
      makeShellTask({
        status: 'running',
        startTime: 1_700_000_000_000 - 10_000,
        runtimeMs: 10_000,
      }),
    );
    await flush();
    const retryButton = findButton(container, 'Try again');
    expect(retryButton).toBeDefined();
    expect(retryButton?.disabled).toBe(false);

    // Background poll starts at 3s and stays pending.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(findButton(container, 'Try again')?.disabled).toBe(false);

    // Clicking retry starts a user-initiated attempt and shows Loading.
    await act(async () => {
      findButton(container, 'Try again')?.click();
      await Promise.resolve();
    });
    const loadingButton = findButton(container, 'Loading...');
    expect(loadingButton).toBeDefined();
    expect(loadingButton?.disabled).toBe(true);

    userRetry.resolve(runtimeResponse({ processState: 'R', outputBytes: 0 }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findButton(container, 'Try again')).toBeUndefined();
  });

  it('stops polling while the daemon is unavailable and resumes on recovery', async () => {
    vi.useFakeTimers();
    const { controller, setState } = makeAvailabilityController('available');
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({ outputBytes: 0 }),
    );
    mount(
      makeShellTask({
        startTime: 1_700_000_000_000 - 10_000,
        runtimeMs: 10_000,
      }),
      { availability: controller },
    );
    await flush();
    expect(actions.getTaskRuntime).toHaveBeenCalledTimes(1);

    act(() => {
      setState('unavailable');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(actions.getTaskRuntime).toHaveBeenCalledTimes(1);

    await act(async () => {
      setState('available');
      await Promise.resolve();
    });
    expect(actions.getTaskRuntime).toHaveBeenCalledTimes(2);
  });

  it('sanitizes control characters in command, description, health strip, and captured output', async () => {
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        processState: 'R',
        childProcesses: [
          { pid: 77, command: 'node \u001b[31mworker\u0007.js', state: 'R' },
        ],
        childProcessCount: 1,
        outputRedirectedTarget: '/tmp/\u001b[31mwatch\u0007.log',
        outputBytes: 10,
        outputTail: 'bad\u001b[31m \u0007 line',
      }),
    );
    const { container } = mount(
      makeShellTask({
        description: 'desc\u0007with\u001b[31mcontrols',
        command: 'echo \u001b[31mhi',
        status: 'running',
      }),
    );
    await flush();
    const text = container.textContent ?? '';
    expect(text.includes('\u001b')).toBe(false);
    expect(text.includes('\u0007')).toBe(false);
    expect(text).toContain('\\u001b');
    expect(text).toContain('\\u0007');
    expect(
      container.querySelector('[data-shell-redirected-notice="true"]')
        ?.textContent,
    ).toContain('/tmp/\\u001b[31mwatch\\u0007.log');
  });

  it('does not falsely report CPU idle on cached samples and clears stale delta when tree CPU resets', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    actions.getTaskRuntime
      .mockResolvedValueOnce(
        runtimeResponse({
          processState: 'R',
          cpuTimeMs: 4_000,
          processSampledAt: t0,
          outputBytes: 30_000,
          outputTail: 'initial',
          outputTailTruncated: true,
        }),
      )
      .mockResolvedValueOnce(
        runtimeResponse({
          processState: 'R',
          cpuTimeMs: 4_000,
          processSampledAt: t0,
          outputBytes: 30_000,
          outputTail: 'initial + expanded',
          outputTailTruncated: false,
        }),
      )
      .mockResolvedValueOnce(
        runtimeResponse({
          processState: 'R',
          cpuTimeMs: 4_500,
          processSampledAt: t0 + 3_000,
          outputBytes: 30_000,
          outputTail: 'initial + expanded',
        }),
      )
      .mockResolvedValueOnce(
        runtimeResponse({
          processState: 'S',
          cpuTimeMs: 300,
          processSampledAt: t0 + 6_000,
          outputBytes: 30_000,
          outputTail: 'initial + expanded',
        }),
      );

    const { container } = mount(makeShellTask());
    await flush();

    // User clicks Load 64 KB 500ms later (inside backend 2s health cache TTL):
    // identical cached cpuTimeMs must NOT mark an active process as Idle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const loadMoreBtn = findButton(container, 'Load 64 KB');
    expect(loadMoreBtn).toBeDefined();
    await act(async () => {
      loadMoreBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const cpuAfterCacheHit =
      container.querySelector('[data-cpu-metric="true"]')?.textContent ?? '';
    expect(cpuAfterCacheHit).not.toContain('Idle');

    // 3s poll advances CPU -> Active (+500 ms).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(
      container.querySelector('[data-cpu-metric="true"]')?.textContent,
    ).toContain('Active (+500 ms)');

    // Next 3s poll after child exits (tree CPU drops from 4500ms to 300ms):
    // stale Active delta must clear rather than freeze.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    const cpuAfterReset =
      container.querySelector('[data-cpu-metric="true"]')?.textContent ?? '';
    expect(cpuAfterReset).not.toContain('Active');
    expect(cpuAfterReset).not.toContain('Idle');
  });
});
