// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { WebShellCustomizationProvider } from '../../customization';
import { getTranslator, I18nProvider, loadLanguage } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { ToolGroup } from './ToolGroup';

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

it('shows the command and description without assignment values or argument tails', () => {
  const button = render(shell);
  const summary = button.children[1];
  expect(summary.children).toHaveLength(1);
  expect(summary.textContent).toContain('Build project');
  expect(summary.textContent).toContain('npm run build');
  expect(summary.textContent).toContain('0:09');
  expect(button.querySelector('code bdi[dir=ltr]')?.textContent).toBe(
    'npm run build',
  );
  expect(button.outerHTML).not.toMatch(/secret|token=hidden/);
  expect(button.querySelector('time')?.textContent).toBe('0:09');
  act(() => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.querySelector('time')?.textContent).toBe('0:09');
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(button.querySelector('time')?.textContent).toBe('0:12');
  act(() => button.click());
  expect(button.querySelector('time')).not.toBeNull();
});

it('shares a clock, keeps Waiting at zero and removes rows only on status updates', () => {
  const button = render(shell, wait);
  const times = () =>
    Array.from(button.querySelectorAll('time'), (el) => el.textContent);
  expect(times()).toEqual(['0:09']);
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).toContain('Allow sync');
  expect(button.textContent).toContain('sleep 6');
  expect(button.textContent).not.toContain('secret');
  expect(button.textContent).toContain('0:02 left');
  expect(vi.getTimerCount()).toBe(1);
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(times()).toEqual(['0:12']);
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).toContain('0:00 left');
  const done = { ...wait, status: 'completed' as const };
  expect(render(shell, done).textContent).not.toContain('Waiting');
  expect(times()).toEqual(['0:12']);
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
    expect(button.querySelector('time')).toBeNull();
    expect(button.querySelector('code')?.textContent).toBe('sleep 5');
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
  expect(describedGeneric.querySelector('time')?.textContent).toBe('0:09');

  const undescribed = render({
    ...shell,
    args: { command: 'git diff --stat' },
  });
  const undescribedCodes = undescribed.querySelectorAll('code');
  expect(undescribedCodes).toHaveLength(1);
  expect(undescribedCodes[0]?.textContent).toBe('git diff');
  expect(undescribedCodes[0]?.parentElement?.textContent).toContain('Running');
});

it.each([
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

it('keeps the literal sleep unit suffix in the command label', () => {
  for (const [command, label] of [
    ['sleep 6', 'sleep 6'],
    ['sleep 2m', 'sleep 2m'],
    ['sleep 2h', 'sleep 2h'],
  ] as const) {
    expect(
      render({ ...wait, args: { command } }).querySelector('code')?.textContent,
    ).toBe(label);
  }
});

it('rounds remaining fractions up, but does not invent a start time', () => {
  expect(
    render({ ...wait, args: { command: ' sleep 1.01m ' } }).textContent,
  ).toContain('0:57 left');
  const button = render({ ...wait, startTime: undefined });
  expect(button.textContent).toContain('Waiting');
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
  const future = render({ ...shell, startTime: 12000 });
  expect(future.querySelector('time')?.textContent).toBe('0:00');
  expect(render({ ...wait, startTime: 12000 }).textContent).toContain(
    '0:06 left',
  );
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
  ['en', 'Running', 'Waiting', '0:02 left'],
  ['zh-CN', '正在执行', '等待中', '剩余 0:02'],
  ['zh-TW', '正在執行', '等待中', '剩餘 0:02'],
  ['ru', 'Выполняется', 'Ожидание', 'Осталось 0:02'],
  ['ar', 'قيد التنفيذ', 'قيد الانتظار', 'المتبقي 0:02'],
] as const)(
  'renders the %s catalog',
  async (language, running, waiting, remaining) => {
    await loadLanguage(language);
    expect(getTranslator(language)('runningCommands.live.running')).toBe(
      running,
    );
    act(() =>
      root.render(
        <I18nProvider language={language}>
          <ToolGroup tools={[wait]} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain(waiting);
    expect(container.textContent).toContain(remaining);
  },
);

const liveOutput = {
  ansiOutput: [[{ text: 'PASS src/a.test.ts' }], [{ text: 'Tests 2 passed' }]],
  totalLines: 2,
  totalBytes: 40,
};

it('keeps the sleep countdown in the header while expanded', () => {
  const button = render(wait);
  expect(button.textContent).toContain('0:02 left');
  act(() => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.textContent).toContain('0:02 left');
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).toContain('0:00 left');
});

it('never renders command output or a line count in the collapsed live row', () => {
  const button = render({ ...shell, rawOutput: liveOutput });
  expect(button.textContent).toContain('Build project');
  expect(button.textContent).toContain('npm run build');
  expect(button.textContent).toContain('0:09');
  expect(button.textContent).not.toContain('Tests 2 passed');
  expect(button.textContent).not.toContain('PASS src/a.test.ts');
  expect(button.textContent).not.toContain('2 lines');
  expect(button.querySelector('[class*="tail"]')).toBeNull();

  const secret = render({
    ...shell,
    rawOutput: {
      ansiOutput: [[{ text: 'Authorization: Bearer supersecret token=abcd' }]],
      totalLines: 24,
    },
  });
  expect(secret.outerHTML).not.toMatch(/supersecret|token=abcd/);
  expect(secret.textContent).not.toContain('24 lines');
  expect(secret.querySelector('[class*="tail"]')).toBeNull();

  const waited = render({ ...wait, rawOutput: liveOutput });
  expect(waited.textContent).toContain('0:02 left');
  expect(waited.textContent).not.toContain('Tests 2 passed');
});

it('caps parallel live commands and summarizes the rest', () => {
  const tools: ACPToolCall[] = ['alpha', 'beta', 'gamma', 'delta'].map(
    (callId, index) => ({
      ...shell,
      callId,
      args: {
        ...shell.args,
        description: `Task ${index + 1}`,
        command: 'npm test',
      },
    }),
  );
  const button = render(...tools);
  expect(button.querySelectorAll('code')).toHaveLength(3);
  expect(button.textContent).toContain('Task 3');
  expect(button.textContent).not.toContain('Task 4');
  expect(button.textContent).toContain('+1 more');
});
