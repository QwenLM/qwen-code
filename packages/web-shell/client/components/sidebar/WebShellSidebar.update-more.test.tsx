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

const updateControl = vi.hoisted(() => ({
  onVisibilityChange: undefined as ((visible: boolean) => void) | undefined,
}));

vi.mock('./UpdateControl', () => ({
  MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS: 180_000,
  UpdateControl: (props: {
    onVisibilityChange?: (visible: boolean) => void;
  }) => {
    updateControl.onVisibilityChange = props.onVisibilityChange;
    return null;
  },
}));

const mocks = createSidebarMocks({
  connectionCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: ['daemon_update'],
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
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function mountSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: ComponentProps<typeof WebShellSidebar> = {
    collapsed: false,
    layout: 'rail',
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
      <I18nProvider language="en">
        <WebShellSidebar {...props} />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return { container, props, root };
}

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  updateControl.onVisibilityChange = undefined;
});

describe('WebShellSidebar update-only More content', () => {
  it('creates More only when the update control reports visible content', () => {
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: { items: ['settings', 'update'] },
      canOpenSettings: true,
    });
    expect(
      container.querySelector('[data-web-shell-settings-shortcut]'),
    ).not.toBeNull();
    expect(updateControl.onVisibilityChange).toBeTypeOf('function');
    expect(
      container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();

    act(() => updateControl.onVisibilityChange?.(true));
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(trigger).not.toBeNull();
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    act(() => updateControl.onVisibilityChange?.(false));
    expect(
      container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-settings-shortcut]'),
    );
  });
});
