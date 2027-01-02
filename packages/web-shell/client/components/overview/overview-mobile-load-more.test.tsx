// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type { OverviewDisplayRow } from './overview-model';
import { OverviewFilterSheet } from './OverviewFilterSheet';
import { OverviewMobileLoadMore } from './OverviewMobileLoadMore';
import { OVERVIEW_NARROW_MEDIA_QUERY } from './OverviewMobileToolbar';
import {
  computeMobileLoadedRange,
  OVERVIEW_DEFAULT_PAGE_SIZE,
  OVERVIEW_PAGE_SIZES,
  readOverviewPageSize,
  requiredPagesForRowIndex,
  useMobileLoadMore,
  writeOverviewPageSize,
} from './use-mobile-load-more';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let connectionState: {
  sessionId?: string;
  clientId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
  stale?: boolean;
};

const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const emptyStatusReport = { full: { sessions: [] } };
const emptyLiveState = new Map();

const workspaceActions = {
  deleteSession: vi.fn(async () => true),
  archiveSession: vi.fn(async () => true),
  renameSession: vi.fn(async () => ({ displayName: 'Renamed' })),
  bindSessionPr: vi.fn(async () => ({ prs: [] })),
  exportSession: vi.fn(async () => ({
    content: '<html></html>',
    filename: 'session.html',
    mimeType: 'text/html',
    format: 'html',
  })),
  restoreWorktreeSession: vi.fn(),
  cancel: vi.fn(async () => undefined),
  releaseSession: vi.fn(async () => undefined),
};

const workspaceClient = {
  listWorkspaceSessionsPage: vi.fn(async () => ({
    sessions: sessionsState.sessions,
  })),
  workspaceByCwd: vi.fn(() => ({
    updateSessionMetadata: vi.fn(async () => ({})),
    archiveSessions: vi.fn(async () => ({ archived: [], errors: [] })),
    deleteSessionsData: vi.fn(async () => ({
      removed: [],
      notFound: [],
      errors: [],
    })),
  })),
  sessionContext: vi.fn(async () => null),
  setSessionModel: vi.fn(async () => ({})),
};
const sessionCatalogController = {
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
};
const availabilityController = {
  getSnapshot: () => 'available',
};
const liveStateCoverage = { isEnabled: () => false };
const reloadOther = vi.fn(async () => undefined);
const emptyArray: string[] = [];
const emptySessions: DaemonSessionSummary[] = [];

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  useStatusReport: () => ({
    report: emptyStatusReport,
    loading: false,
    error: undefined,
    reload: statusReload,
  }),
  useDaemonAvailability: () => 'available',
}));

vi.mock('../../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => 'available',
  useDaemonAvailabilityController: () => availabilityController,
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    sessions: sessionsState.sessions,
    loading: sessionsState.loading,
    error: sessionsState.error,
    stale: sessionsState.stale ?? false,
    reload: sessionsReload,
  }),
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: emptySessions,
    loading: false,
    queriedCwds: emptyArray,
    notReadyCwds: emptyArray,
    reload: reloadOther,
  }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => emptyLiveState,
  useWorkspaceLiveStateCoverage: () => liveStateCoverage,
}));

vi.mock(
  '../../session-catalog/session-catalog-hooks',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/session-catalog-hooks')
    >()),
    useSessionCatalogController: () => sessionCatalogController,
  }),
);

const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

type MatchMediaListener = (event: MediaQueryListEvent) => void;

