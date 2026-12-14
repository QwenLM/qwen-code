// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connectionCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: ['session_organization'],
  },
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
const { WebShellSidebar, DEFAULT_PRIMARY_NAV_ITEMS } = await import(
  '../sidebar/WebShellSidebar'
);

installSidebarDomShims();

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function mountSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: ComponentProps<typeof WebShellSidebar> = {
    collapsed: false,
    layout: 'single',
    activePage: 'home',
    onOpenHome: vi.fn(),
    onCollapsedChange: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenPlugins: vi.fn(),
    onOpenChannels: vi.fn(),
    onOpenDaemonStatus: vi.fn(),
    onOpenScheduledTasks: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenGoals: vi.fn(),
    onOpenSessions: vi.fn(),
    onOpenSplitView: vi.fn(),
    onNewSession: vi.fn(() => false),
    onLoadSession: vi.fn(),
    onError: vi.fn(),
    theme: 'dark',
    onThemeChange: vi.fn(),
    ...overrides,
  };
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellSidebar {...props} />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return { container, props };
}

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe('WebShellSidebar liveMonitor navigation entry', () => {
  it('includes liveMonitor in DEFAULT_PRIMARY_NAV_ITEMS and opens the monitor wall on click', () => {
    expect(DEFAULT_PRIMARY_NAV_ITEMS).toContain('liveMonitor');

    const onOpenLiveMonitor = vi.fn();
    const { container } = mountSidebar({
      onOpenLiveMonitor,
      activePage: 'monitor',
    });

    const button = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Live monitor'),
    );
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(onOpenLiveMonitor).toHaveBeenCalledTimes(1);
  });

  it('omits the entry when onOpenLiveMonitor is absent and localizes in zh-CN', () => {
    const withoutHandler = mountSidebar({ onOpenLiveMonitor: undefined });
    expect(withoutHandler.container.textContent).not.toContain('Live monitor');

    const zh = mountSidebar({ onOpenLiveMonitor: vi.fn() }, 'zh-CN');
    expect(zh.container.textContent).toContain('实时监控墙');
  });

  it('renders the entry on a non-rail layout when liveMonitor is the only enabled primary nav item', () => {
    const onOpenLiveMonitor = vi.fn();
    const { container } = mountSidebar({
      onOpenLiveMonitor,
      activePage: 'monitor',
      primaryNav: { items: ['liveMonitor'] },
    });
    const button = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Live monitor'),
    );
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(onOpenLiveMonitor).toHaveBeenCalledTimes(1);
  });
});
