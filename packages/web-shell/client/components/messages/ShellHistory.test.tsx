// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { getTranslator, I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import {
  createToolRevealStore,
  ToolRevealFollowPauseProvider,
  ToolRevealProvider,
} from '../../toolRevealContext';
import { projectShellHistory } from './ShellHistory';
import { ToolGroup } from './ToolGroup';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const result = {
  type: 'shell_result',
  version: 1,
  text: 'ok',
  output: 'ok',
  directory: '/project',
  exitCode: 0,
  signal: null,
  pid: 1,
  error: null,
  outcome: 'completed',
  notices: [],
  truncated: false,
  outputFiles: [],
};
function shell(
  callId: string,
  command = 'sleep 60',
  overrides: Partial<ACPToolCall> = {},
): ACPToolCall {
  return {
    callId,
    toolName: 'run_shell_command',
    status: 'completed',
    args: { command, description: 'Wait for the build' },
    rawOutput: result,
    ...overrides,
  };
}

const cleanups: Array<() => void> = [];
function mount(node: ReactNode) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);
  cleanups.push(() => {
    act(() => root.unmount());
    div.remove();
  });
  act(() => root.render(node));
  return div;
}
afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn());
  vi.unstubAllGlobals();
});

it('uses terminal evidence, not completion, descriptions or launch receipts', () => {
  const tools = [
    shell('ok'),
    shell('cancel', 'sleep 5', { status: 'failed', wasCancelled: true }),
    shell('failed', 'build', { status: 'failed' }),
    shell('other', '', { toolName: 'ReadFile', status: 'failed' }),
    ...[
      { exitCode: 3 },
      { signal: 9 },
      { error: 'oops' },
      { outcome: 'failed' },
      { outcome: 'timed_out' },
      { outcome: 'cancelled', exitCode: 1 },
      { exitCode: null },
      { version: 2 },
    ].map((patch, i) =>
      shell(`r${i}`, 'test', { rawOutput: { ...result, ...patch } }),
    ),
    ...[
      { rawOutput: 'Exit code: 0' },
      { rawOutput: 'Background shell started.\nid: bg_a' },
      { executionMode: 'background' as const },
      { backgroundResultPending: true },
      { args: { is_background: true } },
      { args: { run_in_background: true } },
    ].map((patch, i) => shell(`b${i}`, 'test', patch)),
  ];
  expect(projectShellHistory(tools)).toMatchObject({
    counts: { succeeded: 1, failed: 6, cancelled: 2, unknown: 8 },
    firstFailure: 'failed',
  });
});

it('opens the first failure from a closed group and restores all 30 calls in order', () => {
  const tools = Array.from({ length: 30 }, (_, i) =>
    shell(
      String(i),
      i < 18
        ? i % 2
          ? 'tail -n 10 build.log'
          : `sleep ${i + 1}`
        : 'echo ok >>build.log',
      i === 19 || i === 28 ? { status: 'failed' } : {},
    ),
  );
  const original = structuredClone(tools);
  const div = mount(
    <I18nProvider language="zh-CN">
      <ToolGroup tools={tools} />
    </I18nProvider>,
  );
  const rows = () =>
    Array.from(
      div.querySelectorAll<HTMLElement>('[data-transcript-tool-call-id]'),
      (row) => row.dataset.transcriptToolCallId,
    );
  const click = (button: HTMLButtonElement) => act(() => button.click());
  expect(rows()).toEqual([]);
  const failure = div.querySelector<HTMLButtonElement>(
    'button[aria-label*="定位首个失败"]',
  )!;
  expect(failure.textContent).toBe('失败 2');
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    frames.push(cb),
  );
  click(failure);
  const first = div.querySelector<HTMLElement>(
    '[data-transcript-tool-call-id="19"]',
  )!;
  first.scrollIntoView = vi.fn();
  frames.forEach((cb) => cb(0));
  expect(first.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
  expect(first.contains(document.activeElement)).toBe(true);
  expect(first.querySelector('[data-shell-command-card]')).not.toBeNull();
  expect(
    div.querySelector(
      '[data-transcript-tool-call-id="28"] [data-shell-command-card]',
    ),
  ).toBeNull();
  expect(rows()).toEqual(tools.slice(18).map((t) => t.callId));
  const fold = Array.from(div.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('等待 9 次 · 检查 9 次'),
  )!;
  click(fold);
  expect(rows()).toEqual(tools.map((t) => t.callId));
  click(fold);
  expect(rows()).toHaveLength(12);
  expect(tools).toEqual(original);
});

it.each([
  'sleep 1; touch x',
  'sleep 1\necho a',
  'sleep 2 > log',
  'sleep $(touch x)',
  'git status && git add .',
  'tail -n 2 log | tee x',
  'gh run view 3 --log > x',
  'gh pr merge 4',
  'ps -p 1 &',
  '',
])('does not fold %s despite identical wait descriptions', (command) => {
  const tools = [shell('a', command), shell('b', command)];
  expect(projectShellHistory(tools).renderRows((t) => [t.callId])).toEqual([
    'a',
    'b',
  ]);
});

