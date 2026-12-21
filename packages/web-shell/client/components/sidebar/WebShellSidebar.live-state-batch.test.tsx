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
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const probe = vi.hoisted(() => ({
  options: undefined as { maxBatchWorkspaces?: number } | undefined,
}));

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

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: (
    _client: unknown,
    options: { maxBatchWorkspaces?: number },
  ) => {
    probe.options = options;
    return new Map();
  },
}));

const { I18nProvider } = await import('../../i18n');
const { BrandProvider } = await import('../../brandContext');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

function renderSidebar() {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BrandProvider value={{}}>
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenWorkflows={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onLeaveCurrentStandaloneForDelete={async () => false}
            onNewSession={() => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            theme="dark"
            onThemeChange={() => {}}
            footer={{ items: ['version'] }}
          />
        </BrandProvider>
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  probe.options = undefined;
  mocks.connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: [],
  };
  mocks.workspace.capabilities = undefined;
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe('WebShellSidebar live-state batch capability wiring', () => {
  it('forwards workspace capabilities limits.maxSessionLiveStateBatchWorkspaces', () => {
    mocks.workspace.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [],
      limits: { maxSessionLiveStateBatchWorkspaces: 100 },
    } as unknown as typeof mocks.workspace.capabilities;
    renderSidebar();
    expect(probe.options?.maxBatchWorkspaces).toBe(100);
  });
});
