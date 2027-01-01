// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { WebShellCustomizationProvider } from '../../customization';
import { getTranslator, I18nProvider, loadLanguage } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { ToolGroup } from './ToolGroup';
import { SessionShellDetailsProvider } from '../../shellDetailsContext';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionShellTaskStatus } from '@qwen-code/sdk/daemon';

const shell: ACPToolCall = {
  callId: 'build',
  status: 'in_progress',
  toolName: 'run_shell_command',
  startTime: 1000,
  args: {
    description: 'Build project',
    command: 'TOKEN=secret npm run build -- --token=hidden',
  },
};
const wait: ACPToolCall = {
  ...shell,
  callId: 'wait',
  toolName: 'Bash',
  startTime: 6000,
  args: {
    command: 'sleep 6 # intentional-sleep: secret',
    description: 'Allow sync',
  },
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10000);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});
function render(...tools: ACPToolCall[]) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolGroup tools={tools} />
      </I18nProvider>,
    ),
  );
  return container.querySelector('button')!;
}

const BUILD_ID = 'bg_1a2b3c4d';
const OTHER_ID = 'bg_2b3c4d5e';
const MISSING_ID = 'bg_0000dead';

const build: DaemonSessionShellTaskStatus = {
  kind: 'shell',
  id: BUILD_ID,
  command: 'npm run build --token=secret',
  isBackgrounded: true,
  status: 'running',
  startTime: 1000,
  runtimeMs: 9000,
  cwd: '/private',
  label: 'private',
  description: 'private',
};
const runtime = {
  v: 1 as const,
  sessionId: 'session',
  taskId: build.id,
  runtime: { outputBytes: 30, outputAgeMs: 3000, outputTail: 'secret' },
};
const getTaskRuntime = vi.fn<DaemonSessionActions['getTaskRuntime']>();
async function renderWait(
  tasks: DaemonSessionShellTaskStatus[],
  description = 'Wait for build',
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <SessionShellDetailsProvider
          sessionId="session"
          sessionActions={{ getTaskRuntime } as unknown as DaemonSessionActions}
          tasks={tasks}
          onOpenShell={undefined}
        >
          <ToolGroup
            tools={[{ ...wait, args: { ...wait.args, description } }]}
          />
        </SessionShellDetailsProvider>
      </I18nProvider>,
    ),
  );
  return container.querySelector('button')!;
}

it('labels concurrent activity separately without leaking arguments or polling on ticks', async () => {
  getTaskRuntime.mockReset().mockResolvedValue(runtime);
  const button = await renderWait([
    build,
    { ...build, id: 'fg', isBackgrounded: false },
  ]);
  expect(button.textContent).toContain('0:02 left in wait');
  expect(button.textContent).toContain(
    'Session background · npm run build · Running · Last output 3s ago',
  );
  expect(button.outerHTML).not.toMatch(/private|secret/);
  expect(getTaskRuntime).toHaveBeenCalledWith(BUILD_ID, {
    tailBytes: 65536,
  });
  act(() => vi.advanceTimersByTime(1000));
  expect(button.textContent).toContain('Last output 4s ago');
  expect(getTaskRuntime).toHaveBeenCalledTimes(1);
  act(() => button.click());
  expect(button.textContent).not.toContain('Session background');
});

it.each([
  ['npx vitest run', ' Tests  1 failed | 1 passed (4)'],
  [
    'pnpm exec playwright test',
    'Running 4 tests using 2 workers\n  ✘  3 private › secret (5ms)\n  ✓  1 private › first (3ms)',
  ],
])(
  'shows linked test results for %s without exposing titles',
  async (command, outputTail) => {
    getTaskRuntime.mockReset().mockResolvedValue({
      ...runtime,
      runtime: { ...runtime.runtime, outputTail, outputBytes: 120 },
    });
    const button = await renderWait(
      [{ ...build, command }],
      `Wait for ${BUILD_ID}`,
    );
    expect(getTaskRuntime).toHaveBeenCalledWith(BUILD_ID, { tailBytes: 65536 });
    expect(button.textContent).toContain('Tests 2/4');
    if (command === 'npx vitest run') {
      expect(button.textContent).toContain('1 failed');
    } else {
      expect(button.textContent).not.toMatch(/\bfailed\b/);
    }
    expect(button.outerHTML).not.toMatch(/private|secret/);
    expect(
      button.querySelector<HTMLElement>('[class*="track"] > span')!.style.width,
    ).toBe('50%');
  },
);

it('keeps the timer for a linked Playwright line reporter position', async () => {
  const outputTail = 'Running 2 tests using 1 worker\n[2/2] private › secret';
  getTaskRuntime.mockReset().mockResolvedValue({
    ...runtime,
    runtime: { ...runtime.runtime, outputTail, outputBytes: 80 },
  });
  const button = await renderWait(
    [{ ...build, command: 'playwright test --reporter=line' }],
    `Wait for ${BUILD_ID}`,
  );
  expect(button.textContent).toContain('Current test 2/2');
  expect(
    parseFloat(
      button.querySelector<HTMLElement>('[class*="track"] > span')!.style.width,
    ),
  ).toBeLessThan(100);
});

