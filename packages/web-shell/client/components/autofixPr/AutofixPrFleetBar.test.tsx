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
import {
  AutofixPrFleetBar,
  WatchFleetPrBadges,
  type AutofixPrFleetBarProps,
} from './AutofixPrFleetBar';
import { classifyOpenPrFleet } from './watch-fleet-model';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function makeProps(
  over: Partial<AutofixPrFleetBarProps> = {},
): AutofixPrFleetBarProps {
  return {
    counts: {
      all: 8,
      readyToMerge: 2,
      needsHuman: 1,
      active: 3,
      fixing: 1,
      queued: 1,
      watching: 1,
      unwatched: 2,
    },
    activeFilter: 'all',
    onFilterChange: vi.fn(),
    batchTargetCount: 2,
    onWatchAll: vi.fn(),
    preferences: { mode: 'auto', auditOnStart: false },
    onModeChange: vi.fn(),
    onAuditOnStartChange: vi.fn(),
    fleetSnapshot: {
      paused: false,
      running: 2,
      maxConcurrent: 4,
      queued: 1,
      items: [],
    },
    fleetApiAvailable: true,
    busyAction: null,
    batchProgress: null,
    onPauseAll: vi.fn(),
    onResumeAll: vi.fn(),
    notice: null,
    onDismissNotice: vi.fn(),
    ...over,
  };
}

function renderBar(
  props: AutofixPrFleetBarProps,
  language: WebShellLanguage = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <AutofixPrFleetBar {...props} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('AutofixPrFleetBar', () => {
  it('renders decision filter counts, concurrency queue status, and interactive controls', () => {
    const props = makeProps();
    const el = renderBar(props);

    expect(
      el.querySelector('[data-testid="watch-fleet-filter-ready_to_merge"]')
        ?.textContent,
    ).toContain('Ready to Merge');
    expect(
      el.querySelector('[data-testid="watch-fleet-filter-ready_to_merge"]')
        ?.textContent,
    ).toContain('2');
    expect(
      el.querySelector('[data-testid="watch-fleet-filter-needs_human"]')
        ?.textContent,
    ).toContain('Needs Human');
    expect(
      el.querySelector('[data-testid="watch-fleet-queue-status"]')?.textContent,
    ).toContain('Running 2/4 · Queued 1');

    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-filter-ready_to_merge"]',
      )!.click();
    });
    expect(props.onFilterChange).toHaveBeenCalledWith('ready_to_merge');

    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-watch-all"]',
      )!.click();
    });
    expect(props.onWatchAll).toHaveBeenCalledOnce();

    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-mode-ask"]',
      )!.click();
    });
    expect(props.onModeChange).toHaveBeenCalledWith('ask');

    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-audit-toggle"]',
      )!.click();
    });
    expect(props.onAuditOnStartChange).toHaveBeenCalledWith(true);

    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-pause-resume"]',
      )!.click();
    });
    expect(props.onPauseAll).toHaveBeenCalledOnce();
  });

  it('hides queue status and pause/resume cleanly when Slice 3 fleet API is unavailable (404 degradation)', () => {
    const props = makeProps({
      fleetApiAvailable: false,
      fleetSnapshot: null,
      notice: { kind: 'batch_degraded', started: 2, total: 2 },
    });
    const el = renderBar(props);

    expect(
      el.querySelector('[data-testid="watch-fleet-queue-status"]'),
    ).toBeNull();
    expect(
      el.querySelector('[data-testid="watch-fleet-pause-resume"]'),
    ).toBeNull();
    expect(
      el.querySelector('[data-testid="watch-fleet-watch-all"]')?.textContent,
    ).toContain('Watch all open PRs (2)');
    expect(
      el.querySelector('[data-testid="watch-fleet-notice"]')?.textContent,
    ).toContain('sequentially via session fallback');

    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-notice"] button',
      )!.click();
    });
    expect(props.onDismissNotice).toHaveBeenCalledOnce();
  });

  it('shows Paused badge and switches Pause button to Resume all when paused', () => {
    const props = makeProps({
      fleetSnapshot: {
        paused: true,
        running: 0,
        maxConcurrent: 4,
        queued: 3,
        items: [],
      },
    });
    const el = renderBar(props);

    expect(
      el.querySelector('[data-testid="watch-fleet-paused-badge"]')?.textContent,
    ).toContain('Paused');
    const toggle = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-pause-resume"]',
    )!;
    expect(toggle.textContent).toContain('Resume all');
    act(() => toggle.click());
    expect(props.onResumeAll).toHaveBeenCalledOnce();
  });

  it('renders localized Chinese UI copy and non-hover PR decision badges', async () => {
    const props = makeProps({
      notice: { kind: 'batch_started', started: 3, queued: 1 },
    });
    const el = renderBar(props, 'zh-CN');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      el.querySelector('[data-testid="watch-fleet-filter-ready_to_merge"]')
        ?.textContent,
    ).toContain('可合并');
    expect(
      el.querySelector('[data-testid="watch-fleet-filter-needs_human"]')
        ?.textContent,
    ).toContain('需人工介入');
    expect(
      el.querySelector('[data-testid="watch-fleet-watch-all"]')?.textContent,
    ).toContain('一键监视全部开放 PR (2)');
    expect(
      el.querySelector('[data-testid="watch-fleet-mode-auto"]')?.textContent,
    ).toBe('自动');
    expect(
      el.querySelector('[data-testid="watch-fleet-mode-ask"]')?.textContent,
    ).toBe('询问');
    expect(
      el.querySelector('[data-testid="watch-fleet-pause-resume"]')?.textContent,
    ).toContain('全部暂停');

    // Render WatchFleetPrBadges for Ready to Merge, Queued + Auto, and Conflict + Needs Human.
    const classified = classifyOpenPrFleet(
      [
        {
          prNumber: 1,
          prUrl: 'https://github.com/acme/widgets/pull/1',
          activity: {
            reviewDecision: 'APPROVED',
            checks: 'passing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
          },
        },
        {
          prNumber: 2,
          prUrl: 'https://github.com/acme/widgets/pull/2',
          fleetItem: {
            prKey: 'github.com/acme/widgets#2',
            state: 'queued',
            queuePosition: 2,
            autonomous: true,
          },
        },
        {
          prNumber: 3,
          prUrl: 'https://github.com/acme/widgets/pull/3',
          activity: { mergeable: 'conflicting' },
        },
      ],
      true,
    );

    const badgeRoot = document.createElement('div');
    document.body.appendChild(badgeRoot);
    const bRoot = createRoot(badgeRoot);
    act(() => {
      bRoot.render(
        <I18nProvider language="zh-CN">
          {classified.map((item) => (
            <WatchFleetPrBadges key={item.prKey} item={item} />
          ))}
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      badgeRoot.querySelector('[data-fleet-badge="ready-to-merge"]')
        ?.textContent,
    ).toBe('可合并');
    expect(
      badgeRoot.querySelector('[data-fleet-badge="queued"]')?.textContent,
    ).toBe('排队 #2');
    expect(
      badgeRoot.querySelector('[data-fleet-badge="auto"]')?.textContent,
    ).toBe('自动');
    expect(
      badgeRoot.querySelector('[data-fleet-badge="conflict"]')?.textContent,
    ).toBe('合并冲突');

    act(() => bRoot.unmount());
    badgeRoot.remove();
  });
});
