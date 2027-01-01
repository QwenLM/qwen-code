/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { isTerminalWorkspaceAvailable } from './components/artifacts/TerminalResources';

const cwd = '/tmp/project';
const storageKey = 'qwen-code-web-shell-right-panel-state';
const targetKey = `${cwd}\0session-2`;
const terminal = (title: string) => ({
  id: `terminal:${title}`,
  kind: 'terminal',
  title,
  workspaceCwd: cwd,
});
const targetPanel = () =>
  JSON.parse(localStorage.getItem(storageKey)!)[targetKey];
const activeTerminal = () =>
  document
    .querySelector('[data-terminal-id][data-enabled="true"]')
    ?.getAttribute('data-terminal-id');

function seedRemoteFixture(trusted = true) {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'primary', cwd, primary: true, trusted }],
  } as typeof mockWorkspace.capabilities;
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd(),
    listWorkspaceSessions: async () => [
      { sessionId: 'session-2', workspaceCwd: cwd, displayName: 'Project B' },
    ],
  });
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`${cwd}\0session-1`]: {
        open: true,
        activeTabId: 'terminal:Source',
        tabs: [terminal('Source')],
      },
      [targetKey]: {
        open: false,
        activeTabId: 'terminal:Build',
        tabs: [terminal('Build'), terminal('Tests')],
      },
    }),
  );
}
async function openTerminalManager(language: 'en' | 'zh-CN' = 'en') {
  const zh = language === 'zh-CN';
  act(() => {
    document
      .querySelector(`button[aria-label="${zh ? '添加页签' : 'Add panel'}"]`)!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  await flush();
  act(() => {
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find(
        (node) => node.textContent === (zh ? '管理终端' : 'Manage terminals'),
      )!
      .click();
  });
  await flush();
}

async function jumpToTests(
  targetOpen = false,
  direct = false,
  fullscreen = false,
  legacy = false,
) {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: legacy ? [] : ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
  if (legacy) {
    mockWorkspace.client.listWorkspaceSessions.mockResolvedValue([
      { sessionId: 'session-2', workspaceCwd: cwd, displayName: 'Project B' },
    ]);
  }
  const scoped = {
    ...mockWorkspace.client.workspaceByCwd(),
    listWorkspaceSessions: async () => [
      { sessionId: 'session-2', workspaceCwd: cwd, displayName: 'Project B' },
    ],
  };
  mockWorkspace.client.workspaceByCwd.mockReturnValue(scoped);
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`${cwd}\0session-1`]: {
        open: true,
        activeTabId: 'terminal:Source',
        tabs: [terminal('Source')],
      },
      [targetKey]: {
        open: targetOpen,
        activeTabId: 'terminal:Build',
        tabs: [terminal('Build'), terminal('Tests')],
      },
    }),
  );
  const { rerender } = renderApp({
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  expect(activeTerminal()).toBe('terminal:Source');
  if (fullscreen) {
    const fullscreenButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    );
    expect(fullscreenButton).not.toBeNull();
    act(() => fullscreenButton!.click());
    await flush();
    expect(
      document.querySelector('button[aria-label="Exit fullscreen"]'),
    ).not.toBeNull();
  }
  act(() => {
    document
      .querySelector('button[aria-label="Add panel"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  await flush();
  const manage = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((node) => node.textContent === 'Manage terminals');
  expect(manage).toBeDefined();
  act(() => manage!.click());
  await flush();
  expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(cwd);
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Project B · Tests"]',
      )!
      .click(),
  );
  await flush();
  expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
    'session-2',
    expect.objectContaining({ workspaceCwd: cwd }),
  );
  mockConnection.sessionId = 'session-2';
  if (!direct) {
    mockConnection.loadingTranscript = true;
    rerender();
    await flush();
  }
  return (loading = false) => {
    mockConnection.loadingTranscript = loading;
    rerender();
  };
}

function installDockBreakpoint(initial = true) {
  const dockQuery = '(min-width: 1001px)';
  let dockMatches = initial;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === dockQuery ? dockMatches : query.includes('min-width'),
      media: query,
      addEventListener: vi.fn((type: string, handler: unknown) => {
        if (type === 'change' && query === dockQuery) {
          listeners.add(handler as (event: { matches: boolean }) => void);
        }
      }),
      removeEventListener: vi.fn((type: string, handler: unknown) => {
        if (type === 'change' && query === dockQuery) {
          listeners.delete(handler as (event: { matches: boolean }) => void);
        }
      }),
    })),
  });
  return {
    listeners,
    async fire(matches: boolean) {
      dockMatches = matches;
      await act(async () => {
        listeners.forEach((handler) => handler({ matches }));
        await Promise.resolve();
      });
    },
  };
}

