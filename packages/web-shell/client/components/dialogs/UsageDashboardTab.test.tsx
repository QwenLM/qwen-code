// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { fireEvent } from '@testing-library/react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface HookState {
  dashboard: unknown;
  loading: boolean;
  error: Error | null;
  reload: () => Promise<void>;
}

const reload = vi.fn(async () => undefined);
let mockState: HookState = {
  dashboard: undefined,
  loading: false,
  error: null,
  reload,
};
// Captures the options the tab passes to the hook, so we can assert the
// selected range flows through (which is what drives the refetch).
let lastUsageOpts: { range?: string; date?: string } | undefined;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useUsageDashboard: (opts: { range?: string } = {}) => {
    lastUsageOpts = opts;
    return mockState;
  },
}));

const { UsageDashboardTab } = await import('./UsageDashboardTab');

// Numbers mirror the design mockup so the test doubles as a visual spec.
function makeDashboard(overrides: Record<string, unknown> = {}) {
  return {
    generatedAt: '2026-07-06T00:00:00.000Z',
    range: 'today',
    summary: {
      totalTokens: 746_700_000,
      inputTokens: 742_100_000,
      outputTokens: 4_600_000,
      cachedTokens: 712_416_000,
      thoughtsTokens: 0,
      requests: 4682,
      sessions: 109,
      toolCalls: 6367,
      linesAdded: 900,
      linesRemoved: 23,
      cacheReadRate: 0.96,
    },
    models: [
      {
        model: 'gpt-5.5',
        totalTokens: 4_170_500_000,
        cacheReadRate: 0.92,
        share: 0.44,
      },
      {
        model: 'claude-opus-4-8',
        totalTokens: 3_310_000_000,
        cacheReadRate: 0.98,
        share: 0.35,
      },
    ],
    skills: [
      { name: 'qreview', count: 5733 },
      { name: 'simplify', count: 1 },
    ],
    daily: [
      { date: '2026-06-30', tokens: 1_700_000_000, sessions: 580 },
      { date: '2026-07-01', tokens: 1_500_000_000, sessions: 490 },
      { date: '2026-07-06', tokens: 800_000_000, sessions: 110 },
    ],
    heatmap: {
      '2026-07-06': { tokens: 746_700_000, cacheReadRate: 0.96 },
      '2026-05-01': { tokens: 120_000_000, cacheReadRate: 0.9 },
    },
    heatmapDays: 183,
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderTab(language: WebShellLanguage = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <UsageDashboardTab />
      </I18nProvider>,
    );
  });
}

function segments(): HTMLButtonElement[] {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
  );
}

/** Strip grouping separators so digit assertions survive locale differences. */
function digits(): string {
  return (container!.textContent ?? '').replace(/[\s,]/g, '');
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  lastUsageOpts = undefined;
});

