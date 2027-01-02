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
  reasons: ['ci', 'changes', 'review'],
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
  language = 'zh-CN',
}: {
  scope?: string;
  coverage?: SessionActionQueueProps['coverage'];
  data?: SessionActionQueueRow[];
  language?: 'zh-CN' | 'en' | 'ja' | 'ru' | 'ar';
}) {
  const view = useSessionActionView(scope);
  return (
    <I18nProvider language={language}>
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

it('shows only a nonzero todo count without enabling the catalog until requested', () => {
  render({ coverage: 'partial' });
  expect(host.textContent).toContain('tree');
  expect(host.firstElementChild?.getAttribute('data-enabled')).toBe('false');
  const todo = button('待我处理');
  expect(todo.getAttribute('aria-description')).toBe('3+');
  expect(todo.querySelector('bdi[aria-hidden="true"]')?.textContent).toBe('3+');
  expect(button('全部').querySelector('bdi')).toBeNull();
  expect(todo.className).toContain('pointer-coarse:min-h-11');
  expect(todo.className).toContain('focus-visible:ring-2');
  render({ data: rows.filter((row) => row.state !== 'todo') });
  expect(todo.hasAttribute('aria-description')).toBe(false);
  expect(todo.querySelector('bdi')).toBeNull();
  render();
  expect(todo.getAttribute('aria-description')).toBe('3');
  expect(todo.querySelector('bdi')?.textContent).toBe('3');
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
  expect(button('全部').getAttribute('aria-pressed')).toBe('true');
  expect(button('待我处理').getAttribute('aria-pressed')).toBe('false');
  click('待我处理');
  expect(button('全部').getAttribute('aria-pressed')).toBe('false');
  expect(button('待我处理').getAttribute('aria-pressed')).toBe('true');
  expect(host.textContent).not.toContain('tree');
  expect(
    Array.from(
      host.querySelectorAll('li button > bdi'),
      (el) => el.textContent,
    ),
  ).toEqual(['Resolve', 'Fix build', 'Resume']);
  const currentRow = button('Fix build');
  expect(currentRow.getAttribute('aria-current')).toBe('page');
  expect(currentRow.className).toContain('aria-[current=page]:bg-accent');
  expect(currentRow.className).not.toContain('aria-current:bg-accent');
  expect(button('Resolve').hasAttribute('aria-current')).toBe(false);
  expect(currentRow.textContent).toContain('CI 失败 · 需修改 · 评审评论');
  expect(button('Resume').textContent).toContain(
    '人工介入 · 回合异常 · 验证失败',
  );
  expect(currentRow.textContent).toContain('Alpha · app#1 · lib#2');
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
  const items = Array.from(document.querySelectorAll('[role="menuitemradio"]'));
  expect(items.map((el) => el.textContent)).toEqual([
    '全部',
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
  expect(items[0]?.getAttribute('aria-checked')).toBe('true');
  click('CI 失败');
  expect(host.querySelectorAll('li')).toHaveLength(2);
  expect(host.textContent).toContain('Resolve');
  expect(host.textContent).not.toContain('Busy');
  menu();
  const radioItems = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  );
  expect(
    radioItems
      .find((el) => el.textContent?.startsWith('CI 失败'))
      ?.getAttribute('aria-checked'),
  ).toBe('true');
  expect(
    radioItems
      .find((el) => el.textContent?.startsWith('待我处理'))
      ?.getAttribute('aria-checked'),
  ).toBe('false');
  click('处理中');
  expect(host.querySelectorAll('li')).toHaveLength(1);
  expect(host.textContent).toContain('Busy');
  menu();
  click('等待外部');
  expect(button('Waiting').textContent).toContain(
    '等待 CI · 等待评审 · 等待验证',
  );
  menu();
  act(() => {
    document.querySelector<HTMLElement>('[role="menuitemradio"]')!.click();
  });
  expect(host.textContent).toContain('tree');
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
  if (coverage === 'loading') {
    expect(
      Array.from(host.querySelectorAll('button')).some(
        (b) => b.textContent === '重试',
      ),
    ).toBe(false);
  } else {
    const retryBtn = button('重试');
    act(() => retryBtn.focus());
    click('重试');
    expect(onRetry).toHaveBeenCalledOnce();
    // Stay mounted and focused while loading so keyboard users do not drop to body.
    render({ coverage: 'loading', data: [] });
    const loadingRetry = button('重试');
    expect(loadingRetry).toBe(retryBtn);
    expect(document.activeElement).toBe(loadingRetry);
    expect(loadingRetry.getAttribute('aria-disabled')).toBe('true');
    click('重试');
    expect(onRetry).toHaveBeenCalledOnce();
  }
  render({ data: [] });
  expect(host.textContent).toContain('没有匹配');
  if (coverage !== 'loading') {
    expect(document.activeElement).toBe(host.querySelector('[role="status"]'));
  }
});

it('does not steal focus if the user moves away during retry', () => {
  render({ coverage: 'error' });
  click('待我处理');
  act(() => button('重试').focus());
  click('重试');
  render({ coverage: 'loading' });
  const filter = button('筛选会话');
  act(() => filter.focus());
  render();
  expect(document.activeElement).toBe(filter);
});

it('hands focus to the status region when unmounted inside a ShadowRoot host', () => {
  const shadowHost = document.createElement('div');
  document.body.append(shadowHost);
  const shadow = shadowHost.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  shadow.append(mount);
  const shadowRoot = createRoot(mount);
  function ShadowHarness({
    coverage,
  }: {
    coverage: SessionActionQueueProps['coverage'];
  }) {
    const view = useSessionActionView('shadow-scope');
    return (
      <I18nProvider language="zh-CN">
        <SessionActionQueue
          view={view}
          coverage={coverage}
          rows={rows}
          onSelect={onSelect}
          onRetry={onRetry}
        >
          <div>tree</div>
        </SessionActionQueue>
      </I18nProvider>
    );
  }
  const find = (label: string) => {
    const item = Array.from(
      shadow.querySelectorAll<HTMLElement>('button,[role="menuitemradio"]'),
    ).find(
      (el) =>
        el.textContent?.startsWith(label) ||
        el.getAttribute('aria-label') === label,
    );
    if (!item) throw new Error(`Missing ${label}`);
    return item;
  };
  try {
    act(() => shadowRoot.render(<ShadowHarness coverage="error" />));
    act(() => find('待我处理').click());
    act(() => find('重试').focus());
    expect(shadow.activeElement).toBe(find('重试'));
    act(() => shadowRoot.render(<ShadowHarness coverage="complete" />));
    expect(shadow.activeElement?.getAttribute('role')).toBe('status');
  } finally {
    act(() => shadowRoot.unmount());
    shadowHost.remove();
  }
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

it('renders RTL menus for Arabic, complete Russian todo label and Japanese total-error copy', () => {
  render({ language: 'ar' });
  act(() => {
    button('تصفية الجلسات').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  expect(document.querySelector('[role="menu"]')?.getAttribute('dir')).toBe(
    'rtl',
  );

  render({ language: 'zh-CN' });
  expect(document.querySelector('[role="menu"]')?.getAttribute('dir')).toBe(
    'ltr',
  );
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });

  render({ language: 'ru' });
  expect(host.textContent).toContain('Ждёт меня');
  expect(
    Array.from(host.querySelectorAll('button')).some(
      (b) => b.textContent === 'Мне',
    ),
  ).toBe(false);

  render({ language: 'ja', coverage: 'error', data: [] });
  click('要対応');
  expect(host.textContent).toContain(
    'すべてのセッションを読み込めませんでした。',
  );
});