it('only requests output age for opaque test scripts', async () => {
  getTaskRuntime.mockReset().mockResolvedValue(runtime);
  await renderWait([{ ...build, command: 'npm test' }], `Wait for ${BUILD_ID}`);
  expect(getTaskRuntime).toHaveBeenCalledWith(BUILD_ID, { tailBytes: 1 });
});

it('switches only a linked bar to package counts and reverts on data loss', async () => {
  const task = { ...build, command: 'npm run build' };
  const outputTail =
    'Scope: 2 of 3 workspace projects\n' +
    'packages/private build$ secret\n' +
    'packages/other build$ tsc\n' +
    'packages/private build: Done\n' +
    'waiting';
  const result = {
    ...runtime,
    runtime: {
      ...runtime.runtime,
      outputTail,
      outputBytes: outputTail.length + 1,
    },
  };
  getTaskRuntime.mockReset().mockResolvedValue(result);
  const button = await renderWait([task]);
  const width = () =>
    parseFloat(
      button.querySelector<HTMLElement>('[class*="track"] > span')!.style.width,
    );
  expect(width()).toBeCloseTo(66.67);
  expect(button.textContent).toContain(
    'Session background · npm run build · Packages built 1/2',
  );
  expect(button.outerHTML).not.toMatch(/secret|private|Scope/);
  await renderWait([task], `Wait for ${BUILD_ID}`);
  expect(width()).toBe(50);
  expect(button.textContent).not.toContain('Session background');
  act(() => vi.advanceTimersByTime(1000));
  expect(button.textContent).toContain('0:01 left in wait');
  expect(width()).toBe(50);
  expect(getTaskRuntime).toHaveBeenCalledTimes(1);
  expect(getTaskRuntime).toHaveBeenCalledWith(BUILD_ID, {
    tailBytes: 65536,
  });
  getTaskRuntime.mockResolvedValue({
    ...result,
    runtime: { ...result.runtime, outputTailTruncated: true },
  });
  await renderWait([{ ...task }], `Wait for ${BUILD_ID}`);
  expect(button.textContent).not.toContain('Packages built');
  expect(width()).toBeCloseTo(83.33);
});

it('uses the newer settled snapshot even when its output age is older', async () => {
  const task = { ...build, command: 'npm run build' };
  const firstTail =
    'Scope: 2 of 2 workspace projects\n' +
    'packages/a build$ tsc\n' +
    'packages/b build$ tsc\n' +
    'packages/a build: Done\n' +
    'output';
  const secondTail = `${firstTail}\npackages/b build: Done`;
  const first =
    Promise.withResolvers<
      Awaited<ReturnType<DaemonSessionActions['getTaskRuntime']>>
    >();
  const second =
    Promise.withResolvers<
      Awaited<ReturnType<DaemonSessionActions['getTaskRuntime']>>
    >();
  getTaskRuntime
    .mockReset()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  await renderWait([task]);
  act(() => vi.advanceTimersByTime(3000));
  await renderWait([{ ...task }]);
  await act(async () => {
    first.resolve({
      ...runtime,
      runtime: {
        ...runtime.runtime,
        outputBytes: firstTail.length + 1,
        outputAgeMs: 3000,
        outputTail: firstTail,
      },
    });
    await Promise.resolve();
  });
  expect(container.querySelector('button')?.textContent).toContain(
    'Packages built 1/2',
  );
  await act(async () => {
    second.resolve({
      ...runtime,
      runtime: {
        ...runtime.runtime,
        outputBytes: secondTail.length + 1,
        outputAgeMs: 6100,
        outputTail: secondTail,
      },
    });
    await Promise.resolve();
  });
  expect(container.querySelector('button')?.textContent).toContain(
    'Packages built 2/2',
  );
});

it('replaces cached progress with terminal status', async () => {
  const task = { ...build, command: 'npm run build' };
  const outputTail =
    'Scope: 2 of 3 workspace projects\n' +
    'packages/private build$ secret\n' +
    'packages/other build$ tsc\n' +
    'packages/private build: Done\n' +
    'waiting';
  getTaskRuntime.mockReset().mockResolvedValue({
    ...runtime,
    runtime: {
      ...runtime.runtime,
      outputTail,
      outputBytes: outputTail.length + 1,
    },
  });
  const button = await renderWait([task], `Wait for ${BUILD_ID}`);
  expect(button.textContent).toContain('Packages built 1/2');
  await renderWait([{ ...task, status: 'failed' }], `Wait for ${BUILD_ID}`);
  expect(button.textContent).toContain('Failed');
  expect(button.textContent).not.toMatch(/Packages built|Last output/);
});

it.each(['', 'sleep 6 # intentional-sleep: secret'])(
  'shows session activity without a visible wait reason (%s)',
  async (description) => {
    getTaskRuntime.mockReset().mockResolvedValue(runtime);
    const button = await renderWait([build], description);
    expect(button.textContent).toContain('0:02 left in wait');
    expect(button.textContent).toContain(
      'Session background · npm run build · Running · Last output 3s ago',
    );
    expect(button.outerHTML).not.toMatch(/sleep 6|secret/);
  },
);

