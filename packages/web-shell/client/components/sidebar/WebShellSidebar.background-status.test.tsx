// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { fireEvent, getByRole } from '@testing-library/dom';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { TOUCH_SIDEBAR_MEDIA_QUERY } from './use-touch-sidebar-actions';
import type { WebShellLanguage } from '../../i18n';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  active,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root | undefined;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let originalMatchMedia: typeof window.matchMedia;

function setTouchMedia(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === TOUCH_SIDEBAR_MEDIA_QUERY ? matches : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
  language: WebShellLanguage = 'en',
): void {
  act(() => {
    root?.render(
      <I18nProvider language={language}>
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onOpenPlugins={() => {}}
            onOpenChannels={() => {}}
            onOpenWorkflows={() => {}}
            theme="light"
            onThemeChange={() => {}}
            onNewSession={() => false}
            onLoadSession={loadSession}
            onError={() => {}}
            {...props}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
}

function findRow(title: string): HTMLElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[role="button"]'),
  ).find((el) => el.textContent?.includes(title));
}

describe('WebShellSidebar background status readability', () => {
  beforeEach(() => {
    originalMatchMedia = window.matchMedia;
    setTouchMedia(false);
    connection.workspaceCwd = '/tmp/project';
    connection.sessionId = 'other-session';
    workspace.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'workspace_session_metadata'],
    };
    active.sessions = [];
    active.data = [];
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = undefined;
    }
    container.remove();
    portalRoot.remove();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  it('keeps the desktop BG tag but names only the status icon on mobile', async () => {
    const bgSession = {
      sessionId: 'bg-only-1',
      workspaceCwd: '/tmp/project',
      displayName: 'PR Watch Background',
      hasActivePrompt: false,
      hasRunningBackgroundTasks: true,
      activeWorkState: 'active' as const,
    };
    active.sessions = [bgSession];
    active.data = [bgSession];

    renderSidebar({ containerWidth: 260 }, 'en');
    await flushSidebar();

    const row = findRow('PR Watch Background');
    expect(row).toBeDefined();
    expect(
      row!.querySelector('[data-web-shell-session-status-icon="background"]'),
    ).toBeNull();
    expect(
      row!.querySelectorAll('[aria-label*="Background tasks running"]'),
    ).toHaveLength(1);
    const tag = row!.querySelector(
      '[data-web-shell-session-background-tag="background-only"]',
    );
    expect(tag).not.toBeNull();
    expect(tag?.textContent).toBe('BG');
    expect(tag?.querySelector('svg')).not.toBeNull();
    expect(tag?.getAttribute('aria-label')).toBe(
      'Main chat idle · Background tasks running',
    );
    expect(
      getByRole(row!, 'img', {
        name: 'Main chat idle · Background tasks running',
      }).textContent,
    ).toBe('BG');
    expect(
      row!.querySelector('[class*="sessionMetaSlotReserved"]'),
    ).not.toBeNull();

    // Localized zh-CN rendering on mobile touch host.
    setTouchMedia(true);
    renderSidebar(
      { mobileOpen: true, layout: 'rail', containerWidth: 390 },
      'zh-CN',
    );
    await flushSidebar();
    const mobileRow = findRow('PR Watch Background');
    expect(
      mobileRow?.querySelector('[data-web-shell-session-background-tag]'),
    ).toBeNull();
    expect(
      mobileRow
        ?.querySelector('[data-web-shell-session-status-icon="background"]')
        ?.getAttribute('aria-label'),
    ).toBe('主对话空闲 · 后台任务运行中');
  });

  it('surfaces a secondary terminal icon for concurrent active prompt + background work on touch/mobile without hiding approval attention', async () => {
    setTouchMedia(true);
    const concurrentSession = {
      sessionId: 'concurrent-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Active Plus BG',
      hasActivePrompt: true,
      hasRunningBackgroundTasks: true,
    };
    const approvalSession = {
      sessionId: 'approval-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Needs Approval BG',
      hasActivePrompt: false,
      hasRunningBackgroundTasks: true,
      isWaitingForPermission: true,
    };
    const retryingSession = {
      sessionId: 'retrying-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Retrying Plus BG',
      hasActivePrompt: true,
      hasRunningBackgroundTasks: true,
      retryStatus: { attempt: 1, maxRetries: 5, statusCode: 429 },
    };
    active.sessions = [concurrentSession, approvalSession, retryingSession];
    active.data = active.sessions;

    renderSidebar(
      { mobileOpen: true, layout: 'rail', containerWidth: 390 },
      'en',
    );
    await flushSidebar();

    const concurrentRow = findRow('Active Plus BG');
    expect(
      concurrentRow?.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    const concurrentTag = concurrentRow?.querySelector(
      '[data-web-shell-session-background-tag="concurrent"]',
    );
    expect(concurrentTag?.textContent).toBe('');
    expect(concurrentTag?.querySelector('svg')).toBeTruthy();
    expect(concurrentTag?.getAttribute('aria-label')).toBe(
      'Background tasks also running',
    );
    expect(
      concurrentRow
        ?.querySelector('[data-web-shell-session-running]')
        ?.getAttribute('aria-label'),
    ).toBe('Running');

    // The retry label must win over the plain running name even though the
    // trailing icon already names the background work.
    const retryingRow = findRow('Retrying Plus BG');
    expect(
      retryingRow
        ?.querySelector('[data-web-shell-session-retrying]')
        ?.getAttribute('aria-label'),
    ).toBe('Retrying (1/5 · 429)');
    expect(
      retryingRow?.querySelector(
        '[data-web-shell-session-background-tag="concurrent"]',
      ),
    ).not.toBeNull();

    const approvalRow = findRow('Needs Approval BG');
    expect(
      approvalRow?.querySelector('[data-web-shell-session-background-tag]'),
    ).toBeNull();
  });

  it('labels background work once on a detailed row, only where the tag renders', async () => {
    // Detailed rows open the secondary meta line, where main also renders a
    // background pill; without suppression the same row reads "BackgroundBG".
    window.localStorage.setItem('web-shell:session-layout', 'detailed');
    try {
      const bgOnly = {
        sessionId: 'detailed-bg-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Detailed BG Only',
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        activeWorkState: 'active' as const,
      };
      const approval = {
        sessionId: 'detailed-approval-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Detailed Approval BG',
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        isWaitingForPermission: true,
      };
      const errored = {
        sessionId: 'detailed-error-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Detailed Errored',
        hasActivePrompt: false,
        hasRunningBackgroundTasks: false,
        hasTurnError: true,
        activeWorkState: 'idle' as const,
      };
      const parallel = {
        ...bgOnly,
        sessionId: 'parallel',
        displayName: 'Detailed Parallel',
        hasActivePrompt: true,
      };
      active.sessions = [bgOnly, approval, errored, parallel];
      active.data = active.sessions;
      connection.sessionId = bgOnly.sessionId;

      renderSidebar({ containerWidth: 260 }, 'en');
      await flushSidebar();

      const parallelRow = findRow('Detailed Parallel')!;
      expect(getByRole(parallelRow, 'img', { name: 'Running' })).toBeTruthy();
      expect(
        getByRole(parallelRow, 'img', { name: 'Background tasks also running' })
          .textContent,
      ).toBeTruthy();
      const bgRow = findRow('Detailed BG Only')!;
      const backgroundIndicator = () =>
        getByRole(bgRow, 'img', { name: /Background tasks running/ });
      expect(
        bgRow.querySelector(
          '[data-web-shell-session-status-icon="background"]',
        ),
      ).toBeNull();
      expect(
        backgroundIndicator().getAttribute(
          'data-web-shell-session-background-tag',
        ),
      ).toBe('background-only');
      expect(
        bgRow.querySelector(
          '[data-web-shell-session-secondary-status="background"]',
        ),
      ).toBeNull();

      act(() => {
        fireEvent.dblClick(bgRow);
      });
      const editor = getByRole(bgRow, 'textbox', {
        name: 'Rename: Detailed BG Only',
      });
      expect(
        bgRow.querySelector('[data-web-shell-session-background-tag]'),
      ).toBeNull();
      expect(
        backgroundIndicator().getAttribute(
          'data-web-shell-session-status-icon',
        ),
      ).toBe('background');
      act(() => {
        fireEvent.keyDown(editor, { key: 'Escape' });
      });
      expect(
        backgroundIndicator().getAttribute(
          'data-web-shell-session-background-tag',
        ),
      ).toBe('background-only');

      // Attention suppresses the tag, so the secondary pill must survive.
      const approvalRow = findRow('Detailed Approval BG');
      expect(
        approvalRow?.querySelector('[data-web-shell-session-background-tag]'),
      ).toBeNull();
      expect(
        approvalRow?.querySelector(
          '[data-web-shell-session-secondary-status="background"]',
        ),
      ).not.toBeNull();

      const errorRow = findRow('Detailed Errored');
      expect(
        errorRow?.querySelector(
          '[data-web-shell-session-secondary-status="error"]',
        ),
      ).not.toBeNull();
    } finally {
      window.localStorage.removeItem('web-shell:session-layout');
    }
  });
});