it.each([true, false])(
  'opens the requested terminal instead of the saved active tab (direct: %s)',
  async (direct) => {
    const startRestore = await jumpToTests(false, direct);
    startRestore();
    await flush();
    expect(activeTerminal()).toBe('terminal:Tests');
    expect(targetPanel().tabs).toContainEqual(
      expect.objectContaining({
        id: 'terminal:Tests',
        selectedAt: expect.any(Number),
      }),
    );
    expect(targetPanel().tabs).toContainEqual(
      expect.objectContaining({ id: 'terminal:Build' }),
    );
    expect(targetPanel()).toMatchObject({
      open: true,
      activeTabId: 'terminal:Tests',
    });
  },
);

it('loads the cross-session catalog while the right panel is fullscreen', async () => {
  const startRestore = await jumpToTests(false, false, true);
  startRestore();
  await flush();
  expect(activeTerminal()).toBe('terminal:Tests');
  expect(targetPanel()).toMatchObject({
    open: true,
    activeTabId: 'terminal:Tests',
  });
});

it('falls back to the legacy session route on daemons without qualified REST', async () => {
  const startRestore = await jumpToTests(false, false, false, true);
  expect(mockWorkspace.client.listWorkspaceSessions).toHaveBeenCalledWith(
    cwd,
    expect.objectContaining({ archiveState: 'active' }),
  );
  startRestore();
  await flush();
  expect(activeTerminal()).toBe('terminal:Tests');
});

it('shows a localized message when opening a remote terminal fails', async () => {
  seedRemoteFixture();
  mockSessionActions.loadSession.mockRejectedValueOnce(
    new Error('POST /session/session-2/load: boomxx'),
  );
  const onToast = vi.fn();
  const { rerender } = renderApp({
    language: 'zh-CN',
    onToast,
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  await openTerminalManager('zh-CN');
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="打开: Project B · Tests"]',
      )!
      .click(),
  );
  await flush();
  expect(onToast).toHaveBeenCalledWith('error', '会话加载失败');
  expect(onToast).not.toHaveBeenCalledWith(
    'error',
    expect.stringContaining('boomxx'),
  );
  expect(activeTerminal()).toBe('terminal:Source');
  expect(
    JSON.parse(localStorage.getItem(storageKey)!)[`${cwd}\0session-1`],
  ).toMatchObject({
    open: true,
    tabs: [expect.objectContaining({ id: 'terminal:Source' })],
  });
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  expect(document.querySelector('[data-terminal-id]')).toBeNull();
  expect(targetPanel()).toMatchObject({ open: false });
});

it('does not toast when a remote terminal open is aborted', async () => {
  seedRemoteFixture();
  mockSessionActions.loadSession.mockRejectedValueOnce(
    Object.assign(new Error('cancelled'), { name: 'AbortError' }),
  );
  const onToast = vi.fn();
  const { rerender } = renderApp({
    onToast,
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  await openTerminalManager();
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Project B · Tests"]',
      )!
      .click(),
  );
  await flush();
  expect(onToast).not.toHaveBeenCalled();
  expect(activeTerminal()).toBe('terminal:Source');
  expect(
    JSON.parse(localStorage.getItem(storageKey)!)[`${cwd}\0session-1`],
  ).toMatchObject({
    open: true,
    tabs: [expect.objectContaining({ id: 'terminal:Source' })],
  });
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  expect(document.querySelector('[data-terminal-id]')).toBeNull();
  expect(targetPanel()).toMatchObject({ open: false });
});

