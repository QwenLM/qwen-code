// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  deriveLiveMonitorCards,
  type LiveMonitorCard,
} from './live-monitor-model';
import { LiveMonitorGrid } from './LiveMonitorGrid';

const state = vi.hoisted(() => {
  const cancelMock = vi.fn(async () => {});
  const workspaces = [
    {
      cwd: '/work/qwen-code',
      displayName: 'qwen-code',
      primary: true,
      trusted: true,
    },
    {
      cwd: '/work/backend-api',
      displayName: 'backend-api',
      primary: false,
      trusted: true,
    },
    {
      cwd: '/work/live',
      displayName: 'live',
      primary: false,
      trusted: true,
      kind: 'live',
    },
  ];
  return {
    primarySessions: [] as DaemonSessionSummary[],
    otherSessions: [] as DaemonSessionSummary[],
    standaloneSessions: [] as DaemonStandaloneSessionSummary[],
    workspaces,
    cancelMock,
  };
});

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/work/qwen-code',
    displayName: `Task ${id}`,
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

function makeStandalone(
  id: string,
  overrides: Partial<DaemonStandaloneSessionSummary> = {},
): DaemonStandaloneSessionSummary {
  return {
    ...makeSession(id, { workspaceCwd: '' }),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    displayName: `Solo ${id}`,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  state.primarySessions = [];
  state.otherSessions = [];
  state.standaloneSessions = [];
  state.cancelMock.mockReset().mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

interface MountMonitorOptions {
  language?: 'en' | 'zh-CN';
  onOpenSession?: ReturnType<typeof vi.fn>;
  onOpenSplit?: ReturnType<typeof vi.fn>;
  loading?: boolean;
  error?: Error | null;
  notReadyCwds?: readonly string[];
  searchQuery?: string;
  compact?: boolean;
  canStopCard?: (card: LiveMonitorCard) => boolean;
  cards?: LiveMonitorCard[];
  catalogCards?: LiveMonitorCard[];
  erroredCwds?: readonly string[];
}

function renderMonitor(options: MountMonitorOptions = {}) {
  const onOpenSession = options.onOpenSession ?? vi.fn();
  const onOpenSplit = options.onOpenSplit;
  const cards =
    options.cards ??
    deriveLiveMonitorCards([...state.primarySessions, ...state.otherSessions], {
      standaloneSessions: state.standaloneSessions,
      workspaces: state.workspaces,
      currentSessionId: 'run-0',
      currentIsStandalone: false,
      standaloneLabel: 'Standalone',
    });
  const onOpenCard = (card: LiveMonitorCard) =>
    onOpenSession(
      card.sessionId,
      card.isStandalone ? undefined : card.workspaceCwd,
    );
  const onStopCard = vi.fn(async (card: LiveMonitorCard) => {
    await state.cancelMock(card.sessionId, undefined, {
      cancelReason: 'user',
    });
  });
  act(() => {
    root.render(
      <I18nProvider language={options.language ?? 'en'}>
        <LiveMonitorGrid
          cards={cards}
          catalogCards={options.catalogCards}
          loading={options.loading}
          error={options.error}
          notReadyCwds={options.notReadyCwds}
          erroredCwds={options.erroredCwds}
          searchQuery={options.searchQuery}
          compact={options.compact}
          onOpenCard={onOpenCard}
          onStopCard={onStopCard}
          canStopCard={options.canStopCard}
          onOpenSplit={onOpenSplit}
        />
      </I18nProvider>,
    );
  });
  return { onOpenSession, onOpenSplit, onStopCard };
}

function cardIds(): Array<string | null> {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-testid="live-monitor-card"]',
    ),
  ).map((el) => el.getAttribute('data-session-id'));
}

function mountMonitor(options: MountMonitorOptions = {}) {
  return renderMonitor(options);
}

