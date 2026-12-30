// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type RowSelectionState,
} from '@tanstack/react-table';
import { getTranslator, I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import {
  buildOverviewDisplayRows,
  getSessionIdentity,
  type OverviewChildAggregate,
  type OverviewDisplayRow,
  type SessionCard,
  type SessionCardStatus,
} from './overview-model';
import type { ModelRow } from './overview-model-switch';
import { OverviewGroupBadges } from './OverviewProgressBadges';
import {
  OverviewMobileList,
  type OverviewMobileListProps,
} from './OverviewMobileList';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.PointerEvent ??= MouseEvent as typeof PointerEvent;
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.setPointerCapture ??= () => {};
Element.prototype.releasePointerCapture ??= () => {};

const CSS = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    'OverviewMobileList.module.css',
  ),
  'utf8',
);

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(CSS);
  expect(match, `missing CSS rule ${selector}`).not.toBeNull();
  return match![1]!;
}

function makeCard(
  id: string,
  overrides: Partial<SessionCard> = {},
): SessionCard {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    label: `Session ${id}`,
    status: 'idle',
    updatedAt: '2026-12-17T09:00:00.000Z',
    isCurrent: false,
    isLive: false,
    hasActivePrompt: false,
    pendingPromptCount: 0,
    hasRunningBackgroundTasks: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}

function makeDisplayRow(
  card: SessionCard,
  overrides: Partial<Omit<OverviewDisplayRow, 'card'>> = {},
): OverviewDisplayRow {
  return {
    card,
    depth: 0,
    isGroupParent: false,
    isExpanded: false,
    isOrphanChild: false,
    ...overrides,
  };
}

const dummyColumns: ColumnDef<OverviewDisplayRow>[] = [
  { id: 'title', accessorFn: (row) => row.card.label },
];

const FULL_AGGREGATE: OverviewChildAggregate = {
  total: 7,
  attention: 2,
  error: 1,
  running: 2,
  background: 3,
  prAttention: 4,
};

function createDefaultListProps(): Omit<OverviewMobileListProps, 'table'> {
  return {
    emptyContent: <span>No matching sessions</span>,
    activeIdentity: null,
    registeredWorkspaces: [],
    modelEnabled: false,
    modelRows: new Map<string, ModelRow>(),
    editingIdentity: undefined,
    editingName: '',
    onEditingNameChange: vi.fn(),
    onSaveRename: vi.fn(),
    onCancelRename: vi.fn(),
    busyIds: new Set<string>(),
    restoringIds: new Set<string>(),
    batchBusy: false,
    restoreWorktreeEnabled: true,
    sessionMetadataEnabled: true,
    exportEnabled: true,
    isCurrentCard: (card) => card.isCurrent,
    isAmbiguousLiveCard: () => false,
    canArchiveCard: () => true,
    canDeleteCard: () => true,
    canCancelCard: () => true,
    canReleaseCard: () => true,
    canRenameCard: () => true,
    canExportCard: () => true,
    onOpenSession: vi.fn(),
    onToggleGroupExpanded: vi.fn(),
    onRestoreWorktree: vi.fn(),
    onStartRename: vi.fn(),
    onStartBindPr: vi.fn(),
    onExport: vi.fn(),
    onRequestControl: vi.fn(),
    onRequestArchive: vi.fn(),
    onRequestDelete: vi.fn(),
    getSessionDetailsProps: (card) => ({
      session: {
        sessionId: card.sessionId,
        workspaceCwd: card.workspaceCwd,
        hasActivePrompt: card.hasActivePrompt,
        hasRunningBackgroundTasks: card.hasRunningBackgroundTasks,
        hasTurnError: card.status === 'error',
        isWaitingForPermission: card.status === 'needsApproval',
        isWaitingForUserQuestion: card.status === 'askUserQuestion',
        branch: card.gitBranch ? { name: card.gitBranch } : undefined,
        prs: card.prs,
      },
      workspaceLabel: undefined,
      readOnly: false,
      label: card.label,
      time: 'just now',
      completedUnread: false,
    }),
  };
}

let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: React.ReactElement): void {
  act(() => {
    root!.render(element);
  });
}

