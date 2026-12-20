// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonPrWatchDiagnosticEntry,
  DaemonPrWatchDiagnosticsSnapshot,
} from '../../daemon/workspace/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  WatchDiagnosticBadge,
  WatchDiagnosticDetails,
  WatchDiagnosticsSummary,
} from './WatchDiagnosticsSummary';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function render(
  element: ReactElement,
  language: WebShellLanguage = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider language={language}>{element}</I18nProvider>);
  });
}

function makeEntry(
  over: Partial<DaemonPrWatchDiagnosticEntry> = {},
): DaemonPrWatchDiagnosticEntry {
  return {
    key: 'github.com/owner/repo#42',
    observedAt: '2026-12-18T00:50:00.000Z',
    detailObservedAt: '2026-12-18T00:55:00.000Z',
    state: 'open',
    checks: 'pending',
    eval: {
      awaitingBaseline: 'checks',
      checksPending: true,
      checksAwaitedSince: '2026-12-18T00:45:00.000Z',
      conflicting: false,
    },
    ended: false,
    pendingCount: 2,
    pendingKinds: ['checks_passed', 'no_checks'],
    ...over,
  };
}

function makeSnapshot(
  over: Partial<DaemonPrWatchDiagnosticsSnapshot> = {},
): DaemonPrWatchDiagnosticsSnapshot {
  return {
    v: 1,
    now: '2026-12-18T01:00:00.000Z',
    watches: [makeEntry()],
    unreadableCount: 1,
    invalidCount: 1,
    truncated: false,
    ...over,
  };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe('WatchDiagnosticsSummary', () => {
  it('renders nothing when there are no diagnostic issues', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T01:00:00.000Z'));
    await render(
      <WatchDiagnosticsSummary
        snapshot={makeSnapshot({
          watches: [],
          unreadableCount: 0,
          invalidCount: 0,
        })}
      />,
    );
    expect(
      container?.querySelector('[data-testid="pr-watch-diagnostics"]'),
    ).toBeNull();
    await render(<WatchDiagnosticsSummary snapshot={null} />);
    expect(
      container?.querySelector('[data-testid="pr-watch-diagnostics"]'),
    ).toBeNull();
  });

  it('shows an expandable anomaly summary with per-PR read-only details', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T01:00:00.000Z'));
    await render(<WatchDiagnosticsSummary snapshot={makeSnapshot()} />);
    const toggle = container?.querySelector<HTMLButtonElement>(
      '[data-testid="pr-watch-diagnostics-toggle"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toContain('Watch engine:');
    expect(toggle?.textContent).toContain('2 pending');
    expect(toggle?.textContent).toContain('1 awaiting checks');
    expect(toggle?.textContent).toContain('2 state file issue(s)');
    expect(
      container?.querySelector('[data-testid="pr-watch-diagnostics-details"]'),
    ).toBeNull();

    await act(async () => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const details = container?.querySelector(
      '[data-testid="pr-watch-diagnostics-details"]',
    );
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain(
      '2 watch state file(s) are unreadable or invalid.',
    );
    const item = container?.querySelector(
      '[data-testid="pr-watch-diagnostic-entry"]',
    );
    expect(item?.getAttribute('data-pr-key')).toBe('github.com/owner/repo#42');
    expect(item?.textContent).toContain('Observed 10 min ago');
    expect(item?.textContent).toContain('Full view 5 min ago');
    expect(item?.textContent).toContain('checks not confirmed');
    expect(item?.textContent).toContain('checks_passed, no_checks');
    expect(item?.querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/pull/42',
    );
  });

  it('reports unavailable stores and file problems without PR entries', async () => {
    await render(
      <WatchDiagnosticsSummary
        snapshot={makeSnapshot({
          watches: [],
          unreadableCount: 0,
          invalidCount: 0,
          unavailable: true,
        })}
      />,
    );
    const toggle = container?.querySelector<HTMLButtonElement>(
      '[data-testid="pr-watch-diagnostics-toggle"]',
    );
    expect(toggle?.textContent).toContain('watch store unavailable');
    await act(async () => {
      toggle!.click();
    });
    expect(
      container?.querySelector('[data-testid="pr-watch-diagnostics-details"]')
        ?.textContent,
    ).toContain('could not list the PR watch state directory');
  });

  it('surfaces truncated diagnostics instead of silently hiding the remainder', async () => {
    await render(
      <WatchDiagnosticsSummary
        snapshot={makeSnapshot({
          watches: [],
          unreadableCount: 0,
          invalidCount: 0,
          truncated: true,
        })}
      />,
    );
    const toggle = container?.querySelector<HTMLButtonElement>(
      '[data-testid="pr-watch-diagnostics-toggle"]',
    );
    expect(toggle?.textContent).toContain('results truncated');
    await act(async () => {
      toggle!.click();
    });
    expect(
      container?.querySelector('[data-testid="pr-watch-diagnostics-details"]')
        ?.textContent,
    ).toContain('diagnostics are truncated');
  });

  it('uses the active language for summary and details labels', async () => {
    await render(
      <WatchDiagnosticsSummary snapshot={makeSnapshot()} />,
      'zh-CN',
    );
    const toggle = container?.querySelector<HTMLButtonElement>(
      '[data-testid="pr-watch-diagnostics-toggle"]',
    );
    expect(toggle?.textContent).toContain('看守诊断：');
    expect(toggle?.textContent).toContain('2 个待处理事件');
    expect(toggle?.textContent).toContain('2 个状态文件异常');
  });
});

describe('WatchDiagnosticBadge and WatchDiagnosticDetails', () => {
  it('stays hidden for clean or missing entries and labels abnormal ones', async () => {
    await render(<WatchDiagnosticBadge entry={undefined} />);
    expect(
      container?.querySelector('[data-testid="watch-diagnostic-badge"]'),
    ).toBeNull();
    await render(
      <WatchDiagnosticBadge
        entry={makeEntry({
          pendingCount: 0,
          eval: { checksPending: false, conflicting: false },
        })}
      />,
    );
    expect(
      container?.querySelector('[data-testid="watch-diagnostic-badge"]'),
    ).toBeNull();
    await render(<WatchDiagnosticBadge entry={makeEntry()} />);
    const badge = container?.querySelector(
      '[data-testid="watch-diagnostic-badge"]',
    );
    expect(badge?.getAttribute('aria-label')).toContain(
      'Pending watch events: 2',
    );
    expect(badge?.getAttribute('aria-label')).toContain(
      'Watch checks not confirmed',
    );
  });

  it('shows row diagnostic details only when abnormal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T01:00:00.000Z'));
    await render(<WatchDiagnosticDetails entry={undefined} />);
    expect(
      container?.querySelector('[data-testid="watch-diagnostic-details"]'),
    ).toBeNull();
    await render(<WatchDiagnosticDetails entry={makeEntry()} />);
    const details = container?.querySelector(
      '[data-testid="watch-diagnostic-details"]',
    );
    expect(details?.textContent).toContain('github.com/owner/repo#42');
    expect(details?.textContent).toContain('checks not confirmed');
    expect(details?.textContent).toContain(
      '2 pending: checks_passed, no_checks',
    );
  });
});
