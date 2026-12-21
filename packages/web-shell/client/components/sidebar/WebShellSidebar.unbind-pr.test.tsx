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
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  active,
  pinned,
  archived,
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

const { refreshWorkspace } = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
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
    refreshWorkspace,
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

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

function renderSidebar(): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onLeaveCurrentStandaloneForDelete={async () => false}
          onNewSession={() => false}
          onLoadSession={loadSession}
          onError={() => {}}
        />
      </I18nProvider>,
    );
  });
}

async function openSessionMenu(): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  );
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await flushSidebar();
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu!;
}

function menuItem(menu: HTMLElement, label: string): HTMLElement | undefined {
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === label);
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = 's1';
  connection.workspaceCwd = '/tmp/project';
  active.sessions = [];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  useSessionCatalogQueries.mockReturnValue([]);
  mocks.actions.unbindSessionPr.mockReset();
  mocks.actions.unbindSessionPr.mockResolvedValue({ prs: [] });
  refreshWorkspace.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('WebShellSidebar unbind PR', () => {
  it('unbinds a bound PR inside BindSessionPrDialog when session_pr_unbind is advertised, updating the list in place', async () => {
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: [
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_unbind',
      ],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    const pr1 = {
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      state: 'merged' as const,
    };
    const pr2 = {
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'open' as const,
    };
    mocks.actions.unbindSessionPr.mockResolvedValueOnce({
      sessionId: 's1',
      prs: [pr1],
    });
    active.sessions = [
      makeSession('s1', { workspaceCwd: '/tmp/project', prs: [pr1, pr2] }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();

    const remove200 = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove PR #200"]',
    );
    expect(remove200).not.toBeNull();
    act(() => click(remove200!));
    await flushSidebar();

    expect(mocks.actions.unbindSessionPr).toHaveBeenCalledWith({
      number: 200,
      url: pr2.url,
    });
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('button[aria-label="Remove PR #200"]'),
    ).toBeNull();
    expect(
      document.querySelector('button[aria-label="Remove PR #100"]'),
    ).not.toBeNull();
  });

  it('surfaces unbind error and keeps bound list intact when daemon response omits prs', async () => {
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: [
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_unbind',
      ],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    const pr2 = {
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'open' as const,
    };
    mocks.actions.unbindSessionPr.mockResolvedValueOnce({});
    active.sessions = [
      makeSession('s1', { workspaceCwd: '/tmp/project', prs: [pr2] }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    act(() =>
      click(
        document.querySelector<HTMLButtonElement>(
          'button[aria-label="Remove PR #200"]',
        )!,
      ),
    );
    await flushSidebar();

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Unbind PR failed',
    );
    expect(
      document.querySelector('button[aria-label="Remove PR #200"]'),
    ).not.toBeNull();
  });

  it('hides unbind buttons inside BindSessionPrDialog when daemon lacks session_pr_unbind', async () => {
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    active.sessions = [
      makeSession('s1', {
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 200,
            url: 'https://github.com/QwenLM/qwen-code/pull/200',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();

    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('button[aria-label="Remove PR #200"]'),
    ).toBeNull();
  });

  it('routes non-current session unbinds through workspaceByCwd without calling actions.unbindSessionPr (R1-23)', async () => {
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: [
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_unbind',
      ],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    connection.sessionId = 'current-session';
    connection.capabilities = caps;
    workspace.capabilities = caps;
    const pr2 = {
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'open' as const,
    };
    const scopedUpdate = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 's1', prs: [] });
    const workspaceByCwdSpy = vi.fn(() => ({
      updateSessionMetadata: scopedUpdate,
    }));
    workspace.client.workspaceByCwd = workspaceByCwdSpy as never;
    active.sessions = [
      makeSession('s1', { workspaceCwd: '/tmp/project', prs: [pr2] }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    act(() =>
      click(
        document.querySelector<HTMLButtonElement>(
          'button[aria-label="Remove PR #200"]',
        )!,
      ),
    );
    await flushSidebar();

    expect(workspaceByCwdSpy).toHaveBeenCalledWith('/tmp/project');
    expect(scopedUpdate).toHaveBeenCalledWith('s1', {
      unbindPr: { number: 200, url: pr2.url },
    });
    expect(mocks.actions.unbindSessionPr).not.toHaveBeenCalled();
    expect(
      document.querySelector('button[aria-label="Remove PR #200"]'),
    ).toBeNull();
  });

  it('surfaces error and re-enables dialog controls when unbind rejects (R1-24)', async () => {
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: [
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_unbind',
      ],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    const pr2 = {
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'open' as const,
    };
    mocks.actions.unbindSessionPr.mockRejectedValueOnce(new Error('locked'));
    active.sessions = [
      makeSession('s1', { workspaceCwd: '/tmp/project', prs: [pr2] }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    act(() =>
      click(
        document.querySelector<HTMLButtonElement>(
          'button[aria-label="Remove PR #200"]',
        )!,
      ),
    );
    await flushSidebar();

    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Unbind PR failed: locked',
    );
    expect(
      document.querySelector<HTMLInputElement>('input[aria-label="Bind PR"]')!
        .disabled,
    ).toBe(false);
    expect(
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove PR #200"]',
      )!.disabled,
    ).toBe(false);
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
  });
});