describe('UsageDashboardTab', () => {
  it('renders hero, stats, breakdown and heatmap from the dashboard', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const text = digits();
    // Hero + compact token breakdown.
    expect(text).toContain('746.7M');
    expect(text).toContain('742.1M');
    expect(text).toContain('4.6M');
    expect(text).toContain('96%');
    // Stat tiles.
    expect(text).toContain('109');
    expect(text).toContain('4682');
    expect(text).toContain('6367');
    expect(text).toContain('923'); // changes = linesAdded + linesRemoved

    // Heatmap grid rendered with a full trailing window of day cells.
    const grid = container!.querySelector('[aria-label="Token Heatmap"]');
    expect(grid).not.toBeNull();
    expect(grid!.querySelectorAll('div').length).toBeGreaterThan(150);
  });

  it('offers local estimates without a model host and excludes today from the baseline', () => {
    const recentDaily = Array.from({ length: 8 }, (_, i) => ({
      date: `2026-06-${20 + i}`,
      tokens: i === 7 ? 99999 : i === 0 ? 0 : 700,
      sessions: 1,
    }));
    mockState = {
      dashboard: makeDashboard({ recentDaily }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const toggle = container!.querySelector<HTMLButtonElement>(
      'header button[aria-expanded]',
    )!;
    expect(toggle.textContent).toBe('Estimates');
    act(() => toggle.click());
    expect(container!.querySelector('output')?.textContent).toBe(
      'Forecast: 18,000 Tokens',
    );
    expect(container!.textContent).not.toContain('Custom analysis');
    expect(container!.querySelector('iframe')).toBeNull();
  });

  it('does not show the previous period estimate while the selected period loads', () => {
    const base = makeDashboard();
    const dashboard = {
      ...base,
      summary: {
        ...base.summary,
        inputTokens: 2_000_000,
        cachedTokens: 0,
        outputTokens: 0,
      },
    };
    mockState = { dashboard, loading: false, error: null, reload };
    renderTab();
    const click = (text: string) =>
      act(() =>
        Array.from(container!.querySelectorAll('button'))
          .find((button) => button.textContent === text)!
          .click(),
      );
    click('Estimates');
    click('Cost estimate');
    const fill = (index: number, value: string) =>
      fireEvent.change(
        container!.querySelectorAll('input[type="number"]')[index],
        { target: { value } },
      );
    fill(0, '2');
    fill(1, '0');
    fill(2, '0');
    expect(container!.querySelector('output')?.textContent).toBe(
      'Cost estimate: 4',
    );

    click('7D');
    mockState = { ...mockState, loading: true };
    expect(container!.querySelector('output')).toBeNull();
    mockState = {
      dashboard: { ...dashboard, range: 'week' },
      loading: false,
      error: null,
      reload,
    };
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <UsageDashboardTab />
        </I18nProvider>,
      );
    });
    expect(container!.querySelector('output')?.textContent).toBe(
      'Cost estimate: 4',
    );
  });

  it('keeps local estimate inputs when the analysis host is withdrawn', () => {
    const dashboard = makeDashboard({
      generatedAt: new Date().toISOString(),
    });
    mockState = { dashboard, loading: false, error: null, reload };
    const host = {
      baseUrl: 'http://localhost',
      workspace: { id: 'local', trusted: true, workspaceGeneration: 'first' },
      request: vi.fn(),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = (analysisHost?: typeof host) =>
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <UsageDashboardTab analysisHost={analysisHost} />
          </I18nProvider>,
        );
      });
    render(host);
    const click = (text: string) =>
      act(() =>
        Array.from(container!.querySelectorAll('button'))
          .find((button) => button.textContent === text)!
          .click(),
      );
    click('Estimates');
    click('Cost estimate');
    const fill = (index: number, value: string) =>
      fireEvent.change(
        container!.querySelectorAll('input[type="number"]')[index],
        { target: { value } },
      );
    fill(0, '2');
    fill(1, '0');
    fill(2, '0');
    expect(container!.querySelector('output')?.textContent).toContain(
      'Cost estimate:',
    );
    click('Custom analysis');
    expect(container!.querySelector('textarea')).not.toBeNull();
    render(undefined);
    expect(container!.querySelector('textarea')).toBeNull();
    expect(
      Array.from(container!.querySelectorAll('button'))
        .find((button) => button.textContent === 'Forecast')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    render(host);
    click('Cost estimate');
    expect(
      container!.querySelectorAll('input[type="number"]')[0],
    ).toHaveProperty('value', '2');
  });

  it('localizes the token unit in local forecasts', () => {
    const recentDaily = Array.from({ length: 8 }, (_, i) => ({
      date: `2026-06-${20 + i}`,
      tokens: i === 7 ? 99999 : i === 0 ? 0 : 700,
      sessions: 1,
    }));
    mockState = {
      dashboard: makeDashboard({ recentDaily }),
      loading: false,
      error: null,
      reload,
    };
    renderTab('zh-CN');
    const toggle = container!.querySelector<HTMLButtonElement>(
      'header button[aria-expanded]',
    )!;
    act(() => toggle.click());
    const panel = container!.querySelector<HTMLElement>(
      `#${toggle.getAttribute('aria-controls')}`,
    )!;
    const text = panel.textContent ?? '';
    expect(panel.querySelector('output')?.textContent).toContain(
      '用量预测: 18,000 Token',
    );
    expect(text).toContain('最近 7 个完整自然日的日均用量: 600 Token');
    expect(text).not.toContain('Tokens');
  });

  it('keeps a custom draft through failed refresh when Yesterday is selected', () => {
    const recentDaily = Array.from({ length: 8 }, (_, index) => ({
      date: new Date(Date.UTC(2026, 5, 29 + index)).toISOString().slice(0, 10),
      tokens: 1_000,
      sessions: 1,
    }));
    const generatedAt = new Date().toISOString();
    const today = makeDashboard({ recentDaily, generatedAt });
    const yesterday = makeDashboard({
      recentDaily,
      date: '2026-07-05',
      generatedAt,
    });
    mockState = { dashboard: today, loading: false, error: null, reload };
    const host = {
      baseUrl: 'http://localhost',
      workspace: { id: 'local', trusted: true, workspaceGeneration: 'first' },
      request: vi.fn(),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = () =>
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <UsageDashboardTab analysisHost={host} />
          </I18nProvider>,
        ),
      );
    const click = (text: string) =>
      fireEvent.click(
        Array.from(container!.querySelectorAll('button')).find(
          (button) => button.textContent === text,
        )!,
      );
    const field = () => container!.querySelector('textarea');
    render();
    click('Yesterday');
    mockState = { dashboard: yesterday, loading: false, error: null, reload };
    render();
    click('Estimates');
    click('Custom analysis');
    fireEvent.change(field()!, { target: { value: 'keep yesterday' } });
    click('Refresh');
    mockState = { dashboard: undefined, loading: true, error: null, reload };
    render();
    mockState = {
      dashboard: undefined,
      loading: false,
      error: new Error('500'),
      reload,
    };
    render();
    expect(field()).toBeNull();
    click('Try again');
    mockState = { dashboard: yesterday, loading: false, error: null, reload };
    render();
    expect(field()?.value).toBe('keep yesterday');
    expect(host.request).not.toHaveBeenCalled();
  });

  it('keeps only the same-scope custom draft through failed refresh and retry', () => {
    const dashboard = makeDashboard({ generatedAt: new Date().toISOString() });
    mockState = { dashboard, loading: false, error: null, reload };
    renderTab();
    const host = {
      baseUrl: 'http://localhost',
      workspace: { id: 'local', trusted: true, workspaceGeneration: 'first' },
      request: vi.fn(),
    };
    const render = () =>
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <UsageDashboardTab analysisHost={host} />
          </I18nProvider>,
        ),
      );
    const click = (text: string) =>
      fireEvent.click(
        Array.from(container!.querySelectorAll('button')).find(
          (button) => button.textContent === text,
        )!,
      );
    const field = () => container!.querySelector('textarea');
    const fail = () => {
      click('Refresh');
      mockState.loading = true;
      render();
      mockState = {
        dashboard: undefined,
        loading: false,
        error: new Error('500'),
        reload,
      };
      render();
      expect(field()).toBeNull();
    };
    const retry = (result: unknown = dashboard) => {
      click('Try again');
      mockState = { dashboard: result, loading: false, error: null, reload };
      render();
    };
    render();
    click('Estimates');
    click('Custom analysis');
    const recentDaily = [
      { date: '2026-12-22', tokens: 1, sessions: 1 },
      { date: '2026-12-23', tokens: 1, sessions: 1 },
    ];
    const today = { ...dashboard, recentDaily };
    mockState.dashboard = today;
    render();
    click('Yesterday');
    const yesterday = { ...today, date: '2026-12-22' };
    mockState.dashboard = yesterday;
    render();
    fireEvent.change(field()!, { target: { value: 'yesterday draft' } });
    fail();
    retry(yesterday);
    expect(field()?.value).toBe('yesterday draft');
    click('Today');
    mockState.dashboard = today;
    render();
    expect(field()?.value).toBe('');
    fireEvent.change(field()!, { target: { value: 'keep this' } });
    fail();
    retry();
    expect(reload).toHaveBeenLastCalledWith({ refresh: true });
    expect(field()?.value).toBe('keep this');
    expect(host.request).not.toHaveBeenCalled();
    fail();
    click('7D');
    click('Today');
    retry();
    expect(reload).toHaveBeenLastCalledWith({ refresh: false });
    expect(field()?.value).toBe('');
    fireEvent.change(field()!, { target: { value: 'private' } });
    fail();
    const originalRequest = host.request;
    host.request = vi.fn();
    render();
    host.request = originalRequest;
    retry();
    expect(field()?.value).toBe('');
    fireEvent.change(field()!, { target: { value: 'discard on close' } });
    click('Estimates');
    click('Estimates');
    expect(field()).toBeNull();
    click('Custom analysis');
    expect(field()?.value).toBe('');
    fireEvent.change(field()!, { target: { value: 'discard on hide' } });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      fireEvent(document, new Event('visibilitychange'));
    } finally {
      hidden.mockRestore();
    }
    expect(field()).toBeNull();
    click('Custom analysis');
    expect(field()?.value).toBe('');
  });

  it('does not give old data five more minutes when moving from local estimates to custom analysis', () => {
    vi.useFakeTimers();
    try {
      const now = new Date().toISOString();
      mockState = {
        dashboard: makeDashboard({ generatedAt: now, serverTime: now }),
        loading: false,
        error: null,
        reload,
      };
      const request = vi.fn();
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <UsageDashboardTab
              analysisHost={{
                baseUrl: 'http://localhost',
                workspace: {
                  id: 'local',
                  trusted: true,
                  workspaceGeneration: 'first',
                },
                request,
              }}
            />
          </I18nProvider>,
        ),
      );
      const click = (text: string) =>
        act(() =>
          Array.from(container!.querySelectorAll('button'))
            .find((button) => button.textContent === text)!
            .click(),
        );
      click('Estimates');
      act(() => {
        vi.advanceTimersByTime(300001);
      });
      click('Custom analysis');
      expect(container!.textContent).toContain('Refresh usage');
      click('Cost estimate');
      expect(container!.querySelector('output')?.textContent).toContain(
        'Enter all unit prices',
      );
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not invent a forecast and distinguishes unknown prices from zero or extra cost', () => {
    const dashboard = makeDashboard();
    mockState = {
      dashboard: {
        ...dashboard,
        summary: {
          ...dashboard.summary,
          inputTokens: 1_000_000,
          cachedTokens: 500_000,
          outputTokens: 2_000_000,
          thoughtsTokens: 123,
        },
      },
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const click = (text: string) =>
      act(() =>
        Array.from(container!.querySelectorAll('button'))
          .find((button) => button.textContent === text)!
          .click(),
      );
    const output = () => container!.querySelector('output')?.textContent;
    click('Estimates');
    expect(output()).toContain('Seven full days');
    click('Cost estimate');
    expect(output()).toContain('Enter all unit prices');
    const fill = (index: number, value: string) =>
      fireEvent.change(
        container!.querySelectorAll('input[type="number"]')[index],
        { target: { value } },
      );
    fill(0, '2');
    fill(1, '0');
    fill(2, '3');
    expect(output()).toBe('Cost estimate: 7');
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      fireEvent(document, new Event('visibilitychange'));
    } finally {
      hidden.mockRestore();
    }
    expect(output()).toBe('Cost estimate: 7');
    click('Cache savings');
    fill(2, '25');
    expect(output()).toBe('Additional cost: 0.5');
    fill(2, '101');
    expect(output()).toContain('Check');
    fill(2, '100');
    fill(1, '-1');
    expect(output()).toContain('Check');
  });

  it('caps the cache rate in the summary, model, and daily history rows', () => {
    const recentDaily = [{ date: '2026-06-30', tokens: 100, sessions: 1 }];
    mockState = {
      dashboard: makeDashboard({
        summary: { ...makeDashboard().summary, cacheReadRate: 1.5 },
        models: [
          {
            model: 'over-cache',
            totalTokens: 1_000_000,
            cacheReadRate: 1.5,
            share: 0.01,
          },
        ],
        recentDaily,
        daily: recentDaily,
        heatmap: { '2026-06-30': { tokens: 100, cacheReadRate: 1.5 } },
      }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    expect(digits()).toContain('100%');
    expect(digits()).not.toContain('150%');
    expect(digits()).toContain('cache100%');
    const modelName = Array.from(container!.querySelectorAll('div')).find(
      (el) => el.textContent === 'over-cache',
    )!;
    const modelRow = modelName.parentElement!.parentElement!.parentElement!;
    const fill = modelRow.lastElementChild!.firstElementChild!;
    expect((fill.firstElementChild as HTMLElement).style.width).toBe('100%');
    const row = container!.querySelector('button time')!.parentElement!;
    expect(row.textContent).toContain('100%');
  });

  it('shows the output tile without billing reasoning twice', () => {
    // The server already counted reasoning once in outputTokens; thoughtsTokens
    // is the raw subset of it. Adding the two would render 5.8M under a 746.7M
    // hero whose input + output is 742.1M + 4.6M.
    mockState = {
      dashboard: makeDashboard({
        summary: { ...makeDashboard().summary, thoughtsTokens: 1_200_000 },
      }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const text = digits();
    expect(text).toContain('4.6M');
    expect(text).not.toContain('5.8M');
  });

  it('renders model share, skill table, and daily charts', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const text = digits();

    // Model-share rows: name, share %, and "tokens · cache %" meta.
    expect(text).toContain('gpt-5.5');
    expect(text).toContain('claude-opus-4-8');
    expect(text).toContain('44%');
    expect(text).toContain('4170.5M');
    expect(text).toContain('cache92%');

    // Skill-calls table.
    expect(text).toContain('qreview');
    expect(text).toContain('5733');

    // Daily tokens renders as an inline SvgLineChart (svg[role="img"]).
    expect(
      container!.querySelectorAll('svg[role="img"]').length,
    ).toBeGreaterThanOrEqual(1);
    // The label states that daily sessions count distinct active sessions per day.
    expect(text).toContain('activesessionsperday');
  });

  it.each([
    [
      'en',
      'Yesterday',
      'Date',
      'Previous day',
      'Next day',
      'Daily usage',
      'Cache',
    ],
    ['zh-CN', '昨日', '日期', '前一天', '后一天', '每日用量', '缓存率'],
    ['zh-TW', '昨日', '日期', '前一天', '後一天', '每日用量', '快取率'],
    [
      'ru',
      'Вчера',
      'Дата',
      'Предыдущий день',
      'Следующий день',
      'Расход по дням',
      'Кэш',
    ],
    [
      'ar',
      'أمس',
      'التاريخ',
      'اليوم السابق',
      'اليوم التالي',
      'الاستخدام اليومي',
      'التخزين المؤقت',
    ],
  ] as const)(
    'labels day controls and daily history in %s',
    (language, yesterday, date, previous, next, history, cache) => {
      mockState = {
        dashboard: makeDashboard({ recentDaily: makeDashboard().daily }),
        loading: false,
        error: null,
        reload,
      };
      renderTab(language);
      const input = container!.querySelector('input[type="date"]')!;
      expect(input.getAttribute('aria-label')).toBe(date);
      expect(input.previousElementSibling?.getAttribute('aria-label')).toBe(
        previous,
      );
      expect(input.nextElementSibling?.getAttribute('aria-label')).toBe(next);
      expect(input.parentElement?.querySelector('button')?.textContent).toBe(
        yesterday,
      );
      const section = container!.querySelector(
        `section[aria-label="${history}"]`,
      )!;
      expect(section.querySelector('h4')?.textContent).toBe(history);
      expect(
        Array.from(section.querySelectorAll('span'), (s) => s.textContent),
      ).toEqual(expect.arrayContaining([date, cache]));
    },
  );

  it.each([
    ['en', 'active sessions per day'],
    ['zh-CN', '每日活跃会话数'],
    ['zh-TW', '每日活躍會話數'],
    ['ru', 'активные сессии по дням'],
  ] as const)('labels active sessions in %s', (language, label) => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab(language);

    expect(container!.textContent).toContain(label);
  });

  it('renders the Today/7D/30D toggle and passes the selected range to the hook', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const btns = segments();
    expect(btns.map((b) => b.textContent)).toEqual(['Today', '7D', '30D']);
    // Default is Today.
    expect(btns[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(btns[1]!.getAttribute('aria-pressed')).toBe('false');
    expect(lastUsageOpts?.range).toBe('today');

    // Selecting 7D flips the pressed state and refetches with range=week.
    act(() => {
      btns[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const after = segments();
    expect(after[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(after[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(lastUsageOpts?.range).toBe('week');
  });

  it('distinguishes the summary window from the visible rows', () => {
    const daily = Array.from({ length: 8 }, (_, i) => ({
      date: `2026-06-${23 + i}`,
      tokens: i === 0 ? 100 : 0,
      sessions: i === 0 ? 1 : 0,
    }));
    mockState = {
      dashboard: makeDashboard({ range: 'week', daily, recentDaily: daily }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    expect(container!.querySelector('header')?.textContent).toContain(
      '06-23 – 06-30',
    );
    expect(
      container!.querySelector('section[aria-label="Daily usage"]')
        ?.textContent,
    ).toContain('06-24 – 06-30');
  });

  it('shows newest days first, including zeros, and reuses the selected day details', () => {
    const recentDaily = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-06-${String(i + 1).padStart(2, '0')}`,
      tokens: i === 28 ? 0 : 321,
      sessions: i === 28 ? 0 : 8,
    }));
    const dashboard = makeDashboard({
      recentDaily,
      heatmap: { '2026-06-30': { tokens: 321, cacheReadRate: 0 } },
    });
    mockState = { dashboard, loading: false, error: null, reload };
    renderTab();
    const rows = () => container!.querySelectorAll('button time');
    expect(rows()).toHaveLength(7);
    expect(rows()[0]!.getAttribute('datetime')).toBe('2026-06-30');
    expect(rows()[0]!.parentElement!.textContent).toContain('0%');
    expect(rows()[1]!.parentElement!.textContent).toContain('00—');
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('section button[aria-expanded]')!
        .click(),
    );
    expect(rows()).toHaveLength(30);
    act(() => rows()[29]!.closest('button')!.click());
    expect(lastUsageOpts).toMatchObject({ range: 'today', date: '2026-06-01' });
    expect(container!.querySelector('header')!.textContent).toContain('Today');
    mockState.dashboard = {
      ...dashboard,
      date: '2026-06-01',
      daily: [recentDaily[0]!],
      summary: { ...dashboard.summary, totalTokens: 321 },
      models: [{ ...dashboard.models[0], model: 'selected-model' }],
      skills: [{ name: 'selected-skill', count: 2 }],
    };
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <UsageDashboardTab />
        </I18nProvider>,
      );
    });
    expect(container!.querySelector('header')!.textContent).toContain(
      '2026-06-01321',
    );
    expect(digits()).toMatch(/selected-model.*selected-skill.*Dailyusage/);
    expect(rows()).toHaveLength(30);
    act(() => segments()[1]!.click());
    expect(lastUsageOpts?.date).toBeUndefined();
    expect(lastUsageOpts?.range).toBe('week');
    expect(container!.querySelector('input')?.value).toBe('');
    act(() => rows()[0]!.closest('button')!.click());
    expect(lastUsageOpts).toMatchObject({ range: 'today', date: '2026-06-30' });
  });

  it('preserves daemon-local navigation across loading and failure', () => {
    mockState = {
      dashboard: makeDashboard({
        recentDaily: [{ date: '2024-03-01', tokens: 0, sessions: 0 }],
      }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const next = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Next day"]',
    )!;
    expect(next.disabled).toBe(true);
    const input = container!.querySelector('input')!;
    expect(input.min).toBe('2023-03-02');
    const previous = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Previous day"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, input.min);
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(lastUsageOpts?.date).toBe('2023-03-02');
    expect(previous.disabled).toBe(true);
    act(() => previous.click());
    expect(lastUsageOpts?.date).toBe('2023-03-02');
    act(() => segments()[0]!.click());
    expect(input.max).toBe('2024-03-01');
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Previous day"]')!
        .click(),
    );
    expect(lastUsageOpts?.date).toBe('yesterday');
    act(() => segments()[0]!.click());
    act(() =>
      Array.from(container!.querySelectorAll('button'))
        .find((b) => b.textContent === 'Yesterday')!
        .click(),
    );
    expect(lastUsageOpts?.date).toBe('yesterday');
    for (const loading of [true, false]) {
      mockState = {
        dashboard: undefined,
        loading,
        error: loading ? null : new Error('failed'),
        reload,
      };
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <UsageDashboardTab />
          </I18nProvider>,
        );
      });
      expect(container!.querySelector('input')?.value).toBe('2024-02-29');
    }
    act(() => next.click());
    expect(lastUsageOpts?.date).toBe('2024-03-01');
    act(() => segments()[0]!.click());
    expect(lastUsageOpts?.date).toBeUndefined();
    expect(lastUsageOpts?.range).toBe('today');
  });

  it('offers retry instead of showing a stale dashboard after a failed switch', () => {
    mockState = {
      dashboard: makeDashboard({ range: 'week' }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    act(() => segments()[1]!.click());
    expect(container!.querySelector('header')).not.toBeNull();
    mockState.error = new Error('query failed');
    act(() => segments()[2]!.click());
    expect(container!.querySelector('header')).toBeNull();
    expect(container!.textContent).toContain('query failed');
    expect(container!.textContent).toContain('Try again');
  });

  it('labels the hero with the range the server echoed', () => {
    mockState = {
      dashboard: makeDashboard({ range: 'month' }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    // Hero label follows dashboard.range (server echo), not the pending click.
    expect(container!.textContent ?? '').toContain('Last 30 days');
  });

  it('shows the empty state and no heatmap when there is no usage', () => {
    mockState = {
      dashboard: makeDashboard({
        summary: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          requests: 0,
          sessions: 0,
          toolCalls: 0,
          linesAdded: 0,
          linesRemoved: 0,
          cacheReadRate: 0,
        },
        models: [],
        skills: [],
        daily: [],
        heatmap: {},
      }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    expect(container!.textContent ?? '').toContain(
      'No token usage recorded yet.',
    );
    expect(container!.querySelector('[aria-label="Token Heatmap"]')).toBeNull();
  });

  it('shows a loading placeholder before data arrives (toggle still present)', () => {
    mockState = { dashboard: undefined, loading: true, error: null, reload };
    renderTab();
    expect(container!.textContent ?? '').toContain('Loading usage');
    // The period toggle renders even before the first payload lands.
    expect(segments()).toHaveLength(3);
  });

  it('surfaces an error with a working retry button when the load fails', () => {
    reload.mockClear();
    mockState = {
      dashboard: undefined,
      loading: false,
      error: new Error('daemon offline'),
      reload,
    };
    renderTab();
    const text = container!.textContent ?? '';
    expect(text).toContain('Failed to load usage');
    expect(text).toContain('daemon offline');
    const retryBtn = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent === 'Try again');
    expect(retryBtn).toBeDefined();
    act(() => {
      retryBtn!.click();
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith({ refresh: false });
  });

  it('renders localized retry label in zh-CN when the load fails', () => {
    mockState = {
      dashboard: undefined,
      loading: false,
      error: new Error('timeout'),
      reload,
    };
    renderTab('zh-CN');
    const retryBtn = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent === '重试');
    expect(retryBtn).toBeDefined();
  });

  it('renders localized labels in zh-CN', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab('zh-CN');
    const text = container!.textContent ?? '';
    expect(text).toContain('今日');
    expect(text).toContain('Token 拆分');
    expect(text).toContain('Token 热力图');
  });

  it('keeps the latest-day legend readout stable when hovering the daily tokens chart', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const svg = container!.querySelector<SVGSVGElement>('svg[role="img"]')!;
    expect(svg).not.toBeNull();
    svg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 120,
        right: 300,
        bottom: 260,
        width: 300,
        height: 140,
        x: 0,
        y: 120,
        toJSON: () => ({}),
      }) as DOMRect;
    const legendValue = () =>
      container!.querySelector('[data-chart-value-mode]');
    expect(legendValue()?.getAttribute('data-chart-value-mode')).toBe('latest');
    expect(legendValue()?.textContent).toBe('800.0M');

    // Hover the earliest day (index 0 -> 1.7B): the floating tooltip reads the
    // hovered day, while the standalone legend stays pinned to the latest day.
    const move = new MouseEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      clientX: 0,
      clientY: 160,
    });
    Object.defineProperty(move, 'pointerType', { value: 'mouse' });
    act(() => {
      svg.dispatchEvent(move);
    });
    expect(container!.querySelector('[role="tooltip"]')?.textContent).toContain(
      '1700.0M',
    );
    expect(legendValue()?.getAttribute('data-chart-value-mode')).toBe('latest');
    expect(legendValue()?.textContent).toBe('800.0M');
  });
});