it('deduplicates repeated task ids and requires the production id alphabet', async () => {
  getTaskRuntime.mockReset().mockResolvedValue(runtime);
  const tasks = [build, { ...build, id: OTHER_ID, command: 'npm test' }];
  let button = await renderWait(
    tasks,
    `Wait for ${BUILD_ID}; stop if ${BUILD_ID} fails`,
  );
  expect(button.textContent).toContain('npm run build · Running');
  expect(button.textContent).not.toContain('Session background');
  button = await renderWait(tasks, `Wait for ${BUILD_ID}-output to be written`);
  expect(button.textContent).toContain('npm run build · Running');
  expect(button.textContent).not.toContain('Session background');
  button = await renderWait(tasks, `Wait for ${BUILD_ID}abc`);
  expect(button.textContent).toContain('Running × 2');
  expect(button.textContent).not.toContain('npm run build');
  button = await renderWait(
    tasks,
    `Wait for ${BUILD_ID} and ${OTHER_ID} and ${BUILD_ID}`,
  );
  expect(button.textContent).not.toMatch(/npm run build|×/);
});

it('uses only the explicit target and keeps terminal results distinct from waiting', async () => {
  getTaskRuntime.mockReset();
  const tasks = [build, { ...build, id: OTHER_ID, command: 'npm test' }];
  const button = await renderWait(tasks);
  expect(button.textContent).toContain('Running × 2');
  await renderWait(tasks, `Wait for ${MISSING_ID}`);
  expect(button.textContent).not.toMatch(/Session background|npm|×/);
  await renderWait(tasks, `Wait for ${BUILD_ID} and ${OTHER_ID}`);
  expect(button.textContent).not.toContain('npm');
  await renderWait(
    [{ ...build, status: 'failed' }, tasks[1]],
    `Wait for ${BUILD_ID}`,
  );
  expect(button.textContent).toContain('npm run build · Failed');
  expect(button.textContent).toContain('0:02 left');
  expect(getTaskRuntime).not.toHaveBeenCalled();
});

it('drops stale running snapshots and does not bind hidden task ids', async () => {
  getTaskRuntime.mockReset().mockResolvedValue(runtime);
  const button = await renderWait([build], `${'x'.repeat(120)} ${BUILD_ID}`);
  expect(button.textContent).not.toContain('npm');
  await renderWait([build]);
  expect(button.textContent).toContain('npm run build');
  act(() => vi.advanceTimersByTime(11000));
  expect(button.textContent).not.toContain('npm');
  expect(button.textContent).toContain('0:00 left');
  const fill = button.querySelector<HTMLElement>('[class*="track"] > span');
  expect(fill).not.toBeNull();
  expect(parseFloat(fill!.style.width)).toBeCloseTo(100);
  await renderWait([{ ...build }]);
  expect(button.textContent).toContain('npm run build');
});

it('re-samples on task snapshot updates and keeps the newest sample', async () => {
  const first = Promise.withResolvers<typeof runtime>();
  const second = Promise.withResolvers<typeof runtime>();
  getTaskRuntime
    .mockReset()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  await renderWait([build]);
  await renderWait([{ ...build }]);
  expect(getTaskRuntime).toHaveBeenCalledTimes(2);
  await act(async () => {
    second.resolve({
      ...runtime,
      runtime: { ...runtime.runtime, outputAgeMs: 1000 },
    });
    await Promise.resolve();
  });
  expect(container.querySelector('button')?.textContent).toContain(
    'Last output 1s ago',
  );
  await act(async () => {
    first.resolve(runtime);
    await Promise.resolve();
  });
  expect(container.querySelector('button')?.textContent).toContain(
    'Last output 1s ago',
  );
});

it('samples after a hidden tab becomes visible', async () => {
  let hidden = true;
  const descriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  try {
    getTaskRuntime.mockReset().mockResolvedValue(runtime);
    await renderWait([build]);
    expect(getTaskRuntime).not.toHaveBeenCalled();
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(getTaskRuntime).toHaveBeenCalledTimes(1);
    expect(container.querySelector('button')?.textContent).toContain(
      'Last output 3s ago',
    );
  } finally {
    if (descriptor) Object.defineProperty(document, 'hidden', descriptor);
  }
});

it('binds an explicit task id wrapped in control characters', async () => {
  getTaskRuntime.mockReset().mockResolvedValue(runtime);
  const tasks = [build, { ...build, id: OTHER_ID, command: 'npm test' }];
  const button = await renderWait(tasks, `Wait for \u2066${BUILD_ID}\u2069`);
  expect(button.textContent).toContain('npm run build · Running');
  expect(button.textContent).not.toContain('Session background');
});

it('keeps the task binding when only control characters were escaped', async () => {
  getTaskRuntime.mockReset().mockResolvedValue(runtime);
  const tasks = [build, { ...build, id: OTHER_ID, command: 'npm test' }];
  const button = await renderWait(tasks, `Wait for ${BUILD_ID}\u200f`);
  expect(button.textContent).toContain('npm run build · Running');
  expect(button.textContent).not.toContain('Session background');
});