function installMatchMediaMock(initialNarrow: boolean) {
  const original = window.matchMedia;
  let narrowMatches = initialNarrow;
  const listeners = new Map<string, Set<MatchMediaListener>>();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string): MediaQueryList => {
      const queryListeners = listeners.get(query) ?? new Set();
      listeners.set(query, queryListeners);
      return {
        get matches() {
          return query === OVERVIEW_NARROW_MEDIA_QUERY ? narrowMatches : false;
        },
        media: query,
        onchange: null,
        addEventListener: (
          _type: string,
          fn: EventListenerOrEventListenerObject,
        ) => {
          if (typeof fn === 'function')
            queryListeners.add(fn as MatchMediaListener);
        },
        removeEventListener: (
          _type: string,
          fn: EventListenerOrEventListenerObject,
        ) => {
          if (typeof fn === 'function')
            queryListeners.delete(fn as MatchMediaListener);
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      } as MediaQueryList;
    }),
  });
  return {
    setNarrow(matches: boolean) {
      narrowMatches = matches;
      for (const fn of listeners.get(OVERVIEW_NARROW_MEDIA_QUERY) ?? []) {
        fn({
          matches,
          media: OVERVIEW_NARROW_MEDIA_QUERY,
        } as MediaQueryListEvent);
      }
    },
    restore() {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: original,
      });
    },
  };
}

function makeSessions(count: number): DaemonSessionSummary[] {
  const base = Date.parse('2026-12-17T12:00:00.000Z');
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    return {
      sessionId: `sess-${n}`,
      displayName: `Session ${n}`,
      workspaceCwd: '/ws-primary',
      updatedAt: new Date(base - index * 60_000).toISOString(),
      hasActivePrompt: false,
      clientCount: 0,
    };
  });
}

let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
let root: Root | null = null;
let matchMediaMock: ReturnType<typeof installMatchMediaMock> | null = null;

function mount(element: ReactElement, language: WebShellLanguage = 'en') {
  act(() => {
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot!}>
        <I18nProvider language={language}>{element}</I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

function q<T extends Element = HTMLElement>(
  parent: ParentNode,
  selector: string,
): T | null {
  return parent.querySelector<T>(selector);
}

function click(el: Element) {
  act(() => {
    el.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
  });
}

async function flushAsync() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  connectionState = {
    sessionId: 'sess-1',
    clientId: 'client-1',
    workspaceCwd: '/ws-primary',
    capabilities: {
      v: 1,
      features: ['session_archive', 'workspace_session_metadata'],
      workspaces: [{ cwd: '/ws-primary', primary: true, trusted: true }],
    },
  };
  sessionsState = { sessions: [], loading: false };
});

afterEach(() => {
  matchMediaMock?.restore();
  matchMediaMock = null;
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  portalRoot?.remove();
  container = null;
  portalRoot = null;
  vi.restoreAllMocks();
});

describe('mobile load-more pure helpers', () => {
  it('computes clamped loaded ranges and next batch counts', () => {
    expect(computeMobileLoadedRange(25, 10, 1)).toEqual({
      visibleCount: 10,
      remainingCount: 15,
      nextBatchCount: 10,
      maxPages: 3,
    });
    expect(computeMobileLoadedRange(25, 10, 2)).toEqual({
      visibleCount: 20,
      remainingCount: 5,
      nextBatchCount: 5,
      maxPages: 3,
    });
    expect(computeMobileLoadedRange(25, 10, 99)).toEqual({
      visibleCount: 25,
      remainingCount: 0,
      nextBatchCount: 0,
      maxPages: 3,
    });
    expect(computeMobileLoadedRange(0, 10, 2)).toEqual({
      visibleCount: 0,
      remainingCount: 0,
      nextBatchCount: 0,
      maxPages: 1,
    });
  });

  it('calculates required pages for a given row index', () => {
    expect(requiredPagesForRowIndex(-1, 10)).toBe(1);
    expect(requiredPagesForRowIndex(0, 10)).toBe(1);
    expect(requiredPagesForRowIndex(9, 10)).toBe(1);
    expect(requiredPagesForRowIndex(10, 10)).toBe(2);
    expect(requiredPagesForRowIndex(24, 10)).toBe(3);
  });

  it('persists only valid overview page sizes in localStorage', () => {
    expect(readOverviewPageSize()).toBe(OVERVIEW_DEFAULT_PAGE_SIZE);
    writeOverviewPageSize(10);
    expect(readOverviewPageSize()).toBe(10);
    writeOverviewPageSize(100);
    expect(readOverviewPageSize()).toBe(100);
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-page-size',
      '999',
    );
    expect(readOverviewPageSize()).toBe(OVERVIEW_DEFAULT_PAGE_SIZE);
  });
});

