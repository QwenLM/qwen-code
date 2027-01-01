/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonUsageDashboard,
  DaemonUsageQuotaWindow,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  I18nProvider,
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { UsageDashboardTab } from './UsageDashboardTab';
import { UsageErrorsView } from './UsageErrorsView';
import { UsageQuotaWindows, formatQuotaCountdown } from './UsageQuotaWindows';
import { usageErrorsMessages } from './usage-errors-messages';

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface MockUsageState {
  dashboard: DaemonUsageDashboard | undefined;
  loading: boolean;
  error: Error | null;
  reload: ReturnType<typeof vi.fn>;
}

const reload = vi.fn(async () => undefined);
let mockState: MockUsageState = {
  dashboard: undefined,
  loading: false,
  error: null,
  reload,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useUsageDashboard: () => mockState,
}));

function makeDashboard(
  overrides: Partial<DaemonUsageDashboard> = {},
): DaemonUsageDashboard {
  return {
    generatedAt: '2026-07-15T12:00:00.000Z',
    range: 'week',
    summary: {
      totalTokens: 1_000_000,
      inputTokens: 700_000,
      outputTokens: 300_000,
      cachedTokens: 350_000,
      thoughtsTokens: 0,
      requests: 100,
      sessions: 10,
      toolCalls: 25,
      linesAdded: 50,
      linesRemoved: 10,
      cacheReadRate: 0.5,
    },
    models: [
      {
        model: 'qwen3-coder',
        totalTokens: 1_000_000,
        cacheReadRate: 0.5,
        share: 1,
      },
    ],
    skills: [],
    daily: [
      { date: '2026-07-14', tokens: 400_000, sessions: 4 },
      { date: '2026-07-15', tokens: 600_000, sessions: 6 },
    ],
    recentDaily: [
      { date: '2026-07-14', tokens: 400_000, sessions: 4 },
      { date: '2026-07-15', tokens: 600_000, sessions: 6 },
    ],
    heatmap: { '2026-07-15': { tokens: 600_000, cacheReadRate: 0.5 } },
    heatmapDays: 365,
    ...overrides,
  };
}

