// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  sidebarSessionPage,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
  connection: { capabilities: undefined },
});
const { connection, workspace, workspaceActions, loadSession } = mocks;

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

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const fullCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'session_organization',
    'session_export',
    'session_archive',
    'workspace_session_metadata',
  ],
};

let root: Root | undefined;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let listWorkspaceSessionsPageSpy: ReturnType<typeof vi.fn>;

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
): void {
  act(() => {
    root?.render(
      <I18nProvider language="en">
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

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: false,
  });
  connection.capabilities = fullCapabilities;
  connection.sessionId = 'other-current';
  connection.workspaceCwd = '/tmp/project';
  workspace.capabilities = {
    ...fullCapabilities,
    workspaceCwd: '/tmp/project',
  };
  (workspace as unknown as { workspaceCwd: string }).workspaceCwd =
    '/tmp/project';
  listWorkspaceSessionsPageSpy = workspace.client.listWorkspaceSessionsPage;
  listWorkspaceSessionsPageSpy.mockImplementation(
    () => new Promise<never>(() => {}),
  );
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessionsPage: vi.fn(() => new Promise<never>(() => {})),
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: workspaceActions.listSessionGroups,
    updateSessionMetadata: vi.fn().mockResolvedValue({}),
    updateSessionOrganization: workspaceActions.updateSessionOrganization,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  loadSession.mockClear();
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container?.remove();
  portalRoot?.remove();
  vi.restoreAllMocks();
});

describe('WebShellSidebar optimistic primary creation during initial load', () => {
  it('keeps the created session row instead of replacing it with the skeleton while the first page is unresolved', async () => {
    const optimistic: DaemonSessionSummary = makeSession('optimistic-created', {
      displayName: 'Freshly created task',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      createdAt: '2026-12-15T07:00:00.000Z',
      updatedAt: '2026-12-15T07:00:00.000Z',
    });
    renderSidebar({
      creations: {
        rows: [
          {
            key: 1,
            client: workspace.client as unknown as DaemonClient,
            workspaceCwd: '/tmp/project',
            sourceType: 'default',
            displayName: 'Freshly created task',
            session: optimistic,
          },
        ],
        remove: vi.fn(),
      },
    });
    await flushSidebar();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(document.hidden).toBe(false);
    expect(listWorkspaceSessionsPageSpy).toHaveBeenCalled();
    expect(container.textContent).toContain('Freshly created task');
    expect(
      container.querySelector('[data-web-shell-workspace-sessions-loading]'),
    ).toBeNull();
  });
});
