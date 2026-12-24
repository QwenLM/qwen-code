// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { UsageDashboardProgress } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type WebShellLanguage } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface HookState {
  dashboard: unknown;
  loading: boolean;
  error: Error | null;
  progress?: UsageDashboardProgress;
  reload: () => Promise<void>;
}

const reload = vi.fn(async () => undefined);
let mockState: HookState = {
  dashboard: undefined,
  loading: false,
  error: null,
  progress: undefined,
  reload,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useUsageDashboard: () => mockState,
}));

const { UsageDashboardTab } = await import('./UsageDashboardTab');

function makeDashboard() {
  return {
    generatedAt: '2026-12-22T00:00:00.000Z',
    range: 'today',
    summary: {
      totalTokens: 120_000_000,
      inputTokens: 100_000_000,
      outputTokens: 20_000_000,
      cachedTokens: 80_000_000,
      thoughtsTokens: 0,
      requests: 120,
      sessions: 15,
      toolCalls: 42,
      linesAdded: 100,
      linesRemoved: 10,
      cacheReadRate: 0.8,
    },
    models: [],
    skills: [],
    heatmap: { '2026-12-22': { tokens: 120_000_000, sessions: 15 } },
    heatmapDays: 365,
    daily: [{ date: '2026-12-22', tokens: 120_000_000, sessions: 15 }],
  };
}

describe('UsageDashboardTab loading progress', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    if (root) {
      await act(async () => root!.unmount());
      root = null;
    }
    host?.remove();
    host = null;
    mockState = {
      dashboard: undefined,
      loading: false,
      error: null,
      progress: undefined,
      reload,
    };
  });

  async function render(language: WebShellLanguage = 'en') {
    if (!host) {
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
    }
    await act(async () => {
      root!.render(
        <I18nProvider language={language}>
          <UsageDashboardTab />
        </I18nProvider>,
      );
    });
    return host;
  }

  it('falls back to generic loading text with an indeterminate bar when no progress is available', async () => {
    mockState = {
      dashboard: undefined,
      loading: true,
      error: null,
      progress: undefined,
      reload,
    };
    const el = await render('zh-CN');
    expect(el.textContent).toContain('加载用量中…');
    const bar = el.querySelector('[role="progressbar"]');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('aria-valuenow')).toBeNull();
  });

  it('renders determinate scanning progress with separate cached and skipped counts, workspaces, and elapsed seconds', async () => {
    mockState = {
      dashboard: undefined,
      loading: true,
      error: null,
      progress: {
        stage: 'scanning',
        scannedFiles: 42,
        totalFiles: 200,
        cachedFiles: 120,
        skippedFiles: 350,
        completedRoots: 1,
        totalRoots: 3,
        elapsedMs: 4200,
      },
      reload,
    };
    const el = await render('zh-CN');
    expect(el.textContent).toContain('正在扫描会话记录…');
    expect(el.textContent).toContain('4s');
    expect(el.textContent).toContain('已扫描 42 / 200 个会话 (21%)');
    expect(el.textContent).toContain('120 缓存命中');
    expect(el.textContent).toContain('350 已跳过');
    expect(el.textContent).toContain('工作区 1/3');

    const bar = el.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-valuemin')).toBe('0');
    expect(bar?.getAttribute('aria-valuemax')).toBe('200');
    expect(bar?.getAttribute('aria-valuenow')).toBe('42');
    const fill = bar?.firstElementChild as HTMLElement | null;
    expect(fill?.style.width).toBe('21%');

    const status = el.querySelector('[role="status"]');
    expect(status?.textContent).toBe('正在扫描会话记录…');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    const elapsed = Array.from(el.querySelectorAll('span')).find(
      (span) => span.textContent === '4s',
    );
    expect(elapsed?.getAttribute('aria-hidden')).toBe('true');
  });

  it('renders history and discovering stage labels before scan totals arrive', async () => {
    mockState = {
      dashboard: undefined,
      loading: true,
      error: null,
      progress: { stage: 'history', totalRoots: 2, elapsedMs: 1200 },
      reload,
    };
    const el = await render('zh-CN');
    expect(el.textContent).toContain('正在读取历史记录…');
    expect(el.textContent).toContain('1s');

    mockState = {
      dashboard: undefined,
      loading: true,
      error: null,
      progress: { stage: 'discovering', totalRoots: 2, elapsedMs: 2100 },
      reload,
    };
    await render('zh-CN');
    expect(el.textContent).toContain('正在发现会话文件…');
    expect(el.textContent).toContain('2s');
  });

  it('delays the inline progress banner by 300ms on refresh/switch so fast cache hits cause zero layout shift', async () => {
    vi.useFakeTimers();
    mockState = {
      dashboard: makeDashboard(),
      loading: true,
      error: null,
      progress: undefined,
      reload,
    };
    const el = await render('zh-CN');
    // Immediately after loading starts: no inline banner yet (prevents flicker/shift)
    expect(el.querySelector('[role="progressbar"]')).toBeNull();
    expect(el.textContent).toContain('120');

    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(el.querySelector('[role="progressbar"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(el.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(el.textContent).toContain('加载用量中…');
  });

  it('shows the inline progress banner immediately when real progress arrives and resets elapsed timer on range switch', async () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: true,
      error: null,
      progress: {
        stage: 'aggregating',
        scannedFiles: 50,
        totalFiles: 50,
        elapsedMs: 4200,
      },
      reload,
    };
    const el = await render('en');
    expect(el.textContent).toContain('Aggregating usage stats…');
    expect(el.textContent).toContain('50 / 50 sessions (100%)');
    expect(el.textContent).toContain('4s');

    mockState = {
      dashboard: undefined,
      loading: true,
      error: null,
      progress: undefined,
      reload,
    };
    const weekBtn = Array.from(el.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === '7D',
    );
    expect(weekBtn).not.toBeUndefined();
    await act(async () => {
      weekBtn!.click();
    });
    expect(el.textContent).not.toContain('4s');
  });
});
