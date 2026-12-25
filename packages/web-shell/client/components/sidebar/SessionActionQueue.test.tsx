// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  SessionActionQueue,
  useSessionActionView,
  type SessionActionQueueProps,
  type SessionActionQueueRow,
} from './SessionActionQueue';

const row: SessionActionQueueRow = {
  sessionId: 'same',
  workspaceLabel: 'Alpha',
  workspaceCwd: '/alpha',
  title: 'Fix build',
  state: 'todo',
  primaryPriority: 2,
  reasons: ['ci', 'review', 'changes'],
  pullRequests: ['app#1', 'lib#2'],
  current: true,
};
const rows: SessionActionQueueRow[] = [
  row,
  {
    ...row,
    workspaceLabel: 'Beta',
    workspaceCwd: '/beta',
    title: 'Resolve',
    primaryPriority: 1,
    reasons: ['conflict', 'ci'],
    current: false,
  },
  { ...row, sessionId: 'busy', title: 'Busy', state: 'running' },
  {
    ...row,
    sessionId: 'wait',
    title: 'Waiting',
    state: 'waiting',
    reasons: ['pendingCi', 'pendingReview', 'pendingVerify'],
  },
  {
    ...row,
    sessionId: 'manual',
    title: 'Resume',
    reasons: ['manual', 'turn', 'verification'],
    current: false,
    pullRequests: [],
  },
];
const onSelect = vi.fn();
const onRetry = vi.fn();
let root: Root;
let host: HTMLDivElement;

function Harness({
  scope = 'a',
  coverage = 'complete',
  data = rows,
}: {
  scope?: string;
  coverage?: SessionActionQueueProps['coverage'];
  data?: SessionActionQueueRow[];
}) {
  const view = useSessionActionView(scope);
  return (
    <I18nProvider language="zh-CN">
      <div data-enabled={view.enabled}>
        <SessionActionQueue
          view={view}
          coverage={coverage}
          rows={data}
          onSelect={onSelect}
          onRetry={onRetry}
        >
          <div>tree</div>
        </SessionActionQueue>
      </div>
    </I18nProvider>
  );
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.localStorage.clear();
});
function render(props: Parameters<typeof Harness>[0] = {}) {
  act(() => root.render(<Harness {...props} />));
}
function button(label: string) {
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('button,[role="menuitemradio"]'),
  ).find(
    (el) =>
      el.textContent?.startsWith(label) ||
      el.getAttribute('aria-label') === label,
  );
  if (!item) throw new Error(`Missing ${label}: ${document.body.textContent}`);
  return item;
}
function click(label: string) {
  act(() => button(label).click());
}
function menu() {
  act(() => {
    button('筛选会话').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
}

it('leaves the tree alone without reading the catalog until requested', () => {
  const data = new Proxy(rows, {
    get() {
      throw new Error('scanned');
    },
  });
  render({ data });
  expect(host.textContent).toContain('tree');
  expect(host.firstElementChild?.getAttribute('data-enabled')).toBe('false');
  render();
  menu();
  expect(host.firstElementChild?.getAttribute('data-enabled')).toBe('true');
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(host.firstElementChild?.getAttribute('data-enabled')).toBe('false');
});

it('replaces the tree, sorts by primary priority stably and opens the exact workspace', () => {
  render();
  click('待我处理');
  expect(host.textContent).not.toContain('tree');
  expect(
    Array.from(
      host.querySelectorAll('li button > bdi'),
      (el) => el.textContent,
    ),
  ).toEqual(['Resolve', 'Fix build', 'Resume']);
  expect(button('Fix build').getAttribute('aria-current')).toBe('page');
  expect(button('Fix build').textContent).toContain(
    'CI 失败 · 评审评论 · 需修改',
  );
  expect(button('Fix build').textContent).toContain('Alpha · app#1 · lib#2');
  click('Resolve');
  expect(onSelect).toHaveBeenCalledWith(rows[1]);
  click('全部');
  expect(host.textContent).toContain('tree');
  expect(host.querySelector('section')).toBeNull();
});

it('counts each pending row once per reason and matches secondary reasons', () => {
  render({
    data: [{ ...row, reasons: [...row.reasons, 'ci'] }, ...rows.slice(1)],
  });
  menu();
  expect(
    Array.from(
      document.querySelectorAll('[role="menuitemradio"]'),
      (el) => el.textContent,
    ),
  ).toEqual([
    '待我处理3',
    '处理中1',
    '等待外部1',
    '合并冲突1',
    'CI 失败2',
    '验证失败1',
    '评审评论1',
    '需修改1',
    '人工介入1',
    '回合异常1',
  ]);
  click('CI 失败');
  expect(host.querySelectorAll('li')).toHaveLength(2);
  expect(host.textContent).toContain('Resolve');
  expect(host.textContent).not.toContain('Busy');
  menu();
  click('处理中');
  expect(host.querySelectorAll('li')).toHaveLength(1);
  expect(host.textContent).toContain('Busy');
  menu();
  click('等待外部');
  expect(button('Waiting').textContent).toContain(
    '等待 CI · 等待评审 · 等待验证',
  );
});

it.each([
  ['loading', '正在加载会话'],
  ['partial', '仅显示已加载'],
  ['error', '未能加载全部'],
] as const)('never presents %s as complete', (coverage, message) => {
  render({ coverage });
  menu();
  expect(button('CI 失败').textContent).toBe('CI 失败2+');
  expect(document.querySelector('[role="menu"]')?.textContent).toContain(
    message,
  );
  click('CI 失败');
  expect(host.textContent).toContain('Resolve');
  expect(host.textContent).toContain('2+');
  render({ coverage, data: [] });
  expect(host.textContent).toContain(message);
  expect(host.textContent).not.toContain('没有匹配');
  expect(host.textContent).not.toContain('0');
  if (coverage === 'error') {
    click('重试');
    expect(onRetry).toHaveBeenCalledOnce();
  }
  render({ data: [] });
  expect(host.textContent).toContain('没有匹配');
});

it('restores the selected category per daemon and ignores invalid preferences', () => {
  render();
  menu();
  click('评审评论');
  render({ scope: 'b' });
  expect(host.textContent).toContain('tree');
  click('待我处理');
  render();
  expect(host.querySelector('section')?.ariaLabel).toBe('评审评论');
  render({ scope: 'b' });
  expect(host.querySelector('section')?.ariaLabel).toBe('待我处理');
  vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('unknown');
  render();
  expect(host.textContent).toContain('tree');
});

it('keeps switching without storage', () => {
  const deny = () => {
    throw new Error('blocked');
  };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(deny);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(deny);
  render();
  click('待我处理');
  expect(host.textContent).toContain('Resolve');
  click('全部');
  expect(host.textContent).toContain('tree');
});

it('falls back to English when the language context is absent', () => {
  function NoLanguage() {
    const view = useSessionActionView('no-language');
    return (
      <I18nProvider language={undefined as never}>
        <SessionActionQueue
          view={view}
          coverage="complete"
          rows={rows}
          onSelect={onSelect}
        >
          <div>tree</div>
        </SessionActionQueue>
      </I18nProvider>
    );
  }
  act(() => root.render(<NoLanguage />));
  expect(host.textContent).toContain('Needs me');
  expect(button('Filter sessions')).toBeTruthy();
});