it.each([
  'sleep 1.5s',
  'ps -p 42 -o etime,stat',
  'git status --short',
  'gh pr checks 42',
  'gh run view 42 --json status',
  'tail -n 3 build.log',
])('folds repeated %s', (command) => {
  const tools = [shell('a', command), shell('b', command)];
  expect(projectShellHistory(tools).renderRows((t) => [t.callId])).toHaveLength(
    1,
  );
});

it('breaks on context, status, thought, tool and probe changes', () => {
  const a = shell('a');
  for (const patch of [
    { parentToolCallId: 'parent' },
    { agentPath: '/child' },
    { args: { command: 'sleep 60', cwd: '/other' } },
    { args: { command: 'sleep 60', directory: '/other' } },
    { args: { command: 'sleep 60', env: {} } },
    { rawOutput: { ...result, directory: '/other' } },
    { rawOutput: undefined },
    { status: 'failed' as const },
    { wasCancelled: true },
    { toolName: 'ReadFile' },
  ]) {
    const history = projectShellHistory([
      a,
      shell('b', 'sleep 60', patch),
      shell('c'),
    ]);
    expect(history.renderRows((t) => [t.callId])).toEqual(['a', 'b', 'c']);
  }
  expect(
    projectShellHistory(
      [a, shell('b')],
      [{ content: 'reason', beforeToolCallId: 'b' }],
    ).renderRows((t) => [t.callId]),
  ).toEqual(['a', 'b']);
  expect(
    projectShellHistory([
      shell('a', 'tail one'),
      shell('b', 'tail two'),
    ]).renderRows((t) => [t.callId]),
  ).toEqual(['a', 'b']);
});

it('keeps a one-off check and the row bearing a thought visible', () => {
  const tools = [
    shell('a'),
    shell('b'),
    shell('check', 'git status'),
    shell('d'),
    shell('e'),
    shell('f'),
  ];
  const history = projectShellHistory(tools, [
    { content: 'switch', beforeToolCallId: 'd' },
  ]);
  expect(history.renderRows((t) => [t.callId])).toEqual([
    expect.any(Object),
    'check',
    'd',
    expect.any(Object),
  ]);
});

it('keeps a lone shell turn and a one-shell mixed group free of counters', () => {
  const single = mount(
    <I18nProvider language="en">
      <ToolGroup tools={[shell('only')]} />
    </I18nProvider>,
  );
  expect(single.textContent).not.toContain('1 succeeded');
  const mixed = mount(
    <I18nProvider language="en">
      <ToolGroup
        tools={[
          shell('only'),
          shell('read', '', {
            toolName: 'ReadFile',
            rawOutput: 'file contents',
          }),
        ]}
      />
    </I18nProvider>,
  );
  for (const group of [single, mixed]) {
    act(() =>
      group.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(),
    );
    expect(group.textContent).not.toContain('1 succeeded');
  }
});

it('labels Shell calls in a mixed group', () => {
  const div = mount(
    <I18nProvider language="en">
      <ToolGroup
        tools={[
          shell('a'),
          shell('b'),
          shell('read', '', {
            toolName: 'ReadFile',
            rawOutput: 'file contents',
          }),
        ]}
      />
    </I18nProvider>,
  );
  const toggle = div.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  expect(div.textContent).not.toContain('2 succeeded');
  act(() => toggle.click());
  const succeeded = Array.from(div.querySelectorAll('span')).find(
    (span) => span.textContent === '2 succeeded',
  );
  expect(succeeded).toBeDefined();
  expect(
    Array.from(succeeded!.parentElement!.children, (el) => el.textContent),
  ).toEqual(['Shell', '2 succeeded']);
  act(() => toggle.click());
  expect(div.textContent).not.toContain('2 succeeded');
});

it('shows only failures until expanded and hides zero outcomes', () => {
  const div = mount(
    <I18nProvider language="en">
      <ToolGroup
        tools={[
          shell('bad', 'false', { status: 'failed' }),
          shell('cancel', 'sleep 3', { wasCancelled: true }),
          shell('pending', 'sleep 2', { rawOutput: undefined }),
        ]}
      />
    </I18nProvider>,
  );
  const toggle = div.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  const outcomes = () =>
    Array.from(toggle.nextElementSibling!.children, (el) => el.textContent);
  expect(outcomes()).toEqual(['1 failed']);
  act(() => toggle.click());
  expect(outcomes()).toEqual(['1 failed', '1 cancelled', '1 unknown']);
  act(() => toggle.click());
  expect(outcomes()).toEqual(['1 failed']);
});

