// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonCapabilities,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { OverviewMobileBatchBar } from './OverviewMobileBatchBar';
import type { OverviewMobileBatchBarProps } from './OverviewMobileBatchBar';
import { OverviewMobileSelectionBar } from './OverviewMobileSelectionBar';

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
const emptyStatusReport = { full: { sessions: [] } };
const emptyLiveState = new Map();
const emptyExport = {
  content: '<html></html>',
  filename: 'session.html',
  mimeType: 'text/html',
  format: 'html',
};
const noopAsync = () => vi.fn(async () => {});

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

function createWorkspaceClient() {
  const workspaceByCwd = {
    updateSessionMetadata: vi.fn(async () => ({ displayName: 'Renamed' })),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(async () => emptyExport),
    archiveSessions: vi.fn(async () => ({ archived: [] })),
    deleteSessions: vi.fn(async () => ({ deleted: [] })),
    cancel: noopAsync(),
    closeSession: noopAsync(),
  };
  return {
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    workspaceByCwd: vi.fn(() => workspaceByCwd),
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
}

let workspaceActions = createWorkspaceActions();
let workspaceClient = createWorkspaceClient();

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

function installMatchMediaMock(initialMobile: boolean) {
  let mobileMatches = initialMobile;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const original = window.matchMedia;
  const mockMatchMedia = vi.fn((query: string): MediaQueryList => {
    return {
      get matches() {
        return query === '(max-width: 767px)' ? mobileMatches : false;
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, fn: EventListenerOrEventListenerObject) => {
        if (typeof fn === 'function') {
          listeners.add(fn as (event: MediaQueryListEvent) => void);
        }
      },
      removeEventListener: () => {},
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
      for (const fn of listeners) {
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

const q = <T extends Element = HTMLElement>(parent: ParentNode, sel: string) =>
  parent.querySelector<T>(sel);
const click = (el: Element) =>
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );
const actClick = (el: Element) =>
  act(() => {
    click(el);
  });
const flushTimers = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
const flushAsync = () =>
  act(async () => {
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });

function renderPanel() {
  const onOpenSession = vi.fn();
  act(() => {
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot!}>
        <I18nProvider language="en">
          <SessionOverviewPanel onOpenSession={onOpenSession} />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  return onOpenSession;
}

function mobileRows() {
  return Array.from(
    container!.querySelectorAll('[data-web-shell-overview-mobile-row]'),
  );
}

function mobileRowByTitle(title: string) {
  return mobileRows().find(
    (row) =>
      q(row, '[data-web-shell-session-title]')?.textContent?.trim() === title,
  )!;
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
        'session_context',
        'session_set_model',
      ],
      workspaceCwd: '/ws-primary',
      workspaces: [{ cwd: '/ws-primary', primary: true, trusted: true }],
    },
  };
  sessionsState = { sessions: [], loading: false };
  workspaceActions = createWorkspaceActions();
  workspaceClient = createWorkspaceClient();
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

describe('OverviewMobileSelectionBar', () => {
  it('renders selected count, collapsed hint, select all/clear, and cancel in zh-CN', () => {
    const onCancel = vi.fn();
    const onSelectAll = vi.fn();
    const onClearAll = vi.fn();
    const render = (allSelected: boolean) =>
      act(() => {
        root!.render(
          <I18nProvider language="zh-CN">
            <OverviewMobileSelectionBar
              selectedCount={3}
              hiddenSelectedCount={2}
              selectableCount={5}
              allSelected={allSelected}
              onCancel={onCancel}
              onSelectAll={onSelectAll}
              onClearAll={onClearAll}
            />
          </I18nProvider>,
        );
      });

    render(false);
    const bar = q(
      container!,
      '[data-web-shell-overview-mobile-selection-bar]',
    )!;
    expect(bar.getAttribute('aria-label')).toBe('批量选择');
    expect(
      q(bar, '[data-web-shell-overview-mobile-selection-count]')?.textContent,
    ).toBe('已选 3');
    const hidden = q(bar, '[data-web-shell-overview-mobile-selection-hidden]')!;
    expect(hidden.textContent).toBe('含 2 个折叠项');
    expect(
      hidden.getAttribute(
        'data-web-shell-overview-mobile-selection-hidden-count',
      ),
    ).toBe('2');
    const selectAll = q<HTMLButtonElement>(
      bar,
      '[data-web-shell-overview-mobile-select-all]',
    )!;
    expect(selectAll.textContent).toBe('全选');
    expect(selectAll.getAttribute('aria-pressed')).toBe('false');
    actClick(selectAll);
    expect(onSelectAll).toHaveBeenCalledTimes(1);
    actClick(q(bar, '[data-web-shell-overview-mobile-selection-cancel]')!);
    expect(onCancel).toHaveBeenCalledTimes(1);

    render(true);
    const bar2 = q(
      container!,
      '[data-web-shell-overview-mobile-selection-bar]',
    )!;
    const clear = q<HTMLButtonElement>(
      bar2,
      '[data-web-shell-overview-mobile-select-all]',
    )!;
    expect(clear.textContent).toBe('清空');
    expect(clear.getAttribute('aria-pressed')).toBe('true');
    actClick(clear);
    expect(onClearAll).toHaveBeenCalledTimes(1);

    act(() => {
      root!.render(
        <I18nProvider language="zh-CN">
          <OverviewMobileSelectionBar
            selectedCount={1}
            hiddenSelectedCount={0}
            selectableCount={5}
            allSelected={false}
            onCancel={onCancel}
            onSelectAll={onSelectAll}
            onClearAll={onClearAll}
          />
        </I18nProvider>,
      );
    });
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-hidden]'),
    ).toBeNull();
  });
});

describe('OverviewMobileBatchBar', () => {
  function renderBatchBar(
    overrides: Partial<OverviewMobileBatchBarProps> = {},
  ): OverviewMobileBatchBarProps {
    const props: OverviewMobileBatchBarProps = {
      selectedCount: 3,
      batchBusy: false,
      cancellableCount: 2,
      releasableCount: 1,
      canArchive: true,
      canDelete: true,
      canOpen: true,
      onStop: vi.fn(),
      onRelease: vi.fn(),
      onArchive: vi.fn(),
      onDelete: vi.fn(),
      onOpenTab: vi.fn(),
      ...overrides,
    };
    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot!}>
          <I18nProvider language="en">
            <OverviewMobileBatchBar {...props} />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    return props;
  }

  it('runs stop directly and hands off More sheet actions after closing the drawer', async () => {
    const onOpenSplit = vi.fn();
    const props = renderBatchBar({
      modelControls: (
        <button type="button" data-testid="model-switch">
          Switch model
        </button>
      ),
      onOpenSplit,
    });
    const bar = q(container!, '[data-web-shell-overview-mobile-batch-bar]')!;
    expect(q(bar, '[data-testid="model-switch"]')).not.toBeNull();
    const stop = q<HTMLButtonElement>(
      bar,
      '[data-web-shell-overview-mobile-batch-stop]',
    )!;
    expect(stop.disabled).toBe(false);
    expect(stop.textContent).toBe('Stop (2)');
    expect(stop.title).toContain('2 selected sessions');
    actClick(stop);
    expect(props.onStop).toHaveBeenCalledTimes(1);

    const openMore = () =>
      actClick(q(container!, '[data-web-shell-overview-mobile-batch-more]')!);
    openMore();
    let sheet = q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]')!;
    expect(sheet.textContent).toContain('More batch actions');
    const release = q<HTMLButtonElement>(
      sheet,
      '[data-web-shell-overview-mobile-batch-release]',
    )!;
    expect(release.textContent).toBe('Release (1)');
    expect(release.disabled).toBe(false);
    actClick(release);
    expect(props.onRelease).not.toHaveBeenCalled();
    await flushTimers();
    expect(props.onRelease).toHaveBeenCalledTimes(1);
    expect(
      q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]'),
    ).toBeNull();

    openMore();
    sheet = q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]')!;
    actClick(q(sheet, '[data-web-shell-overview-mobile-batch-archive]')!);
    expect(props.onArchive).not.toHaveBeenCalled();
    await flushTimers();
    expect(props.onArchive).toHaveBeenCalledTimes(1);
    expect(
      q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]'),
    ).toBeNull();

    openMore();
    sheet = q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]')!;
    const deleteButton = q<HTMLButtonElement>(
      sheet,
      '[data-web-shell-overview-mobile-batch-delete]',
    )!;
    expect(deleteButton.className).toContain('sheetActionDestructive');
    actClick(deleteButton);
    expect(props.onDelete).not.toHaveBeenCalled();
    await flushTimers();
    expect(props.onDelete).toHaveBeenCalledTimes(1);
    expect(
      q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]'),
    ).toBeNull();

    openMore();
    sheet = q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]')!;
    actClick(q(sheet, '[data-web-shell-overview-mobile-batch-open-tab]')!);
    await flushTimers();
    expect(props.onOpenTab).toHaveBeenCalledTimes(1);

    openMore();
    sheet = q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]')!;
    actClick(q(sheet, '[data-web-shell-overview-mobile-batch-open-split]')!);
    await flushTimers();
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    expect(
      q(portalRoot!, '[data-web-shell-overview-mobile-batch-sheet]'),
    ).toBeNull();
  });

  it('disables actions when nothing is selected or eligibility flags are false, and omits split without a handler', () => {
    renderBatchBar({
      selectedCount: 0,
      cancellableCount: 0,
      releasableCount: 0,
      canArchive: false,
      canDelete: false,
      canOpen: false,
    });
    let bar = q(container!, '[data-web-shell-overview-mobile-batch-bar]')!;
    expect(
      q<HTMLButtonElement>(bar, '[data-web-shell-overview-mobile-batch-stop]')!
        .disabled,
    ).toBe(true);
    expect(
      q<HTMLButtonElement>(bar, '[data-web-shell-overview-mobile-batch-more]')!
        .disabled,
    ).toBe(true);

    renderBatchBar({
      selectedCount: 1,
      cancellableCount: 0,
      releasableCount: 0,
      canArchive: false,
      canDelete: false,
      canOpen: false,
    });
    bar = q(container!, '[data-web-shell-overview-mobile-batch-bar]')!;
    expect(
      q<HTMLButtonElement>(bar, '[data-web-shell-overview-mobile-batch-stop]')!
        .disabled,
    ).toBe(true);
    const more = q<HTMLButtonElement>(
      bar,
      '[data-web-shell-overview-mobile-batch-more]',
    )!;
    expect(more.disabled).toBe(false);
    actClick(more);
    const sheet = q(
      portalRoot!,
      '[data-web-shell-overview-mobile-batch-sheet]',
    )!;
    for (const attr of ['release', 'archive', 'delete', 'open-tab']) {
      expect(
        q<HTMLButtonElement>(
          sheet,
          `[data-web-shell-overview-mobile-batch-${attr}]`,
        )!.disabled,
      ).toBe(true);
    }
    expect(
      q(sheet, '[data-web-shell-overview-mobile-batch-open-split]'),
    ).toBeNull();
  });

  it('disables mutating actions while batchBusy', () => {
    renderBatchBar({
      selectedCount: 1,
      batchBusy: true,
      cancellableCount: 1,
      releasableCount: 1,
      canArchive: true,
      canDelete: true,
      canOpen: true,
      onOpenSplit: vi.fn(),
    });
    const bar = q(container!, '[data-web-shell-overview-mobile-batch-bar]')!;
    expect(
      q<HTMLButtonElement>(bar, '[data-web-shell-overview-mobile-batch-stop]')!
        .disabled,
    ).toBe(true);
    actClick(q(bar, '[data-web-shell-overview-mobile-batch-more]')!);
    const sheet = q(
      portalRoot!,
      '[data-web-shell-overview-mobile-batch-sheet]',
    )!;
    for (const attr of ['release', 'archive', 'delete']) {
      expect(
        q<HTMLButtonElement>(
          sheet,
          `[data-web-shell-overview-mobile-batch-${attr}]`,
        )!.disabled,
      ).toBe(true);
    }
  });
});

