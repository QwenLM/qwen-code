// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getByRole } from '@testing-library/dom';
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

  it('renders a non-hover dual-channel BG tag for background-only rows in both desktop and mobile', async () => {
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
      row!.querySelector('[data-web-shell-session-background-running]'),
    ).not.toBeNull();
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
    const zhTag = findRow('PR Watch Background')?.querySelector(
      '[data-web-shell-session-background-tag="background-only"]',
    );
    expect(zhTag?.textContent).toBe('后台');
    expect(zhTag?.getAttribute('aria-label')).toBe(
      '主对话空闲 · 后台任务运行中',
    );
  });

  it('surfaces a secondary +BG tag for concurrent active prompt + background work on touch/mobile without hiding approval attention', async () => {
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
    active.sessions = [concurrentSession, approvalSession];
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
    expect(concurrentTag?.textContent).toBe('+BG');

    const approvalRow = findRow('Needs Approval BG');
    expect(
      approvalRow?.querySelector('[data-web-shell-session-background-tag]'),
    ).toBeNull();
  });
});