it('surfaces overload refusal for a classified remote terminal open failure', async () => {
  seedRemoteFixture();
  const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
  mockSessionActions.loadSession.mockRejectedValueOnce(
    new DaemonHttpError(
      503,
      {
        error: 'System overloaded (cpu_load)',
        code: 'system_overloaded',
        reason: 'cpu_load',
        loadRatio: 2.8,
        eventLoopLagP99Ms: 24,
      },
      'System overloaded (cpu_load)',
    ),
  );
  const onToast = vi.fn();
  renderApp({ onToast, rightPanel: { items: ['terminal'] } });
  await flush();
  await openTerminalManager();
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Project B · Tests"]',
      )!
      .click(),
  );
  await flush();
  await vi.waitFor(() => {
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('System overloaded'),
    );
  });
  expect(onToast).not.toHaveBeenCalledWith(
    'error',
    'Failed to load conversation',
  );
  expect(activeTerminal()).toBe('terminal:Source');
  expect(
    JSON.parse(localStorage.getItem(storageKey)!)[`${cwd}\0session-1`],
  ).toMatchObject({
    open: true,
    tabs: [expect.objectContaining({ id: 'terminal:Source' })],
  });
});

it.each([
  ['worktree lock', 409, { code: 'worktree_git_locked' }],
  ['restore integrity', 409, { code: 'worktree_sidecar_missing' }],
  ['acp capacity', 503, { code: 'acp_child_capacity_exhausted' }],
] as const)(
  'routes classified remote open failures through reportError: %s',
  async (_name, status, body) => {
    seedRemoteFixture();
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockSessionActions.loadSession.mockRejectedValueOnce(
      new DaemonHttpError(status, body as never, 'failed'),
    );
    const onToast = vi.fn();
    renderApp({ onToast, rightPanel: { items: ['terminal'] } });
    await flush();
    await openTerminalManager();
    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Open: Project B · Tests"]',
        )!
        .click(),
    );
    await flush();
    await vi.waitFor(() => {
      expect(onToast).toHaveBeenCalled();
    });
    expect(onToast).not.toHaveBeenCalledWith(
      'error',
      'Failed to load conversation',
    );
  },
);

it('does not expose terminal management in an untrusted workspace', async () => {
  seedRemoteFixture(false);
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  mockWorkspace.client.workspaceByCwd.mockClear();
  mockWorkspace.client.listWorkspaceSessions.mockClear();
  const add = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  );
  expect(add).not.toBeNull();
  act(() =>
    add!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  await flush();
  const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
  expect(items.length).toBeGreaterThan(0);
  expect(items.some((node) => node.textContent === 'Manage terminals')).toBe(
    false,
  );
  expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
  expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
});

it('pins every terminal workspace predicate guard', () => {
  const trusted = [{ cwd, trusted: true }];
  expect(isTerminalWorkspaceAvailable(true, false, trusted, cwd)).toBe(true);
  expect(isTerminalWorkspaceAvailable(false, false, trusted, cwd)).toBe(false);
  expect(isTerminalWorkspaceAvailable(true, true, trusted, cwd)).toBe(false);
  expect(
    isTerminalWorkspaceAvailable(
      true,
      false,
      [{ cwd: '/other', trusted: true }],
      cwd,
    ),
  ).toBe(false);
  expect(
    isTerminalWorkspaceAvailable(true, false, [{ cwd, trusted: false }], cwd),
  ).toBe(false);
});

it('does not expose terminal management in managed mode', async () => {
  seedRemoteFixture();
  renderApp({
    managedAgentProvider: {
      storageKey: 'managed-terminal-manager-test',
      canCancel: true,
      listSessions: vi.fn(),
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    },
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  expect(document.querySelector('button[aria-label="Add panel"]')).toBeNull();
  expect(
    document.querySelector('[data-testid="right-panel-manage-terminals"]'),
  ).toBeNull();
});

it('does not expose terminal management for a different trusted workspace', async () => {
  seedRemoteFixture();
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'other', cwd: '/other', primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const add = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  );
  expect(add).not.toBeNull();
  act(() =>
    add!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  await flush();
  const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
  expect(items.length).toBeGreaterThan(0);
  expect(items.some((node) => node.textContent === 'Manage terminals')).toBe(
    false,
  );
});

it('does not expose the empty-panel manager for a different trusted workspace', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'other', cwd: '/other', primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`${cwd}\0session-1`]: { open: true, activeTabId: null, tabs: [] },
    }),
  );
  const { rerender } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  expect(
    document.querySelector('[data-testid="right-panel-empty-actions"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('[data-testid="right-panel-manage-terminals"]'),
  ).toBeNull();
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
  rerender();
  await flush();
  expect(
    document.querySelector('[data-testid="right-panel-manage-terminals"]'),
  ).not.toBeNull();
});