describe('SessionOverviewPanel mobile selection mode integration', () => {
  function installGroupedSessions() {
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-group-by-parent',
      '1',
    );
    sessionsState = {
      loading: false,
      sessions: [
        makeSession('p', {
          displayName: 'Parent session',
          updatedAt: '2026-12-17T10:00:00.000Z',
        }),
        makeSession('c1', {
          displayName: 'Child one',
          parentSessionId: 'p',
          updatedAt: '2026-12-17T09:00:00.000Z',
        }),
        makeSession('c2', {
          displayName: 'Child two',
          parentSessionId: 'p',
          updatedAt: '2026-12-17T08:00:00.000Z',
        }),
        makeSession('other', {
          displayName: 'Other session',
          updatedAt: '2026-12-17T07:00:00.000Z',
        }),
      ],
    };
  }

  it('enters selection mode with the whole group when Select group is tapped in normal mode', async () => {
    matchMediaController = installMatchMediaMock(true);
    installGroupedSessions();
    renderPanel();
    await flushAsync();

    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-bar]'),
    ).toBeNull();
    const selectGroup = mobileRowByTitle('Parent session').querySelector(
      'button[aria-label="Select group: Parent session"]',
    );
    expect(selectGroup).not.toBeNull();
    actClick(selectGroup!);

    expect(
      q(container!, '[data-web-shell-overview-mobile-toolbar]'),
    ).toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-bar]'),
    ).not.toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 3');
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-hidden]')
        ?.textContent,
    ).toBe('2 collapsed');
    expect(
      q(container!, '[data-web-shell-overview-mobile-batch-bar]'),
    ).not.toBeNull();
  });

  it('carries desktop row selections into explicit mobile selection mode after resizing', async () => {
    matchMediaController = installMatchMediaMock(false);
    sessionsState = {
      loading: false,
      sessions: [
        makeSession('alpha', {
          displayName: 'Alpha',
          updatedAt: '2026-12-17T10:00:00.000Z',
        }),
        makeSession('beta', {
          displayName: 'Beta',
          updatedAt: '2026-12-17T09:00:00.000Z',
        }),
      ],
    };
    renderPanel();
    await flushAsync();

    const desktopCheckbox = Array.from(
      container!.querySelectorAll('[role="checkbox"]'),
    ).find((element) => element.getAttribute('aria-label')?.includes('Alpha'));
    expect(desktopCheckbox).not.toBeNull();
    actClick(desktopCheckbox!);

    act(() => matchMediaController!.setMobile(true));
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-bar]'),
    ).not.toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 1');
    expect(
      q(container!, '[data-web-shell-overview-mobile-batch-bar]'),
    ).not.toBeNull();

    act(() => matchMediaController!.setMobile(false));
    expect(
      q(container!, '[data-web-shell-session-footer]')?.textContent,
    ).toContain('1');
    expect(
      q(container!, '[data-web-shell-overview-mobile-batch-bar]'),
    ).toBeNull();
  });

  it('hides row checkboxes by default, enters explicit selection mode with select-all/collapsed count, and clears selection on cancel or resize', async () => {
    matchMediaController = installMatchMediaMock(true);
    installGroupedSessions();
    const onOpenSession = renderPanel();
    await flushAsync();

    expect(mobileRows()).toHaveLength(2);
    expect(q(container!, '[role="checkbox"]')).toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-row-actions]'),
    ).not.toBeNull();
    expect(q(container!, '[data-web-shell-session-footer]')).toBeNull();

    actClick(mobileRowByTitle('Parent session'));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenLastCalledWith(
      'p',
      '/ws-primary',
      undefined,
    );

    const selectToggle = q(
      container!,
      '[data-web-shell-overview-mobile-select-toggle]',
    )!;
    expect(selectToggle.getAttribute('aria-label')).toBe('Select sessions');
    actClick(selectToggle);
    expect(
      q(container!, '[data-web-shell-overview-mobile-toolbar]'),
    ).toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-bar]'),
    ).not.toBeNull();
    expect(q(container!, '[data-web-shell-session-footer]')).toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-batch-bar]'),
    ).not.toBeNull();
    expect(container!.querySelectorAll('[role="checkbox"]')).toHaveLength(2);
    expect(q(container!, '[data-web-shell-overview-row-actions]')).toBeNull();
    expect(
      q<HTMLButtonElement>(
        container!,
        '[data-web-shell-overview-mobile-batch-stop]',
      )!.disabled,
    ).toBe(true);
    expect(
      q<HTMLButtonElement>(
        container!,
        '[data-web-shell-overview-mobile-batch-more]',
      )!.disabled,
    ).toBe(true);

    const selectAll = q<HTMLButtonElement>(
      container!,
      '[data-web-shell-overview-mobile-select-all]',
    )!;
    actClick(selectAll);
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 4');
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-hidden]')
        ?.textContent,
    ).toBe('2 collapsed');
    expect(
      q(
        container!,
        '[data-web-shell-overview-mobile-selection-hidden]',
      )!.getAttribute('data-web-shell-overview-mobile-selection-hidden-count'),
    ).toBe('2');
    expect(selectAll.getAttribute('aria-pressed')).toBe('true');
    expect(selectAll.textContent).toBe('Clear selection');
    expect(
      q<HTMLButtonElement>(
        container!,
        '[data-web-shell-overview-mobile-batch-more]',
      )!.disabled,
    ).toBe(false);

    actClick(selectAll);
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 0');
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-hidden]'),
    ).toBeNull();
    expect(selectAll.getAttribute('aria-pressed')).toBe('false');
    expect(selectAll.textContent).toBe('Select all');

    const parentRow = mobileRowByTitle('Parent session');
    actClick(q(parentRow, '[data-web-shell-session-title]')!);
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 1');
    expect(parentRow.getAttribute('data-state')).toBe('selected');
    expect(onOpenSession).toHaveBeenCalledTimes(1);

    actClick(parentRow);
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 0');
    expect(parentRow.getAttribute('data-state')).toBeNull();
    expect(onOpenSession).toHaveBeenCalledTimes(1);

    actClick(
      q(
        container!,
        'button[role="checkbox"][aria-label="Select Parent session"]',
      )!,
    );
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 1');
    actClick(
      q(
        mobileRowByTitle('Parent session'),
        '[data-web-shell-overview-group-expand]',
      )!,
    );
    expect(mobileRows()).toHaveLength(4);
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-count]')
        ?.textContent,
    ).toBe('Selected 1');
    expect(mobileRowByTitle('Parent session').getAttribute('data-state')).toBe(
      'selected',
    );
    expect(onOpenSession).toHaveBeenCalledTimes(1);

    actClick(
      q(container!, '[data-web-shell-overview-mobile-selection-cancel]')!,
    );
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-bar]'),
    ).toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-toolbar]'),
    ).not.toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-batch-bar]'),
    ).toBeNull();
    expect(q(container!, '[role="checkbox"]')).toBeNull();
    expect(q(container!, '[data-web-shell-session-footer]')).toBeNull();

    actClick(q(container!, '[data-web-shell-overview-mobile-select-toggle]')!);
    actClick(q(container!, '[data-web-shell-overview-mobile-select-all]')!);
    act(() => matchMediaController!.setMobile(false));
    expect(q(container!, '[data-web-shell-overview-mobile-list]')).toBeNull();
    expect(
      q(container!, '[data-web-shell-session-table-viewport]'),
    ).not.toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-batch-bar]'),
    ).toBeNull();
    expect(
      q(container!, '[data-web-shell-session-footer]')?.textContent,
    ).toContain('4 session(s)');
    expect(
      q(container!, '[data-web-shell-session-footer]')?.textContent,
    ).not.toContain('selected.');
    act(() => matchMediaController!.setMobile(true));
    expect(
      q(container!, '[data-web-shell-overview-mobile-selection-bar]'),
    ).toBeNull();
    expect(
      q(container!, '[data-web-shell-overview-mobile-toolbar]'),
    ).not.toBeNull();
  });

  it('renders the model switch control only inside the mobile batch bar once a session is selected', async () => {
    matchMediaController = installMatchMediaMock(true);
    sessionsState = {
      loading: false,
      sessions: [
        makeSession('s1', {
          displayName: 'Alpha running',
          hasActivePrompt: true,
          updatedAt: '2026-12-17T10:00:00.000Z',
        }),
        makeSession('s2', {
          displayName: 'Beta idle',
          updatedAt: '2026-12-17T08:00:00.000Z',
        }),
      ],
    };
    renderPanel();
    await flushAsync();

    const switchButtons = () =>
      [...container!.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Switch model',
      );
    expect(switchButtons()).toHaveLength(0);

    actClick(q(container!, '[data-web-shell-overview-mobile-select-toggle]')!);
    actClick(
      q(
        container!,
        'button[role="checkbox"][aria-label="Select Alpha running"]',
      )!,
    );
    const batchBar = q(
      container!,
      '[data-web-shell-overview-mobile-batch-bar]',
    )!;
    expect(switchButtons()).toHaveLength(1);
    const switchButton = switchButtons()[0]!;
    expect(batchBar.contains(switchButton)).toBe(true);
    actClick(switchButton);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});