function MobileListHarness({
  data,
  onSelectionChange,
  listProps = {},
}: {
  data: OverviewDisplayRow[];
  onSelectionChange?: (selection: RowSelectionState) => void;
  listProps?: Partial<Omit<OverviewMobileListProps, 'table'>>;
}) {
  const [rowSelection, setRowSelection] = React.useState<RowSelectionState>({});
  const table = useReactTable({
    data,
    columns: dummyColumns,
    state: { rowSelection },
    onRowSelectionChange: (updater) =>
      setRowSelection((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        onSelectionChange?.(next);
        return next;
      }),
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => getSessionIdentity(row.card),
  });
  return (
    <WebShellPortalRootContext.Provider value={portalRoot!}>
      <I18nProvider language="en">
        <OverviewMobileList
          table={table}
          {...createDefaultListProps()}
          {...listProps}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>
  );
}

const click = (el: Element) =>
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );

const q = <T extends Element = HTMLElement>(parent: ParentNode, sel: string) =>
  parent.querySelector<T>(sel);

const mobileRows = () =>
  Array.from(
    container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
  );

beforeEach(() => {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  portalRoot?.remove();
  container = null;
  portalRoot = null;
  root = null;
});

describe('OverviewMobileList grouping expansion order', () => {
  it('inserts expanded children directly under their parent even after pointerdown froze the order', () => {
    const parent = makeCard('p', {
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    const child = makeCard('c', {
      parentSessionId: 'p',
      updatedAt: '2026-12-17T08:00:00.000Z',
    });
    const other = makeCard('o', {
      updatedAt: '2026-12-17T09:00:00.000Z',
    });
    function ExpandingHarness() {
      const [expanded, setExpanded] = React.useState(false);
      const rows = buildOverviewDisplayRows([parent, child, other], {
        groupByParent: true,
        expandedParentIds: expanded
          ? new Set([getSessionIdentity(parent)])
          : new Set(),
      });
      return (
        <MobileListHarness
          data={rows}
          listProps={{
            onToggleGroupExpanded: () => setExpanded((current) => !current),
          }}
        />
      );
    }
    mount(<ExpandingHarness />);
    const titles = () =>
      mobileRows().map(
        (row) =>
          q(row, '[data-web-shell-session-title]')?.textContent?.trim() ?? '',
      );
    expect(titles()).toEqual(['Session p', 'Session o']);

    act(() => {
      mobileRows()[0]!.dispatchEvent(
        new Event('pointerdown', { bubbles: true }),
      );
    });
    act(() => {
      q(
        mobileRows()[0]!,
        '[data-web-shell-overview-group-expand]',
      )!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(titles()).toEqual(['Session p', 'Session c', 'Session o']);
  });
});

describe('OverviewMobileList grouping touch targets and signal row contracts', () => {
  it('defines a 44px expand hit box with compact vertical margins and a single-line scrollable signal row in CSS', () => {
    const expand = cssRule('.groupExpandButton');
    expect(expand).toMatch(/box-sizing:\s*border-box;/);
    expect(expand).toMatch(/width:\s*44px;/);
    expect(expand).toMatch(/height:\s*44px;/);
    expect(expand).toMatch(/min-width:\s*44px;/);
    expect(expand).toMatch(/min-height:\s*44px;/);
    expect(expand).toMatch(/margin-block:\s*-12px;/);
    expect(expand).toMatch(/touch-action:\s*manipulation;/);
    expect(expand).not.toMatch(/overflow:\s*hidden/);
    expect(cssRule('.leadingSlot')).not.toMatch(/overflow:\s*hidden/);

    const signalRow = cssRule('.signalRow');
    expect(signalRow).toMatch(/flex-wrap:\s*nowrap;/);
    expect(signalRow).toMatch(/overflow-x:\s*auto;/);
    expect(signalRow).toMatch(/scrollbar-width:\s*none;/);
    expect(cssRule('.signalRow::-webkit-scrollbar')).toMatch(
      /display:\s*none;/,
    );
  });

  it('keeps child depth indentation capped at 12px and 20px through CSS and rendering', () => {
    expect(cssRule('.childDepth1')).toMatch(/padding-inline-start:\s*12px;/);
    expect(cssRule('.childDepth2')).toMatch(/padding-inline-start:\s*20px;/);
    expect(CSS).not.toContain('.childDepth3');

    const parent = makeCard('depth-parent', { label: 'Depth Parent' });
    const child = makeCard('depth-child', {
      parentSessionId: parent.sessionId,
    });
    const grandchild = makeCard('depth-grandchild', {
      parentSessionId: child.sessionId,
    });
    const greatGrandchild = makeCard('depth-great-grandchild', {
      parentSessionId: grandchild.sessionId,
    });
    const rows = buildOverviewDisplayRows(
      [parent, child, grandchild, greatGrandchild],
      {
        groupByParent: true,
        expandedParentIds: new Set([getSessionIdentity(parent)]),
      },
    );

    mount(
      <MobileListHarness
        data={rows}
        listProps={{
          onToggleGroupExpanded: vi.fn(),
        }}
      />,
    );

    const listRows = mobileRows();
    expect(listRows).toHaveLength(4);
    const depth1 = q(
      listRows[1]!,
      '[data-web-shell-overview-child-row="true"]',
    )!;
    expect(depth1.className).toContain('childDepth1');
    expect(depth1.querySelector('svg.lucide-corner-down-right')).not.toBeNull();
    const depth2 = q(
      listRows[2]!,
      '[data-web-shell-overview-child-row="true"]',
    )!;
    const depth3 = q(
      listRows[3]!,
      '[data-web-shell-overview-child-row="true"]',
    )!;
    expect(depth2.className).toContain('childDepth2');
    expect(depth3.className).toContain('childDepth2');
    expect(depth3.className).not.toContain('childDepth3');
  });

  it('renders the 44px expand control with separate expand and title click semantics', () => {
    const onOpenSession = vi.fn();
    const onToggleGroupExpanded = vi.fn();
    const parent = makeCard('expand-parent', { label: 'Expand Parent' });

    mount(
      <MobileListHarness
        data={[
          makeDisplayRow(parent, {
            isGroupParent: true,
            isExpanded: false,
            childAggregate: FULL_AGGREGATE,
            groupMembers: [parent],
          }),
        ]}
        listProps={{ onOpenSession, onToggleGroupExpanded }}
      />,
    );

    const row = mobileRows()[0]!;
    const expandBtn = q<HTMLButtonElement>(
      row,
      '[data-web-shell-overview-group-expand]',
    )!;
    expect(expandBtn.className).toContain('groupExpandButton');
    expect(expandBtn.className).toContain('size-11');
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
    expect(expandBtn.getAttribute('aria-label')).toBe(
      'Expand sub-sessions for Expand Parent',
    );

    act(() => click(expandBtn));
    expect(onToggleGroupExpanded).toHaveBeenCalledWith(
      getSessionIdentity(parent),
    );
    expect(onOpenSession).not.toHaveBeenCalled();

    act(() => click(q(row, '[data-web-shell-session-title]')!));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith(parent);

    mount(
      <MobileListHarness
        data={[
          makeDisplayRow(parent, {
            isGroupParent: true,
            isExpanded: true,
            childAggregate: FULL_AGGREGATE,
            groupMembers: [parent],
          }),
        ]}
        listProps={{ onOpenSession, onToggleGroupExpanded }}
      />,
    );
    const expandedBtn = q<HTMLButtonElement>(
      mobileRows()[0]!,
      '[data-web-shell-overview-group-expand]',
    )!;
    expect(expandedBtn.getAttribute('aria-expanded')).toBe('true');
    expect(expandedBtn.getAttribute('aria-label')).toBe(
      'Collapse sub-sessions for Expand Parent',
    );
  });

  it('renders select-group without model enabled and selects the whole group without opening the session', () => {
    const onOpenSession = vi.fn();
    let latestSelection: RowSelectionState = {};
    const parent = makeCard('select-parent', { label: 'Select Parent' });
    const child = makeCard('select-child', { label: 'Select Child' });
    const childTwo = makeCard('select-child-2', { label: 'Select Child Two' });

    mount(
      <MobileListHarness
        data={[
          makeDisplayRow(parent, {
            isGroupParent: true,
            isExpanded: false,
            groupMembers: [parent, child, childTwo],
          }),
        ]}
        onSelectionChange={(next) => {
          latestSelection = next;
        }}
        listProps={{ modelEnabled: false, onOpenSession }}
      />,
    );

    const row = mobileRows()[0]!;
    expect(q(row, '[data-web-shell-overview-mobile-model]')).toBeNull();
    expect(q(row, '[data-web-shell-overview-mobile-signals]')).not.toBeNull();
    const selectGroup = q<HTMLButtonElement>(
      row,
      `button[aria-label="Select group: ${parent.label}"]`,
    )!;
    expect(selectGroup).not.toBeNull();
    expect(selectGroup.textContent).toBe('Select group');

    act(() => click(selectGroup));
    expect(latestSelection).toEqual({
      [getSessionIdentity(parent)]: true,
      [getSessionIdentity(child)]: true,
      [getSessionIdentity(childTwo)]: true,
    });
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('shows all non-zero mobile aggregate categories in a nowrap container including when collapsed', () => {
    const t = getTranslator('en');
    const parent = makeCard('agg-parent', { label: 'Aggregate Parent' });
    const children = [
      makeCard('agg-attention-1', {
        parentSessionId: parent.sessionId,
        status: 'needsApproval' as SessionCardStatus,
      }),
      makeCard('agg-attention-2', {
        parentSessionId: parent.sessionId,
        status: 'askUserQuestion' as SessionCardStatus,
      }),
      makeCard('agg-error', {
        parentSessionId: parent.sessionId,
        status: 'error' as SessionCardStatus,
      }),
      makeCard('agg-running', {
        parentSessionId: parent.sessionId,
        status: 'running' as SessionCardStatus,
      }),
      makeCard('agg-background', {
        parentSessionId: parent.sessionId,
        hasRunningBackgroundTasks: true,
      }),
      makeCard('agg-pr', {
        parentSessionId: parent.sessionId,
        hasPrNeedsAction: true,
      }),
      makeCard('agg-plain', { parentSessionId: parent.sessionId }),
    ];

    const collapsedRows = buildOverviewDisplayRows([parent, ...children], {
      groupByParent: true,
      expandedParentIds: new Set(),
    });
    mount(<MobileListHarness data={collapsedRows} />);

    expect(mobileRows()).toHaveLength(1);
    const row = mobileRows()[0]!;
    const signals = q(row, '[data-web-shell-overview-mobile-signals]')!;
    expect(signals).not.toBeNull();
    const badges = q(signals, '[data-web-shell-overview-mobile-child-alerts]')!;
    expect(badges.className).toContain('flex-nowrap');
    expect(badges.className).not.toMatch(/\bflex-wrap\b/);
    expect(badges.getAttribute('title')).toBe(
      [
        t('sessionsOverview.childCount', { count: 7 }),
        t('sessionsOverview.groupBlockedCount', { count: 4 }),
        t('sessionsOverview.childAttentionCount', { count: 2 }),
        t('sessionsOverview.childErrorCount', { count: 1 }),
        t('sessionsOverview.childRunningCount', { count: 1 }),
        t('sessionsOverview.childBackgroundCount', { count: 1 }),
        t('sessionsOverview.childPrAttentionCount', { count: 1 }),
      ].join(' · '),
    );
    const pills = Array.from(badges.children).map((pill) => pill.textContent);
    expect(pills).toEqual([
      '7 sub-sessions',
      '4 blocked',
      '2 waiting',
      '1 error',
      '1 running',
      '1 background',
      '1 PR alert',
    ]);
  });

  it('keeps desktop group badges on the existing desktop container contract', () => {
    mount(
      <I18nProvider language="en">
        <OverviewGroupBadges
          aggregate={FULL_AGGREGATE}
          t={getTranslator('en')}
        />
      </I18nProvider>,
    );
    const desktop = q(container!, '[data-web-shell-overview-child-alerts]')!;
    expect(desktop).not.toBeNull();
    expect(desktop.className).toContain('desktopGroupBadges');
    expect(desktop.className).toContain('shrink-0');
    expect(desktop.className).not.toContain('flex-nowrap');
    expect(
      desktop.getAttribute('data-web-shell-overview-mobile-child-alerts'),
    ).toBeNull();
    expect(desktop.getAttribute('title')).toBeNull();
    expect(
      q(desktop, '[data-web-shell-overview-child-count]')?.getAttribute(
        'data-web-shell-overview-child-count',
      ),
    ).toBe('7');
    expect(
      q(desktop, '[data-web-shell-overview-child-attention]')?.getAttribute(
        'data-web-shell-overview-child-attention',
      ),
    ).toBe('2');
    expect(
      q(desktop, '[data-web-shell-overview-child-errors]')?.getAttribute(
        'data-web-shell-overview-child-errors',
      ),
    ).toBe('1');
    expect(
      q(desktop, '[data-web-shell-overview-child-running]')?.getAttribute(
        'data-web-shell-overview-child-running',
      ),
    ).toBe('2');
    expect(
      q(desktop, '[data-web-shell-overview-child-background]')?.getAttribute(
        'data-web-shell-overview-child-background',
      ),
    ).toBe('3');
    expect(
      q(desktop, '[data-web-shell-overview-child-pr-alerts]')?.getAttribute(
        'data-web-shell-overview-child-pr-alerts',
      ),
    ).toBe('4');
  });

  it('localizes the mobile aggregate title through existing overview messages', () => {
    for (const language of [
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
      'ja',
    ] as const) {
      const t = getTranslator(language);
      mount(
        <I18nProvider language={language}>
          <OverviewGroupBadges aggregate={FULL_AGGREGATE} t={t} mobile />
        </I18nProvider>,
      );
      const badges = q(
        container!,
        '[data-web-shell-overview-mobile-child-alerts]',
      )!;
      expect(badges.getAttribute('title')).toContain(
        t('sessionsOverview.childCount', { count: 7 }),
      );
      expect(badges.getAttribute('title')).toContain(
        t('sessionsOverview.childPrAttentionCount', { count: 4 }),
      );
    }
  });

  it('opens a diamond from the group pill without expanding, selecting or consuming the mobile limit', async () => {
    const stackChain = ['base', 'left', 'right', 'join'];
    const cards = stackChain.map((id, i) =>
      makeCard(id, {
        label: id,
        stack: {
          stackChain,
          stackSize: 4,
          stackPosition: i + 1,
          stackMembers: [],
          upstreamSessionIds: [[], ['base'], ['base'], ['left', 'right']][i]!,
          downstreamSessionIds: [['left', 'right'], ['join'], ['join'], []][i]!,
        },
      }),
    );
    const onOpenSession = vi.fn();
    const onSelectionChange = vi.fn();
    const onToggleGroupExpanded = vi.fn();
    const data = buildOverviewDisplayRows([...cards, makeCard('solo')], {
      groupByParent: false,
      groupByStack: true,
      expandedParentIds: new Set([getSessionIdentity(cards[0]!)]),
    });
    mount(
      <MobileListHarness
        data={data}
        onSelectionChange={onSelectionChange}
        listProps={{
          cardsById: new Map(cards.map((card) => [card.sessionId, card])),
          visibleLimit: 2,
          onOpenSession,
          onToggleGroupExpanded,
        }}
      />,
    );
    expect(mobileRows()).toHaveLength(2);
    await act(async () => {
      click(q(mobileRows()[0]!, '[data-web-shell-overview-stack]')!);
    });
    const details = q(portalRoot!, '[data-web-shell-overview-stack-details]')!;
    expect(details.textContent).toContain('Downstream: left · right');
    expect(details.textContent).toContain('Upstream: left · right');
    expect(details.querySelectorAll('li')).toHaveLength(4);
    expect(mobileRows()).toHaveLength(2);
    act(() => click(q(details, '[aria-label="Open stacked session: join"]')!));
    expect(onOpenSession).toHaveBeenCalledWith(cards[3]);
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(onToggleGroupExpanded).not.toHaveBeenCalled();
  });

  it('routes only the selected delivery binding to its own workspace console', async () => {
    const url = 'https://example.invalid/org/repo/pull/42';
    const openConsole = vi.fn();
    const external = vi.spyOn(window, 'open').mockReturnValue(null);
    const root = makeCard('root', {
      stack: {
        stackPosition: 1,
        stackSize: 2,
        stackChain: ['root', 'leaf'],
        stackMembers: [],
        upstreamSessionIds: [],
        downstreamSessionIds: ['leaf'],
      },
    });
    const leaf = makeCard('leaf', {
      workspaceCwd: '/other',
      prs: [
        {
          url: 'https://example.invalid/org/repo/PULL/42/checks?tab=private#ci',
          number: 42,
          role: 'fix',
        },
        { url, number: 55 },
        { url: 'javascript:void(0)', number: 1 },
      ],
    });
    mount(
      <PrConsoleOpenerContext.Provider value={openConsole}>
        <MobileListHarness
          data={[
            {
              card: root,
              depth: 0,
              isGroupParent: true,
              groupKind: 'stack',
              isExpanded: false,
              isOrphanChild: false,
              groupMembers: [root, leaf],
            },
          ]}
          listProps={{ cardsById: new Map() }}
        />
      </PrConsoleOpenerContext.Provider>,
    );
    await act(async () => {
      click(q(mobileRows()[0]!, '[data-web-shell-overview-stack]')!);
    });
    const details = q(portalRoot!, '[data-web-shell-overview-stack-details]')!;
    expect(details.querySelectorAll('[aria-label^="Open PR"]')).toHaveLength(1);
    act(() => click(q(details, '[aria-label="Open PR #42"]')!));
    expect(openConsole).toHaveBeenCalledWith({
      url,
      number: 42,
      workspaceCwd: '/other',
    });
    expect(details.isConnected).toBe(false);
    expect(external).not.toHaveBeenCalled();
    openConsole.mockReturnValue(false);
    await act(async () => {
      click(q(mobileRows()[0]!, '[data-web-shell-overview-stack]')!);
    });
    act(() => click(q(portalRoot!, '[aria-label="Open PR #42"]')!));
    expect(external).toHaveBeenCalledTimes(1);
    expect(external).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
    external.mockRestore();
  });

  it('renders stack pills, impact signals, and stack-group badges on mobile rows', () => {
    const stackChain = ['stack-a', 'stack-b', 'stack-c'];
    const root = makeCard('stack-a', {
      label: 'Stack root',
      status: 'needsApproval',
      stack: {
        upstreamSessionIds: [],
        downstreamSessionIds: ['stack-b', 'stack-c'],
        stackPosition: 1,
        stackSize: 3,
        stackChain,
      },
      stackImpact: { blockedUpstreamCount: 0, downstreamCount: 2 },
    });
    const middle = makeCard('stack-b', {
      label: 'Stack middle',
      stack: {
        upstreamSessionIds: ['stack-a'],
        downstreamSessionIds: ['stack-c'],
        stackPosition: 2,
        stackSize: 3,
        stackChain,
      },
      stackImpact: { blockedUpstreamCount: 1, downstreamCount: 0 },
    });
    const leaf = makeCard('stack-c', {
      label: 'Stack leaf',
      stack: {
        upstreamSessionIds: ['stack-b'],
        downstreamSessionIds: [],
        stackPosition: 3,
        stackSize: 3,
        stackChain,
      },
      stackImpact: { blockedUpstreamCount: 1, downstreamCount: 0 },
    });
    const cards = [root, middle, leaf];
    const cardsById = new Map(cards.map((card) => [card.sessionId, card]));

    mount(
      <MobileListHarness
        data={buildOverviewDisplayRows(cards, {
          groupByParent: false,
          groupByStack: false,
          expandedParentIds: new Set(),
        })}
        listProps={{ cardsById }}
      />,
    );
    const flatRows = mobileRows();
    expect(flatRows).toHaveLength(3);
    expect(
      q(flatRows[0]!, '[data-web-shell-overview-stack="1/3"]'),
    ).not.toBeNull();
    expect(
      q(flatRows[0]!, '[data-web-shell-overview-downstream-impact="2"]'),
    ).not.toBeNull();
    expect(
      q(flatRows[0]!, '[data-web-shell-overview-waiting-upstream]'),
    ).toBeNull();
    expect(
      q(flatRows[1]!, '[data-web-shell-overview-waiting-upstream="1"]'),
    ).not.toBeNull();
    expect(
      q(flatRows[1]!, '[data-web-shell-overview-downstream-impact]'),
    ).toBeNull();

    mount(
      <MobileListHarness
        data={buildOverviewDisplayRows(cards, {
          groupByParent: false,
          groupByStack: true,
          expandedParentIds: new Set(),
        })}
        listProps={{ cardsById }}
      />,
    );
    expect(mobileRows()).toHaveLength(1);
    const groupRow = mobileRows()[0]!;
    const groupBadges = q(
      groupRow,
      '[data-web-shell-overview-mobile-child-alerts]',
    )!;
    expect(groupBadges.textContent).toContain('3 stacked sessions');
    expect(groupBadges.getAttribute('title')).toContain('3 stacked sessions');
    expect(
      q(groupRow, '[data-web-shell-overview-downstream-impact]'),
    ).toBeNull();
    expect(q(groupRow, '[data-web-shell-overview-stack="1/3"]')).not.toBeNull();
  });
});
