// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type { DaemonResourceHeadroom } from '../sidebar/daemon-resource-headroom';
import { STATUS_FILTERS, type SessionOverviewFilter } from './overview-model';
import type { ModelRow } from './overview-model-switch';
import {
  countActiveOverviewFilters,
  getOverviewSortMode,
  OverviewFilterSheet,
  sortingStateForMode,
} from './OverviewFilterSheet';
import {
  OVERVIEW_NARROW_MEDIA_QUERY,
  OverviewMobileToolbar,
} from './OverviewMobileToolbar';
import { OverviewModelControls } from './OverviewModelControls';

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
};
let otherWorkspaceSessions: Record<string, DaemonSessionSummary[]>;

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const emptyStatusReport = { full: { sessions: [] } };
const emptyLiveState = new Map();

let workspaceClient: {
  listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  workspaceByCwd: ReturnType<typeof vi.fn>;
  sessionContext: ReturnType<typeof vi.fn>;
  setSessionModel: ReturnType<typeof vi.fn>;
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => ({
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
  }),
  useStatusReport: () => ({ report: emptyStatusReport, reload: statusReload }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: {},
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({ ...sessionsState, reload: sessionsReload }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => emptyLiveState,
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

const byAttr = <T extends HTMLElement = HTMLElement>(
  parent: ParentNode,
  selector: string,
): T => parent.querySelector<T>(selector)!;

function clickSel(parent: ParentNode, selector: string): void {
  act(() => byAttr<HTMLButtonElement>(parent, selector).click());
}

function makeCounts(
  overrides: Partial<Record<SessionOverviewFilter, number>> = {},
): Record<SessionOverviewFilter, number> {
  return {
    all: 12,
    attention: 3,
    error: 1,
    running: 4,
    background: 2,
    prAttention: 2,
    prMerged: 1,
    idle: 5,
    ...overrides,
  };
}

function makeModelRow(
  sessionId: string,
  model = 'qwen-plus',
  channel = 'dashscope',
): ModelRow {
  const current = {
    id: `${model}-${channel}`,
    key: `${model}::${channel}`,
    model,
    channel,
  };
  return {
    card: {
      sessionId,
      label: `Session ${sessionId}`,
      workspaceCwd: '/ws-primary',
      isLive: true,
      status: 'idle',
      isCurrent: false,
      hasActivePrompt: false,
      hasRunningBackgroundTasks: false,
      pendingPromptCount: 0,
      hasPrNeedsAction: false,
      hasPrMergedPendingCleanup: false,
    },
    status: 'ready',
    guard: `guard-${sessionId}`,
    current,
    routes: [
      current,
      {
        id: 'qwen-max-openai',
        key: 'qwen-max::openai',
        model: 'qwen-max',
        channel: 'openai',
      },
    ],
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function mockMatchMedia(narrow: boolean): () => void {
  const original = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === OVERVIEW_NARROW_MEDIA_QUERY ? narrow : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

describe('countActiveOverviewFilters and sort helpers', () => {
  it('counts each non-default filter, grouping, and sorting criterion independently', () => {
    const base = {
      statusFilter: 'all' as SessionOverviewFilter,
      excludedWorkspaceCount: 0,
      model: '',
      channel: '',
      groupByParent: false,
      sorting: [],
    };
    expect(countActiveOverviewFilters(base)).toBe(0);
    expect(
      countActiveOverviewFilters({ ...base, statusFilter: 'running' }),
    ).toBe(1);
    expect(
      countActiveOverviewFilters({ ...base, excludedWorkspaceCount: 3 }),
    ).toBe(1);
    expect(countActiveOverviewFilters({ ...base, model: 'qwen-plus' })).toBe(1);
    expect(countActiveOverviewFilters({ ...base, channel: 'dashscope' })).toBe(
      1,
    );
    expect(countActiveOverviewFilters({ ...base, groupByParent: true })).toBe(
      1,
    );
    expect(
      countActiveOverviewFilters({
        ...base,
        sorting: [{ id: 'updatedAt', desc: true }],
      }),
    ).toBe(1);
    expect(
      countActiveOverviewFilters({
        statusFilter: 'prAttention',
        excludedWorkspaceCount: 2,
        model: 'qwen-plus',
        channel: 'dashscope',
        groupByParent: true,
        sorting: [{ id: 'updatedAt', desc: false }],
      }),
    ).toBe(6);
  });

  it('counts stack grouping and stack-only as local view filters', () => {
    const base = {
      statusFilter: 'all' as SessionOverviewFilter,
      excludedWorkspaceCount: 0,
      model: '',
      channel: '',
      groupByParent: false,
      sorting: [],
    };
    expect(countActiveOverviewFilters({ ...base, groupByStack: true })).toBe(1);
    expect(countActiveOverviewFilters({ ...base, stackOnly: true })).toBe(1);
    expect(
      countActiveOverviewFilters({
        ...base,
        groupByStack: true,
        stackOnly: true,
      }),
    ).toBe(2);
    expect(countActiveOverviewFilters({ ...base, groupByParent: true })).toBe(
      1,
    );
  });

  it('excludes inapplicable filter sections when counting active filters', () => {
    expect(
      countActiveOverviewFilters({
        statusFilter: 'error',
        excludedWorkspaceCount: 2,
        model: 'qwen-plus',
        channel: 'dashscope',
        groupByParent: true,
        sorting: [{ id: 'updatedAt', desc: true }],
        workspaceFilterApplicable: false,
        modelFilterApplicable: false,
        localViewControlsApplicable: false,
      }),
    ).toBe(1);
  });

  it('maps between OverviewSortMode and TanStack SortingState', () => {
    expect(getOverviewSortMode([])).toBe('priority');
    expect(getOverviewSortMode([{ id: 'updatedAt', desc: true }])).toBe(
      'newest',
    );
    expect(getOverviewSortMode([{ id: 'updatedAt', desc: false }])).toBe(
      'oldest',
    );
    expect(getOverviewSortMode([{ id: 'title', desc: false }])).toBe('custom');
    expect(sortingStateForMode('priority')).toEqual([]);
    expect(sortingStateForMode('newest')).toEqual([
      { id: 'updatedAt', desc: true },
    ]);
    expect(sortingStateForMode('oldest')).toEqual([
      { id: 'updatedAt', desc: false },
    ]);
  });
});

describe('OverviewMobileToolbar & OverviewFilterSheet', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portalRoot.remove();
  });

  function renderToolbar(
    overrides: Partial<ComponentProps<typeof OverviewMobileToolbar>> = {},
    language: WebShellLanguage = 'en',
  ) {
    const props: ComponentProps<typeof OverviewMobileToolbar> = {
      searchQuery: '',
      onSearchQueryChange: vi.fn(),
      statusFilter: 'all',
      onStatusFilterChange: vi.fn(),
      filterCounts: makeCounts(),
      workspaceOptions: [
        { cwd: '/ws-a', label: 'repo-a' },
        { cwd: '/ws-b', label: 'repo-b' },
      ],
      excludedWorkspaceCwds: new Set(),
      onExcludedWorkspaceCwdsChange: vi.fn(),
      modelFilter: {
        rows: [
          makeModelRow('s1', 'qwen-plus', 'dashscope'),
          makeModelRow('s2', 'qwen-max', 'openai'),
        ],
        model: '',
        channel: '',
        loading: false,
        disabled: false,
        onModel: vi.fn(),
        onChannel: vi.fn(),
        onRefresh: vi.fn(),
      },
      groupByParent: false,
      onGroupByParentChange: vi.fn(),
      sorting: [],
      onSortingChange: vi.fn(),
      isManagedOnly: false,
      refreshing: false,
      onRefresh: vi.fn(),
      language,
      ...overrides,
    };

    act(() => {
      root.render(
        <I18nProvider language={language}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <OverviewMobileToolbar {...props} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    return props;
  }

  it('handles search input, clear button, refresh spinner, and compact resource alert routing', () => {
    const onInspect = vi.fn();
    const headroomLoadHigh: DaemonResourceHeadroom = {
      load: {
        level: 'critical',
        overloaded: true,
        loadRatio: 2.5,
        loadRatioEnter: 2.0,
        eventLoopLagP99Ms: 120,
        eventLoopLagEnterMs: 1000,
        displayValue: '2.5x',
      },
      memory: {
        level: 'warning',
        scope: 'host',
        source: 'cgroup',
        usedBytes: 8 * 1024 ** 3,
        availableBytes: 2 * 1024 ** 3,
        totalBytes: 10 * 1024 ** 3,
        usedRatio: 0.8,
        usedPercent: 80,
        displayValue: '80%',
      },
      hasAny: true,
      highestLevel: 'critical',
      hasAttention: true,
    };

    const props = renderToolbar({
      searchQuery: '',
      resourceHeadroom: headroomLoadHigh,
      onInspectDaemonResource: onInspect,
    });

    const input = byAttr<HTMLInputElement>(
      container,
      '[data-web-shell-overview-mobile-search]',
    );
    expect(
      container.querySelector('[data-web-shell-overview-mobile-search-clear]'),
    ).toBeNull();
    setInputValue(input, 'pr-fix');
    expect(props.onSearchQueryChange).toHaveBeenCalledWith('pr-fix');

    const resourceBtn = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-mobile-resource]',
    );
    expect(resourceBtn.getAttribute('data-daemon-resource-level')).toBe(
      'critical',
    );
    act(() => resourceBtn.click());
    expect(onInspect).toHaveBeenCalledWith('metrics');

    const propsWithQuery = renderToolbar({
      searchQuery: 'pr-fix',
      refreshing: true,
      resourceHeadroom: {
        ...headroomLoadHigh,
        load: { ...headroomLoadHigh.load!, level: 'normal', overloaded: false },
        memory: { ...headroomLoadHigh.memory!, level: 'critical' },
      },
      onInspectDaemonResource: onInspect,
    });

    clickSel(container, '[data-web-shell-overview-mobile-search-clear]');
    expect(propsWithQuery.onSearchQueryChange).toHaveBeenCalledWith('');

    const refreshBtn = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-mobile-refresh]',
    );
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.querySelector('[role="status"]')).not.toBeNull();

    clickSel(container, '[data-web-shell-overview-mobile-resource]');
    expect(onInspect).toHaveBeenLastCalledWith('overview');
  });

  it('renders 3 primary quick filters plus active secondary status readout and badge count', () => {
    const props = renderToolbar({ statusFilter: 'all' });
    expect(
      container.querySelector('[data-web-shell-overview-mobile-filter-count]'),
    ).toBeNull();

    const attentionBtn = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-filter="attention"]',
    );
    expect(attentionBtn.getAttribute('aria-pressed')).toBe('false');
    expect(attentionBtn.textContent).toContain('3');
    act(() => attentionBtn.click());
    expect(props.onStatusFilterChange).toHaveBeenCalledWith('attention');

    const moreIdle = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-mobile-more-status="idle"]',
    );
    expect(moreIdle.getAttribute('aria-pressed')).toBe('false');
    expect(moreIdle.textContent).toContain('More');

    renderToolbar(
      {
        statusFilter: 'prAttention',
        groupByParent: true,
        sorting: [{ id: 'updatedAt', desc: true }],
      },
      'zh-CN',
    );
    const badge = byAttr(
      container,
      '[data-web-shell-overview-mobile-filter-count]',
    );
    expect(badge.textContent).toBe('3');
    expect(
      badge.getAttribute('data-web-shell-overview-mobile-filter-count'),
    ).toBe('3');

    const moreActive = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-mobile-more-status="prAttention"]',
    );
    expect(moreActive.getAttribute('aria-pressed')).toBe('true');
    expect(moreActive.getAttribute('data-web-shell-overview-filter')).toBe(
      'prAttention',
    );
    expect(moreActive.textContent).toContain('PR 需处理');
    expect(moreActive.textContent).toContain('2');
  });

  it('opens the bottom filter sheet in portal root, wires all 5 sections, and resets cleanly', () => {
    const props = renderToolbar(
      {
        statusFilter: 'error',
        excludedWorkspaceCwds: new Set(['/ws-b']),
        groupByParent: true,
        sorting: [{ id: 'updatedAt', desc: true }],
        modelFilter: {
          rows: [
            makeModelRow('s1', 'qwen-plus', 'dashscope'),
            makeModelRow('s2', 'qwen-max', 'openai'),
          ],
          model: 'qwen-plus',
          channel: 'dashscope',
          loading: false,
          disabled: false,
          onModel: vi.fn(),
          onChannel: vi.fn(),
          onRefresh: vi.fn(),
        },
      },
      'zh-CN',
    );

    clickSel(container, '[data-web-shell-overview-mobile-filter-trigger]');
    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    expect(sheet).not.toBeNull();

    for (const filter of STATUS_FILTERS) {
      expect(
        sheet.querySelector(
          `[data-web-shell-overview-sheet-status="${filter}"]`,
        ),
      ).not.toBeNull();
    }
    clickSel(sheet, '[data-web-shell-overview-sheet-status="background"]');
    expect(props.onStatusFilterChange).toHaveBeenCalledWith('background');

    const wsSection = byAttr(
      sheet,
      '[data-web-shell-overview-sheet-section="workspace"]',
    );
    const checkboxes =
      wsSection.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes[0]!.getAttribute('data-state')).toBe('indeterminate');
    act(() => checkboxes[0]!.click());
    expect(props.onExcludedWorkspaceCwdsChange).toHaveBeenCalledWith(new Set());

    const modelSelect = byAttr<HTMLSelectElement>(
      sheet,
      '[data-web-shell-overview-sheet-model]',
    );
    const channelSelect = byAttr<HTMLSelectElement>(
      sheet,
      '[data-web-shell-overview-sheet-channel]',
    );
    expect([...modelSelect.options].map((o) => o.value)).toEqual([
      '',
      'qwen-max',
      'qwen-plus',
    ]);
    expect([...channelSelect.options].map((o) => o.value)).toEqual([
      '',
      'dashscope',
      'openai',
    ]);
    setSelectValue(modelSelect, 'qwen-max');
    setSelectValue(channelSelect, 'openai');
    expect(props.modelFilter!.onModel).toHaveBeenCalledWith('qwen-max');
    expect(props.modelFilter!.onChannel).toHaveBeenCalledWith('openai');
    clickSel(sheet, '[data-web-shell-overview-sheet-refresh-models]');
    expect(props.modelFilter!.onRefresh).toHaveBeenCalledOnce();

    clickSel(sheet, '[data-web-shell-overview-sheet-group="flat"]');
    expect(props.onGroupByParentChange).toHaveBeenCalledWith(false);

    clickSel(sheet, '[data-web-shell-overview-sheet-sort="oldest"]');
    expect(props.onSortingChange).toHaveBeenCalledWith([
      { id: 'updatedAt', desc: false },
    ]);

    const resetBtn = byAttr<HTMLButtonElement>(
      sheet,
      '[data-web-shell-overview-filter-reset]',
    );
    expect(resetBtn.disabled).toBe(false);
    act(() => resetBtn.click());
    expect(props.onStatusFilterChange).toHaveBeenLastCalledWith('all');
    expect(props.onExcludedWorkspaceCwdsChange).toHaveBeenLastCalledWith(
      new Set(),
    );
    expect(props.modelFilter!.onModel).toHaveBeenLastCalledWith('');
    expect(props.modelFilter!.onChannel).toHaveBeenLastCalledWith('');
    expect(props.onGroupByParentChange).toHaveBeenLastCalledWith(false);
    expect(props.onSortingChange).toHaveBeenLastCalledWith([]);

    const applyBtn = byAttr<HTMLButtonElement>(
      sheet,
      '[data-web-shell-overview-filter-apply]',
    );
    expect(applyBtn.textContent).toBe('显示 1 个会话');
    act(() => applyBtn.click());
    expect(
      portalRoot.querySelector('[data-web-shell-overview-filter-sheet]'),
    ).toBeNull();
  });

  it('hides local-only sections in managed-only mode and disables reset when default', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <OverviewFilterSheet
              open
              onOpenChange={vi.fn()}
              statusFilter="all"
              onStatusFilterChange={vi.fn()}
              filterCounts={makeCounts()}
              filteredCount={12}
              workspaceOptions={[
                { cwd: '/ws-a', label: 'repo-a' },
                { cwd: '/ws-b', label: 'repo-b' },
              ]}
              excludedWorkspaceCwds={new Set(['/ws-a'])}
              onExcludedWorkspaceCwdsChange={vi.fn()}
              groupByParent
              onGroupByParentChange={vi.fn()}
              sorting={[{ id: 'updatedAt', desc: true }]}
              onSortingChange={vi.fn()}
              isManagedOnly
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    expect(
      sheet.querySelector('[data-web-shell-overview-sheet-section="status"]'),
    ).not.toBeNull();
    for (const hidden of ['workspace', 'model', 'grouping', 'sorting']) {
      expect(
        sheet.querySelector(
          `[data-web-shell-overview-sheet-section="${hidden}"]`,
        ),
      ).toBeNull();
    }
    expect(
      byAttr<HTMLButtonElement>(sheet, '[data-web-shell-overview-filter-reset]')
        .disabled,
    ).toBe(true);
    expect(
      byAttr(sheet, '[data-web-shell-overview-filter-apply]').textContent,
    ).toBe('Show 12 sessions');
  });

  it('counts triage filters as active, clears them on reset, and shows the live result count', () => {
    const props = renderToolbar({
      statusFilter: 'all',
      triageFilter: 'error',
      onClearTriageFilter: vi.fn(),
      resultCount: 2,
    });
    const trigger = byAttr(
      container,
      '[data-web-shell-overview-mobile-filter-trigger]',
    )!;
    expect(
      byAttr(trigger, '[data-web-shell-overview-mobile-filter-count]')
        ?.textContent,
    ).toBe('1');
    clickSel(container, '[data-web-shell-overview-mobile-filter-trigger]');
    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    const reset = byAttr<HTMLButtonElement>(
      sheet,
      '[data-web-shell-overview-filter-reset]',
    );
    expect(reset.disabled).toBe(false);
    clickSel(sheet, '[data-web-shell-overview-filter-reset]');
    expect(props.onClearTriageFilter).toHaveBeenCalledTimes(1);
    expect(
      byAttr(sheet, '[data-web-shell-overview-filter-apply]').textContent,
    ).toBe('Show 2 sessions');
  });

  it('hides session-only filter sections in SubSessions view and labels the footer Done', () => {
    renderToolbar({
      showSessionSections: false,
      statusFilter: 'running',
      triageFilter: 'error',
      onClearTriageFilter: vi.fn(),
    });
    expect(
      byAttr(container, '[data-web-shell-overview-mobile-filter-count]'),
    ).toBeNull();
    clickSel(container, '[data-web-shell-overview-mobile-filter-trigger]');
    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    expect(
      byAttr(sheet, '[data-web-shell-overview-sheet-section="workspace"]'),
    ).not.toBeNull();
    const hiddenSections = [
      'status',
      'model',
      'grouping',
      'sorting',
      'pageSize',
    ];
    for (const hidden of hiddenSections) {
      expect(
        byAttr(sheet, `[data-web-shell-overview-sheet-section="${hidden}"]`),
      ).toBeNull();
    }
    expect(
      byAttr(sheet, '[data-web-shell-overview-filter-apply]').textContent,
    ).toBe('Done');
  });

  it('focuses the status section when opened from More and avoids redundant filter writes on view-only reset', () => {
    const props = renderToolbar({
      statusFilter: 'all',
      excludedWorkspaceCwds: new Set(),
      groupByParent: true,
      sorting: [],
    });

    clickSel(container, '[data-web-shell-overview-mobile-more-status="idle"]');
    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    expect(document.activeElement).toBe(
      byAttr(sheet, '[data-web-shell-overview-sheet-section="status"]'),
    );

    clickSel(sheet, '[data-web-shell-overview-filter-reset]');
    expect(props.onGroupByParentChange).toHaveBeenCalledWith(false);
    expect(props.onExcludedWorkspaceCwdsChange).not.toHaveBeenCalled();
    expect(props.onStatusFilterChange).not.toHaveBeenCalled();
  });

  it('offers stack grouping and stack-only controls in the filter sheet and resets them', () => {
    const onGroupByStackChange = vi.fn();
    const onStackOnlyChange = vi.fn();
    renderToolbar({
      statusFilter: 'all',
      excludedWorkspaceCwds: new Set(),
      groupByParent: false,
      groupByStack: false,
      stackOnly: false,
      onGroupByStackChange,
      onStackOnlyChange,
      sorting: [],
    });

    clickSel(container, '[data-web-shell-overview-mobile-filter-trigger]');
    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    clickSel(sheet, '[data-web-shell-overview-sheet-group="stack"]');
    expect(onGroupByStackChange).toHaveBeenCalledWith(true);
    const stackOnlyButton = byAttr<HTMLButtonElement>(
      sheet,
      '[data-web-shell-overview-sheet-stack-only]',
    );
    expect(stackOnlyButton.getAttribute('aria-pressed')).toBe('false');
    act(() => stackOnlyButton.click());
    expect(onStackOnlyChange).toHaveBeenCalledWith(true);

    onGroupByStackChange.mockClear();
    onStackOnlyChange.mockClear();
    renderToolbar({
      statusFilter: 'all',
      excludedWorkspaceCwds: new Set(),
      groupByParent: false,
      groupByStack: true,
      stackOnly: true,
      onGroupByStackChange,
      onStackOnlyChange,
      sorting: [],
    });
    expect(
      byAttr(container, '[data-web-shell-overview-mobile-filter-count]')
        .textContent,
    ).toBe('2');
    const activeSheet = byAttr(
      portalRoot,
      '[data-web-shell-overview-filter-sheet]',
    );
    expect(
      byAttr(
        activeSheet,
        '[data-web-shell-overview-sheet-group="stack"]',
      ).getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      byAttr<HTMLButtonElement>(
        activeSheet,
        '[data-web-shell-overview-sheet-stack-only]',
      ).getAttribute('aria-pressed'),
    ).toBe('true');
    clickSel(activeSheet, '[data-web-shell-overview-filter-reset]');
    expect(onGroupByStackChange).toHaveBeenCalledWith(false);
    expect(onStackOnlyChange).toHaveBeenCalledWith(false);
  });
});