it('allows explicit legacy tasks without isBackgrounded but not implicit ones', async () => {
  getTaskRuntime.mockReset().mockResolvedValue(runtime);
  const legacy = { ...build };
  delete legacy.isBackgrounded;
  let button = await renderWait([legacy], `Wait for ${BUILD_ID}`);
  expect(button.textContent).toContain('npm run build · Running');
  button = await renderWait([legacy], 'Wait for build');
  expect(button.textContent).not.toContain('npm run build');
  expect(button.textContent).not.toContain('Session background');
});

it('clears prior samples and ignores old replies when switching back', async () => {
  const pendingAgain = Promise.withResolvers<typeof runtime>();
  getTaskRuntime
    .mockReset()
    .mockResolvedValueOnce(runtime)
    .mockResolvedValueOnce({ ...runtime, taskId: OTHER_ID })
    .mockReturnValueOnce(pendingAgain.promise);
  const tasks = [build, { ...build, id: OTHER_ID, command: 'npm test' }];
  await renderWait(tasks, `Wait for ${BUILD_ID}`);
  expect(container.querySelector('button')?.textContent).toContain(
    'Last output 3s ago',
  );
  await renderWait(tasks, `Wait for ${OTHER_ID}`);
  await renderWait(tasks, `Wait for ${BUILD_ID}`);
  expect(container.querySelector('button')?.textContent).toContain(
    'npm run build · Running',
  );
  expect(container.querySelector('button')?.textContent).not.toContain(
    'Last output',
  );
  await act(async () => {
    pendingAgain.resolve(runtime);
    await Promise.resolve();
  });
  expect(container.querySelector('button')?.textContent).toContain(
    'Last output 3s ago',
  );
});

it('resets parser state when switching eligible builds or their start time', async () => {
  const buildA = { ...build, command: 'npm run build' };
  const buildB = {
    ...build,
    id: OTHER_ID,
    command: 'npm run build',
    startTime: 2000,
  };
  const reply = (taskId: string, outputTail: string) => ({
    ...runtime,
    taskId,
    runtime: {
      outputBytes: new TextEncoder().encode(outputTail).length + 1,
      outputAgeMs: 3000,
      outputTail,
    },
  });
  const tailA =
    'Scope: 2 of 2 workspace projects\n' +
    'packages/a build$ tsc\n' +
    'packages/b build$ tsc\n' +
    'packages/a build: Done\n' +
    'packages/b build: Done\n';
  const tailB =
    'Scope: 1 of 20 workspace projects\n' +
    'packages/only build$ tsc\n' +
    'running\n';
  const tailB2 =
    'Scope: 1 of 10 workspace projects\n' +
    'packages/again build$ tsc\n' +
    'packages/again build: Done\n';
  getTaskRuntime
    .mockReset()
    .mockResolvedValueOnce(reply(BUILD_ID, tailA))
    .mockResolvedValueOnce(reply(OTHER_ID, tailB))
    .mockResolvedValueOnce(reply(OTHER_ID, tailB2));
  const tasks = [buildA, buildB];
  const button = await renderWait(tasks, `Wait for ${BUILD_ID}`);
  expect(button.textContent).toContain('Packages built 2/2');
  await renderWait(tasks, `Wait for ${OTHER_ID}`);
  expect(button.textContent).toContain('Packages built 0/1');
  expect(button.textContent).not.toContain('Packages built 2/2');
  await renderWait(
    [buildA, { ...buildB, startTime: 5000 }],
    `Wait for ${OTHER_ID}`,
  );
  expect(button.textContent).toContain('Packages built 1/1');
  expect(getTaskRuntime).toHaveBeenCalledTimes(3);
});

it('anchors a slow runtime response to its request time', async () => {
  const pending = Promise.withResolvers<typeof runtime>();
  getTaskRuntime.mockReset().mockReturnValueOnce(pending.promise);
  await renderWait([build]);
  act(() => vi.advanceTimersByTime(9000));
  await act(async () => {
    pending.resolve({
      ...runtime,
      runtime: { ...runtime.runtime, outputAgeMs: 0 },
    });
    await Promise.resolve();
  });
  expect(container.querySelector('button')?.textContent).toContain(
    'Last output 9s ago',
  );
});

it('does not revive an older sample after a newer response cleared it', async () => {
  const first = Promise.withResolvers<typeof runtime>();
  const second = Promise.withResolvers<typeof runtime>();
  getTaskRuntime
    .mockReset()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  await renderWait([build]);
  await renderWait([{ ...build }]);
  await act(async () => {
    second.resolve({
      ...runtime,
      runtime: { outputBytes: 0, outputAgeMs: 9000 },
    });
    await Promise.resolve();
  });
  await act(async () => {
    first.resolve(runtime);
    await Promise.resolve();
  });
  expect(container.querySelector('button')?.textContent).not.toContain(
    'Last output',
  );
});

it('ignores replies requested before the tab was hidden', async () => {
  let hidden = false;
  const descriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  const first = Promise.withResolvers<typeof runtime>();
  const second = Promise.withResolvers<typeof runtime>();
  try {
    getTaskRuntime
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    await renderWait([build]);
    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(getTaskRuntime).toHaveBeenCalledTimes(2);
    await act(async () => {
      first.resolve(runtime);
      await Promise.resolve();
    });
    expect(container.querySelector('button')?.textContent).not.toContain(
      'Last output',
    );
    await act(async () => {
      second.resolve({
        ...runtime,
        runtime: { ...runtime.runtime, outputAgeMs: 1000 },
      });
      await Promise.resolve();
    });
    expect(container.querySelector('button')?.textContent).toContain(
      'Last output 1s ago',
    );
  } finally {
    if (descriptor) Object.defineProperty(document, 'hidden', descriptor);
  }
});

