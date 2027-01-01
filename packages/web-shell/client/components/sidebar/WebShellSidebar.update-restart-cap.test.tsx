// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  cap: 180_000,
  props: [] as Array<{ restartUnreachableCapMs?: number }>,
}));

const mocks = createSidebarMocks({
  connectionCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: ['daemon_update'],
  },
});

vi.mock('./UpdateControl', () => ({
  MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS: updateControl.cap,
  UpdateControl: (props: { restartUnreachableCapMs?: number }) => {
    updateControl.props.push(props);
    return null;
  },
}));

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
): void {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: ComponentProps<typeof WebShellSidebar> = {
    collapsed: false,
    layout: 'single',
    activePage: 'home',
    onCollapsedChange: () => {},
    onOpenSettings: () => {},
    onOpenDaemonStatus: () => {},
    onOpenScheduledTasks: () => {},
    onOpenWorkflows: () => {},
    onOpenGoals: () => {},
    onOpenSessions: () => {},
    onOpenSplitView: () => {},
    onNewSession: () => false,
    onLoadSession: vi.fn(),
    onError: () => {},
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
}

function setManagedMarker(present: boolean): void {
  const existing = document.head.querySelector('meta[name="qwen-managed-app"]');
  existing?.remove();
  if (present) {
    const meta = document.createElement('meta');
    meta.name = 'qwen-managed-app';
    meta.content = 'true';
    document.head.appendChild(meta);
  }
}

beforeEach(() => {
  updateControl.props.length = 0;
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
});

afterEach(() => {
  setManagedMarker(false);
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe('WebShellSidebar managed-local update restart cap', () => {
  it('passes the managed-local unreachable cap when the managed app marker is present', () => {
    setManagedMarker(true);
    mountSidebar();
    expect(updateControl.props.length).toBeGreaterThan(0);
    expect(updateControl.props.at(-1)?.restartUnreachableCapMs).toBe(
      updateControl.cap,
    );
  });

  it('leaves the unreachable cap unset for an ordinary daemon without the managed marker', () => {
    setManagedMarker(false);
    mountSidebar();
    expect(updateControl.props.length).toBeGreaterThan(0);
    expect(updateControl.props.at(-1)?.restartUnreachableCapMs).toBeUndefined();
  });

  it('passes the managed-local unreachable cap in rail layout', () => {
    setManagedMarker(true);
    mountSidebar({ layout: 'rail', activePage: 'home' });
    const moreButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (button) =>
        button.getAttribute('aria-label') === 'More' ||
        button.textContent?.trim() === 'More',
    );
    if (updateControl.props.length === 0 && moreButton) {
      act(() => {
        moreButton.click();
      });
    }
    expect(updateControl.props.length).toBeGreaterThan(0);
    expect(updateControl.props.at(-1)?.restartUnreachableCapMs).toBe(
      updateControl.cap,
    );
  });
});
