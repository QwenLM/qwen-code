// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WatchRefresh, type WatchRefreshProps } from './WatchRefresh';
import { watchRefresh } from './watch-refresh-i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
  vi.clearAllMocks();
});

function renderRefresh(
  over: Partial<WatchRefreshProps> = {},
  language: WebShellLanguage = 'en',
) {
  const props: WatchRefreshProps = {
    refreshing: false,
    loaded: true,
    error: null,
    lastSyncedAt: null,
    onRefresh: vi.fn(),
    ...over,
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <WatchRefresh {...props} />
      </I18nProvider>,
    );
  });
  return { el: container, props };
}

describe('WatchRefresh', () => {
  it('distinguishes list sync freshness from other times and refreshes on click', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T12:00:00.000Z'));
    const { el, props } = renderRefresh({
      lastSyncedAt: Date.parse('2026-12-16T11:58:00.000Z'),
    });

    const group = el.querySelector('[data-testid="watch-refresh"]');
    expect(group?.getAttribute('role')).toBe('group');
    expect(group?.getAttribute('aria-label')).toBe('Refresh PR watch list');
    const button = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-refresh-button"]',
    );
    expect(button?.textContent).toContain('Refresh');
    expect(button?.disabled).toBe(false);
    const status = el.querySelector('[data-testid="watch-refresh-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe('List synced 2 min ago');
    expect(status?.textContent).not.toMatch(/updated/i);
    expect(status?.getAttribute('title')).toContain('PR updates, watch checks');

    act(() => {
      button!.click();
    });
    expect(props.onRefresh).toHaveBeenCalledOnce();
  });

  it('shows loading and never-synced states without claiming success', () => {
    const loading = renderRefresh({ loaded: false }).el;
    expect(
      loading.querySelector('[data-testid="watch-refresh-status"]')
        ?.textContent,
    ).toBe('Loading watch list…');

    const loaded = renderRefresh({ loaded: true }).el;
    expect(
      loaded.querySelector('[data-testid="watch-refresh-status"]')?.textContent,
    ).toBe('Not synced yet');
  });

  it('keeps the last successful sync time on failure and offers a retry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T12:00:00.000Z'));
    const { el, props } = renderRefresh({
      error: 'daemon timeout',
      lastSyncedAt: Date.parse('2026-12-16T11:55:00.000Z'),
    });
    const button = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-refresh-button"]',
    );
    expect(button?.textContent).toContain('Retry');
    const status = el.querySelector('[data-testid="watch-refresh-status"]');
    expect(status?.textContent).toBe(
      'Refresh failed: daemon timeout · Last synced 5 min ago',
    );
    expect(status?.className).toContain('statusError');

    act(() => {
      button!.click();
    });
    expect(props.onRefresh).toHaveBeenCalledOnce();

    const never = renderRefresh({ error: 'offline' }).el;
    expect(
      never.querySelector('[data-testid="watch-refresh-status"]')?.textContent,
    ).toBe('Refresh failed: offline · Never synced');
  });

  it('disables the control while refreshing, marks busy, and prevents duplicate clicks', () => {
    const { el, props } = renderRefresh({
      refreshing: true,
      error: 'offline',
      onRefresh: vi.fn(),
    });
    const button = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-refresh-button"]',
    );
    expect(button?.textContent).toContain('Retrying…');
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-busy')).toBe('true');
    act(() => {
      button!.click();
    });
    expect(props.onRefresh).not.toHaveBeenCalled();

    const basic = renderRefresh({ refreshing: true }).el;
    expect(
      basic.querySelector('[data-testid="watch-refresh-button"]')?.textContent,
    ).toContain('Refreshing…');
  });

  it('localizes the control in every supported language with matching keys', () => {
    const baseKeys = Object.keys(watchRefresh.en).sort();
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      expect(Object.keys(watchRefresh[language]).sort()).toEqual(baseKeys);
      expect(watchRefresh[language].refresh).not.toBe(watchRefresh.en.refresh);
    }

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T12:00:00.000Z'));
    const zh = renderRefresh(
      {
        error: '超时',
        lastSyncedAt: Date.parse('2026-12-16T11:59:30.000Z'),
      },
      'zh-CN',
    ).el;
    expect(
      zh.querySelector('[data-testid="watch-refresh-button"]')?.textContent,
    ).toContain('重试');
    expect(
      zh.querySelector('[data-testid="watch-refresh-status"]')?.textContent,
    ).toBe('刷新失败：超时 · 上次同步 刚刚');
  });
});