it('ignores stale replies, mismatched sessions and empty output', async () => {
  const pending = Promise.withResolvers<typeof runtime>();
  const task2 = { ...build, id: OTHER_ID };
  const task3 = { ...build, id: 'bg_3c4d5e6f' };
  const task4 = { ...build, id: 'bg_4d5e6f7a' };
  getTaskRuntime
    .mockReset()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({
      ...runtime,
      taskId: task2.id,
      sessionId: 'other',
    })
    .mockResolvedValueOnce({
      ...runtime,
      taskId: task3.id,
      runtime: { outputBytes: 0, outputAgeMs: 9000 },
    })
    .mockRejectedValueOnce(new Error('offline'));
  await renderWait([build]);
  await renderWait([task2]);
  await act(async () => pending.resolve(runtime));
  expect(container.querySelector('button')?.textContent).not.toContain(
    'Last output',
  );
  await renderWait([task3]);
  expect(container.querySelector('button')?.textContent).not.toContain(
    'Last output',
  );
  await renderWait([task4]);
  expect(container.querySelector('button')?.textContent).not.toContain(
    'Last output',
  );
  expect(getTaskRuntime).toHaveBeenCalledTimes(4);
});

it('shows the command and description without assignment values or argument tails', () => {
  const button = render(shell);
  expect(button.textContent).toContain('Build project');
  expect(button.querySelector('code bdi[dir=ltr]')?.textContent).toBe(
    'npm run build',
  );
  expect(button.outerHTML).not.toMatch(/secret|token=hidden/);
  expect(button.querySelector('time')?.textContent).toBe('9s');
  act(() => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.querySelector('time')).toBeNull();
  act(() => button.click());
  expect(button.querySelector('time')).not.toBeNull();
});

it('replaces the icon and visible running label only while collapsed', () => {
  const button = render(shell);
  const spinner = button.querySelector('[data-slot="spinner"]');
  expect(spinner?.getAttribute('role')).toBe('status');
  expect(spinner?.getAttribute('aria-label')).toBe('Loading');
  expect(spinner?.querySelector('circle')?.getAttribute('stroke-opacity')).toBe(
    '0.22',
  );
  expect(spinner?.getAttribute('width')).toBe('14');
  expect(spinner?.getAttribute('class')).toContain(
    'motion-reduce:animate-none',
  );
  expect(button.querySelector('[class*="liveCommands"]')).not.toBeNull();
  expect(button.querySelector('[data-waiting]')).toBeNull();
  expect(button.querySelector('[data-has-command]')).not.toBeNull();
  expect(button.querySelector('.sr-only')?.textContent).toBe('Running');
  act(() => {
    vi.advanceTimersByTime(74000);
  });
  expect(button.querySelector('time')?.textContent).toBe('1m 23s');
  act(() => button.click());
  expect(button.querySelector('[data-slot="spinner"]')).toBeNull();
  expect(button.querySelector('[class*="liveCommands"]')).toBeNull();
});

it('truncates and escapes the visible wait reason', () => {
  const description = `A\u202e${'x'.repeat(119)}`;
  const button = render({ ...wait, args: { ...wait.args, description } });
  expect(button.querySelector('bdi')?.textContent).toBe(
    `A\\u202e${'x'.repeat(118)}...`,
  );
  const fill = button.querySelector<HTMLElement>('[class*="track"] > span');
  expect(fill).not.toBeNull();
  expect(parseFloat(fill!.style.width)).toBeCloseTo(66.67);
});

it('shares a clock, keeps the reason at zero and removes rows only on status updates', () => {
  const button = render(shell, wait);
  const times = () =>
    Array.from(button.querySelectorAll('time'), (el) => el.textContent);
  expect(times()).toEqual(['9s', '4s']);
  expect(button.querySelectorAll('[data-waiting]')).toHaveLength(1);
  expect(button.querySelectorAll('[data-has-command]')).toHaveLength(1);
  expect(button.querySelector('[data-slot="spinner"]')).not.toBeNull();
  expect(button.querySelector('[data-waiting] bdi')?.textContent).toBe(
    'Allow sync',
  );
  expect(button.querySelector('[data-waiting] .sr-only')?.textContent).toBe(
    'Waiting',
  );
  expect(button.textContent).not.toContain('sleep 6');
  expect(button.textContent).not.toContain('secret');
  expect(button.textContent).toContain('0:02 left');
  expect(vi.getTimerCount()).toBe(1);
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(times()).toEqual(['12s', '7s']);
  expect(button.textContent).toContain('Allow sync');
  expect(button.textContent).toContain('0:00 left');
  const done = { ...wait, status: 'completed' as const };
  expect(render(shell, done).querySelector('[data-waiting]')).toBeNull();
  expect(button.textContent).not.toContain('Allow sync');
  expect(times()).toEqual(['12s']);
  expect(
    render({ ...shell, status: 'failed' }, done).querySelector('time'),
  ).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  'sleep 5 && npm test',
  'sleep 5; git status',
  'sleep 5 | cat',
  'sleep 5 &',
  'sleep 5 # intentional-sleep\necho ok',
  'sleep $TIME',
  'sleep 1 2',
  'sleep 5#not-comment',
  'echo sleep 5',
  'SLEEP 3',
  'sleep 4 > out',
  'sleep 5\ntrue',
  'sleep 5\n\n',
])('keeps %s running', (command) => {
  const button = render({ ...shell, args: { command } });
  expect(button.textContent).toContain('Running');
  expect(button.textContent).not.toMatch(/Waiting|left/);
});

