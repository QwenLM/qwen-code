// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  UsageDashboardView,
  type UsageDashboardSnapshot,
} from './UsageDashboardView';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function makeSnapshot(
  overrides: Partial<UsageDashboardSnapshot> = {},
): UsageDashboardSnapshot {
  return {
    generatedAt: '2026-12-19T00:00:00.000Z',
    range: 'today',
    summary: {
      totalTokens: 12_500_000,
      inputTokens: 10_000_000,
      outputTokens: 2_500_000,
      cachedTokens: 0,
      requests: 42,
      sessions: 5,
      cacheReadRate: null,
      cacheHitUnknown: true,
    },
    models: [
      {
        key: 'qwen3-coder',
        label: 'qwen3-coder',
        totalTokens: 8_000_000,
        share: 0.64,
        cacheReadRate: null,
        cacheHitUnknown: true,
      },
      {
        key: 'claude-sonnet',
        label: 'claude-sonnet',
        totalTokens: 4_500_000,
        share: 0.36,
        cacheReadRate: 0.75,
        cacheHitUnknown: false,
      },
    ],
    daily: [
      { date: '2026-12-18', tokens: 6_000_000, sessions: 3 },
      { date: '2026-12-19', tokens: 12_500_000, sessions: 5 },
    ],
    heatmap: { '2026-12-19': { tokens: 12_500_000, cacheReadRate: 0 } },
    heatmapDays: 183,
    ...overrides,
  };
}