it('does not expose terminal management while disconnected', async () => {
  seedRemoteFixture();
  const { rerender } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  mockConnection.status = 'disconnected';
  rerender();
  await flush();
  mockWorkspace.client.workspaceByCwd.mockClear();
  mockWorkspace.client.listWorkspaceSessions.mockClear();
  const add = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  );
  expect(add).not.toBeNull();
  act(() =>
    add!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  await flush();
  const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
  expect(items.length).toBeGreaterThan(0);
  expect(items.some((node) => node.textContent === 'Manage terminals')).toBe(
    false,
  );
  expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
  expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
});

it('lists only local tabs when the sidebar is disabled', async () => {
  seedRemoteFixture();
  renderApp({
    sidebar: { enabled: false },
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  mockWorkspace.client.workspaceByCwd.mockClear();
  mockWorkspace.client.listWorkspaceSessions.mockClear();
  await openTerminalManager();
  expect(
    document.querySelector(
      'button[aria-label="Open: Current session · Source"]',
    ),
  ).not.toBeNull();
  expect(
    document.querySelector('button[aria-label^="Open: Project B"]'),
  ).toBeNull();
  expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
  expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
});

it('does not open a pending remote jump after its tab bar closes the panel', async () => {
  seedRemoteFixture();
  let finishLoad!: () => void;
  mockSessionActions.loadSession.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishLoad = resolve;
      }),
  );
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const { rerender } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await openTerminalManager();
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Project B · Tests"]',
      )!
      .click(),
  );
  await flush();
  const closeSource = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Terminate and close: Source"]',
  )!;
  expect(closeSource).not.toBeNull();
  act(() => closeSource.click());
  await flush();
  act(() => finishLoad());
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  expect(document.querySelector('[data-terminal-id]')).toBeNull();
  confirm.mockRestore();
});

it('does not open a pending remote jump after the manager closes the last local tab', async () => {
  seedRemoteFixture();
  let finishLoad!: () => void;
  mockSessionActions.loadSession.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishLoad = resolve;
      }),
  );
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const { rerender } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await openTerminalManager();
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Project B · Tests"]',
      )!
      .click(),
  );
  await flush();
  act(() =>
    testState.latestArtifactPanelProps!.onCloseTab('terminal:Source', true),
  );
  await flush();
  act(() => finishLoad());
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  expect(document.querySelector('[data-terminal-id]')).toBeNull();
  expect(targetPanel()).toMatchObject({ open: false });
  confirm.mockRestore();
});

it('closes the terminal manager when the active session changes', async () => {
  seedRemoteFixture();
  const stored = JSON.parse(localStorage.getItem(storageKey)!);
  stored[targetKey].open = true;
  stored[targetKey].activeTabId = 'terminal:Tests';
  localStorage.setItem(storageKey, JSON.stringify(stored));
  const { container, rerender } = renderApp({
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  await openTerminalManager();
  expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
  });
});