it('accepts a single trailing line terminator on a literal sleep', () => {
  for (const command of ['sleep 5\n', 'sleep 5 # intentional-sleep\r\n']) {
    const button = render({ ...wait, args: { command } });
    expect(button.textContent).toContain('Waiting');
    expect(button.textContent).toContain('0:01 left');
    expect(button.querySelector('time')?.textContent).toBe('4s');
  }
});

it('caps the command prefix scan at 256 characters', () => {
  const withoutDescription = render({
    ...shell,
    args: {
      command: `${' '.repeat(300)}npm run build --secret`,
    },
  });
  expect(withoutDescription.querySelectorAll('code')).toHaveLength(1);
  expect(withoutDescription.querySelector('code')?.textContent).toBe('Shell');
  expect(withoutDescription.outerHTML).not.toContain('secret');

  const withDescription = render({
    ...shell,
    args: {
      ...shell.args,
      command: `${' '.repeat(300)}npm run build --secret`,
    },
  });
  expect(withDescription.textContent).toContain('Build project');
  expect(withDescription.querySelectorAll('code')).toHaveLength(0);
  expect(withDescription.outerHTML).not.toContain('secret');
});

it('omits the redundant generic Shell second row when a description exists and inlines commands without descriptions', () => {
  const describedGeneric = render({
    ...shell,
    args: {
      description: 'Search bundle for disk warnings',
      command: 'TOKEN="private" rg disk dist/',
    },
  });
  expect(describedGeneric.textContent).toContain(
    'Search bundle for disk warnings',
  );
  expect(describedGeneric.querySelectorAll('code')).toHaveLength(0);
  expect(describedGeneric.querySelector('[data-has-command]')).toBeNull();
  expect(describedGeneric.querySelector('time')?.textContent).toBe('9s');

  const describedEnv = render({
    ...shell,
    args: {
      description: 'Run python suite',
      command: 'PYTHONPATH=. python -m pytest tests/',
    },
  });
  expect(describedEnv.querySelector('code')?.textContent).toBe('python');
  expect(describedEnv.querySelector('[data-has-command]')).not.toBeNull();
  expect(describedEnv.outerHTML).not.toContain('tests/');

  const undescribed = render({
    ...shell,
    args: { command: 'git diff --stat' },
  });
  const undescribedCodes = undescribed.querySelectorAll('code');
  expect(undescribedCodes).toHaveLength(1);
  expect(undescribedCodes[0]?.textContent).toBe('git diff');
  expect(undescribed.querySelector('[data-has-command]')).toBeNull();
  expect(undescribedCodes[0]?.parentElement?.textContent).toContain('Running');
});

it.each([
  [
    'cd packages/cli && npx vitest run private.test.ts > log; tail log',
    'vitest run',
  ],
  ['cd packages/core && npm run build', 'npm run build'],
  [`cd ${'a'.repeat(236)} && npm run build --private`, 'npm run build'],
  [`cd ${'a'.repeat(236)} && npm run build; echo private`, 'npm run build'],
  ['npm run build'.padStart(256) + ':private', 'npm'],
  ['npm run build'.padStart(256), 'npm run build'],
  [`${' '.repeat(249)}privatesecret`, 'Shell'],
  ['JAVA_HOME=/private mvn test', 'mvn test'],
  ['JAVA_HOME=/private mvn package', 'mvn'],
  ['PYTHONPATH=. python -m pytest tests/', 'python'],
  ['CI=true cargo test --private', 'cargo'],
  ['SECRET=private', 'Shell'],
  ['FOO=1; private arg', 'Shell'],
  ['FOO=1 cd dir && private arg', 'Shell'],
  ['timeout 120 git fetch origin main', 'git fetch'],
  ['timeout --preserve-status 5 npm test', 'Shell'],
  ['corepack pnpm install --frozen-lockfile', 'pnpm install'],
  ['corepack yarn install --private', 'yarn install'],
  ['corepack enable', 'Shell'],
  ['npx tsc --noEmit', 'tsc'],
  ['cd packages/app && node server.js --private', 'node'],
  ['cd packages/app && python3 script.py --private', 'python3'],
  ['gh pr view 21519 --json private', 'gh pr view'],
  ['gh pr checks 21519', 'gh pr checks'],
  ['gh pr list --limit 10', 'gh pr list'],
  ['git status --short && git diff', 'git status +1'],
  ['git status --short && git clean -fdx', 'git status'],
  ['git status --short && git diff && git push', 'git status'],
  ['cd "dir && private" && npm test', 'Shell'],
  ['cd dir && private arg', 'Shell'],
  ['cd dir && FOO=1 private arg', 'Shell'],
  ['timeout 10 private arg', 'Shell'],
  ['FOO=1 timeout 10 private arg', 'Shell'],
  ['npx private run', 'Shell'],
  ['git status --short', 'git status'],
  ['git diff --private', 'git diff'],
  ['git; diff private', 'git'],
  ['npm run | build', 'npm'],
  ['npm run lint --private', 'npm run lint'],
  ['npm test --private', 'npm test'],
  ['pnpm test --private', 'pnpm test'],
  ['yarn install --private', 'yarn install'],
  ['curl https://private:token@example.invalid', 'curl'],
  ['node -e "private"', 'node'],
  ['TOKEN="private text" yarn build', 'Shell'],
])('limits the core of %s to %s', (command, core) => {
  const button = render({ ...shell, args: { command } });
  expect(button.querySelectorAll('code')).toHaveLength(1);
  expect(button.querySelector('code')?.textContent).toBe(core);
  expect(button.outerHTML).not.toContain('private');
});