it('keeps a lone command timeout separate when expanding a mixed group', () => {
  const div = mount(
    <I18nProvider language="en">
      <ToolGroup
        tools={[
          shell('a', 'test', {
            rawOutput: { ...result, outcome: 'timed_out' },
          }),
          { callId: 'b', toolName: 'read_file', status: 'failed' },
          {
            callId: 'c',
            toolName: 'read_file',
            status: 'completed',
            args: { path: 'ok' },
          },
        ]}
      />
    </I18nProvider>,
  );
  const header = div.querySelector('button')!;
  expect(header.textContent).toContain('1 failed');
  expect(div.textContent?.match(/1 timed out/g)).toHaveLength(1);
  act(() => header.click());
  expect(header.textContent).toContain('1 failed · 1 timed out');
});

it('prioritizes cancellation over a structured shell timeout', () => {
  const history = projectShellHistory([
    shell('a', 'test', {
      wasCancelled: true,
      rawOutput: { ...result, outcome: 'timed_out' },
    }),
  ]);
  expect(history.timedOut).toBe(0);
  expect(history.counts.cancelled).toBe(1);
});

it('owns shell timeouts without duplicating the group action', () => {
  const timedOut = { rawOutput: { ...result, outcome: 'timed_out' } };
  const div = mount(
    <I18nProvider language="en">
      <ToolGroup
        tools={[
          shell('a', 'test', timedOut),
          shell('b', 'test', { status: 'failed' }),
        ]}
      />
    </I18nProvider>,
  );
  expect(
    div.querySelector('[aria-label*="first failed command"]')?.textContent,
  ).toBe('1 failed · 1 timed out');
  expect(div.textContent).not.toContain('Go to first issue');
});

it.each([false, true])(
  'separates timeouts with an additional failure: %s',
  (withFailure) => {
    const div = mount(
      <I18nProvider language="en">
        <ToolGroup
          tools={[
            shell('a', 'test', {
              rawOutput: { ...result, outcome: 'timed_out' },
            }),
            shell('b'),
            {
              callId: 'c',
              toolName: 'read_file',
              status: 'failed',
              rawOutput: { outcome: 'timed_out' },
            },
            {
              callId: 'd',
              toolName: 'read_file',
              status: withFailure ? 'failed' : 'completed',
            },
          ]}
        />
      </I18nProvider>,
    );
    const header = div.querySelector('button')!;
    const expected = withFailure
      ? '2 commands · 2 file reads · Non-shell: 1 failed · Non-shell: 1 timed out'
      : '2 commands · 2 file reads · Non-shell: 1 timed out';
    expect(header.textContent).toBe(expected);
    act(() => header.click());
    expect(header.textContent).toBe(expected);
    expect(
      div.querySelector('[aria-label*="first failed command"]')?.textContent,
    ).toBe('1 timed out');
  },
);

it('pauses list follow before revealing the first failure', () => {
  const tools = [
    shell('a', 'sleep 10'),
    shell('b', 'sleep 10'),
    shell('fail', 'echo bad', { status: 'failed' }),
  ];
  const pause = vi.fn();
  const div = mount(
    <I18nProvider language="en">
      <ToolRevealFollowPauseProvider pause={pause}>
        <ToolGroup tools={tools} />
      </ToolRevealFollowPauseProvider>
    </I18nProvider>,
  );
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    frames.push(cb),
  );
  const failure = div.querySelector<HTMLButtonElement>(
    'button[aria-label*="first failed command"]',
  )!;
  act(() => failure.click());
  expect(pause).toHaveBeenCalledTimes(1);
  const row = div.querySelector<HTMLElement>(
    '[data-transcript-tool-call-id="fail"]',
  )!;
  row.scrollIntoView = vi.fn();
  frames.forEach((cb) => cb(0));
  expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
});

it('opens a folded poll run when a reveal request targets one of its rows', () => {
  const tools = [
    shell('w1', 'sleep 10'),
    shell('c1', 'tail -n 5 build.log'),
    shell('w2', 'sleep 10'),
    shell('c2', 'tail -n 5 build.log'),
  ];
  const store = createToolRevealStore();
  store.request('w2');
  const div = mount(
    <ToolRevealProvider store={store}>
      <ToolGroup tools={tools} />
    </ToolRevealProvider>,
  );
  expect(
    Array.from(
      div.querySelectorAll<HTMLElement>('[data-transcript-tool-call-id]'),
      (row) => row.dataset.transcriptToolCallId,
    ),
  ).toEqual(['w1', 'c1', 'w2', 'c2']);
});

