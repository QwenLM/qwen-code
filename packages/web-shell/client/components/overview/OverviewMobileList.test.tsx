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
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonCapabilities,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  getSessionIdentity,
  type OverviewDisplayRow,
  type SessionCard,
} from './overview-model';
import type { ModelRow } from './overview-model-switch';
import {
  OverviewMobileList,
  type OverviewMobileListProps,
} from './OverviewMobileList';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.PointerEvent ??= MouseEvent as typeof PointerEvent;
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.setPointerCapture ??= () => {};
Element.prototype.releasePointerCapture ??= () => {};

let connectionState: {
  sessionId?: string;
  clientId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));

const noopAsync = () => vi.fn(async () => {});
const emptyExport = {
  content: '<html></html>',
  filename: 'session.html',
  mimeType: 'text/html',
  format: 'html',
};

function createWorkspaceActions() {
  return {
    deleteSession: vi.fn(async () => true),
    archiveSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => ({ displayName: 'Renamed' })),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(async () => emptyExport),
    restoreWorktreeSession: vi.fn(),
    cancel: noopAsync(),
    releaseSession: noopAsync(),
  };
}

function createWorkspaceByCwdHandle() {
  return {
    updateSessionMetadata: vi.fn(async () => ({ displayName: 'Renamed' })),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(async () => emptyExport),
    archiveSessions: vi.fn(async () => ({ archived: [] })),
    deleteSessions: vi.fn(async () => ({ deleted: [] })),
    cancel: noopAsync(),
    closeSession: noopAsync(),
  };
}

function createWorkspaceClient(
  handle: ReturnType<typeof createWorkspaceByCwdHandle>,
) {
  return {
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    workspaceByCwd: vi.fn(() => handle),
    archiveSessionsData: vi.fn(async () => ({ archived: [] })),
    deleteSessionsData: vi.fn(async () => ({ deleted: [] })),
    listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
    renameStandaloneSession: vi.fn(async () => ({ displayName: 'Renamed' })),
    exportStandaloneSession: vi.fn(async () => emptyExport),
    archiveStandaloneSessions: vi.fn(async () => ({ archived: [] })),
    deleteStandaloneSessions: vi.fn(async () => ({ deleted: [] })),
    detachSession: noopAsync(),
    updateSessionMetadata: vi.fn(async () => ({})),
    cancel: noopAsync(),
    closeSession: noopAsync(),
    getSessionModelState: vi.fn(async () => null),
  };
}

let workspaceActions = createWorkspaceActions();
let workspaceByCwdHandle = createWorkspaceByCwdHandle();
let workspaceClient = createWorkspaceClient(workspaceByCwdHandle);