it.each(['sleep 6', 'sleep 2m', 'sleep 2h'])(
  'keeps %s in expanded details only',
  (command) => {
    const button = render({ ...wait, args: { command } });
    expect(button.textContent).not.toContain(command);
    expect(button.querySelector('.lucide-clock')).not.toBeNull();
    expect(button.querySelector('[data-slot="spinner"]')).toBeNull();
    act(() => button.click());
    expect(container.textContent).toContain(command);
  },
);

it('fills only the wait interval and caps progress at expiry', () => {
  const button = render({ ...wait, args: { command: 'sleep 8' } });
  const fill = button.querySelector<HTMLElement>('[class*="track"] > span')!;
  expect(fill.style.width).toBe('50%');
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(fill.style.width).toBe('75%');
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(fill.style.width).toBe('100%');
});

it('shows a full bar immediately for a zero-duration wait', () => {
  const button = render({
    ...wait,
    startTime: Date.now(),
    args: { command: 'sleep 0' },
  });
  const fill = button.querySelector<HTMLElement>('[class*="track"] > span');
  expect(fill?.style.width).toBe('100%');
  expect(button.textContent).toContain('0:00 left');
});

it('rounds remaining fractions up, but does not invent a start time', () => {
  expect(
    render({ ...wait, args: { command: ' sleep 1.01m ' } }).textContent,
  ).toContain('0:57 left');
  const button = render({
    ...wait,
    startTime: undefined,
    args: {
      command: 'sleep 6 # private',
      description: 'Shell: sleep 6 # private',
    },
  });
  expect(button.outerHTML).not.toMatch(/sleep 6|private/);
  expect(button.querySelector('[class*="track"]')).toBeNull();
  expect(button.textContent).toContain('Waiting');
  expect(button.querySelector('[data-waiting] .sr-only')).toBeNull();
  expect(button.textContent).not.toContain('left');
  expect(button.querySelector('time')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves mixed tools, pending approval and background launchers', () => {
  const mixed = render(wait, {
    ...shell,
    toolName: 'ReadFile',
    args: { file_path: 'index.ts' },
  });
  expect(mixed.textContent).toContain('index.ts');
  expect(mixed.textContent).not.toContain('Waiting');
  expect(render({ ...wait, status: 'pending' }).textContent).not.toContain(
    'Waiting',
  );
  expect(
    render({ ...wait, args: { ...wait.args, is_background: true } })
      .textContent,
  ).not.toContain('Waiting');
  act(() =>
    root.render(
      <ToolGroup
        tools={[wait]}
        pendingApproval={{
          id: 'permission',
          toolCallId: wait.callId,
          content: [],
          options: [],
        }}
      />,
    ),
  );
  expect(container.querySelector('time')).toBeNull();
  expect(container.textContent).toContain('sleep 6');
});

it('defers to a host header override instead of live rows', () => {
  act(() =>
    root.render(
      <WebShellCustomizationProvider
        value={{ renderToolHeaderExtra: () => <span>custom header</span> }}
      >
        <I18nProvider language="en">
          <ToolGroup tools={[wait]} />
        </I18nProvider>
      </WebShellCustomizationProvider>,
    ),
  );
  const button = container.querySelector('button')!;
  expect(button.textContent).toContain('custom header');
  expect(button.textContent).not.toContain('Waiting');
  expect(button.querySelector('time')).toBeNull();
  act(() => button.click());
  expect(container.textContent).toContain('sleep 6');
});

it.each([
  ['cancelled', { ...shell, wasCancelled: true }],
  ['ended', { ...shell, endTime: 12000 }],
  ['background-mode', { ...shell, executionMode: 'background' }],
  [
    'run_in_background',
    { ...shell, args: { ...shell.args, run_in_background: true } },
  ],
  [
    'background-subagent',
    { ...shell, subContent: 'nested', rawOutput: { status: 'background' } },
  ],
] as Array<[string, ACPToolCall]>)(
  'keeps the old summary for a %s shell',
  (_name, tool) => {
    const button = render(tool);
    expect(button.querySelector('time')).toBeNull();
    expect(button.textContent).not.toContain('Waiting');
    expect(button.textContent).toContain('Build project');
  },
);

it('keeps the old summary for a lone background subagent', () => {
  const button = render({
    ...shell,
    callId: 'agent-bg',
    toolName: 'agent',
    args: { description: 'Background work', run_in_background: true },
  });
  expect(button.querySelector('time')).toBeNull();
  expect(button.textContent).toContain('Background work');
});

it('refuses unsafe or oversized sleep values', () => {
  for (const command of ['sleep 9999999999999991', 'sleep 00000000000000001']) {
    const button = render({ ...shell, args: { command } });
    expect(button.textContent).toContain('Running');
    expect(button.textContent).not.toMatch(/Waiting|left/);
    expect(button.querySelector('code')?.textContent).toBe('sleep');
  }
});

it('clamps a future start to zero elapsed and scales hour and day units', () => {
  const future = render({ ...wait, startTime: 12000 });
  expect(future.querySelector('time')?.textContent).toBe('0s');
  expect(container.textContent).toContain('0:06 left');
  expect(
    render({ ...wait, args: { command: 'sleep 2h' } }).textContent,
  ).toContain('119:56 left');
  expect(
    render({ ...wait, args: { command: 'sleep 1d' } }).textContent,
  ).toContain('1439:56 left');
});

it('escapes control characters and truncates long descriptions', () => {
  const escaped = render({
    ...shell,
    args: { ...shell.args, description: 'Build\x07\bnow' },
  });
  expect(escaped.textContent).toContain('Build\\u0007\\bnow');
  const long = render({
    ...shell,
    args: { ...shell.args, description: 'a'.repeat(130) },
  });
  expect(long.textContent).toContain(`${'a'.repeat(120)}...`);
  expect(long.textContent).not.toContain('a'.repeat(121));
});

it('keeps a streaming thought ahead of live rows', () => {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolGroup
          tools={[wait]}
          thoughts={[{ id: 't1', content: 'Pondering', isStreaming: true }]}
        />
      </I18nProvider>,
    ),
  );
  const button = container.querySelector('button')!;
  expect(button.textContent).toContain('Thinking');
  expect(button.textContent).not.toContain('Waiting');
  expect(button.querySelector('time')).toBeNull();
});