describe('UsageDashboardTab errors view & quota windows', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    reload.mockClear();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
    }
    container?.remove();
    container = null;
    root = null;
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
  });

  function renderTab(language: WebShellLanguage = 'en') {
    act(() => {
      root!.render(
        <I18nProvider language={language}>
          <UsageDashboardTab />
        </I18nProvider>,
      );
    });
  }

  it('switches between Overview and Errors views without disrupting the range group', () => {
    mockState = {
      dashboard: makeDashboard({
        errors: {
          totalRequests: 100,
          totalFailed: 6,
          errorRate: 0.06,
          byReason: [
            { reason: 'rate_limited', count: 4, share: 4 / 6 },
            { reason: 'timeout', count: 2, share: 2 / 6 },
          ],
          daily: [
            { date: '2026-07-14', failed: 2, requests: 40, errorRate: 0.05 },
            { date: '2026-07-15', failed: 4, requests: 60, errorRate: 4 / 60 },
          ],
          byModel: [
            {
              model: 'qwen3-coder',
              failed: 4,
              requests: 80,
              errorRate: 0.05,
              topReason: 'rate_limited',
            },
            {
              model: 'claude-sonnet',
              failed: 2,
              requests: 20,
              errorRate: 0.1,
              topReason: 'timeout',
            },
          ],
        },
      }),
      loading: false,
      error: null,
      reload,
    };

    renderTab();
    // Range toggle remains a 3-button [role="group"].
    expect(container!.querySelectorAll('[role="group"] button')).toHaveLength(
      3,
    );

    const tabs = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]!.textContent).toContain('Errors');
    expect(tabs[1]!.textContent).toContain('6');
    expect(tabs[0]!.id).toBe('usage-view-tab-overview');
    expect(tabs[0]!.getAttribute('aria-controls')).toBe(
      'usage-view-panel-overview',
    );
    expect(tabs[0]!.tabIndex).toBe(0);
    expect(tabs[1]!.id).toBe('usage-view-tab-errors');
    expect(tabs[1]!.getAttribute('aria-controls')).toBe(
      'usage-view-panel-errors',
    );
    expect(tabs[1]!.tabIndex).toBe(-1);
    expect(container!.querySelector('[role="tabpanel"]')?.id).toBe(
      'usage-view-panel-overview',
    );
    expect(
      container!
        .querySelector('[role="tabpanel"]')
        ?.getAttribute('aria-labelledby'),
    ).toBe('usage-view-tab-overview');
    const tablist = container!.querySelector('[role="tablist"]');
    const overviewPanel = container!.querySelector('[role="tabpanel"]');
    expect(tablist).not.toBeNull();
    expect(overviewPanel!.contains(tablist!)).toBe(false);
    // No quota signals -> quota section stays completely hidden.
    expect(
      container!.querySelector('[data-testid="usage-quota-windows"]'),
    ).toBeNull();

    // Switch to Errors view.
    act(() => {
      tabs[1]!.click();
    });
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]!.tabIndex).toBe(-1);
    expect(tabs[1]!.tabIndex).toBe(0);
    expect(container!.querySelector('[role="tabpanel"]')?.id).toBe(
      'usage-view-panel-errors',
    );
    expect(
      container!
        .querySelector('[role="tabpanel"]')
        ?.getAttribute('aria-labelledby'),
    ).toBe('usage-view-tab-errors');
    expect(
      container!.querySelector('[data-testid="usage-errors-kpis"]')
        ?.textContent,
    ).toContain('6.0%');
    expect(container!.textContent).toContain('Rate limited');
    expect(container!.textContent).toContain('Timeout');
    expect(container!.textContent).toContain('claude-sonnet');
    // Daily failure trend renders via SvgLineChart when daily.length > 1.
    expect(
      container!.querySelector('svg[aria-label="Daily failures"]'),
    ).not.toBeNull();
    expect(
      container!
        .querySelector('[role="tabpanel"]')!
        .contains(container!.querySelector('[role="tablist"]')!),
    ).toBe(false);
  });

  it('hides the view tabs in the error state and restores them after a successful reload', () => {
    const dashboard = makeDashboard({
      errors: {
        totalRequests: 42,
        totalFailed: 0,
        errorRate: 0,
        byReason: [],
        daily: [
          { date: '2026-07-14', failed: 0, requests: 20, errorRate: 0 },
          { date: '2026-07-15', failed: 0, requests: 22, errorRate: 0 },
        ],
        byModel: [],
      },
    });
    mockState = { dashboard, loading: false, error: null, reload };
    renderTab();
    expect(container!.querySelectorAll('[role="tab"]')).toHaveLength(2);
    expect(container!.querySelector('[role="tabpanel"]')).not.toBeNull();

    mockState = {
      dashboard,
      loading: false,
      error: new Error('refresh failed'),
      reload,
    };
    renderTab();
    expect(container!.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(container!.querySelector('[role="tablist"]')).toBeNull();
    expect(container!.querySelector('[role="tabpanel"]')).toBeNull();
    expect(container!.textContent).toContain('refresh failed');

    mockState = { dashboard, loading: false, error: null, reload };
    renderTab();
    expect(container!.querySelectorAll('[role="tab"]')).toHaveLength(2);
    expect(container!.querySelector('[role="tabpanel"]')).not.toBeNull();
  });

  it('supports WAI-ARIA tab keyboard navigation with Arrow/Home/End', () => {
    mockState = {
      dashboard: makeDashboard({
        errors: {
          totalRequests: 42,
          totalFailed: 0,
          errorRate: 0,
          byReason: [],
          daily: [
            { date: '2026-07-14', failed: 0, requests: 20, errorRate: 0 },
            { date: '2026-07-15', failed: 0, requests: 22, errorRate: 0 },
          ],
          byModel: [],
        },
      }),
      loading: false,
      error: null,
      reload,
    };

    renderTab();
    const tabs = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    tabs[0]!.focus();
    act(() => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[1]);

    act(() => {
      tabs[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      );
    });
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[0]);

    act(() => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
    });
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[1]);
  });

  it('shows a clean empty state in Errors view when no failures occurred', () => {
    mockState = {
      dashboard: makeDashboard({
        errors: {
          totalRequests: 42,
          totalFailed: 0,
          errorRate: 0,
          byReason: [],
          daily: [
            { date: '2026-07-14', failed: 0, requests: 20, errorRate: 0 },
            { date: '2026-07-15', failed: 0, requests: 22, errorRate: 0 },
          ],
          byModel: [],
        },
      }),
      loading: false,
      error: null,
      reload,
    };

    renderTab();
    const tabs = container!.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    // Zero errors -> no badge count noise on the tab label.
    expect(tabs[1]!.textContent).toBe('Errors');
    act(() => {
      tabs[1]!.click();
    });
    const empty = container!.querySelector(
      '[data-testid="usage-errors-empty"]',
    );
    expect(empty?.textContent).toContain(
      'No model request failures in this period.',
    );
    expect(empty?.textContent).toContain('42');
  });

  it('renders quota progress bars only when real utilization exists, ticks every minute, pauses while hidden, and hides expired windows', () => {
    vi.useFakeTimers();
    const baseMs = new Date('2026-07-15T12:00:00.000Z').getTime();
    vi.setSystemTime(baseMs);

    const windows: DaemonUsageQuotaWindow[] = [
      {
        id: 'anthropic|claude-sonnet|5h',
        provider: 'anthropic',
        model: 'claude-sonnet',
        window: '5h',
        utilization: 0.92,
        remaining: 8,
        limit: 100,
        unit: 'requests',
        status: 'critical',
        resetAt: new Date(baseMs + 65 * 60_000).toISOString(),
        observedAt: new Date(baseMs - 10_000).toISOString(),
        source: 'ratelimit_headers',
      },
      {
        id: 'openai|gpt-4.1|cooldown',
        provider: 'openai',
        model: 'gpt-4.1',
        window: 'cooldown',
        status: 'throttled',
        resetAt: new Date(baseMs + 2 * 60_000).toISOString(),
        observedAt: new Date(baseMs - 5_000).toISOString(),
        source: 'retry_after',
      },
    ];

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <UsageQuotaWindows windows={windows} />
        </I18nProvider>,
      );
    });

    const section = () =>
      container!.querySelector('[data-testid="usage-quota-windows"]');
    expect(section()).not.toBeNull();
    // Only the window with real utilization renders a progressbar.
    const bars = container!.querySelectorAll('[role="progressbar"]');
    expect(bars).toHaveLength(1);
    expect(bars[0]!.getAttribute('aria-valuenow')).toBe('92');
    expect(section()!.textContent).toContain('Resets in 1h 5m');
    expect(section()!.textContent).toContain('Resets in 2m');

    // Advance 1 minute while visible -> countdown updates.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(section()!.textContent).toContain('Resets in 1h 4m');
    expect(section()!.textContent).toContain('Resets in 1m');

    // Hide document -> timer pauses and does not re-render while hidden.
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      vi.advanceTimersByTime(2 * 60_000);
    });
    // Still showing pre-hidden snapshot because interval was paused.
    expect(section()!.textContent).toContain('Resets in 1h 4m');

    // Become visible again -> immediate catch-up: cooldown expired and vanished.
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(section()!.textContent).toContain('Resets in 1h 2m');
    expect(section()!.textContent).not.toContain('gpt-4.1');

    // Advance past remaining window -> entire quota section disappears.
    act(() => {
      vi.advanceTimersByTime(63 * 60_000);
    });
    expect(section()).toBeNull();
  });

  it('tears down the countdown timer and visibility listener once every window expires', () => {
    vi.useFakeTimers();
    const baseMs = new Date('2026-07-15T12:00:00.000Z').getTime();
    vi.setSystemTime(baseMs);
    const clearSpy = vi.spyOn(window, 'clearInterval');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const windows: DaemonUsageQuotaWindow[] = [
      {
        id: 'expiring',
        provider: 'anthropic',
        model: 'claude-sonnet',
        window: '5h',
        utilization: 0.9,
        status: 'critical',
        resetAt: new Date(baseMs + 90_000).toISOString(),
        observedAt: new Date(baseMs).toISOString(),
        source: 'ratelimit_headers',
      },
    ];
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <UsageQuotaWindows windows={windows} />
        </I18nProvider>,
      );
    });
    const section = () =>
      container!.querySelector('[data-testid="usage-quota-windows"]');
    expect(section()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(section()).toBeNull();
    expect(clearSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledWith(
      'visibilitychange',
      expect.any(Function),
    );
  });

  it('formats countdown boundaries cleanly', () => {
    const base = new Date('2026-07-15T12:00:00.000Z').getTime();
    const en = usageErrorsMessages.en;
    expect(
      formatQuotaCountdown('2026-07-15T11:59:59.000Z', base, en),
    ).toBeNull();
    expect(formatQuotaCountdown('2026-07-15T12:00:30.000Z', base, en)).toBe(
      '<1m',
    );
    expect(formatQuotaCountdown('2026-07-15T12:45:00.000Z', base, en)).toBe(
      '45m',
    );
    expect(formatQuotaCountdown('2026-07-15T14:05:00.000Z', base, en)).toBe(
      '2h 5m',
    );
    expect(formatQuotaCountdown('2026-07-15T14:00:00.000Z', base, en)).toBe(
      '2h',
    );
    expect(formatQuotaCountdown('2026-07-17T15:00:00.000Z', base, en)).toBe(
      '2d 3h',
    );
    expect(formatQuotaCountdown('2026-07-18T12:00:00.000Z', base, en)).toBe(
      '3d',
    );
  });

  it('hides quota windows reset beyond the 31-day client cap and keeps a 30-day control', () => {
    vi.useFakeTimers();
    const baseMs = new Date('2026-07-15T12:00:00.000Z').getTime();
    vi.setSystemTime(baseMs);
    const makeWindow = (id: string, days: number): DaemonUsageQuotaWindow => ({
      id,
      provider: 'anthropic',
      model: 'claude-sonnet',
      window: '5h',
      utilization: 0.8,
      status: 'warning',
      resetAt: new Date(baseMs + days * 24 * 60 * 60 * 1000).toISOString(),
      observedAt: new Date(baseMs).toISOString(),
      source: 'ratelimit_headers',
    });
    const renderWindows = (windows: DaemonUsageQuotaWindow[]) => {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <UsageQuotaWindows windows={windows} />
          </I18nProvider>,
        );
      });
    };
    const section = () =>
      container!.querySelector('[data-testid="usage-quota-windows"]');

    renderWindows([makeWindow('over-cap', 36)]);
    expect(section()).toBeNull();
    renderWindows([makeWindow('within-cap', 30)]);
    expect(section()).not.toBeNull();
  });

  it('localizes quota countdown units per language', () => {
    const base = new Date('2026-07-15T12:00:00.000Z').getTime();
    const resetAt = '2026-07-17T15:00:00.000Z';
    const ru = formatQuotaCountdown(resetAt, base, usageErrorsMessages.ru);
    expect(ru).toContain('2д');
    expect(ru).toContain('3ч');
    const zh = formatQuotaCountdown(
      resetAt,
      base,
      usageErrorsMessages['zh-CN'],
    );
    expect(zh).toContain('2天');
    expect(zh).toContain('3小时');
  });

  it('renders active quota windows in both Overview and Errors views', () => {
    vi.useFakeTimers();
    const baseMs = new Date('2026-07-15T12:00:00.000Z').getTime();
    vi.setSystemTime(baseMs);
    const quotaWindows: DaemonUsageQuotaWindow[] = [
      {
        id: 'anthropic|claude-sonnet|5h',
        provider: 'anthropic',
        model: 'claude-sonnet',
        window: '5h',
        utilization: 0.92,
        status: 'critical',
        resetAt: new Date(baseMs + 65 * 60_000).toISOString(),
        observedAt: new Date(baseMs - 10_000).toISOString(),
        source: 'ratelimit_headers',
      },
      {
        id: 'openai|gpt-4.1|cooldown',
        provider: 'openai',
        model: 'gpt-4.1',
        window: 'cooldown',
        status: 'throttled',
        resetAt: new Date(baseMs + 12 * 60_000).toISOString(),
        observedAt: new Date(baseMs - 5_000).toISOString(),
        source: 'retry_after',
      },
    ];
    mockState = {
      dashboard: makeDashboard({
        quotaWindows,
        errors: {
          totalRequests: 100,
          totalFailed: 1,
          errorRate: 0.01,
          byReason: [{ reason: 'rate_limited', count: 1, share: 1 }],
          daily: [
            { date: '2026-07-14', failed: 0, requests: 50, errorRate: 0 },
            { date: '2026-07-15', failed: 1, requests: 50, errorRate: 0.02 },
          ],
          byModel: [
            {
              model: 'gpt-4.1',
              failed: 1,
              requests: 50,
              errorRate: 0.02,
              topReason: 'rate_limited',
            },
          ],
        },
      }),
      loading: false,
      error: null,
      reload,
    };

    renderTab();
    const quotaSection = () =>
      container!.querySelector('[data-testid="usage-quota-windows"]');
    expect(quotaSection()).not.toBeNull();
    expect(quotaSection()!.textContent).toContain('5-hour window');
    expect(quotaSection()!.textContent).toContain('Rate-limit cooldown');

    const errorsTab = container!.querySelector<HTMLButtonElement>(
      '#usage-view-tab-errors',
    );
    expect(errorsTab).not.toBeNull();
    act(() => {
      errorsTab!.click();
    });
    expect(quotaSection()).not.toBeNull();
    expect(quotaSection()!.textContent).toContain('5-hour window');
    expect(quotaSection()!.textContent).toContain('Rate-limit cooldown');
  });

  it('keeps the daily-failures chart span in UTC days across DST transitions', () => {
    const prevTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-08T12:00:00.000Z'));
      const dates = [
        '2026-03-07',
        '2026-03-08',
        '2026-03-09',
        '2026-03-10',
        '2026-03-11',
        '2026-03-12',
        '2026-03-13',
        '2026-03-14',
      ];
      mockState = {
        dashboard: makeDashboard({
          errors: {
            totalRequests: 80,
            totalFailed: 8,
            errorRate: 0.1,
            byReason: [{ reason: 'timeout', count: 8, share: 1 }],
            daily: dates.map((date) => ({
              date,
              failed: date === '2026-03-08' ? 2 : 0,
              requests: 10,
              errorRate: 0.2,
            })),
            byModel: [
              {
                model: 'qwen3-coder',
                failed: 8,
                requests: 80,
                errorRate: 0.1,
                topReason: 'timeout',
              },
            ],
          },
        }),
        loading: false,
        error: null,
        reload,
      };

      renderTab();
      const errorsTab = container!.querySelector<HTMLButtonElement>(
        '#usage-view-tab-errors',
      );
      act(() => {
        errorsTab!.click();
      });
      const axis = container!.querySelector('[data-chart-time-axis]');
      expect(axis).not.toBeNull();
      expect(axis!.textContent).toContain('7d');
      expect(axis!.textContent).toContain('Mar 7');
      expect(axis!.textContent).toContain('Mar 14');
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });

  it('hides resetAt-less quota windows after the server 24h observation TTL', () => {
    vi.useFakeTimers();
    const baseMs = new Date('2026-07-15T12:00:00.000Z').getTime();
    vi.setSystemTime(baseMs);
    const windows: DaemonUsageQuotaWindow[] = [
      {
        id: 'stale-unbounded',
        provider: 'anthropic',
        model: 'claude-sonnet',
        window: '5h',
        utilization: 0.8,
        status: 'warning',
        observedAt: new Date(baseMs - 25 * 60 * 60 * 1000).toISOString(),
        source: 'ratelimit_headers',
      },
    ];
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <UsageQuotaWindows windows={windows} />
        </I18nProvider>,
      );
    });
    expect(
      container!.querySelector('[data-testid="usage-quota-windows"]'),
    ).toBeNull();
  });

  it('expires resetAt-less quota windows while staying open and after hidden-to-visible catch-up', () => {
    vi.useFakeTimers();
    const baseMs = new Date('2026-07-15T12:00:00.000Z').getTime();
    vi.setSystemTime(baseMs);
    const windows: DaemonUsageQuotaWindow[] = [
      {
        id: 'expiring-unbounded',
        provider: 'anthropic',
        model: 'claude-sonnet',
        window: '5h',
        utilization: 0.8,
        status: 'warning',
        observedAt: new Date(
          baseMs - (24 * 60 * 60_000 - 60_000),
        ).toISOString(),
        source: 'ratelimit_headers',
      },
    ];
    const renderWindows = () => {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <UsageQuotaWindows windows={windows} />
          </I18nProvider>,
        );
      });
    };
    const section = () =>
      container!.querySelector('[data-testid="usage-quota-windows"]');

    renderWindows();
    expect(section()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(2 * 60_000);
    });
    expect(section()).toBeNull();

    act(() => {
      root!.unmount();
    });
    root = createRoot(container!);
    vi.setSystemTime(baseMs);
    renderWindows();
    expect(section()).not.toBeNull();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      vi.advanceTimersByTime(2 * 60_000);
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(section()).toBeNull();
  });

  it('hides the Errors entry and reports unavailability when the daemon omits errors', () => {
    const base = makeDashboard();
    mockState = {
      dashboard: makeDashboard({
        summary: { ...base.summary, requests: 1 },
      }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    expect(container!.querySelector('[role="tab"]')).toBeNull();
    expect(container!.querySelector('#usage-view-tab-errors')).toBeNull();
    expect(container!.querySelector('[role="tabpanel"]')).toBeNull();
    expect(container!.querySelector('[aria-labelledby]')).toBeNull();
    expect(
      container!.querySelector('[data-testid="usage-errors-empty"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-testid="usage-errors-unavailable"]'),
    ).toBeNull();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <UsageErrorsView totalRequestsFallback={1} />
        </I18nProvider>,
      );
    });
    expect(
      container!.querySelector('[data-testid="usage-errors-unavailable"]')
        ?.textContent,
    ).toContain('not available');
    expect(
      container!.querySelector('[data-testid="usage-errors-empty"]'),
    ).toBeNull();
  });

  it('does not force dir=ltr on localized Arabic countdown and remaining text', () => {
    vi.useFakeTimers();
    const baseMs = new Date('2026-07-15T12:00:00.000Z').getTime();
    vi.setSystemTime(baseMs);
    const windows: DaemonUsageQuotaWindow[] = [
      {
        id: 'ar-window',
        provider: 'anthropic',
        model: 'claude-sonnet',
        window: '5h',
        utilization: 0.8,
        remaining: 8,
        limit: 100,
        unit: 'requests',
        status: 'warning',
        resetAt: new Date(baseMs + 65 * 60_000).toISOString(),
        observedAt: new Date(baseMs).toISOString(),
        source: 'ratelimit_headers',
      },
    ];
    act(() => {
      root!.render(
        <I18nProvider language="ar">
          <UsageQuotaWindows windows={windows} />
        </I18nProvider>,
      );
    });
    const spans = Array.from(container!.querySelectorAll('span'));
    const resetSpan = spans.find((span) =>
      span.textContent?.includes('إعادة التعيين خلال'),
    );
    expect(resetSpan).toBeDefined();
    expect(resetSpan!.getAttribute('dir')).not.toBe('ltr');
    const remainingSpan = spans.find((span) =>
      span.textContent?.includes('المتبقي'),
    );
    expect(remainingSpan).toBeDefined();
    expect(remainingSpan!.getAttribute('dir')).not.toBe('ltr');
  });

  it('provides all locales and keeps zh-TW free of Simplified-only glyphs', () => {
    const en = usageErrorsMessages.en;
    const reasonKeys = Object.keys(en.reasons).sort();
    const windowKeys = Object.keys(en.windows).sort();
    for (const lang of WEB_SHELL_LANGUAGES) {
      const m = usageErrorsMessages[lang];
      expect(m.overview.length).toBeGreaterThan(0);
      expect(m.errors.length).toBeGreaterThan(0);
      expect(m.quotaTitle.length).toBeGreaterThan(0);
      expect(m.unavailable.trim()).toBeTruthy();
      expect(m.durationDays.trim()).toBeTruthy();
      expect(m.durationHours.trim()).toBeTruthy();
      expect(m.durationMinutes.trim()).toBeTruthy();
      expect(m.reasons['rate_limited']).toBeTruthy();
      expect(m.windows['5h']).toBeTruthy();
      expect(Object.keys(m.reasons).sort()).toEqual(reasonKeys);
      expect(Object.keys(m.windows).sort()).toEqual(windowKeys);
      for (const key of reasonKeys) {
        expect(m.reasons[key]?.trim()).toBeTruthy();
      }
      for (const key of windowKeys) {
        expect(m.windows[key]?.trim()).toBeTruthy();
      }
    }

    const zhTw = usageErrorsMessages['zh-TW'];
    const allZhTwStrings: string[] = [
      zhTw.viewSwitchLabel,
      zhTw.overview,
      zhTw.errors,
      zhTw.totalFailures,
      zhTw.errorRate,
      zhTw.topReason,
      zhTw.dailyTrendTitle,
      zhTw.dailyTrendSub,
      zhTw.byReasonTitle,
      zhTw.byReasonSub,
      zhTw.byModelTitle,
      zhTw.byModelSub,
      zhTw.colModel,
      zhTw.colFailures,
      zhTw.colRequests,
      zhTw.colRate,
      zhTw.colTopReason,
      zhTw.emptyTitle,
      zhTw.emptyWithRequests('10'),
      zhTw.emptyNoRequests,
      zhTw.unavailable,
      zhTw.quotaTitle,
      zhTw.quotaSub,
      zhTw.statusNormal,
      zhTw.statusWarning,
      zhTw.statusCritical,
      zhTw.statusExhausted,
      zhTw.statusThrottled,
      zhTw.resetsIn('1h'),
      zhTw.lessThanMinute,
      zhTw.durationDays,
      zhTw.durationHours,
      zhTw.durationMinutes,
      zhTw.remainingOf('5', '10'),
      zhTw.unitRequests,
      zhTw.unitTokens,
      ...Object.values(zhTw.reasons),
      ...Object.values(zhTw.windows),
    ];
    for (const value of allZhTwStrings) {
      expect(value).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });
});