it('keeps the manager mounted when closing the last local terminal tab', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd(),
    listWorkspaceSessions: async () => [
      { sessionId: 'session-2', workspaceCwd: cwd, displayName: 'Project B' },
    ],
  });
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`${cwd}\0session-1`]: {
        open: true,
        activeTabId: 'terminal:Source',
        tabs: [terminal('Source')],
      },
      [targetKey]: {
        open: false,
        activeTabId: 'terminal:Build',
        tabs: [terminal('Build'), terminal('Tests')],
      },
    }),
  );
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  act(() => {
    document
      .querySelector('button[aria-label="Add panel"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  await flush();
  act(() => {
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((node) => node.textContent === 'Manage terminals')!
      .click();
  });
  await flush();
  const content = document.querySelector<HTMLElement>(
    '[data-slot="dialog-content"]',
  )!;
  const closeLocal = content.querySelector<HTMLButtonElement>(
    'button[aria-label="Terminate and close: Source"]',
  )!;
  closeLocal.focus();
  act(() => closeLocal.click());
  await vi.waitFor(() => {
    expect(confirm).toHaveBeenCalled();
    expect(
      document.querySelector('button[aria-label="Open: Project B · Tests"]'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(content);
    expect(
      JSON.parse(localStorage.getItem(storageKey)!)[`${cwd}\0session-1`].open,
    ).toBe(false);
  });
  const emptyManage = document.querySelector<HTMLButtonElement>(
    '[data-testid="right-panel-manage-terminals"]',
  )!;
  expect(emptyManage).not.toBeNull();
  await act(async () => {
    content.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(document.activeElement).toBe(emptyManage);
  });
  confirm.mockRestore();
});

it('keeps a terminal manually opened while the jump target is restoring', async () => {
  const startRestore = await jumpToTests();
  startRestore();
  // Open a terminal before the asynchronous tab restore commits.
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Backquote',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  const manual = activeTerminal();
  expect(manual).toMatch(/^terminal:/);
  expect(['terminal:Source', 'terminal:Build', 'terminal:Tests']).not.toContain(
    manual,
  );
  await flush();
  expect(activeTerminal()).toBe(manual);
  expect(targetPanel()).toMatchObject({ open: true, activeTabId: manual });
  expect(targetPanel().tabs).toContainEqual(
    expect.objectContaining({ id: 'terminal:Tests' }),
  );
});

it('keeps a terminal opened during transcript loading selected while artifacts load', async () => {
  const startRestore = await jumpToTests(false, false);
  let finishArtifacts!: (value: { artifacts: never[] }) => void;
  mockSessionActions.loadArtifacts.mockImplementationOnce(
    () =>
      new Promise<{ artifacts: never[] }>((resolve) => {
        finishArtifacts = resolve;
      }),
  );
  mockConnection.capabilities.features = ['web_terminal', 'session_artifacts'];
  startRestore(true);
  await flush();
  expect(finishArtifacts).toBeDefined();
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Backquote',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  const manual = activeTerminal();
  expect(manual).toMatch(/^terminal:/);
  expect(['terminal:Source', 'terminal:Build', 'terminal:Tests']).not.toContain(
    manual,
  );
  startRestore(false);
  await flush();
  expect(testState.latestArtifactPanelProps?.restoring).toBe(false);
  expect(activeTerminal()).toBe(manual);
  expect(testState.latestArtifactPanelProps?.tabs).not.toContainEqual(
    expect.objectContaining({ id: 'terminal:Tests' }),
  );
  await act(async () => finishArtifacts({ artifacts: [] }));
  await flush();
  expect(activeTerminal()).toBe(manual);
  expect(targetPanel()).toMatchObject({ open: true, activeTabId: manual });
  expect(targetPanel().tabs).toContainEqual(
    expect.objectContaining({ id: manual }),
  );
  expect(targetPanel().tabs).toContainEqual(
    expect.objectContaining({ id: 'terminal:Tests' }),
  );
  expect(
    targetPanel().tabs.find(
      (tab: { id: string }) => tab.id === 'terminal:Tests',
    )?.selectedAt,
  ).toBeUndefined();
});

it('moves focus to the mounted panel when the manager crosses the dock breakpoint', async () => {
  seedRemoteFixture();
  const dock = installDockBreakpoint();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await openTerminalManager();
  expect(dock.listeners.size).toBeGreaterThan(0);
  const open = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open: Current session · Source"]',
  )!;
  expect(open).not.toBeNull();
  open.focus();
  expect(document.activeElement).toBe(open);
  await dock.fire(false);
  await flush();
  expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
  expect(
    document.querySelector('[data-artifact-panel-drawer="true"]'),
  ).not.toBeNull();
  await vi.waitFor(() => {
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Add panel',
    );
  });
});

it('keeps Add panel focus recovery across the breakpoint without management', async () => {
  seedRemoteFixture(false);
  const dock = installDockBreakpoint();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  expect(testState.latestArtifactPanelProps?.terminalScope).toBeUndefined();
  const add = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  )!;
  expect(add).not.toBeNull();
  add.focus();
  expect(document.activeElement).toBe(add);
  expect(dock.listeners.size).toBeGreaterThan(0);
  await dock.fire(false);
  await flush();
  await vi.waitFor(() => {
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Add panel',
    );
  });
});

it('moves focus to the empty panel actions when the manager crosses the dock breakpoint', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`${cwd}\0session-1`]: { open: true, activeTabId: null, tabs: [] },
    }),
  );
  const dock = installDockBreakpoint();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const manage = document.querySelector<HTMLButtonElement>(
    '[data-testid="right-panel-manage-terminals"]',
  )!;
  expect(manage).not.toBeNull();
  manage.focus();
  expect(document.activeElement).toBe(manage);
  expect(dock.listeners.size).toBeGreaterThan(0);
  await dock.fire(false);
  await flush();
  await vi.waitFor(() => {
    expect(
      document.querySelector('[data-artifact-panel-drawer="true"]'),
    ).not.toBeNull();
    expect(
      document.activeElement?.closest('[data-artifact-panel-drawer="true"]'),
    ).not.toBeNull();
  });
});