describe('OverviewModelControls switchOnly mode', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('omits filter selects and refresh button, hides when unselected, and keeps an open dialog alive', () => {
    const client = {
      sessionContext: vi.fn(),
      setSessionModel: vi.fn(async () => {}),
    } as unknown as DaemonClient;
    const sample = makeModelRow('s1');

    const render = (selected: ModelRow[]) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <OverviewModelControls
              rows={[sample]}
              selected={selected}
              client={client}
              disabled={false}
              loading={false}
              model=""
              channel=""
              onModel={vi.fn()}
              onChannel={vi.fn()}
              onResult={vi.fn()}
              onRefresh={vi.fn()}
              switchOnly
            />
          </I18nProvider>,
        );
      });

    render([]);
    expect(container.innerHTML).toBe('');

    render([sample]);
    expect(container.querySelectorAll('select')).toHaveLength(0);
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Switch model']);

    act(() => buttons[0]!.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    render([]);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});

describe('SessionOverviewPanel narrow viewport wiring', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root;
  let restoreMatchMedia: (() => void) | undefined;

  beforeEach(() => {
    window.localStorage.clear();
    otherWorkspaceSessions = {};
    connectionState = {
      sessionId: 's1',
      clientId: 'cli-1',
      workspaceCwd: '/ws-primary',
      capabilities: {
        features: ['session_context', 'session_set_model'],
        workspaceCwd: '/ws-primary',
        workspaces: [
          { cwd: '/ws-primary', primary: true, trusted: true },
          { cwd: '/ws-second', primary: false, trusted: true },
        ],
      },
    };
    sessionsState = {
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/ws-primary',
          displayName: 'Alpha running',
          updatedAt: '2026-12-17T10:00:00.000Z',
          hasActivePrompt: true,
        },
        {
          sessionId: 's2',
          workspaceCwd: '/ws-primary',
          displayName: 'Beta idle',
          updatedAt: '2026-12-17T08:00:00.000Z',
        },
      ],
      loading: false,
    };
    workspaceClient = {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
      workspaceByCwd: vi.fn((cwd: string) => ({
        listWorkspaceSessionsPage: vi.fn(async () => ({
          sessions: otherWorkspaceSessions[cwd] ?? [],
        })),
      })),
      sessionContext: vi.fn(async (id: string) => ({
        sessionId: id,
        workspaceCwd: '/ws-primary',
        modelSwitchGuard: { token: `g-${id}` },
        state: {
          models: {
            currentModelId: 'm1',
            availableModels: [
              {
                modelId: 'm1',
                _meta: { baseModelId: 'qwen-plus', authType: 'dashscope' },
              },
            ],
          },
        },
      })),
      setSessionModel: vi.fn(async () => {}),
    };
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
  });

  afterEach(async () => {
    restoreMatchMedia?.();
    restoreMatchMedia = undefined;
    await act(async () => root.unmount());
    container.remove();
    portalRoot.remove();
  });

  async function mountOverview(narrow: boolean) {
    restoreMatchMedia = mockMatchMedia(narrow);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel
              onOpenSession={vi.fn()}
              sideSessionHost={{ renderSession: () => <div /> }}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('switches to the 2-row mobile toolbar below 768px and preserves batch model switching on selection', async () => {
    await mountOverview(true);

    expect(
      container.querySelector('[data-web-shell-overview-mobile-toolbar]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-group-toggle]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-side-toggle]'),
    ).toBeNull();
    expect(container.querySelectorAll('select')).toHaveLength(0);

    clickSel(container, '[data-web-shell-overview-filter="running"]');
    expect(
      [...container.querySelectorAll('[data-web-shell-session-title]')].map(
        (el) => el.textContent?.trim(),
      ),
    ).toEqual(['Alpha running']);

    clickSel(container, '[data-web-shell-overview-filter="all"]');
    clickSel(container, '[data-web-shell-overview-mobile-more-status="idle"]');
    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    clickSel(sheet, '[data-web-shell-overview-sheet-group="parent"]');
    expect(
      window.localStorage.getItem(
        'qwen-web-shell-session-overview-group-by-parent',
      ),
    ).toBe('1');
    clickSel(sheet, '[data-web-shell-overview-sheet-sort="oldest"]');
    clickSel(sheet, '[data-web-shell-overview-filter-apply]');

    expect(
      [...container.querySelectorAll('[data-web-shell-session-title]')].map(
        (el) => el.textContent?.trim(),
      ),
    ).toEqual(['Beta idle', 'Alpha running']);

    clickSel(container, '[data-web-shell-overview-mobile-select-toggle]');
    expect(
      container.querySelector('[data-web-shell-overview-mobile-selection-bar]'),
    ).not.toBeNull();
    clickSel(container, '[role="checkbox"][aria-label="Select Alpha running"]');
    const batchBar = container.querySelector(
      '[data-web-shell-overview-mobile-batch-bar]',
    );
    expect(batchBar).not.toBeNull();
    expect(
      [...batchBar!.querySelectorAll('button')].find(
        (b) => b.textContent === 'Switch model',
      ),
    ).toBeDefined();
  });

  it('keeps the view switch in the mobile toolbar and hides list-only filters in cards view', async () => {
    await mountOverview(true);
    expect(
      container.querySelector('[data-testid="overview-view-list"]'),
    ).not.toBeNull();
    const cardsSwitch = container.querySelector(
      '[data-testid="overview-view-cards"]',
    ) as HTMLButtonElement | null;
    expect(cardsSwitch).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-mobile-quick-filters]'),
    ).not.toBeNull();

    clickSel(container, '[data-testid="overview-view-cards"]');
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-mobile-quick-filters]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-mobile-toolbar]'),
    ).not.toBeNull();
    expect(cardsSwitch?.getAttribute('data-state')).toBe('on');
  });

  it('drops the active mobile triage filter and renders all searched cards in cards view', async () => {
    sessionsState = {
      loading: false,
      sessions: [
        {
          sessionId: 'q-1',
          workspaceCwd: '/ws-primary',
          displayName: 'Question session',
          updatedAt: '2026-12-17T10:00:00.000Z',
          hasActivePrompt: true,
          isWaitingForUserQuestion: true,
        },
        {
          sessionId: 'p-1',
          workspaceCwd: '/ws-primary',
          displayName: 'Plain session',
          updatedAt: '2026-12-17T09:00:00.000Z',
          hasActivePrompt: true,
        },
      ],
    };
    await mountOverview(true);
    clickSel(container, '[data-web-shell-overview-triage-filter="question"]');
    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-session-title]'),
      ).map((el) => el.textContent?.trim()),
    ).toEqual(['Question session']);

    clickSel(container, '[data-testid="overview-view-cards"]');
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid="live-monitor-card"]'),
    ).toHaveLength(2);
    expect(
      container.querySelector('[data-web-shell-overview-triage]'),
    ).toBeNull();
    clickSel(container, '[data-web-shell-overview-mobile-filter-trigger]');
    const sheet = byAttr(portalRoot, '[data-web-shell-overview-filter-sheet]');
    expect(
      byAttr(sheet, '[data-web-shell-overview-filter-apply]').textContent,
    ).toBe('Done');
    expect(
      sheet.querySelector('[data-web-shell-overview-sheet-section="status"]'),
    ).toBeNull();
  });

  it('keeps the full desktop toolbar intact at 768px and above', async () => {
    await mountOverview(false);

    expect(
      container.querySelector('[data-web-shell-overview-mobile-toolbar]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-overview-filter]'),
    ).toHaveLength(STATUS_FILTERS.length);
    expect(
      container.querySelector('[data-web-shell-overview-group-toggle]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-side-toggle]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('select').length).toBeGreaterThanOrEqual(
      2,
    );
  });
});