describe('OverviewMobileLoadMore component & CSS contract', () => {
  it('renders nothing when remainingCount is 0 and renders localized progress when rows remain', () => {
    const onLoadMore = vi.fn();
    mount(
      <OverviewMobileLoadMore
        visibleCount={10}
        totalCount={10}
        remainingCount={0}
        onLoadMore={onLoadMore}
      />,
    );
    expect(
      q(container!, '[data-web-shell-overview-mobile-load-more]'),
    ).toBeNull();

    mount(
      <OverviewMobileLoadMore
        visibleCount={10}
        totalCount={25}
        remainingCount={15}
        onLoadMore={onLoadMore}
      />,
      'zh-CN',
    );
    const btn = q(
      container!,
      '[data-web-shell-overview-mobile-load-more-button]',
    )!;
    expect(btn.textContent).toContain('加载更多（剩余 15）');
    expect(btn.textContent).toContain('已显示 10 / 25');
    click(btn);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('enforces 44px touch height and scaled >= 12px typography in CSS', () => {
    const css = readFileSync(
      resolve(import.meta.dirname, 'OverviewMobileLoadMore.module.css'),
      'utf8',
    );
    const ast = postcss.parse(css);
    let has44 = false;
    ast.walkDecls((decl) => {
      if (decl.prop === 'min-height' && decl.value === '44px') has44 = true;
      if (decl.prop === 'font-size') {
        expect(decl.value).toContain('--web-shell-font-scale');
        for (const [, px] of decl.value.matchAll(/(\d+(?:\.\d+)?)px/g)) {
          expect(Number(px)).toBeGreaterThanOrEqual(12);
        }
      }
    });
    expect(has44).toBe(true);
  });
});

describe('OverviewFilterSheet page size setting', () => {
  it('changes pageSize without counting as an active filter or being reset by Reset', () => {
    const onPageSizeChange = vi.fn();
    const onStatusFilterChange = vi.fn();
    mount(
      <OverviewFilterSheet
        open={true}
        onOpenChange={vi.fn()}
        statusFilter="running"
        onStatusFilterChange={onStatusFilterChange}
        filterCounts={{
          all: 25,
          attention: 0,
          error: 0,
          running: 5,
          background: 0,
          prAttention: 0,
          prMerged: 0,
          idle: 20,
        }}
        filteredCount={5}
        workspaceOptions={[{ cwd: '/ws-primary', label: 'primary' }]}
        excludedWorkspaceCwds={new Set()}
        onExcludedWorkspaceCwdsChange={vi.fn()}
        groupByParent={false}
        onGroupByParentChange={vi.fn()}
        sorting={[]}
        onSortingChange={vi.fn()}
        pageSize={50}
        pageSizes={OVERVIEW_PAGE_SIZES}
        onPageSizeChange={onPageSizeChange}
        isManagedOnly={false}
      />,
    );

    const section = q(
      portalRoot!,
      '[data-web-shell-overview-sheet-section="pageSize"]',
    )!;
    expect(section).not.toBeNull();
    expect(
      q(
        section,
        '[data-web-shell-overview-sheet-page-size="50"]',
      )?.getAttribute('aria-pressed'),
    ).toBe('true');

    click(q(section, '[data-web-shell-overview-sheet-page-size="10"]')!);
    expect(onPageSizeChange).toHaveBeenCalledWith(10);

    onPageSizeChange.mockClear();
    click(q(portalRoot!, '[data-web-shell-overview-filter-reset]')!);
    expect(onStatusFilterChange).toHaveBeenCalledWith('all');
    expect(onPageSizeChange).not.toHaveBeenCalled();
  });
});

function makeDisplayRow(
  id: string,
  overrides: Partial<Omit<OverviewDisplayRow, 'card'>> = {},
): OverviewDisplayRow {
  return {
    card: {
      sessionId: id,
      workspaceCwd: '/ws-primary',
      label: id,
      status: 'idle',
      updatedAt: '2026-12-17T09:00:00.000Z',
      isCurrent: false,
      isLive: false,
      hasActivePrompt: false,
      pendingPromptCount: 0,
      hasRunningBackgroundTasks: false,
      hasPrNeedsAction: false,
      hasPrMergedPendingCleanup: false,
    },
    depth: 0,
    isGroupParent: false,
    isExpanded: false,
    isOrphanChild: false,
    ...overrides,
  };
}

const NO_EXCLUDED_WORKSPACES = new Set<string>();

function LoadMoreHarness({
  rows,
  searchQuery = '',
}: {
  rows: OverviewDisplayRow[];
  searchQuery?: string;
}) {
  const { visibleCount, loadMore } = useMobileLoadMore({
    enabled: true,
    displayRows: rows,
    pageSize: 10,
    activeIdentity: null,
    excludedWorkspaceCwds: NO_EXCLUDED_WORKSPACES,
    groupByParent: true,
    searchQuery,
    statusFilter: 'all',
    triageFilter: null,
    model: '',
    channel: '',
  });
  return (
    <button type="button" data-testid="load-more-visible" onClick={loadMore}>
      {visibleCount}
    </button>
  );
}

describe('useMobileLoadMore expanded groups', () => {
  it('covers expanded children within the loaded window without auto-loading distant groups', () => {
    const rows = [
      ...Array.from({ length: 19 }, (_, index) => makeDisplayRow(`r${index}`)),
      makeDisplayRow('parent', { isGroupParent: true, isExpanded: true }),
      makeDisplayRow('child-1', { depth: 1 }),
      makeDisplayRow('child-2', { depth: 1 }),
    ];
    mount(<LoadMoreHarness rows={rows} />);
    const button = () =>
      q<HTMLButtonElement>(container!, '[data-testid="load-more-visible"]')!;
    expect(button().textContent).toBe('10');

    click(button());
    expect(button().textContent).toBe('22');
  });

  it('applies filter resets before evaluating expanded-group bounds', () => {
    const initialRows = Array.from({ length: 35 }, (_, index) =>
      makeDisplayRow(`r${index}`),
    );
    mount(<LoadMoreHarness rows={initialRows} />);
    const button = () =>
      q<HTMLButtonElement>(container!, '[data-testid="load-more-visible"]')!;
    click(button());
    click(button());
    expect(button().textContent).toBe('30');

    const filteredRows = [
      ...Array.from({ length: 15 }, (_, index) => makeDisplayRow(`f${index}`)),
      makeDisplayRow('parent', { isGroupParent: true, isExpanded: true }),
      makeDisplayRow('child', { depth: 1 }),
    ];
    mount(<LoadMoreHarness rows={filteredRows} searchQuery="filtered" />);
    expect(button().textContent).toBe('10');
  });
});

describe('SessionOverviewPanel mobile load-more integration', () => {
  it('loads enough rows to show expanded group children at the page boundary', async () => {
    writeOverviewPageSize(10);
    matchMediaMock = installMatchMediaMock(true);
    sessionsState = {
      loading: false,
      sessions: makeSessions(12).map((session) =>
        session.sessionId === 'sess-12'
          ? { ...session, parentSessionId: 'sess-10' }
          : session,
      ),
    };
    mount(<SessionOverviewPanel onOpenSession={vi.fn()} />);
    await flushAsync();

    expect(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).toHaveLength(10);

    click(q(container!, '[data-web-shell-overview-mobile-filter-trigger]')!);
    click(q(portalRoot!, '[data-web-shell-overview-sheet-group="parent"]')!);
    click(q(portalRoot!, '[data-web-shell-overview-filter-apply]')!);

    const parentRow = Array.from(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).find(
      (row) =>
        q(row, '[data-web-shell-session-title]')?.textContent?.trim() ===
        'Session 10',
    );
    expect(parentRow).not.toBeUndefined();
    click(q(parentRow!, '[data-web-shell-overview-group-expand]')!);

    const titles = Array.from(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).map(
      (row) =>
        q(row, '[data-web-shell-session-title]')?.textContent?.trim() ?? '',
    );
    expect(titles).toHaveLength(12);
    expect(titles).toContain('Session 12');
  });

  it('clears a mobile triage filter when the viewport widens to desktop', async () => {
    matchMediaMock = installMatchMediaMock(true);
    sessionsState = {
      loading: false,
      sessions: [
        {
          ...makeSessions(1)[0]!,
          sessionId: 'question-1',
          displayName: 'Question session',
          isWaitingForUserQuestion: true,
        },
        {
          ...makeSessions(1)[0]!,
          sessionId: 'plain-1',
          displayName: 'Plain session',
          updatedAt: '2026-12-17T11:00:00.000Z',
        },
      ],
    };
    mount(<SessionOverviewPanel onOpenSession={vi.fn()} />);
    await flushAsync();

    click(q(container!, '[data-web-shell-overview-triage-filter="question"]')!);
    const mobileTitles = () =>
      Array.from(
        container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
      ).map(
        (row) =>
          q(row, '[data-web-shell-session-title]')?.textContent?.trim() ?? '',
      );
    expect(mobileTitles()).toEqual(['Question session']);

    act(() => matchMediaMock!.setNarrow(false));
    expect(q(container!, '[data-web-shell-overview-triage]')).toBeNull();
    expect(
      container!.querySelectorAll('[data-web-shell-session-title]'),
    ).toHaveLength(2);
  });

  it('uses progressive load-more on narrow viewports, hides the desktop footer, preserves loaded range across live updates, and restores desktop pagination on resize', async () => {
    writeOverviewPageSize(10);
    matchMediaMock = installMatchMediaMock(true);
    sessionsState = { sessions: makeSessions(25), loading: false };
    mount(<SessionOverviewPanel onOpenSession={vi.fn()} />);
    await flushAsync();

    expect(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).toHaveLength(10);
    expect(q(container!, '[data-web-shell-session-footer]')).toBeNull();

    const loadMoreBtn = () =>
      q(container!, '[data-web-shell-overview-mobile-load-more-button]');
    expect(loadMoreBtn()?.textContent).toContain('Load more (15 remaining)');
    expect(loadMoreBtn()?.textContent).toContain('Showing 10 of 25');

    click(loadMoreBtn()!);
    expect(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).toHaveLength(20);
    expect(loadMoreBtn()?.textContent).toContain('Load more (5 remaining)');

    // Live data update shrinking from 25 to 22 keeps 20 loaded rows (not reset to 10).
    sessionsState = { sessions: makeSessions(22), loading: false };
    mount(<SessionOverviewPanel onOpenSession={vi.fn()} />);
    await flushAsync();
    expect(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).toHaveLength(20);

    // Loading the final batch exhausts remaining rows and removes the footer completely.
    click(loadMoreBtn()!);
    expect(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).toHaveLength(22);
    expect(loadMoreBtn()).toBeNull();
    expect(q(container!, '[data-web-shell-session-footer]')).toBeNull();

    // Changing page size inside the filter sheet persists preference and resets loaded batches.
    click(q(container!, '[data-web-shell-overview-mobile-filter-trigger]')!);
    click(q(portalRoot!, '[data-web-shell-overview-sheet-page-size="50"]')!);
    expect(readOverviewPageSize()).toBe(50);
    click(q(portalRoot!, '[data-web-shell-overview-filter-apply]')!);

    // Resizing back to desktop (>= 768px) restores DataTable and the desktop footer.
    act(() => matchMediaMock!.setNarrow(false));
    expect(q(container!, '[data-web-shell-session-footer]')).not.toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-load-more]'),
    ).toBeNull();
  });

  it('resets loaded mobile batches when a user changes status filter', async () => {
    writeOverviewPageSize(10);
    matchMediaMock = installMatchMediaMock(true);
    sessionsState = { sessions: makeSessions(25), loading: false };
    mount(<SessionOverviewPanel onOpenSession={vi.fn()} />);
    await flushAsync();

    click(q(container!, '[data-web-shell-overview-mobile-load-more-button]')!);
    expect(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).toHaveLength(20);

    // Switch to Idle filter (still 25 items) -> user filter resets loaded batch back to 10.
    click(q(container!, '[data-web-shell-overview-mobile-filter-trigger]')!);
    click(q(portalRoot!, '[data-web-shell-overview-sheet-status="idle"]')!);
    click(q(portalRoot!, '[data-web-shell-overview-filter-apply]')!);
    expect(
      container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
    ).toHaveLength(10);
  });

  it('keeps inline rename open on rows revealed by Load more', async () => {
    vi.useFakeTimers();
    try {
      writeOverviewPageSize(10);
      matchMediaMock = installMatchMediaMock(true);
      sessionsState = { sessions: makeSessions(15), loading: false };
      mount(<SessionOverviewPanel onOpenSession={vi.fn()} />);
      await flushAsync();

      click(
        q(container!, '[data-web-shell-overview-mobile-load-more-button]')!,
      );
      const rows = Array.from(
        container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
      );
      expect(rows).toHaveLength(15);

      const twelfthRow = rows.find((row) =>
        row.textContent?.includes('Session 12'),
      )!;
      click(q(twelfthRow, '[data-web-shell-overview-row-actions]')!);
      const renameBtn = Array.from(
        portalRoot!.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-overview-mobile-action-sheet] button',
        ),
      ).find((button) => button.textContent?.includes('Rename'))!;
      click(renameBtn);
      act(() => {
        vi.advanceTimersByTime(50);
      });

      const renameInput = q<HTMLInputElement>(
        container!,
        'input[aria-label="Rename: Session 12"]',
      );
      expect(renameInput).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-expands the mobile loaded range when an active overlay session sits past page 1', async () => {
    const { getSessionIdentity } = await import('./overview-model');
    const { useMobileLoadMore } = await import('./use-mobile-load-more');
    const displayRows = makeSessions(25).map((session) => ({
      card: {
        sessionId: session.sessionId,
        workspaceCwd: session.workspaceCwd,
        label: session.displayName!,
        status: 'idle' as const,
        updatedAt: session.updatedAt,
        isCurrent: false,
        isLive: false,
        hasActivePrompt: false,
        pendingPromptCount: 0,
        hasRunningBackgroundTasks: false,
        hasPrNeedsAction: false,
        hasPrMergedPendingCleanup: false,
      },
      depth: 0,
      isGroupParent: false,
      isExpanded: false,
      isOrphanChild: false,
    }));
    const excluded = new Set<string>();
    let observedVisible = 0;

    function Harness({ activeIdentity }: { activeIdentity: string | null }) {
      const result = useMobileLoadMore({
        enabled: true,
        displayRows,
        pageSize: 10,
        activeIdentity,
        excludedWorkspaceCwds: excluded,
        groupByParent: false,
        searchQuery: '',
        statusFilter: 'all',
        triageFilter: null,
        model: '',
        channel: '',
      });
      observedVisible = result.visibleCount;
      return <div data-visible={result.visibleCount} />;
    }

    mount(<Harness activeIdentity={null} />);
    expect(observedVisible).toBe(10);

    // Navigating to the 12th item in the overlay expands the loaded range to 20.
    mount(
      <Harness activeIdentity={getSessionIdentity(displayRows[11]!.card)} />,
    );
    expect(observedVisible).toBe(20);

    // Returning from the overlay keeps the expanded range of 20 intact.
    mount(<Harness activeIdentity={null} />);
    expect(observedVisible).toBe(20);
  });
});
