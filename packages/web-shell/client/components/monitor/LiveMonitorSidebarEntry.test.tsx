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
    onLeaveCurrentStandaloneForDelete: async () => false,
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

function buttonByText(
  container: HTMLElement,
  text: string,
): Element | undefined {
  return Array.from(container.querySelectorAll('button')).find((el) =>
    el.textContent?.includes(text),
  );
}

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe('WebShellSidebar retired liveMonitor navigation entry', () => {
  it('omits liveMonitor from the default primary nav items', () => {
    expect(DEFAULT_PRIMARY_NAV_ITEMS).not.toContain('liveMonitor');
  });

  it('does not render a Live monitor entry even with a legacy active page', () => {
    const { container } = mountSidebar({ activePage: 'monitor' });
    expect(buttonByText(container, 'Live monitor')).toBeUndefined();
    expect(container.textContent).not.toMatch(
      /sidebar\.liveMonitor|Live monitor/i,
    );
  });

  it('does not localize or render the retired entry in zh-CN', () => {
    const { container } = mountSidebar({ activePage: 'monitor' }, 'zh-CN');
    expect(container.textContent).not.toContain('实时监控墙');
    expect(container.textContent).not.toMatch(/sidebar\.liveMonitor/i);
  });

  it('keeps the entry absent in the rail layout as well', () => {
    const { container } = mountSidebar({
      layout: 'rail',
      activePage: 'monitor',
    });
    expect(buttonByText(container, 'Live monitor')).toBeUndefined();
    expect(container.textContent).not.toMatch(
      /sidebar\.liveMonitor|Live monitor/i,
    );
  });
});