const emptyStatusReport = { full: { sessions: [] } };
const emptyLiveState = new Map();

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({ report: emptyStatusReport, reload: statusReload }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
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

type MatchMediaListener = (event: MediaQueryListEvent) => void;

function installMatchMediaMock(initialMobile: boolean) {
  let mobileMatches = initialMobile;
  const listeners = new Map<string, Set<MatchMediaListener>>();
  const original = window.matchMedia;
  const mockMatchMedia = vi.fn((query: string): MediaQueryList => {
    const queryListeners = listeners.get(query) ?? new Set();
    listeners.set(query, queryListeners);
    return {
      get matches() {
        return query === '(max-width: 767px)' ? mobileMatches : false;
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, fn: EventListenerOrEventListenerObject) => {
        if (typeof fn === 'function')
          queryListeners.add(fn as MatchMediaListener);
      },
      removeEventListener: (
        _: string,
        fn: EventListenerOrEventListenerObject,
      ) => {
        if (typeof fn === 'function')
          queryListeners.delete(fn as MatchMediaListener);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    } as MediaQueryList;
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: mockMatchMedia,
  });
  return {
    setMobile(matches: boolean) {
      mobileMatches = matches;
      for (const fn of listeners.get('(max-width: 767px)') ?? []) {
        fn({ matches, media: '(max-width: 767px)' } as MediaQueryListEvent);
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
    sortKey: Date.parse('2026-12-17T09:00:00.000Z'),
    isCurrent: false,
    isLive: false,
    hasActivePrompt: false,
    pendingPromptCount: 0,
    hasRunningBackgroundTasks: false,
    clientCount: 0,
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
    ...overrides,
  };
}

function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    updatedAt: '2026-12-17T09:00:00.000Z',
    ...extra,
  };
}

let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
let root: Root | null = null;
let matchMediaController: ReturnType<typeof installMatchMediaMock> | null =
  null;

const flushTimers = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

const flushAsync = () =>
  act(async () => {
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });

const click = (el: Element) =>
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );

const q = <T extends Element = HTMLElement>(parent: ParentNode, sel: string) =>
  parent.querySelector<T>(sel);

const findButton = (parent: ParentNode, label: string) =>
  Array.from(parent.querySelectorAll<HTMLButtonElement>('button')).find(
    (btn) => btn.textContent?.trim() === label,
  )!;

const mobileList = () => q(container!, '[data-web-shell-overview-mobile-list]');
const mobileRows = () =>
  Array.from(
    container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
  );
const actionSheet = () =>
  q(portalRoot!, '[data-web-shell-overview-mobile-action-sheet]');
const detailsDrawer = () =>
  q(portalRoot!, '[data-web-shell-overview-mobile-details-sheet]');

const dummyColumns: ColumnDef<OverviewDisplayRow>[] = [
  { id: 'title', accessorFn: (row) => row.card.label },
];

const defaultWorkspaces = [
  { cwd: '/ws-primary', primary: true, trusted: true },
  { cwd: '/ws-secondary', primary: false, trusted: true },
];

function createDefaultListProps(): Omit<OverviewMobileListProps, 'table'> {
  return {
    emptyContent: <span>No matching sessions</span>,
    activeIdentity: null,
    registeredWorkspaces: defaultWorkspaces,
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
    canArchiveCard: (card) => card.status === 'idle' && !card.isCurrent,
    canDeleteCard: (card) => card.status === 'idle' && !card.isCurrent,
    canCancelCard: (card) =>
      card.status === 'running' ||
      card.status === 'needsApproval' ||
      card.status === 'askUserQuestion',
    canReleaseCard: (card) =>
      card.status === 'idle' && card.isLive && !card.isCurrent,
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
      workspaceLabel:
        card.sourceType === 'standalone' ? 'No workspace' : undefined,
      readOnly: false,
      label: card.label,
      time: 'just now',
      completedUnread: false,
    }),
  };
}

function MobileListHarness({
  data,
  onSelectionChange,
  language = 'en',
  listProps = {},
}: {
  data: OverviewDisplayRow[];
  onSelectionChange?: (selection: RowSelectionState) => void;
  language?: WebShellLanguage;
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
      <I18nProvider language={language}>
        <OverviewMobileList
          table={table}
          {...createDefaultListProps()}
          {...listProps}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>
  );
}

function mount(element: React.ReactElement): void {
  act(() => {
    root!.render(element);
  });
}

beforeEach(() => {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  window.localStorage.clear();
  connectionState = {
    sessionId: 'current-idle',
    clientId: 'cli-1',
    workspaceCwd: '/ws-primary',
    capabilities: {
      features: [
        'session_archive',
        'session_export',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        STANDALONE_SESSIONS_CAPABILITY,
      ],
      workspaceCwd: '/ws-primary',
      workspaces: [
        { cwd: '/ws-primary', primary: true, trusted: true },
        { cwd: '/ws-trusted', primary: false, trusted: true },
      ],
    },
  };
  sessionsState = { sessions: [], loading: false };
  sessionCatalogController.refreshWorkspace.mockReset();
  sessionsReload.mockClear();
  statusReload.mockClear();
  workspaceActions = createWorkspaceActions();
  workspaceByCwdHandle = createWorkspaceByCwdHandle();
  workspaceClient = createWorkspaceClient(workspaceByCwdHandle);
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
  matchMediaController?.restore();
  matchMediaController = null;
});

