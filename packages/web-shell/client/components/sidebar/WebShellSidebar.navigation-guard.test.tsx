// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  makeSidebarSession,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from '../../unsaved-navigation-guard';

const mocks = createSidebarMocks({
  connectionCapabilities: { qwenCodeVersion: '1.2.3', features: [] },
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe('WebShellSidebar unsaved navigation guard', () => {
  it('intercepts Scheduled Tasks navigation while a guard is active and resumes after cleanup', () => {
    const onOpenScheduledTasks = vi.fn();
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellSidebar
              collapsed={false}
              onCollapsedChange={() => {}}
              onOpenSettings={() => {}}
              onOpenDaemonStatus={() => {}}
              onOpenScheduledTasks={onOpenScheduledTasks}
              onOpenWorkflows={() => {}}
              onOpenGoals={() => {}}
              onOpenSessions={() => {}}
              onOpenSplitView={() => {}}
              onNewSession={() => false}
              onLoadSession={vi.fn()}
              onError={() => {}}
            />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });

      const scheduled = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Scheduled Tasks"]',
      );
      expect(scheduled).not.toBeNull();
      act(() => scheduled!.click());
      expect(onOpenScheduledTasks).not.toHaveBeenCalled();
      expect(guarded).toHaveLength(1);

      act(() => continueGuardedNavigation(guarded[0]!));
      expect(onOpenScheduledTasks).toHaveBeenCalledTimes(1);

      unregister();
      act(() => scheduled!.click());
      expect(onOpenScheduledTasks).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
    }
  });

  it('intercepts Plugins navigation while a guard is active and resumes after cleanup', () => {
    const onOpenPlugins = vi.fn();
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellSidebar
              collapsed={false}
              onCollapsedChange={() => {}}
              onOpenSettings={() => {}}
              onOpenPlugins={onOpenPlugins}
              onOpenDaemonStatus={() => {}}
              onOpenScheduledTasks={() => {}}
              onOpenWorkflows={() => {}}
              onOpenGoals={() => {}}
              onOpenSessions={() => {}}
              onOpenSplitView={() => {}}
              onNewSession={() => false}
              onLoadSession={vi.fn()}
              onError={() => {}}
            />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });

      const plugins = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Plugins"]',
      );
      expect(plugins).not.toBeNull();
      act(() => plugins!.click());
      expect(onOpenPlugins).not.toHaveBeenCalled();
      expect(guarded).toHaveLength(1);

      act(() => continueGuardedNavigation(guarded[0]!));
      expect(onOpenPlugins).toHaveBeenCalledTimes(1);

      unregister();
      act(() => plugins!.click());
      expect(onOpenPlugins).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
    }
  });

  it('intercepts New session creation while a guard is active', async () => {
    const onNewSession = vi.fn().mockResolvedValue(true);
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellSidebar
              collapsed={false}
              onCollapsedChange={() => {}}
              onOpenSettings={() => {}}
              onOpenPlugins={() => {}}
              onOpenDaemonStatus={() => {}}
              onOpenScheduledTasks={() => {}}
              onOpenWorkflows={() => {}}
              onOpenGoals={() => {}}
              onOpenSessions={() => {}}
              onOpenSplitView={() => {}}
              onNewSession={onNewSession}
              onLoadSession={vi.fn()}
              onError={() => {}}
            />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });

      const newSession = container.querySelector<HTMLButtonElement>(
        'button[aria-label="New session"]',
      );
      expect(newSession).not.toBeNull();
      act(() => newSession!.click());
      expect(onNewSession).not.toHaveBeenCalled();
      expect(guarded).toHaveLength(1);

      await act(async () => {
        continueGuardedNavigation(guarded[0]!);
        await Promise.resolve();
      });
      expect(onNewSession).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it('intercepts current-session row activation while a guard is active', () => {
    const onSelectCurrentSession = vi.fn();
    const guarded: Array<() => void> = [];
    const previousSessionId = mocks.connection.sessionId;
    const previousSessions = mocks.active.sessions;
    const previousData = mocks.active.data;
    mocks.connection.sessionId = 'current-row';
    mocks.active.sessions = [
      makeSidebarSession('current-row', {
        workspaceCwd: '/tmp/project',
        displayName: 'Current session row',
      }),
    ];
    mocks.active.data = mocks.active.sessions;
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellSidebar
              collapsed={false}
              onCollapsedChange={() => {}}
              onOpenSettings={() => {}}
              onOpenPlugins={() => {}}
              onOpenDaemonStatus={() => {}}
              onOpenScheduledTasks={() => {}}
              onOpenWorkflows={() => {}}
              onOpenGoals={() => {}}
              onOpenSessions={() => {}}
              onOpenSplitView={() => {}}
              onNewSession={() => false}
              onSelectCurrentSession={onSelectCurrentSession}
              onLoadSession={vi.fn()}
              onError={() => {}}
            />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });

      const title = Array.from(
        container.querySelectorAll<HTMLElement>('*'),
      ).find(
        (element) =>
          element.children.length === 0 &&
          element.textContent?.trim() === 'Current session row',
      );
      expect(title).toBeDefined();
      act(() => title!.click());
      expect(onSelectCurrentSession).not.toHaveBeenCalled();
      expect(guarded).toHaveLength(1);

      act(() => continueGuardedNavigation(guarded[0]!));
      expect(onSelectCurrentSession).toHaveBeenCalledOnce();
    } finally {
      unregister();
      mocks.connection.sessionId = previousSessionId;
      mocks.active.sessions = previousSessions;
      mocks.active.data = previousData;
    }
  });
});