describe('OverviewMobileSelectionBar.module.css contracts', () => {
  it('enforces 44px touch targets, sticky safe-area bottom bar, nowrap selection row, and scaled >=12px typography', () => {
    const css = readFileSync(
      resolve(import.meta.dirname, 'OverviewMobileSelectionBar.module.css'),
      'utf8',
    );
    const parsed = postcss.parse(css);
    const rules = new Map<string, Map<string, string>>();
    parsed.walkRules((rule) => {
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

    expect(rules.get('.selectionBar')?.get('flex-wrap')).toBe('nowrap');
    expect(rules.get('.cancelButton')?.get('min-width')).toBe('44px');
    expect(rules.get('.cancelButton')?.get('min-height')).toBe('44px');
    expect(rules.get('.cancelButton')?.get('touch-action')).toBe(
      'manipulation',
    );
    expect(rules.get('.selectAllButton')?.get('min-height')).toBe('44px');
    expect(rules.get('.selectAllButton')?.get('touch-action')).toBe(
      'manipulation',
    );
    expect(rules.get('.batchBar')?.get('position')).toBe('sticky');
    expect(rules.get('.batchBar')?.get('bottom')).toBe('0');
    expect(rules.get('.batchBar')?.get('z-index')).toBe('30');
    expect(rules.get('.batchBar')?.get('padding-bottom')).toContain(
      'max(8px, env(safe-area-inset-bottom))',
    );
    expect(rules.get('.actionButton')?.get('min-height')).toBe('44px');
    expect(rules.get('.actionButton')?.get('touch-action')).toBe(
      'manipulation',
    );
    expect(rules.get('.moreButton')?.get('min-width')).toBe('44px');
    expect(rules.get('.moreButton')?.get('min-height')).toBe('44px');
    expect(rules.get('.moreButton')?.get('touch-action')).toBe('manipulation');
    expect(rules.get('.sheetActionButton')?.get('min-height')).toBe('44px');
    expect(rules.get('.sheetActionButton')?.get('touch-action')).toBe(
      'manipulation',
    );
    expect(rules.get('.sheetContent')?.get('padding-bottom')).toContain(
      'env(safe-area-inset-bottom)',
    );

    const toolbarRules = new Map<string, string>();
    postcss
      .parse(
        readFileSync(
          resolve(import.meta.dirname, 'OverviewMobileToolbar.module.css'),
          'utf8',
        ),
      )
      .walkRules((rule) => {
        if (rule.selector.trim() !== '.iconActionButton') return;
        rule.walkDecls((decl) => {
          toolbarRules.set(decl.prop, decl.value);
        });
      });
    expect(toolbarRules.get('min-width')).toBe('44px');
    expect(toolbarRules.get('min-height')).toBe('44px');
    expect(toolbarRules.get('touch-action')).toBe('manipulation');
  });
});