describe('OverviewMobileList component', () => {
  it('renders ordinary idle sessions in 2 lines without Row 3 or status cue, and shows standalone label and PR priority', () => {
    const idleCard = makeCard('idle-1', {
      label: 'Ordinary Idle Session',
      gitBranch: 'feat/compact-list',
      prs: [
        {
          number: 20999,
          url: 'https://github.com/QwenLM/qwen-code/pull/20999',
          state: 'open',
        },
      ],
    });
    const standaloneCard = makeCard('standalone-1', {
      label: 'Standalone Note',
      workspaceCwd: '/internal/live',
      sourceType: 'standalone',
      isCurrent: true,
    });

    mount(
      <MobileListHarness
        data={[makeDisplayRow(idleCard), makeDisplayRow(standaloneCard)]}
        listProps={{ activeIdentity: getSessionIdentity(idleCard) }}
      />,
    );

    const listRows = mobileRows();
    expect(listRows).toHaveLength(2);

    const idleRow = listRows[0]!;
    expect(idleRow.getAttribute('data-active')).toBe('true');
    const titleBtn = q(idleRow, '[data-web-shell-session-title]');
    expect(titleBtn?.textContent).toBe('Ordinary Idle Session');
    expect(titleBtn?.getAttribute('aria-current')).toBe('true');
    expect(q(idleRow, '[data-web-shell-session-status-cue]')).toBeNull();
    expect(q(idleRow, '[data-web-shell-overview-mobile-signals]')).toBeNull();
    expect(q(idleRow, '[data-web-shell-session-workspace]')?.textContent).toBe(
      'ws-primary',
    );
    expect(q(idleRow, '[data-web-shell-pr-badge]')?.textContent).toContain(
      '#20999',
    );
    expect(q(idleRow, '[data-web-shell-session-git]')?.textContent).toBe(
      'feat/compact-list',
    );
    expect(q(idleRow, '[data-web-shell-overview-mobile-model]')).toBeNull();
    expect(
      q(idleRow, '[data-web-shell-overview-mobile-time]')?.textContent,
    ).not.toBe('');

    const standaloneRow = listRows[1]!;
    expect(
      q(standaloneRow, '[data-web-shell-session-workspace]')?.textContent,
    ).toBe('No workspace');
    expect(standaloneRow.textContent).toContain('Current');
    expect(
      q(standaloneRow, '[data-web-shell-overview-mobile-signals]'),
    ).toBeNull();
  });

  it('shows a decorative running ring only on the active mobile row', () => {
    const active = makeCard('active', {
      status: 'running',
      hasActivePrompt: true,
    });
    const idle = makeCard('idle', { status: 'idle' });
    mount(
      <MobileListHarness
        data={[makeDisplayRow(active), makeDisplayRow(idle)]}
      />,
    );
    const [runningRow, idleRow] = mobileRows();
    const cue = q(runningRow!, '[data-web-shell-session-status-cue="running"]');
    expect(cue?.getAttribute('title')).toBe('Running');
    const ring = cue?.querySelector('svg[aria-hidden="true"]');
    expect(ring?.querySelector('circle[stroke-opacity]')).toBeTruthy();
    expect(ring?.classList.contains('motion-reduce:animate-none')).toBe(true);
    expect(q(idleRow!, '[data-web-shell-session-status-cue]')).toBeNull();
  });

  it('keeps the mobile cue and status in sync across retry and approval', () => {
    const retryStatus = {
      attempt: 3,
      maxRetries: 10,
      delayMs: 60_000,
      retryAt: 1_800_000_000_000,
      statusCode: 503,
    };
    const render = (state: Partial<SessionCard>) => {
      const card = makeCard('active', { hasActivePrompt: true, ...state });
      mount(<MobileListHarness data={[makeDisplayRow(card)]} />);
      const row = mobileRows()[0]!;
      return {
        cue: q(row, '[data-web-shell-session-status-cue]')!,
        pill: q(row, '[data-web-shell-overview-mobile-status]')!,
      };
    };
    const { cue, pill } = render({ status: 'running', retryStatus });
    expect(cue.getAttribute('data-web-shell-session-status-cue')).toBe(
      'retrying',
    );
    expect(cue.title).toBe('Retrying (3/10 · 503)');
    expect(cue.querySelector('span[aria-hidden="true"]')).toBeTruthy();
    expect(cue.querySelector('svg')).toBeNull();
    expect(pill.getAttribute('data-web-shell-session-status')).toBe('retrying');
    expect(pill.getAttribute('data-web-shell-overview-mobile-status')).toBe(
      'retrying',
    );
    expect(pill.textContent).toBe('Retrying');
    expect(pill.title).toBe('Retrying (3/10 · 503)');

    const approval = render({ status: 'needsApproval', retryStatus });
    expect(approval.cue.title).toBe('Needs approval');
    expect(approval.pill.textContent).toBe('Needs approval');

    const resumed = render({ status: 'running' });
    expect(
      resumed.cue.querySelector('svg circle[stroke-opacity]'),
    ).toBeTruthy();
    expect(resumed.pill.textContent).toBe('Running');
  });

  it('renders Row 3 on demand for non-idle status, queued, background, PR summary, child aggregate, worktree restore, and model select-group', () => {
    const onOpenSession = vi.fn();
    const onToggleGroupExpanded = vi.fn();
    const onRestoreWorktree = vi.fn();
    let latestSelection: RowSelectionState = {};

    const parentCard = makeCard('parent-1', {
      label: 'Approval Parent',
      status: 'needsApproval',
      pendingPromptCount: 2,
      hasRunningBackgroundTasks: true,
      prSummary: { kind: 'failingCi', count: 2 },
      worktree: {
        slug: 'wt-1',
        branch: 'feat/wt-1',
        worktreeRemoved: true,
        canRestore: true,
      },
    });
    const childCard = makeCard('child-1', {
      label: 'Child Running',
      status: 'running',
    });
    const deepChildCard = makeCard('child-2', {
      label: 'Orphan Error',
      status: 'error',
    });

    const modelRows = new Map<string, ModelRow>([
      [
        getSessionIdentity(parentCard),
        {
          card: parentCard,
          routes: [],
          status: 'ready',
          current: { model: 'qwen3-coder', channel: 'dashscope' },
        },
      ],
    ]);

    mount(
      <MobileListHarness
        data={[
          makeDisplayRow(parentCard, {
            isGroupParent: true,
            isExpanded: false,
            childAggregate: {
              total: 2,
              attention: 0,
              error: 1,
              running: 1,
              background: 0,
              prAttention: 0,
            },
            groupMembers: [parentCard, childCard],
          }),
          makeDisplayRow(childCard, { depth: 1 }),
          makeDisplayRow(deepChildCard, { depth: 2, isOrphanChild: true }),
        ]}
        onSelectionChange={(next) => {
          latestSelection = next;
        }}
        listProps={{
          modelEnabled: true,
          modelRows,
          onOpenSession,
          onToggleGroupExpanded,
          onRestoreWorktree,
        }}
      />,
    );

    const listRows = mobileRows();
    const parentRow = listRows[0]!;
    const cue = q(
      parentRow,
      '[data-web-shell-session-status-cue="needsApproval"]',
    );
    expect(cue?.getAttribute('title')).toBe('Needs approval');
    expect(
      q(parentRow, '[data-web-shell-overview-mobile-model]')?.textContent,
    ).toBe('qwen3-coder');

    const signals = q(parentRow, '[data-web-shell-overview-mobile-signals]')!;
    expect(signals).not.toBeNull();
    expect(
      q(signals, '[data-web-shell-overview-mobile-status]')?.textContent,
    ).toBe('Needs approval');
    expect(
      q(signals, '[data-web-shell-overview-mobile-queued]')?.textContent,
    ).toContain('+2');
    expect(
      q(signals, '[data-web-shell-overview-mobile-background]'),
    ).not.toBeNull();
    expect(
      q(signals, '[data-web-shell-overview-mobile-pr="failingCi"]'),
    ).not.toBeNull();
    expect(
      q(signals, '[data-web-shell-overview-mobile-child-alerts]'),
    ).not.toBeNull();

    const expandBtn = q(parentRow, '[data-web-shell-overview-group-expand]')!;
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
    act(() => click(expandBtn));
    expect(onToggleGroupExpanded).toHaveBeenCalledWith(
      getSessionIdentity(parentCard),
    );
    expect(onOpenSession).not.toHaveBeenCalled();

    act(() =>
      click(q(parentRow, '[data-web-shell-session-restore-worktree]')!),
    );
    expect(onRestoreWorktree).toHaveBeenCalledWith(parentCard);
    expect(onOpenSession).not.toHaveBeenCalled();

    act(() =>
      click(
        q(parentRow, `button[aria-label="Select group: ${parentCard.label}"]`)!,
      ),
    );
    expect(latestSelection).toEqual({
      [getSessionIdentity(parentCard)]: true,
      [getSessionIdentity(childCard)]: true,
    });
    expect(onOpenSession).not.toHaveBeenCalled();

    expect(
      q(listRows[1]!, '[data-web-shell-overview-child-row="true"]')!.className,
    ).toContain('childDepth1');
    expect(
      q(listRows[2]!, '[data-web-shell-overview-child-row="true"]')!.className,
    ).toContain('childDepth2');
    expect(
      q(listRows[2]!, '[data-web-shell-overview-orphan-child]'),
    ).not.toBeNull();
    expect(
      q(listRows[2]!, '[data-web-shell-session-status-cue="error"]'),
    ).not.toBeNull();
  });

  it('dynamically updates action menu eligibility, preserves disabled stop/release reasons, opens details drawer, and separates destructive delete', async () => {
    const onOpenSession = vi.fn();
    const onRequestDelete = vi.fn();
    const ambiguousRunning = makeCard('run-1', {
      label: 'Active Task',
      status: 'running',
      hasActivePrompt: true,
      isLive: true,
      gitBranch: 'feat/running',
    });
    const commonProps: Partial<Omit<OverviewMobileListProps, 'table'>> = {
      onOpenSession,
      onRequestDelete,
      isAmbiguousLiveCard: (card) => card.sessionId === 'run-1',
      canCancelCard: (card) => card.sessionId !== 'run-1',
    };

    mount(
      <MobileListHarness
        data={[makeDisplayRow(ambiguousRunning)]}
        listProps={commonProps}
      />,
    );

    const moreBtn = q<HTMLButtonElement>(
      container!,
      '[data-web-shell-overview-row-actions]',
    )!;
    act(() => click(moreBtn));
    expect(onOpenSession).not.toHaveBeenCalled();

    const sheet = actionSheet()!;
    expect(sheet.textContent).toContain('Active Task');
    expect(sheet.textContent).toContain('ws-primary · feat/running');

    const stopBtn = q<HTMLButtonElement>(
      sheet,
      '[data-web-shell-session-stop]',
    )!;
    expect(stopBtn.disabled).toBe(true);
    expect(stopBtn.title).toContain('same ID');
    expect(
      q(stopBtn, '[data-web-shell-action-disabled-reason]')?.textContent,
    ).toContain('same ID');
    expect(sheet.textContent).not.toContain('Archive');
    expect(sheet.textContent).not.toContain('Delete');

    // Live update: session settles to idle live session -> Stop disappears, Release + Archive + destructive Delete appear.
    const settledIdle = makeCard('run-1', {
      label: 'Active Task',
      status: 'idle',
      hasActivePrompt: false,
      isLive: true,
      gitBranch: 'feat/running',
    });
    mount(
      <MobileListHarness
        data={[makeDisplayRow(settledIdle)]}
        listProps={{
          ...commonProps,
          isAmbiguousLiveCard: () => false,
          canReleaseCard: () => true,
        }}
      />,
    );

    expect(q(sheet, '[data-web-shell-session-stop]')).toBeNull();
    expect(q(sheet, '[data-web-shell-session-release]')).not.toBeNull();
    expect(q(sheet, '[role="separator"]')).not.toBeNull();
    expect(sheet.textContent).toContain('Archive');
    expect(sheet.textContent).toContain('Delete');

    // Session details closes Action Menu and opens Details Drawer embedding SessionDetailsContent.
    act(() => click(q(sheet, '[data-web-shell-session-details]')!));
    await flushTimers();

    expect(actionSheet()).toBeNull();
    const detailsSheet = detailsDrawer()!;
    expect(detailsSheet.textContent).toContain('Active Task');
    expect(q(detailsSheet, '[data-web-shell-session-id]')?.textContent).toBe(
      'run-1',
    );

    act(() => click(q(detailsSheet, 'button[aria-label="close"]')!));
    await flushTimers();
    expect(detailsDrawer()).toBeNull();
    expect(document.activeElement).toBe(moreBtn);

    act(() => click(moreBtn));
    act(() => click(findButton(actionSheet()!, 'Delete')));
    await flushTimers();
    expect(onRequestDelete).toHaveBeenCalledWith(settledIdle);
  });

  it('hides Bind PR for standalone sessions and renders emptyContent directly when there are no rows', () => {
    const standalone = makeCard('st-1', {
      label: 'Standalone Chat',
      workspaceCwd: '/internal/live',
      sourceType: 'standalone',
    });
    mount(<MobileListHarness data={[makeDisplayRow(standalone)]} />);
    act(() => click(q(container!, '[data-web-shell-overview-row-actions]')!));
    expect(actionSheet()!.textContent).toContain('Rename');
    expect(actionSheet()!.textContent).not.toContain('Bind PR');

    mount(
      <MobileListHarness
        data={[]}
        listProps={{ emptyContent: <span>Empty state text</span> }}
      />,
    );
    expect(mobileList()?.textContent).toContain('Empty state text');
    expect(mobileRows()).toHaveLength(0);
  });

  it('supports inline rename submit, Escape cancel, and blur cancel without opening the row', () => {
    const onOpenSession = vi.fn();
    const onSaveRename = vi.fn();
    const onCancelRename = vi.fn();
    const card = makeCard('ren-1', { label: 'Original Title' });

    mount(
      <MobileListHarness
        data={[makeDisplayRow(card)]}
        listProps={{
          editingIdentity: getSessionIdentity(card),
          editingName: 'Draft Title',
          onOpenSession,
          onSaveRename,
          onCancelRename,
        }}
      />,
    );

    const input = q<HTMLInputElement>(
      container!,
      'input[aria-label="Rename: Original Title"]',
    )!;
    expect(input.value).toBe('Draft Title');

    act(() => click(q(container!, '[data-web-shell-overview-mobile-row]')!));
    expect(onOpenSession).not.toHaveBeenCalled();

    act(() => {
      input.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(onSaveRename).toHaveBeenCalledTimes(1);

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onCancelRename).toHaveBeenCalledTimes(1);

    act(() => {
      input.focus();
      input.blur();
    });
    expect(onCancelRename).toHaveBeenCalledTimes(2);
  });

  it('opens a session on row or title click and renders localized zh-CN labels in list and action menu', () => {
    const onOpenSession = vi.fn();
    const idleCard = makeCard('zh-idle', {
      label: '中文测试会话',
      workspaceCwd: '/internal/live',
      sourceType: 'standalone',
    });

    mount(
      <MobileListHarness
        data={[makeDisplayRow(idleCard)]}
        language="zh-CN"
        listProps={{ onOpenSession }}
      />,
    );

    const row = mobileRows()[0]!;
    expect(row.textContent).toContain('无工作区');
    act(() => click(row));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenLastCalledWith(idleCard);

    act(() => click(q(row, '[data-web-shell-session-title]')!));
    expect(onOpenSession).toHaveBeenCalledTimes(2);

    act(() => click(q(row, '[data-web-shell-overview-row-actions]')!));
    expect(onOpenSession).toHaveBeenCalledTimes(2);
    const sheet = actionSheet()!;
    expect(sheet.textContent).toContain('会话详情');
    expect(sheet.textContent).toContain('重命名');
    expect(sheet.textContent).toContain('删除');
  });

  it('enforces 16px rename input font floor, 44px touch targets, safe-area drawer padding, and scaled >=12px typography in CSS', () => {
    const css = readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        'OverviewMobileList.module.css',
      ),
      'utf8',
    );

    expect(css).toMatch(/\.renameInput[\s\S]*?font-size:\s*max\(16px,/);
    expect(css).toMatch(
      /\.moreButton[\s\S]*?min-width:\s*44px;[\s\S]*?min-height:\s*44px;/,
    );
    expect(css).toMatch(/\.sheetActionButton[\s\S]*?min-height:\s*44px;/);
    expect(css).toMatch(
      /\.sheetContent[\s\S]*?padding-bottom:\s*max\(12px,\s*env\(safe-area-inset-bottom\)\);/,
    );
    // WebKit ignores -webkit-line-clamp on <button>; clamp on an inner span.
    expect(css).toMatch(/\.titleText\s*\{[^}]*-webkit-line-clamp:\s*2;/);
    expect(css).not.toMatch(/\.titleButton\s*\{[^}]*-webkit-line-clamp/);
    const fontSizeDecls = Array.from(css.matchAll(/font-size:\s*([^;]+);/g));
    expect(fontSizeDecls.length).toBeGreaterThan(0);
    for (const [, value] of fontSizeDecls) {
      expect(value).toContain('--web-shell-font-scale');
      for (const [, px] of value!.matchAll(/(\d+(?:\.\d+)?)px/g)) {
        expect(Number(px)).toBeGreaterThanOrEqual(12);
      }
    }
  });
});

