// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  DaemonSessionShellTaskStatus,
  DaemonSessionShellTaskRuntime,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  RunningShellHealth,
  ShellHealthContext,
  createShellHealthChannel,
} from './RunningShellHealth';

const actions = vi.hoisted(() => ({ getTaskRuntime: vi.fn() }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
}));
const { ShellTaskDetail } = await import('./ShellTaskDetail');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const build: DaemonSessionShellTaskStatus = {
  id: 'build',
  kind: 'shell',
  label: 'Build',
  description: 'Build',
  command: 'npm run build',
  cwd: '/project',
  status: 'running',
  startTime: 100,
  runtimeMs: 194000,
};
let root: Root;
let host: HTMLElement;
let channel: ReturnType<typeof createShellHealthChannel>;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  root = createRoot(host);
  channel = createShellHealthChannel('a');
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});
function render(
  tasks: DaemonSessionShellTaskStatus[] = [build],
  session = 'a',
  language: WebShellLanguage = 'en',
) {
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <ShellHealthContext.Provider value={channel}>
          <RunningShellHealth
            key={session}
            tasks={tasks}
            receivedAt={Date.now()}
          />
        </ShellHealthContext.Provider>
      </I18nProvider>,
    ),
  );
}
function publish(
  runtime: DaemonSessionShellTaskRuntime | null,
  taskId = 'build',
  sessionId = 'a',
) {
  act(() => channel.publish({ v: 1, taskId, sessionId, runtime }));
}
function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

it('keeps unlinked parallel tasks independent even with identical descriptions and start times', () => {
  const other = { ...build, id: 'other', runtimeMs: 1000 };
  render([build, other]);
  expect(host.textContent).toBe('BackgroundBuild3m 14sBackgroundBuild1s');
  publish({ cpuTimeMs: 30 }, 'missing');
  publish({ cpuTimeMs: 40 }, 'build', 'b');
  expect(host.textContent).not.toContain('CPU');
  publish({ cpuTimeMs: 500, outputAgeMs: 3000 }, 'other');
  advance(1000);
  expect(host.firstElementChild?.firstElementChild?.textContent).toBe(
    'BackgroundBuild3m 15s',
  );
  expect(host.firstElementChild?.lastElementChild?.textContent).toBe(
    'BackgroundBuild2sLast output 4s agoCPU time: 500 ms',
  );
  render([other, build]);
  expect(host.firstElementChild?.firstElementChild?.textContent).toContain(
    '500 ms',
  );
  render([build, { ...other, status: 'completed' }]);
  expect(host.textContent).toBe('BackgroundBuild3m 14s');
  render([]);
  expect(host.childElementCount).toBe(0);
});

it('requires distinct increasing server probes to show CPU idle, not missing data or a cache hit', () => {
  render();
  publish({ outputBytes: 0, outputAgeMs: 90000 });
  expect(host.textContent).toBe('BackgroundBuild3m 14s');
  const sample = { cpuTimeMs: 0, processSampledAt: 1000 };
  publish(sample);
  advance(3000);
  publish(sample);
  expect(host.textContent).toContain('CPU time: 0 ms');
  publish({ ...sample, processSampledAt: 4000 });
  expect(host.textContent).toContain('CPU idle');
  publish({ cpuTimeMs: 350, processSampledAt: 7000 });
  expect(host.textContent).toContain('CPU time: 350 ms');
  publish(null);
  expect(host.textContent).toBe('BackgroundBuild3m 17s');
});

it('expires detail independently, hides stale snapshots and clears same-id evidence on session switch', () => {
  render();
  publish({ cpuTimeMs: 50 });
  advance(6000);
  render();
  advance(4000);
  expect(host.textContent).toBe('BackgroundBuild3m 18s');
  publish({ cpuTimeMs: 60 });
  expect(host.textContent).toContain('60 ms');
  advance(6000);
  expect(host.childElementCount).toBe(0);
  render();
  expect(host.textContent).not.toContain('CPU');
  publish({ cpuTimeMs: 70 });
  const old = channel;
  channel = createShellHealthChannel('b');
  render([build], 'b');
  act(() =>
    old.publish({
      v: 1,
      sessionId: 'a',
      taskId: 'build',
      runtime: { cpuTimeMs: 80 },
    }),
  );
  expect(host.textContent).toBe('BackgroundBuild3m 14s');
  publish({ cpuTimeMs: 90 }, 'build', 'b');
  expect(host.textContent).toContain('90 ms');
});

it('shares the open detail poll only for the requested task, without copying its tail', async () => {
  const tasks = [build, { ...build, id: 'other' }];
  const result = {
    v: 1,
    sessionId: 'a',
    taskId: 'other',
    runtime: { cpuTimeMs: 710, outputTail: 'detail only' },
  };
  actions.getTaskRuntime
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ ...result, taskId: build.id });
  render(tasks);
  advance(3000);
  expect(actions.getTaskRuntime).not.toHaveBeenCalled();
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ShellHealthContext.Provider value={channel}>
          <RunningShellHealth key="a" tasks={tasks} receivedAt={Date.now()} />
          <ShellTaskDetail task={build} />
        </ShellHealthContext.Provider>
      </I18nProvider>,
    );
  });
  const summary = host.querySelector('[data-testid="running-shell-health"]')!;
  expect(actions.getTaskRuntime).toHaveBeenCalledExactlyOnceWith('build');
  expect(summary.textContent).not.toContain('CPU');
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(actions.getTaskRuntime).toHaveBeenCalledTimes(2);
  expect(summary.firstElementChild?.textContent).toContain('710 ms');
  expect(summary.lastElementChild?.textContent).not.toContain('CPU');
  expect(summary.textContent).not.toContain('detail only');
});

it('translates the summary, falls back to command and does not diagnose silence', () => {
  render([{ ...build, description: '' }], 'a', 'zh-CN');
  publish({ outputAgeMs: 80000, cpuTimeMs: 0, processSampledAt: 1 });
  publish({ outputAgeMs: 80000, cpuTimeMs: 0, processSampledAt: 3001 });
  expect(host.textContent).toBe(
    '后台npm run build3m 14s上次输出 1m 20s 前CPU 静默',
  );
});