it('opens a mounted folded poll run when a reveal request arrives later', () => {
  const tools = [
    shell('w1', 'sleep 10'),
    shell('c1', 'tail -n 5 build.log'),
    shell('w2', 'sleep 10'),
    shell('c2', 'tail -n 5 build.log'),
  ];
  const store = createToolRevealStore();
  const div = mount(
    <ToolRevealProvider store={store}>
      <ToolGroup tools={tools} />
    </ToolRevealProvider>,
  );
  const header = div.querySelector<HTMLButtonElement>(
    'button[class*="chatSummary"]',
  )!;
  act(() => header.click());
  const rows = () =>
    Array.from(
      div.querySelectorAll<HTMLElement>('[data-transcript-tool-call-id]'),
      (row) => row.dataset.transcriptToolCallId,
    );
  expect(rows()).toEqual([]);
  act(() => store.request('w2'));
  expect(rows()).toEqual(['w1', 'c1', 'w2', 'c2']);
});

it('leaves active, approval and document presentations alone', () => {
  const tools = [shell('a'), shell('b')];
  const active = mount(
    <ToolGroup
      tools={[...tools, shell('c', 'sleep 3', { status: 'pending' })]}
    />,
  );
  const approval = mount(
    <ToolGroup
      tools={tools}
      pendingApproval={{ id: 'p', toolCallId: 'b', options: [], content: [] }}
    />,
  );
  const doc = mount(
    <TranscriptRenderModeProvider value="document">
      <ToolGroup tools={tools} />
    </TranscriptRenderModeProvider>,
  );
  for (const div of [active, approval, doc])
    expect(div.textContent).not.toMatch(/succeeded|waits/);
  for (const div of [approval, doc])
    expect(div.querySelectorAll('[data-transcript-tool-call-id]')).toHaveLength(
      2,
    );
});

it.each([
  [
    'en',
    '2 succeeded',
    '2 failed',
    '2 cancelled',
    '2 unknown',
    'Go to first failed command',
    '9 waits · 4 checks',
  ],
  [
    'zh-CN',
    '成功 2',
    '失败 2',
    '取消 2',
    '未知 2',
    '定位首个失败的命令',
    '等待 9 次 · 检查 4 次',
  ],
  [
    'zh-TW',
    '成功 2',
    '失敗 2',
    '取消 2',
    '未知 2',
    '前往第一個失敗的指令',
    '等待 9 次 · 檢查 4 次',
  ],
  [
    'ar',
    'نجح: 2',
    'فشل: 2',
    'أُلغي: 2',
    'غير معروف: 2',
    'الانتقال إلى أول أمر فشل',
    'مرات الانتظار: 9 · عمليات الفحص: 4',
  ],
  [
    'ru',
    'Успешно: 2',
    'Ошибок: 2',
    'Отменено: 2',
    'Неизвестно: 2',
    'Перейти к первой команде с ошибкой',
    'Ожиданий: 9 · Проверок: 4',
  ],
] as const)('localizes the complete history in %s', (language, ...expected) => {
  const t = getTranslator(language);
  expect(
    ['succeeded', 'failed', 'cancelled', 'unknown', 'first', 'poll'].map(
      (key) =>
        t(`runningCommands.history.${key}`, { count: 2, waits: 9, checks: 4 }),
    ),
  ).toEqual(expected);
});

it.each([
  ['ShellHistory', '.failure'],
  ['ToolIssue', '.action'],
])(
  'keeps the %s jump button neutral at rest and underlines only on hover or focus-visible',
  (moduleName, selector) => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const root = postcss.parse(
      readFileSync(resolve(dir, `${moduleName}.module.css`), 'utf8'),
    );
    const interactive = [`${selector}:hover`, `${selector}:focus-visible`];
    const destructiveDecls: string[] = [];
    const baseFailureDecls = new Map<string, string>();
    const interactiveFailureSelectors = new Map<string, Map<string, string>>();

    root.walkRules((rule) => {
      const selectors = rule.selector.split(',').map((s) => s.trim());
      rule.walkDecls((decl) => {
        if (decl.value.includes('--destructive')) {
          destructiveDecls.push(
            `${rule.selector} { ${decl.prop}: ${decl.value} }`,
          );
        }
        if (selectors.includes(selector)) {
          baseFailureDecls.set(decl.prop, decl.value.trim());
        }
        for (const target of interactive) {
          if (selectors.includes(target)) {
            const map =
              interactiveFailureSelectors.get(target) ??
              new Map<string, string>();
            map.set(decl.prop, decl.value.trim());
            interactiveFailureSelectors.set(target, map);
          }
        }
      });
    });

    expect(destructiveDecls).toEqual([]);
    expect(baseFailureDecls.get('color')).toBe('var(--muted-foreground)');
    expect(baseFailureDecls.get('text-decoration')).toBe('none');
    for (const target of interactive) {
      const decls = interactiveFailureSelectors.get(target);
      expect(decls?.get('color')).toBe('var(--foreground)');
      expect(decls?.get('text-decoration')).toBe('underline');
    }
  },
);