it.each(['readonly', 'document'] as const)(
  'does not add live rows to %s',
  (mode) => {
    act(() =>
      root.render(
        <TranscriptRenderModeProvider value={mode}>
          <ToolGroup tools={[wait]} />
        </TranscriptRenderModeProvider>,
      ),
    );
    expect(container.querySelector('button')?.textContent).toContain(
      'Allow sync',
    );
    expect(container.querySelector('button time')).toBeNull();
  },
);

it('does not add live rows when built for transcripts', () => {
  vi.stubEnv('MODE', 'transcript');
  try {
    const button = render(wait);
    expect(button.textContent).toContain('Allow sync');
    expect(button.textContent).not.toContain('Waiting');
    expect(button.querySelector('time')).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  [
    'en',
    'Running',
    'Waiting',
    '0:02 left in wait',
    'Session background',
    'Last output 3s ago',
  ],
  [
    'zh-CN',
    '正在执行',
    '定时等待',
    '本轮等待剩余 0:02',
    '本会话后台',
    '最近输出 3s前',
  ],
  [
    'zh-TW',
    '正在執行',
    '定時等待',
    '本輪等待剩餘 0:02',
    '本工作階段背景',
    '最近輸出 3s前',
  ],
  [
    'ja',
    '実行中',
    '待機中',
    '待機残り 0:02',
    'セッションのバックグラウンド',
    '最終出力 3s前',
  ],
  [
    'ru',
    'Выполняется',
    'Ожидание',
    'Осталось 0:02 ожидания',
    'В фоне сеанса',
    'Вывод 3s назад',
  ],
  [
    'ar',
    'قيد التنفيذ',
    'قيد الانتظار',
    'المتبقي 0:02 للانتظار',
    'خلفية الجلسة',
    'آخر إخراج منذ 3s',
  ],
] as const)(
  'renders the %s catalog',
  async (language, running, waiting, remaining, background, outputAge) => {
    await loadLanguage(language);
    const t = getTranslator(language);
    expect(t('runningCommands.live.running')).toBe(running);
    expect(t('runningCommands.live.waiting')).toBe(waiting);
    expect(t('runningCommands.live.remaining', { time: '0:02' })).toBe(
      remaining,
    );
    expect(t('runningCommands.live.background')).toBe(background);
    expect(t('runningCommands.live.outputAge', { time: '3s' })).toBe(outputAge);
    act(() =>
      root.render(
        <I18nProvider language={language}>
          <ToolGroup
            tools={[shell, { ...wait, args: { command: 'sleep 6' } }]}
          />
        </I18nProvider>,
      ),
    );
    expect(container.querySelector('.sr-only')?.textContent).toBe(running);
    expect(container.textContent).toContain(waiting);
    expect(container.textContent).toContain(remaining);
  },
);
