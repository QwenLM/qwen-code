/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Used by AppTerminalResources tests.
import { act } from 'react';
import { expect } from 'vitest';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './app-fixture';

export const cwd = '/tmp/project';
export const storageKey = 'qwen-code-web-shell-right-panel-state';
export const sourceKey = `${cwd}\0session-1`;
export const targetKey = `${cwd}\0session-2`;
export const terminal = (title: string) => ({
  id: `terminal:${title}`,
  kind: 'terminal',
  title,
  workspaceCwd: cwd,
});
export const savedPanels = () => JSON.parse(localStorage.getItem(storageKey)!);
export const targetPanel = () => savedPanels()[targetKey];
export const activeTerminal = () =>
  Array.from(document.querySelectorAll('[data-terminal-id]'))
    .find((node) => node.closest('[aria-hidden="true"]') === null)
    ?.getAttribute('data-terminal-id');

export function seedRemoteFixture(trusted = true) {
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
export async function openTerminalManager(language: 'en' | 'zh-CN' = 'en') {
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

export async function jumpToTests(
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
  const baseWorkspace = mockWorkspace.client.workspaceByCwd();
  const scoped = {
    ...baseWorkspace,
    listWorkspaceSessions: async () => [
      { sessionId: 'session-2', workspaceCwd: cwd, displayName: 'Project B' },
    ],
  };
  mockWorkspace.client.workspaceByCwd.mockImplementation((workspaceCwd) =>
    workspaceCwd === cwd ? scoped : baseWorkspace,
  );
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
  mockWorkspace.client.workspaceByCwd.mockClear();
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
  if (!legacy)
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
  expect(testState.latestArtifactPanelProps?.terminalScope).toBeUndefined();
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