function renderPanel(onOpenSession = vi.fn()): ReturnType<typeof vi.fn> {
  mount(
    <WebShellPortalRootContext.Provider value={portalRoot!}>
      <I18nProvider language="en">
        <SessionOverviewPanel onOpenSession={onOpenSession} />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );
  return onOpenSession;
}

describe('SessionOverviewPanel < 768px mobile list integration', () => {
  it.each([false, undefined, true])(
    'shows background work with hasActivePrompt=%s in details',
    async (hasActivePrompt) => {
      matchMediaController = installMatchMediaMock(true);
      sessionsState = {
        loading: false,
        sessions: [
          makeSession('sess-bg-only', {
            displayName: 'Background Only Session',
            hasActivePrompt,
            hasRunningBackgroundTasks: true,
            activeWorkState: 'active',
            lastUserPromptAt: '2026-12-17T09:00:00.000Z',
            clientCount: 1,
          }),
        ],
      };

      renderPanel();
      await flushAsync();

      const row = mobileRows().find((candidate) =>
        candidate.textContent?.includes('Background Only Session'),
      )!;
      expect(row).toBeDefined();
      act(() => click(q(row, '[data-web-shell-overview-row-actions]')!));
      const sheet = actionSheet()!;
      expect(q(sheet, '[data-web-shell-session-details]')).not.toBeNull();
      act(() => click(q(sheet, '[data-web-shell-session-details]')!));
      await flushTimers();

      const drawer = detailsDrawer()!;
      expect(drawer).not.toBeNull();
      expect(drawer.textContent).toContain('Background tasks running');
      expect(drawer.textContent?.includes('Main chat idle')).toBe(
        hasActivePrompt === false,
      );
      expect(drawer.textContent?.includes('Main chat running')).toBe(
        hasActivePrompt === true,
      );
    },
  );

  it('switches between OverviewMobileList (< 768px) and DataTable (>= 768px), exiting mobile selection mode on resize without losing actions', async () => {
    matchMediaController = installMatchMediaMock(true);
    sessionsState = {
      loading: false,
      sessions: [
        makeSession('sess-idle', {
          displayName: 'Mobile Idle Session',
          branch: { name: 'feat/mobile-list', baseBranch: 'main' },
        }),
        makeSession('sess-running', {
          displayName: 'Mobile Running Session',
          hasActivePrompt: true,
          clientCount: 1,
        }),
      ],
    };

    renderPanel();
    await flushAsync();

    expect(mobileList()).not.toBeNull();
    expect(q(container!, '[data-web-shell-session-table-viewport]')).toBeNull();
    expect(q(container!, 'table')).toBeNull();
    act(() =>
      click(q(container!, '[data-web-shell-overview-mobile-select-toggle]')!),
    );
    const idleCheckbox = q<HTMLButtonElement>(
      container!,
      'button[role="checkbox"][aria-label="Select Mobile Idle Session"]',
    )!;
    act(() => click(idleCheckbox));
    act(() =>
      click(
        q(container!, '[data-web-shell-overview-mobile-selection-cancel]')!,
      ),
    );

    const idleRow = mobileRows().find((row) =>
      row.textContent?.includes('Mobile Idle Session'),
    )!;
    act(() => click(q(idleRow, '[data-web-shell-overview-row-actions]')!));
    act(() => click(findButton(actionSheet()!, 'Rename')));
    await flushTimers();

    const renameInput = q<HTMLInputElement>(
      container!,
      'input[aria-label="Rename: Mobile Idle Session"]',
    )!;
    expect(document.activeElement).toBe(renameInput);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(renameInput, 'Updated Mobile Title');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      renameInput.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await flushAsync();
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/ws-primary');
    expect(workspaceByCwdHandle.updateSessionMetadata).toHaveBeenCalledWith(
      'sess-idle',
      { displayName: 'Updated Mobile Title' },
    );

    act(() => matchMediaController!.setMobile(false));
    expect(
      q(container!, '[data-web-shell-session-table-viewport]'),
    ).not.toBeNull();
    expect(mobileList()).toBeNull();
    expect(
      q(container!, '[data-web-shell-session-footer]')?.textContent,
    ).toContain('2 session(s)');

    const desktopCheckbox = q<HTMLButtonElement>(
      container!,
      'td [data-slot="checkbox"]',
    )!;
    act(() => click(desktopCheckbox));
    expect(
      q(container!, '[data-web-shell-session-footer]')?.textContent,
    ).toContain('1 of 2 row(s) selected.');
  });

  it('renders loading and empty states in OverviewMobileList without table chrome on < 768px', async () => {
    matchMediaController = installMatchMediaMock(true);
    sessionsState = { loading: true, sessions: [] };
    renderPanel();
    await flushAsync();

    expect(mobileList()?.textContent).toContain('Loading sessions');
    expect(q(container!, 'table')).toBeNull();
  });
});
