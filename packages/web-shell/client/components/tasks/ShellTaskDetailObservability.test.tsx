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

function mount(
  task: DaemonSessionShellTaskStatus,
  language: WebShellLanguage = 'en',
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const render = (next: DaemonSessionShellTaskStatus) => {
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <ShellTaskDetail task={next} />
        </I18nProvider>,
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
  actions.getTaskRuntime.mockReset();
  actions.cancelTask.mockReset();
  actions.getTasks.mockReset();
  downloadSpy.mockReset();
  vi.useRealTimers();
});

describe('ShellTaskDetail observability enhancements', () => {
  it('renders process health strip, CPU active delta, child processes, and redirection notice without false silence warning', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    actions.getTaskRuntime
      .mockResolvedValueOnce(
        runtimeResponse({
          memoryBytes: 95 * 1024 * 1024,
          processState: 'R',
          cpuTimeMs: 12_000,
          childProcesses: [
            {
              pid: 4012,
              command: 'node /home/user/.qwen/scripts/gh-pr-watch.mjs 20309',
              state: 'R',
            },
          ],
          outputRedirectedTarget: '/tmp/s4-r13-ciwatch-20309.log',
          outputBytes: 0,
        }),
      )
      .mockResolvedValueOnce(
        runtimeResponse({
          memoryBytes: 95 * 1024 * 1024,
          processState: 'R',
          cpuTimeMs: 12_250,
          childProcesses: [
            {
              pid: 4012,
              command: 'node /home/user/.qwen/scripts/gh-pr-watch.mjs 20309',
              state: 'R',
            },
          ],
          outputRedirectedTarget: '/tmp/s4-r13-ciwatch-20309.log',
          outputBytes: 0,
        }),
      );

    const { container } = mount(makeShellTask());
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-process-state="R"]')?.textContent,
    ).toContain('Running (R)');
    expect(container.textContent).toContain('95.0 MB');
    expect(container.textContent).toContain('gh-pr-watch.mjs 20309');
    expect(
      container.querySelector('[data-shell-redirected-notice="true"]')
        ?.textContent,
    ).toContain('/tmp/s4-r13-ciwatch-20309.log');
    // Redirected stdout must NOT show a false "no output" hang warning.
    expect(container.querySelector('[data-quiet-duration="true"]')).toBeNull();
    expect(container.textContent).not.toContain('check process state');

    // Advance 1s to verify smooth 1s ticking before the 3s runtime poll.
    expect(container.textContent).toContain('2h 41m');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(
      container.querySelector('[data-cpu-metric="true"]')?.textContent,
    ).toContain('Active (+250 ms)');
  });

  it('shows silence warning when a non-redirected running shell has no new output for >= 60s', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_200_000;
    vi.setSystemTime(now);
    actions.getTaskRuntime.mockResolvedValue(
      runtimeResponse({
        processState: 'S',
        cpuTimeMs: 500,
        outputBytes: 128,
        outputModifiedAt: now - 90_000,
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
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-quiet-duration="true"]')?.textContent,
    ).toContain('1m 30s');
    expect(container.textContent).toContain('No new output for 1m 30s');
  });

  it('filters and highlights output lines, toggles auto-follow, loads 64 KB tail, and downloads logs', async () => {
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
    await act(async () => {
      await Promise.resolve();
    });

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
    const followBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Auto-follow'),
    );
    expect(followBtn?.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      followBtn?.click();
    });
    expect(followBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(followBtn?.textContent).toContain('Follow paused');

    // Load 64 KB tail
    const loadMoreBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Load 64 KB'),
    );
    await act(async () => {
      loadMoreBtn?.click();
      await Promise.resolve();
    });
    expect(actions.getTaskRuntime).toHaveBeenLastCalledWith('bg_1f9bc0c4', {
      tailBytes: 65536,
    });

    // Download log
    const downloadBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Download log'),
    );
    await act(async () => {
      downloadBtn?.click();
      await Promise.resolve();
    });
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

    const { container } = mount(makeShellTask(), 'zh-CN');
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain('运行中 (R)');
    expect(container.textContent).toContain(
      '已将 stdout 重定向至 /tmp/out.log',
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
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain('10s');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(container.textContent).toContain('11s');
    expect(actions.getTaskRuntime).toHaveBeenCalledTimes(1);
  });
});