it('does not offer terminal management while a sidebar session switch is pending', async () => {
  seedRemoteFixture();
  let finishLoad!: () => void;
  mockSessionActions.loadSession.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishLoad = resolve;
      }),
  );
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await openTerminalManager();
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open: Project B · Tests"]',
      )!
      .click(),
  );
  await flush();
  mockWorkspace.client.workspaceByCwd.mockClear();
  mockWorkspace.client.listWorkspaceSessions.mockClear();
  const add = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  );
  expect(add).not.toBeNull();
  act(() =>
    add!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  await flush();
  expect(
    Array.from(document.querySelectorAll('[role="menuitem"]')).some(
      (node) => node.textContent === 'Manage terminals',
    ),
  ).toBe(false);
  expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
  expect(mockWorkspace.client.listWorkspaceSessions).not.toHaveBeenCalled();
  act(() => finishLoad());
  await flush();
});

it('does not offer terminal management on the missing-session screen', async () => {
  seedRemoteFixture();
  mockConnection.status = 'connected';
  mockConnection.sessionId = undefined;
  mockConnection.missingSession = true;
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`draft\0${cwd}`]: {
        open: true,
        activeTabId: 'terminal:Local',
        tabs: [terminal('Local')],
      },
    }),
  );
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  expect(testState.latestArtifactPanelProps?.terminalScope).toBeUndefined();
  expect(
    document.querySelector('[data-testid="right-panel-manage-terminals"]'),
  ).toBeNull();
});

it('does not offer terminal management while the right panel is restoring', async () => {
  seedRemoteFixture();
  const { rerender } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  expect(testState.latestArtifactPanelProps?.terminalScope).toBeDefined();
  mockConnection.loadingTranscript = true;
  rerender();
  await flush();
  expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
  expect(testState.latestArtifactPanelProps?.terminalScope).toBeUndefined();
  mockConnection.loadingTranscript = false;
  rerender();
  await flush();
  expect(testState.latestArtifactPanelProps?.terminalScope).toBeDefined();
});

it('drops the previous session tabs when restoring the target panel', async () => {
  const startRestore = await jumpToTests(false, true);
  startRestore();
  await flush();
  expect(targetPanel().tabs.map((tab: { id: string }) => tab.id)).toEqual([
    'terminal:Build',
    'terminal:Tests',
  ]);
});

it('blocks manual terminal creation while a pending jump is restoring', async () => {
  await jumpToTests(true);
  expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Backquote',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs ?? []).toHaveLength(0);
});

it('focuses only the active terminal tab when opening from the manager', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    features: ['workspace_qualified_rest_core'],
    workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`${cwd}\0session-1`]: {
        open: true,
        activeTabId: 'terminal:Source',
        tabs: [terminal('Source'), terminal('Second')],
      },
    }),
  );
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  expect(activeTerminal()).toBe('terminal:Source');
  await openTerminalManager();
  const open = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open: Current session · Source"]',
  )!;
  await act(async () => open.click());
  await vi.waitFor(() => {
    expect(testState.terminalFocusCalls).toEqual(['terminal:Source']);
  });
});

it('focuses the selected local terminal after opening it from the manager', async () => {
  seedRemoteFixture();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await openTerminalManager();
  const open = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open: Current session · Source"]',
  )!;
  expect(open).not.toBeNull();
  await act(async () => open.click());
  await vi.waitFor(() => {
    expect(testState.terminalFocusCalls).toContain('terminal:Source');
  });
});

it('respects a dismissal across reconnects while the target transcript loads', async () => {
  const update = await jumpToTests(true);
  expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
  act(() => testState.latestArtifactPanelProps!.onClose());
  mockConnection.status = 'disconnected';
  update(true);
  await flush();
  mockConnection.status = 'connected';
  update();
  await flush();
  expect(targetPanel()).toMatchObject({
    open: false,
    activeTabId: 'terminal:Build',
  });
});

it('does not reopen a panel closed while the jump target is restoring', async () => {
  const startRestore = await jumpToTests(true);
  startRestore();
  expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
  act(() => testState.latestArtifactPanelProps!.onClose());
  await flush();
  expect(targetPanel()).toMatchObject({
    open: false,
    activeTabId: 'terminal:Build',
  });
});