describe('OverviewMobileToolbar.module.css contracts', () => {
  it('enforces iOS 16px input/select floor, --web-shell-font-scale text floor, single-row nowrap, and safe-area footer', () => {
    const css = readFileSync(
      resolve(import.meta.dirname, './OverviewMobileToolbar.module.css'),
      'utf8',
    );
    const root = postcss.parse(css);
    const rules = new Map<string, Map<string, string>>();

    root.walkRules((rule) => {
      const selector = rule.selector.replace(/\s+/g, ' ').trim();
      const decls = rules.get(selector) ?? new Map<string, string>();
      rule.walkDecls((decl) => {
        decls.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
      });
      rules.set(selector, decls);

      rule.walkDecls('font-size', (decl) => {
        const value = decl.value.replace(/\s+/g, ' ').trim();
        expect(value, `${selector} font-size`).toContain(
          '--web-shell-font-scale',
        );
        const pxMatch = /(\d+(?:\.\d+)?)px/.exec(value);
        expect(pxMatch, `${selector} px floor`).not.toBeNull();
        expect(Number(pxMatch![1])).toBeGreaterThanOrEqual(12);
      });
    });

    expect(rules.get('.topRow')?.get('flex-wrap')).toBe('nowrap');
    expect(rules.get('.quickFilterRow')?.get('flex-wrap')).toBe('nowrap');
    expect(rules.get('.searchInput')?.get('font-size')).toContain('16px');
    expect(rules.get('.sheetSelect')?.get('font-size')).toContain('16px');
    expect(rules.get('.sheetFooter')?.get('padding')).toContain(
      'env(safe-area-inset-bottom)',
    );
  });
});