function renderView(
  snapshot: UsageDashboardSnapshot | undefined,
  options: {
    language?: WebShellLanguage;
    onRangeChange?: (range: 'today' | 'week' | 'month') => void;
    onRefresh?: () => void;
    cacheUnavailableLabel?: string;
    notice?: React.ReactNode;
    heroActions?: React.ReactNode;
    showSessions?: boolean;
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={options.language ?? 'en'}>
        <UsageDashboardView
          snapshot={snapshot}
          loading={false}
          error={null}
          range={snapshot?.range ?? 'today'}
          onRangeChange={options.onRangeChange ?? vi.fn()}
          onRefresh={options.onRefresh ?? vi.fn()}
          cacheUnavailableLabel={options.cacheUnavailableLabel}
          notice={options.notice}
          heroActions={options.heroActions}
          showSessions={options.showSessions}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('UsageDashboardView (neutral)', () => {
  it('derives the heatmap month label from the returned heatmapDays window', () => {
    renderView(makeSnapshot({ heatmapDays: 183 }));

    const text = container!.textContent ?? '';
    expect(text).toContain('recent 6 months');
    expect(text).not.toContain('recent 12 months');
  });

  it('displays honest unavailable state for cacheHitUnknown summary and model rows without fabricating 0%', () => {
    renderView(makeSnapshot(), {
      cacheUnavailableLabel: 'Cache: unavailable',
    });

    const text = container!.textContent ?? '';
    expect(text).toContain('Cache: unavailable');
    expect(text).not.toContain('cache 0%');

    // Unknown cache row omits the nested cache overlay fill bar; known row renders it.
    const modelNameNodes = Array.from(container!.querySelectorAll('div'));
    const unknownName = modelNameNodes.find(
      (el) => el.textContent === 'qwen3-coder',
    )!;
    const unknownRow = unknownName.parentElement!.parentElement!.parentElement!;
    const unknownFill = unknownRow.lastElementChild!.firstElementChild!;
    expect(unknownFill.children).toHaveLength(0);

    const knownName = modelNameNodes.find(
      (el) => el.textContent === 'claude-sonnet',
    )!;
    const knownRow = knownName.parentElement!.parentElement!.parentElement!;
    const knownFill = knownRow.lastElementChild!.firstElementChild!;
    expect(knownFill.children).toHaveLength(1);
    expect((knownFill.firstElementChild as HTMLElement).style.width).toBe(
      '75%',
    );
  });

  it('renders an em dash for daily history rows whose heatmap cache rate is unknown', () => {
    renderView(
      makeSnapshot({
        range: 'week',
        recentDaily: [{ date: '2026-12-19', tokens: 12_500_000, sessions: 5 }],
        heatmap: {
          '2026-12-19': { tokens: 12_500_000, cacheReadRate: null },
        },
      }),
    );

    const row = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.querySelector('time[datetime="2026-12-19"]'),
    );
    expect(row).toBeDefined();
    expect(row!.textContent).toContain('—');
    expect(row!.textContent).not.toContain('0%');
  });

  it('supports switching optional breakdown dimensions (model / workspace / source)', () => {
    const snapshot = makeSnapshot({
      dimensions: [
        {
          id: 'model',
          label: 'By Model',
          sectionTitle: 'Model Share',
          rows: [
            {
              key: 'model-a',
              label: 'model-a',
              totalTokens: 5_000_000,
              share: 1,
              cacheReadRate: 0.5,
            },
          ],
        },
        {
          id: 'workspace',
          label: 'By Workspace',
          sectionTitle: 'Workspace Share',
          rows: [
            {
              key: 'ws-alpha',
              label: 'Alpha Repo',
              totalTokens: 5_000_000,
              share: 1,
              cacheReadRate: null,
              cacheHitUnknown: true,
            },
          ],
        },
        {
          id: 'source',
          label: 'By Source',
          sectionTitle: 'Source Share',
          rows: [
            {
              key: 'child_agent',
              label: 'Child agents',
              totalTokens: 5_000_000,
              share: 1,
              cacheReadRate: 0.8,
            },
          ],
        },
      ],
    });
    renderView(snapshot);

    expect(container!.textContent).toContain('model-a');
    expect(container!.textContent).not.toContain('Alpha Repo');

    const wsBtn = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'By Workspace',
    )!;
    act(() => wsBtn.click());
    expect(container!.textContent).toContain('Alpha Repo');
    expect(container!.textContent).not.toContain('model-a');

    const srcBtn = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'By Source',
    )!;
    act(() => srcBtn.click());
    expect(container!.textContent).toContain('Child agents');
  });

  it('omits local-only stat tiles when toolCalls and line counts are undefined and renders notice and heroActions', () => {
    renderView(makeSnapshot(), {
      notice: <div data-test-notice>Partial cache notice</div>,
      heroActions: <button type="button">Export CSV</button>,
    });

    expect(container!.querySelector('[data-test-notice]')).not.toBeNull();
    expect(container!.textContent).toContain('Export CSV');
    expect(container!.textContent).not.toContain('Tools');
    expect(container!.textContent).not.toContain('Changes');
  });

  it('keeps host notices visible when switching to the Errors view', () => {
    renderView(
      makeSnapshot({
        errors: {
          totalRequests: 1,
          totalFailed: 1,
          errorRate: 1,
          byReason: [{ reason: 'rate_limited', count: 1, share: 1 }],
          daily: [
            {
              date: '2026-12-19',
              failed: 1,
              requests: 1,
              errorRate: 1,
            },
          ],
          byModel: [],
        },
      }),
      { notice: <div data-test-notice>Stale data notice</div> },
    );
    const errorsTab = container!.querySelector(
      '#usage-view-tab-errors',
    ) as HTMLButtonElement;
    expect(errorsTab).not.toBeNull();
    act(() => errorsTab.click());
    expect(container!.querySelector('[data-test-notice]')).not.toBeNull();
  });

  it('omits session counts, history column, and daily sessions trend when showSessions is false', () => {
    const base = makeSnapshot();
    renderView(
      {
        ...base,
        range: 'week',
        summary: {
          ...base.summary,
          sessions: 987_654,
          requests: 42,
        },
        recentDaily: [
          { date: '2026-12-19', tokens: 5_000_000, sessions: 654_321 },
        ],
        daily: [
          { date: '2026-12-18', tokens: 6_000_000, sessions: 123_456 },
          { date: '2026-12-19', tokens: 5_000_000, sessions: 654_321 },
        ],
      },
      { showSessions: false },
    );

    const text = container!.textContent ?? '';
    expect(text).toContain('42');
    expect(text).not.toContain('987,654');
    expect(text).not.toContain('654,321');
    expect(text).not.toContain('123,456');
  });
});
