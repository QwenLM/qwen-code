// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
      auditing: 0,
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
    onStrictChange: vi.fn(),
    fleetSnapshot: {
      paused: false,
      running: 2,
      maxConcurrent: 4,
      queued: 1,
      items: [],
    },
    fleetApiAvailable: true,
    fleetMutationAvailable: true,
    directStartAvailable: true,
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

  it('distinguishes no startable open PRs from all-watched when unwatched count is non-zero', () => {
    const props = makeProps({
      batchTargetCount: 0,
      counts: {
        all: 8,
        readyToMerge: 2,
        needsHuman: 1,
        auditing: 0,
        active: 3,
        fixing: 1,
        queued: 1,
        watching: 1,
        unwatched: 8,
      },
    });
    const el = renderBar(props);
    const watchAll = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-watch-all"]',
    )!;
    expect(watchAll.disabled).toBe(true);
    expect(watchAll.textContent).toContain('No startable open PRs');
    expect(watchAll.textContent).not.toContain('All open PRs watched');
  });

  it('disables Watch all and Pause/Resume for any in-flight busyAction', () => {
    const pauseBusy = renderBar(
      makeProps({ busyAction: 'pause', batchTargetCount: 2 }),
    );
    expect(
      pauseBusy.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-watch-all"]',
      )!.disabled,
    ).toBe(true);
    expect(
      pauseBusy.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-pause-resume"]',
      )!.disabled,
    ).toBe(true);
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    const batchBusy = renderBar(makeProps({ busyAction: 'batch' }));
    expect(
      batchBusy.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-pause-resume"]',
      )!.disabled,
    ).toBe(true);
  });

  it('keeps a permanently mounted status live region and updates its text for notices', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const props = makeProps({ notice: null });
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrFleetBar {...props} />
        </I18nProvider>,
      );
    });
    const region = container.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.textContent).toBe('');

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrFleetBar
            {...props}
            notice={{ kind: 'batch_started', started: 3, queued: 0 }}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Started watching 3 open PRs.',
    );
  });

  it('renders filtered-selection controls instead of legacy watch-all when selection is provided', () => {
    const selection = {
      selectedCount: 2,
      selectableCount: 3,
      allSelected: false,
      partiallySelected: true,
      failedCount: 1,
      onToggleAll: vi.fn(),
      onClearSelection: vi.fn(),
      onStartSelected: vi.fn(),
      onRetryFailed: vi.fn(),
    };
    const el = renderBar(makeProps({ selection }));

    expect(
      el.querySelector('[data-testid="watch-fleet-watch-all"]'),
    ).toBeNull();
    const selectAll = el.querySelector<HTMLInputElement>(
      '[data-testid="watch-fleet-select-all-input"]',
    )!;
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(true);
    const start = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )!;
    expect(start.disabled).toBe(false);

    act(() => selectAll.click());
    expect(selection.onToggleAll).toHaveBeenCalledOnce();
    act(() => start.click());
    expect(selection.onStartSelected).toHaveBeenCalledOnce();
    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-clear-selection"]',
      )!.click();
    });
    expect(selection.onClearSelection).toHaveBeenCalledOnce();
    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-retry-failed"]',
      )!.click();
    });
    expect(selection.onRetryFailed).toHaveBeenCalledOnce();
  });

  it('disables selection start, select-all, clear, and retry while busy or empty', () => {
    const selection = {
      selectedCount: 0,
      selectableCount: 0,
      allSelected: false,
      partiallySelected: false,
      failedCount: 1,
      onToggleAll: vi.fn(),
      onClearSelection: vi.fn(),
      onStartSelected: vi.fn(),
      onRetryFailed: vi.fn(),
    };
    const empty = renderBar(makeProps({ selection }));
    expect(
      empty.querySelector<HTMLInputElement>(
        '[data-testid="watch-fleet-select-all-input"]',
      )!.disabled,
    ).toBe(true);
    expect(
      empty.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-start-selected"]',
      )!.disabled,
    ).toBe(true);
    expect(
      empty.querySelector('[data-testid="watch-fleet-clear-selection"]'),
    ).toBeNull();
    expect(
      empty.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-retry-failed"]',
      )!.disabled,
    ).toBe(false);

    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    const busy = renderBar(
      makeProps({
        busyAction: 'batch',
        batchProgress: { completed: 1, total: 3 },
        selection: {
          ...selection,
          selectedCount: 2,
          selectableCount: 3,
          failedCount: 2,
        },
      }),
    );
    expect(
      busy.querySelector<HTMLInputElement>(
        '[data-testid="watch-fleet-select-all-input"]',
      )!.disabled,
    ).toBe(true);
    const start = busy.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )!;
    expect(start.disabled).toBe(true);
    expect(start.textContent).toContain('Starting 1/3…');
    expect(
      busy.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-clear-selection"]',
      )!.disabled,
    ).toBe(true);
    expect(
      busy.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-retry-failed"]',
      )!.disabled,
    ).toBe(true);
  });

  it('disables selection start when Strict is preferred but unsupported', () => {
    const selection = {
      selectedCount: 2,
      selectableCount: 3,
      allSelected: false,
      partiallySelected: true,
      failedCount: 1,
      onToggleAll: vi.fn(),
      onClearSelection: vi.fn(),
      onStartSelected: vi.fn(),
      onRetryFailed: vi.fn(),
    };
    const unsupported = renderBar(
      makeProps({
        preferences: { mode: 'auto', auditOnStart: false, strict: true },
        fleetSnapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
          strictSupported: false,
        },
        selection,
      }),
    );
    expect(
      unsupported.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-start-selected"]',
      )!.disabled,
    ).toBe(true);
    expect(
      unsupported.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-retry-failed"]',
      )!.disabled,
    ).toBe(true);

    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    const supported = renderBar(
      makeProps({
        preferences: { mode: 'auto', auditOnStart: false, strict: true },
        fleetSnapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
          strictSupported: true,
        },
        selection,
      }),
    );
    expect(
      supported.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-start-selected"]',
      )!.disabled,
    ).toBe(false);
    expect(
      supported.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-retry-failed"]',
      )!.disabled,
    ).toBe(false);
  });

  it('renders per-PR failure details in a partial-failure notice', () => {
    const el = renderBar(
      makeProps({
        notice: {
          kind: 'batch_partial_failure',
          started: 1,
          total: 4,
          failed: [
            {
              prNumber: 405,
              prUrl: 'https://github.com/acme/widgets/pull/405',
              error: 'rate limited',
            },
            {
              prNumber: 406,
              prUrl: 'https://github.com/acme/widgets/pull/406',
              error: 'timeout',
            },
            {
              prNumber: 407,
              prUrl: 'https://github.com/acme/widgets/pull/407',
              error: 'Autofix fleet is paused.',
              paused: true,
            },
          ],
        },
      }),
    );
    const notice = el.querySelector('[data-testid="watch-fleet-notice"]');
    expect(notice?.textContent).toContain('Started 1/4 PRs; 3 failed.');
    const details = el.querySelector(
      '[data-testid="watch-fleet-notice-failures"]',
    );
    expect(details?.textContent).toContain('#405: rate limited');
    expect(details?.textContent).toContain('#406: timeout');
    expect(details?.textContent).toContain('#407: All PR watches are paused.');
    expect(details?.textContent).not.toContain('Autofix fleet is paused.');
  });

  it('disables automation preference controls when direct start is unavailable and hides pause when mutation is unsupported', () => {
    const el = renderBar(
      makeProps({ directStartAvailable: false, fleetMutationAvailable: false }),
    );
    expect(
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-mode-auto"]',
      )!.disabled,
    ).toBe(true);
    expect(
      el.querySelector<HTMLButtonElement>(
        '[data-testid="watch-fleet-mode-ask"]',
      )!.disabled,
    ).toBe(true);
    const audit = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-audit-toggle"]',
    )!;
    expect(audit.disabled).toBe(true);
    expect(audit.title).toContain('Background direct start is unavailable');
    expect(
      el.querySelector('[data-testid="watch-fleet-queue-status"]'),
    ).not.toBeNull();
    expect(
      el.querySelector('[data-testid="watch-fleet-pause-resume"]'),
    ).toBeNull();
  });

  it('surfaces fleet item reasons on blocked and failed badges', () => {
    const classified = classifyOpenPrFleet([
      {
        prNumber: 501,
        prUrl: 'https://github.com/acme/widgets/pull/501',
        fleetItem: {
          prKey: 'github.com/acme/widgets#501',
          state: 'blocked',
          reason: 'Merge conflict requires manual resolution',
        },
      },
      {
        prNumber: 502,
        prUrl: 'https://github.com/acme/widgets/pull/502',
        fleetItem: {
          prKey: 'github.com/acme/widgets#502',
          state: 'failed',
          reason: 'CI runner unavailable',
        },
      },
    ]);
    const badgeRoot = document.createElement('div');
    document.body.appendChild(badgeRoot);
    const bRoot = createRoot(badgeRoot);
    act(() => {
      bRoot.render(
        <I18nProvider language="en">
          {classified.map((item) => (
            <WatchFleetPrBadges key={item.prKey} item={item} />
          ))}
        </I18nProvider>,
      );
    });
    const blocked = badgeRoot.querySelector('[data-fleet-badge="blocked"]');
    const failed = badgeRoot.querySelector('[data-fleet-badge="failed"]');
    expect(blocked?.getAttribute('title')).toBe(
      'Merge conflict requires manual resolution',
    );
    expect(blocked?.getAttribute('aria-label')).toContain(
      'Merge conflict requires manual resolution',
    );
    expect(failed?.getAttribute('title')).toBe('CI runner unavailable');

    act(() => bRoot.unmount());
    badgeRoot.remove();
  });

  it('renders health labels on watching and attention fleet badges', () => {
    const watchEntry = (pr: number, health: 'watching' | 'paused') =>
      ({
        watch: {
          pr,
          repo: 'acme/widgets',
          host: 'github.com',
          url: `https://github.com/acme/widgets/pull/${pr}`,
          headRefName: 'feat',
          headSha: 'a'.repeat(40),
          pushes: 0,
          maxPushes: 10,
          session: 'sess',
          preparedAt: null,
          lastCheck: null,
          checkedRecently: false,
          lastRound: null,
          stopped: null,
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'feedc0ffee12',
          },
          ended: null,
          needsHuman: [],
          worktreeExists: true,
          fix: null,
          health,
        },
        phase: health === 'watching' ? 'watching' : 'idle',
        workspaceKey: '',
        needsHumanCount: 0,
        activeCloneCount: 1,
      }) as never;
    const classified = classifyOpenPrFleet([
      {
        prNumber: 601,
        prUrl: 'https://github.com/acme/widgets/pull/601',
        prState: 'open',
        watchEntry: watchEntry(601, 'watching'),
      },
      {
        prNumber: 602,
        prUrl: 'https://github.com/acme/widgets/pull/602',
        prState: 'open',
        watchEntry: watchEntry(602, 'paused'),
      },
      {
        prNumber: 603,
        prUrl: 'https://github.com/acme/widgets/pull/603',
        prState: 'open',
        watchEntry: watchEntry(603, 'watching'),
        activity: { mergeable: 'conflicting' },
      },
    ]);
    const badgeRoot = document.createElement('div');
    document.body.appendChild(badgeRoot);
    const bRoot = createRoot(badgeRoot);
    act(() => {
      bRoot.render(
        <I18nProvider language="en">
          {classified.map((item) => (
            <WatchFleetPrBadges key={item.prKey} item={item} />
          ))}
        </I18nProvider>,
      );
    });
    expect(
      badgeRoot.querySelector('[data-fleet-badge="watching"]')?.textContent,
    ).toContain('Watching');
    expect(
      Array.from(badgeRoot.querySelectorAll('[data-fleet-badge="needs-human"]'))
        .map((el) => el.textContent)
        .sort(),
    ).toEqual(['Needs Human', 'Paused']);
    act(() => bRoot.unmount());
    badgeRoot.remove();
  });

  it('renders Auditing filter bucket, active auditing counter, audit notice, and zh-CN localization', () => {
    const onFilterChange = vi.fn();
    const el = renderBar(
      makeProps({
        counts: {
          all: 5,
          readyToMerge: 1,
          needsHuman: 1,
          auditing: 2,
          active: 3,
          fixing: 0,
          queued: 0,
          watching: 1,
          unwatched: 0,
        },
        activeFilter: 'auditing',
        onFilterChange,
        fleetSnapshot: {
          paused: false,
          running: 1,
          maxConcurrent: 4,
          queued: 0,
          items: [],
          auditing: [
            {
              prKey: 'github.com/acme/widgets#1',
              sessionId: 's1',
              workspaceCwd: '/repo',
              phase: 'open_ended',
              openEndedCleanRounds: 1,
              requiredCleanRounds: 2,
              totalRounds: 1,
              maxAuditRounds: 6,
              adversarialPassed: false,
              updatedAt: '2026-12-15T01:00:00Z',
            },
            {
              prKey: 'github.com/acme/widgets#2',
              sessionId: 's2',
              workspaceCwd: '/repo',
              phase: 'adversarial',
              openEndedCleanRounds: 2,
              requiredCleanRounds: 2,
              totalRounds: 3,
              maxAuditRounds: 6,
              adversarialPassed: false,
              updatedAt: '2026-12-15T01:01:00Z',
            },
          ],
        },
        notice: {
          kind: 'audit_triggered',
          status: 'started',
          prKey: 'github.com/acme/widgets#1',
        },
      }),
    );

    const auditingFilter = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-filter-auditing"]',
    )!;
    expect(auditingFilter.getAttribute('aria-pressed')).toBe('true');
    expect(auditingFilter.textContent).toContain('Auditing');
    expect(auditingFilter.textContent).toContain('2');
    act(() => auditingFilter.click());
    expect(onFilterChange).toHaveBeenCalledWith('auditing');

    expect(
      el.querySelector('[data-testid="watch-fleet-auditing-count"]')
        ?.textContent,
    ).toBe('Auditing 2');
    expect(
      el.querySelector('[data-testid="watch-fleet-notice"]')?.textContent,
    ).toContain('Post-fix audit started.');

    act(() => root?.unmount());
    root = null;
    container?.remove();

    const zhEl = renderBar(
      makeProps({
        counts: {
          all: 2,
          readyToMerge: 0,
          needsHuman: 0,
          auditing: 1,
          active: 1,
          fixing: 0,
          queued: 0,
          watching: 0,
          unwatched: 1,
        },
        fleetSnapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
          auditing: [
            {
              prKey: 'github.com/acme/widgets#1',
              sessionId: 's1',
              workspaceCwd: '/repo',
              phase: 'open_ended',
              openEndedCleanRounds: 0,
              requiredCleanRounds: 2,
              totalRounds: 0,
              maxAuditRounds: 6,
              adversarialPassed: false,
              updatedAt: '2026-12-15T01:00:00Z',
            },
          ],
        },
      }),
      'zh-CN',
    );
    expect(
      zhEl.querySelector('[data-testid="watch-fleet-filter-auditing"]')
        ?.textContent,
    ).toContain('审计中');
    expect(
      zhEl.querySelector('[data-testid="watch-fleet-auditing-count"]')
        ?.textContent,
    ).toBe('审计中 1');
  });

  it('renders verification-failed badge and batch merge toolbar button', () => {
    const onOpenBatchMerge = vi.fn();
    const el = renderBar(
      makeProps({ batchMerge: { count: 2, onOpen: onOpenBatchMerge } }),
    );
    const mergeBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-batch-merge"]',
    );
    expect(mergeBtn?.textContent).toContain('Batch merge (2)');
    act(() => mergeBtn?.click());
    expect(onOpenBatchMerge).toHaveBeenCalledTimes(1);

    const headSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const [failedItem] = classifyOpenPrFleet([
      {
        prNumber: 777,
        prUrl: 'https://github.com/acme/widgets/pull/777',
        activity: {
          headSha,
          verification: {
            status: 'failed',
            headSha: headSha.slice(0, 7),
            updatedAt: '2026-12-19T00:00:00Z',
          },
        },
      },
    ]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <WatchFleetPrBadges item={failedItem!} />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector(
        '[data-testid="watch-fleet-badge-verification-failed"]',
      )?.textContent,
    ).toContain('Verification failed');
  });

  it('hides unavailable Strict toggle when Strict is off and shows unified button + inline status when active', () => {
    // Unavailable and off: no disabled/broken-looking Strict button, 2-column mobile grid.
    const hiddenEl = renderBar(
      makeProps({
        fleetSnapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
          strictSupported: false,
        },
        preferences: { mode: 'auto', auditOnStart: false, strict: false },
      }),
    );
    expect(
      hiddenEl.querySelector('[data-testid="watch-fleet-strict-toggle"]'),
    ).toBeNull();
    expect(
      hiddenEl.querySelector('[data-testid="watch-fleet-strict-unavailable"]'),
    ).toBeNull();
    const auditBtn = hiddenEl.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-audit-toggle"]',
    )!;
    const pauseBtn = hiddenEl.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-pause-resume"]',
    )!;
    expect(auditBtn.getAttribute('data-slot')).toBe('button');
    expect(pauseBtn.getAttribute('data-slot')).toBe('button');
    expect(
      auditBtn
        .closest('[data-control-columns]')
        ?.getAttribute('data-control-columns'),
    ).toBe('2');

    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    // Supported: unified Strict button with icon and 3-column mobile grid.
    const supportedEl = renderBar(
      makeProps({
        fleetSnapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
          strictSupported: true,
        },
        preferences: { mode: 'auto', auditOnStart: false, strict: false },
      }),
    );
    const strictBtn = supportedEl.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-strict-toggle"]',
    )!;
    expect(strictBtn).not.toBeNull();
    expect(strictBtn.getAttribute('data-slot')).toBe('button');
    expect(strictBtn.querySelector('svg')).not.toBeNull();
    expect(strictBtn.disabled).toBe(false);
    expect(
      strictBtn
        .closest('[data-control-columns]')
        ?.getAttribute('data-control-columns'),
    ).toBe('3');

    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    // Persisted Strict preference on unsupported daemon: toggle remains interactive
    // with an inline on-screen status linked via aria-describedby.
    const persistedEl = renderBar(
      makeProps({
        fleetSnapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
          strictSupported: false,
        },
        preferences: { mode: 'auto', auditOnStart: false, strict: true },
      }),
    );
    const persistedToggle = persistedEl.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-strict-toggle"]',
    )!;
    const hint = persistedEl.querySelector<HTMLElement>(
      '[data-testid="watch-fleet-strict-unavailable"]',
    )!;
    expect(persistedToggle.disabled).toBe(false);
    expect(hint).not.toBeNull();
    expect(hint.getAttribute('role')).toBe('status');
    expect(persistedToggle.getAttribute('aria-describedby')).toBe(hint.id);
    expect(hint.textContent).toContain('Strict requires a linked session');
  });

  it('tracks horizontal scroll-fade state on overflowing filter chips and suppresses mobile scrollbars in CSS', () => {
    const el = renderBar(makeProps());
    const group = el.querySelector<HTMLDivElement>('[data-scroll-fade]')!;
    expect(group.getAttribute('data-scroll-fade')).toBe('none');

    Object.defineProperty(group, 'clientWidth', {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(group, 'scrollWidth', {
      configurable: true,
      value: 520,
    });
    Object.defineProperty(group, 'scrollLeft', {
      configurable: true,
      writable: true,
      value: 0,
    });

    act(() => {
      group.dispatchEvent(new Event('scroll'));
    });
    expect(group.getAttribute('data-scroll-fade')).toBe('end');

    group.scrollLeft = 80;
    act(() => {
      group.dispatchEvent(new Event('scroll'));
    });
    expect(group.getAttribute('data-scroll-fade')).toBe('both');

    group.scrollLeft = 220;
    act(() => {
      group.dispatchEvent(new Event('scroll'));
    });
    expect(group.getAttribute('data-scroll-fade')).toBe('start');

    const css = readFileSync(
      resolve(__dirname, 'AutofixPrFleetBar.module.css'),
      'utf8',
    );
    expect(css).toContain('scrollbar-width: none !important;');
    expect(css).toContain('.filterGroup.filterGroup::-webkit-scrollbar');
    expect(css).toContain(".filterGroup[data-scroll-fade='end']");
    expect(css).toContain('.primaryAction:disabled');
  });
});
