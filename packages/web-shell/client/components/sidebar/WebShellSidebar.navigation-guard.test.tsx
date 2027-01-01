// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import {
  continueGuardedNavigation,
  hasUnsavedNavigationGuard,
  registerUnsavedNavigationGuard,
} from '../../unsaved-navigation-guard';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const { connection, workspace, workspaceActions, active, loadSession } = mocks;
const sessionCatalogController = {
  refreshQueries: mocks.refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useStreamingState: () => 'idle',
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const organizationCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['session_organization'],
};

let container: HTMLDivElement;
let root: Root;

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={props.collapsed ?? true}
          layout={props.layout ?? 'rail'}
          activePage={props.activePage ?? 'event-inbox'}
          onCollapsedChange={props.onCollapsedChange ?? (() => {})}
          onOpenHome={props.onOpenHome}
          onOpenSettings={props.onOpenSettings ?? (() => {})}
          onOpenDaemonStatus={props.onOpenDaemonStatus ?? (() => {})}
          onOpenScheduledTasks={props.onOpenScheduledTasks ?? (() => {})}
          onOpenWorkflows={props.onOpenWorkflows ?? (() => {})}
          onOpenGoals={props.onOpenGoals ?? (() => {})}
          onOpenSessions={props.onOpenSessions ?? (() => {})}
          onOpenSplitView={props.onOpenSplitView ?? (() => {})}
          onNewSession={props.onNewSession ?? (() => false)}
          onLoadSession={loadSession}
          onError={props.onError ?? (() => {})}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  connection.status = 'connected';
  connection.loadingTranscript = false;
  connection.error = undefined;
  connection.sessionId = null;
  connection.sessionContext = undefined;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = organizationCapabilities;
  workspace.capabilities = organizationCapabilities;
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.listStandaloneSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspaceActions.listSessionGroups
    .mockReset()
    .mockResolvedValue({ groups: [], colorOptions: [] });
  active.sessions = [makeSession('session-a', { displayName: 'API review' })];
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

describe('WebShellSidebar denied navigation guards', () => {
  it('keeps the collapsed Home preview open and skips expansion when onOpenHome returns false', async () => {
    const onCollapsedChange = vi.fn();
    const onOpenHome = vi.fn(() => false);
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      activePage: 'event-inbox',
      onCollapsedChange,
      onOpenHome,
    });
    await flushSidebar();

    const home = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => home.dispatchEvent(hover));
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-home-popover]'),
    ).not.toBeNull();

    act(() => click(home));
    expect(onOpenHome).toHaveBeenCalledOnce();
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-home-popover]'),
    ).not.toBeNull();

    onOpenHome.mockReturnValueOnce(true);
    act(() => click(home));
    expect(onOpenHome).toHaveBeenCalledTimes(2);
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
    expect(document.querySelector('[data-web-shell-home-popover]')).toBeNull();
  });

  it('guards opening Activity behind onOpenHome when Home is hidden and skips the guard when closing', async () => {
    const onCollapsedChange = vi.fn();
    const onOpenHome = vi.fn(() => false);
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      activePage: 'event-inbox',
      onCollapsedChange,
      onOpenHome,
    });
    await flushSidebar();

    const activityButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[title*="Ctrl+Alt+U"]',
      )!;
    expect(activityButton().getAttribute('aria-pressed')).toBe('false');

    const pressActivityShortcut = () => {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            ctrlKey: true,
            altKey: true,
            code: 'KeyU',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    };

    // Denied open must leave Activity closed and must not expand the sidebar.
    pressActivityShortcut();
    expect(onOpenHome).toHaveBeenCalledTimes(1);
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(activityButton().getAttribute('aria-pressed')).toBe('false');

    // Accepted open expands and opens Activity.
    onOpenHome.mockReturnValueOnce(true);
    pressActivityShortcut();
    expect(onOpenHome).toHaveBeenCalledTimes(2);
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
    expect(activityButton().getAttribute('aria-pressed')).toBe('true');

    // Closing Activity while Home is still hidden must not trigger onOpenHome
    // or expand a collapsed sidebar.
    onOpenHome.mockClear();
    onCollapsedChange.mockClear();
    pressActivityShortcut();
    expect(onOpenHome).not.toHaveBeenCalled();
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(activityButton().getAttribute('aria-pressed')).toBe('false');
  });
});

describe('WebShellSidebar unsaved navigation guard', () => {
  it.each([
    ['Scheduled Tasks', 'onOpenScheduledTasks'],
    ['Plugins', 'onOpenPlugins'],
    ['Settings', 'onOpenSettings'],
  ] as const)(
    'intercepts %s navigation while a guard is active and resumes after cleanup',
    async (label, prop) => {
      const handler = vi.fn(() =>
        expect(hasUnsavedNavigationGuard()).toBe(false),
      );
      const guard = vi.fn<(proceed: () => void) => void>();
      const unregister = registerUnsavedNavigationGuard(guard);
      try {
        renderSidebar({
          layout: undefined,
          activePage: undefined,
          collapsed: false,
          [prop]: handler,
        });
        await flushSidebar();
        const button = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
        expect(button).not.toBeNull();
        act(() => button!.click());
        expect(handler).not.toHaveBeenCalled();
        expect(guard).toHaveBeenCalledOnce();
        act(() => continueGuardedNavigation(guard.mock.calls[0]![0]));
        expect(handler).toHaveBeenCalledTimes(1);
        unregister();
        act(() => button!.click());
        expect(handler).toHaveBeenCalledTimes(2);
      } finally {
        unregister();
      }
    },
  );
  it('intercepts New session creation while a guard is active', async () => {
    const onNewSession = vi.fn().mockResolvedValue(true);
    const guard = vi.fn<(proceed: () => void) => void>();
    const unregister = registerUnsavedNavigationGuard(guard);
    try {
      renderSidebar({
        layout: undefined,
        activePage: undefined,
        collapsed: false,
        onNewSession,
      });
      const newSession = container.querySelector<HTMLButtonElement>(
        'button[aria-label="New session"]',
      );
      expect(newSession).not.toBeNull();
      act(() => newSession!.click());
      expect(onNewSession).not.toHaveBeenCalled();
      expect(guard).toHaveBeenCalledOnce();
      await act(async () => {
        continueGuardedNavigation(guard.mock.calls[0]![0]);
        await Promise.resolve();
      });
      expect(onNewSession).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });
});
