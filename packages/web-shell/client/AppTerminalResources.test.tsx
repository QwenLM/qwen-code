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
  mockSessionActions.loadSession.mockRejectedValueOnce(
    new Error('POST /session/session-2/load: boomxx'),
  );
  const onToast = vi.fn();
  renderApp({
    language: 'zh-CN',
    onToast,
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  act(() => {
    document
      .querySelector('button[aria-label="添加页签"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  await flush();
  act(() => {
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((node) => node.textContent === '管理终端')!
      .click();
  });
  await flush();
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
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(confirm).toHaveBeenCalled();
  expect(
    document.querySelector('button[aria-label="Open: Project B · Tests"]'),
  ).not.toBeNull();
  expect(document.activeElement).toBe(content);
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
