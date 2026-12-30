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
import { expect, it } from 'vitest';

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

async function jumpToTests(targetOpen = false, direct = false) {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: cwd,
    workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
  } as typeof mockWorkspace.capabilities;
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
  const { container, rerender } = renderApp({
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  expect(activeTerminal()).toBe('terminal:Source');
  act(() => {
    container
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