describe('LiveMonitorGrid', () => {
  it('renders 18 concurrent active cards in attention-first order from host-supplied cards', () => {
    state.primarySessions = [
      makeSession('idle-a', { updatedAt: '2026-12-14T11:00:00.000Z' }),
      makeSession('bg-1', { hasRunningBackgroundTasks: true }),
      makeSession('err-1', {
        hasTurnError: true,
        turnError: { message: 'Upstream 503' },
      }),
      makeSession('ask-1', { isWaitingForUserQuestion: true }),
      makeSession('perm-1', {
        isWaitingForPermission: true,
        prs: [
          {
            number: 404,
            url: 'https://github.com/QwenLM/qwen-code/pull/404',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'failing',
              failingChecksTotal: 2,
            },
          },
        ],
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        makeSession(`run-${idx}`, {
          hasActivePrompt: true,
          pendingPromptCount: idx === 0 ? 3 : 1,
          updatedAt: `2026-12-14T10:${String(10 + idx).padStart(2, '0')}:00.000Z`,
        }),
      ),
    ];
    state.otherSessions = Array.from({ length: 4 }, (_, idx) =>
      makeSession(`api-${idx}`, {
        workspaceCwd: '/work/backend-api',
        hasActivePrompt: true,
      }),
    );

    const onOpenSplit = vi.fn();
    mountMonitor({ onOpenSplit });

    const cards = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="live-monitor-card"]',
      ),
    );
    expect(cards).toHaveLength(18);
    expect(
      container.querySelectorAll(
        '[data-monitor-status="running"] svg[aria-hidden="true"] circle[stroke-opacity]',
      ),
    ).toHaveLength(14);
    expect(
      cards.slice(0, 3).map((el) => el.getAttribute('data-session-id')),
    ).toEqual(['perm-1', 'ask-1', 'err-1']);
    expect(container.textContent).toContain('#404');
    expect(container.textContent).toContain('CI failed (2)');
    expect(container.textContent).toContain('Upstream 503');
    expect(container.textContent).toContain('2 queued');

    const topSplitBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-open-top-split"]',
    );
    expect(topSplitBtn).not.toBeNull();
    act(() => topSplitBtn!.click());
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    expect(onOpenSplit.mock.calls[0]![0]).toHaveLength(6);
    expect(onOpenSplit.mock.calls[0]![0].slice(0, 3)).toEqual([
      'perm-1',
      'ask-1',
      'err-1',
    ]);
  });

  it('switches views (attention, workspace, lineage), focuses a family, opens sessions, and stops active turns', async () => {
    state.primarySessions = [
      makeSession('parent-1', {
        displayName: 'Fleet Coordinator',
        updatedAt: '2026-12-14T09:00:00.000Z',
      }),
      makeSession('child-1', {
        displayName: 'Slice Worker A',
        parentSessionId: 'parent-1',
        hasActivePrompt: true,
      }),
      makeSession('child-done', {
        displayName: 'Slice Worker Done',
        parentSessionId: 'parent-1',
      }),
      makeSession('err-2', {
        displayName: 'Broken Migration',
        hasTurnError: true,
        turnError: { message: 'Timeout' },
      }),
    ];
    state.otherSessions = [
      makeSession('api-run', {
        workspaceCwd: '/work/backend-api',
        displayName: 'API Deploy',
        hasActivePrompt: true,
      }),
    ];

    const { onOpenSession } = mountMonitor();

    const stopLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="live-monitor-card-stop"]',
      ),
    ).map((el) => el.getAttribute('aria-label'));
    expect(stopLabels).toContain('Stop Slice Worker A');
    expect(stopLabels).toContain('Stop API Deploy');
    expect(new Set(stopLabels).size).toBe(stopLabels.length);

    // Switch to attention view
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-view-attention"]',
        )!
        .click();
    });
    expect(cardIds()).toEqual(['err-2']);

    // Switch to workspace view
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-view-workspace"]',
        )!
        .click();
    });
    expect(
      container.querySelectorAll('[data-testid="monitor-workspace-group"]'),
    ).toHaveLength(2);

    // Focus lineage from child card
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-view-active"]',
        )!
        .click();
    });
    const childCard = container.querySelector<HTMLElement>(
      '[data-session-id="child-1"]',
    )!;
    act(() => {
      childCard
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-lineage"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="monitor-lineage-focus-bar"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid="monitor-lineage-cluster"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-session-id="parent-1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-session-id="child-done"]'),
    ).not.toBeNull();

    // Open session from card
    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="child-1"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('child-1', '/work/qwen-code');

    // Stop active turn
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="child-1"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });
    expect(state.cancelMock).toHaveBeenCalledWith('child-1', undefined, {
      cancelReason: 'user',
    });
  });

  it('caps manual split selection at 6 cards and renders localized zh-CN copy', () => {
    state.primarySessions = Array.from({ length: 8 }, (_, idx) =>
      makeSession(`s-${idx}`, {
        displayName: `并发任务 ${idx}`,
        hasActivePrompt: true,
      }),
    );

    const onOpenSplit = vi.fn();
    mountMonitor({ language: 'zh-CN', onOpenSplit });

    expect(container.textContent).toContain('全部活跃');
    expect(container.textContent).toContain('异常与待干预');
    expect(container.textContent).toContain('按工作区分组');
    expect(container.textContent).toContain('父子任务聚合');

    const checkboxes = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(8);
    for (let i = 0; i < 6; i += 1) {
      act(() => checkboxes[i]!.click());
    }
    expect(checkboxes[6]!.disabled).toBe(true);
    expect(container.textContent).toContain('已选 6/6');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-open-selected-split"]',
        )!
        .click();
    });
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    expect(onOpenSplit.mock.calls[0]![0]).toHaveLength(6);
  });

  it('toggles idle sessions, honors the host-owned search query, reports stop failures, and keeps mobile touch targets', async () => {
    state.primarySessions = [
      makeSession('run-alpha', {
        displayName: 'Auth migration',
        hasActivePrompt: true,
      }),
      makeSession('idle-beta', {
        displayName: 'Archive cleanup',
      }),
    ];
    state.cancelMock.mockRejectedValueOnce(new Error('session already ended'));

    mountMonitor();

    // Idle hidden by default
    expect(cardIds()).toEqual(['run-alpha']);

    // Reveal idle sessions
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-toggle-idle"]',
        )!
        .click();
    });
    expect(cardIds().sort()).toEqual(['idle-beta', 'run-alpha']);

    // Host-owned search query filters cards; grid adds no second search input.
    renderMonitor({ searchQuery: 'Auth' });
    expect(cardIds()).toEqual(['run-alpha']);
    expect(
      container.querySelector('[data-testid="monitor-search-input"]'),
    ).toBeNull();

    // Stop failure surfaces alert banner and keeps >=44px mobile touch class
    const stopBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="live-monitor-card-stop"]',
    )!;
    expect(stopBtn.className).toContain('min-h-11');
    await act(async () => {
      stopBtn.click();
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Failed to stop turn.');
    expect(alert?.textContent).toContain('session already ended');
  });

  it('treats loading and not-ready host catalogs as incomplete instead of empty', () => {
    mountMonitor({ loading: true });
    expect(
      container.querySelector('[data-testid="monitor-empty-state"]'),
    ).toBeNull();
    expect(container.querySelectorAll('.animate-pulse')).toHaveLength(8);

    renderMonitor({ notReadyCwds: ['/work/backend-api'] });
    expect(
      container.querySelector('[data-testid="monitor-empty-state"]'),
    ).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    renderMonitor({
      notReadyCwds: ['/work/backend-api'],
      erroredCwds: ['/work/backend-api'],
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Failed to load sessions.',
    );

    renderMonitor({ error: new Error('Catalog exploded') });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Catalog exploded',
    );
  });

  it('uses compact two-column grids and hides stop on cards rejected by canStopCard', () => {
    state.primarySessions = [
      makeSession('run-1', { hasActivePrompt: true }),
      makeSession('run-2', { hasActivePrompt: true }),
      makeSession('run-3', { hasActivePrompt: true }),
    ];

    mountMonitor({
      compact: true,
      canStopCard: (card) => card.sessionId !== 'run-2',
    });

    const grid = container.querySelector('[data-testid="monitor-card-grid"]')!;
    expect(grid.className).toContain('sm:grid-cols-2');
    expect(grid.className).not.toContain('lg:grid-cols-3');
    expect(
      container.querySelector(
        '[data-session-id="run-2"] [data-testid="live-monitor-card-stop"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-session-id="run-1"] [data-testid="live-monitor-card-stop"]',
      ),
    ).not.toBeNull();
  });

  it('renders host-supplied standalone cards and excludes them from split selection', () => {
    state.primarySessions = [
      makeSession('hosted-1', { hasActivePrompt: true }),
    ];
    state.standaloneSessions = [
      makeStandalone('solo-1', {
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T11:00:00.000Z',
      }),
    ];
    const onOpenSplit = vi.fn();
    mountMonitor({ onOpenSplit });

    const soloCard = container.querySelector<HTMLElement>(
      '[data-session-id="solo-1"]',
    );
    expect(soloCard).not.toBeNull();
    expect(soloCard!.textContent).toContain('Standalone');
    expect(soloCard!.querySelector('[role="checkbox"]')).toBeNull();
    expect(container.querySelectorAll('[role="checkbox"]')).toHaveLength(1);

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-open-top-split"]',
        )!
        .click();
    });
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    expect(onOpenSplit.mock.calls[0]![0]).toEqual(['hosted-1']);
  });

  it('keeps split selections and lineage resolution against the unfiltered catalog', () => {
    state.primarySessions = [
      makeSession('parent', { hasActivePrompt: true }),
      makeSession('child', {
        hasActivePrompt: true,
        parentSessionId: 'parent',
      }),
    ];
    const catalog = deriveLiveMonitorCards(state.primarySessions, {
      workspaces: state.workspaces,
      currentSessionId: 'run-0',
      currentIsStandalone: false,
      standaloneLabel: 'Standalone',
    });
    const childOnly = catalog.filter((card) => card.sessionId === 'child');
    const onOpenSplit = vi.fn();
    renderMonitor({ cards: catalog, catalogCards: catalog, onOpenSplit });
    const checkbox = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-session-id="${id}"] [role="checkbox"]`,
      )!;
    act(() => checkbox('parent').click());
    act(() => checkbox('child').click());
    expect(container.textContent).toContain('2/6');

    renderMonitor({ cards: childOnly, catalogCards: catalog, onOpenSplit });
    expect(container.textContent).toContain('2/6');
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-open-selected-split"]',
        )!
        .click(),
    );
    expect(onOpenSplit).toHaveBeenCalledWith(['parent', 'child']);

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-view-lineage"]',
        )!
        .click(),
    );
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-session-id="child"]')).not.toBeNull();
  });

  it('treats filtered-empty results as an empty state instead of an unloaded catalog', () => {
    state.primarySessions = [makeSession('run', { hasActivePrompt: true })];
    const catalog = deriveLiveMonitorCards(state.primarySessions, {
      workspaces: state.workspaces,
      currentSessionId: 'run-0',
      currentIsStandalone: false,
      standaloneLabel: 'Standalone',
    });
    renderMonitor({
      cards: [],
      catalogCards: catalog,
      loading: true,
      searchQuery: 'nomatch',
    });
    expect(
      container.querySelector('[data-testid="monitor-empty-state"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('.animate-pulse')).toHaveLength(0);

    renderMonitor({
      cards: [],
      catalogCards: catalog,
      loading: false,
      notReadyCwds: ['/work/backend-api'],
      searchQuery: 'nomatch',
    });
    expect(
      container.querySelector('[data-testid="monitor-empty-state"]'),
    ).not.toBeNull();
  });

  it('delegates live-workspace classification to the host and shows unresolved-thread PR chips', () => {
    state.primarySessions = [
      makeSession('live-1', {
        workspaceCwd: '/work/live',
        displayName: 'Live session',
        hasActivePrompt: true,
        prs: [
          {
            number: 901,
            url: 'https://github.com/QwenLM/qwen-code/pull/901',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'passing',
              unresolvedReviewThreads: 3,
            },
          },
        ],
      }),
      makeSession('thread-1', {
        displayName: 'One thread',
        hasActivePrompt: true,
        prs: [
          {
            number: 902,
            url: 'https://github.com/QwenLM/qwen-code/pull/902',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'passing',
              unresolvedReviewThreads: 1,
            },
          },
        ],
      }),
    ];
    const { onOpenSession } = mountMonitor();

    expect(container.textContent).toContain('3 threads');
    expect(container.textContent).toContain('1 thread');

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="live-1"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('live-1', '/work/live');
  });
});
