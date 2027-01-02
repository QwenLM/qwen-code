// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  activeTerminal,
  cwd,
  jumpToTests,
  openTerminalManager,
  savedPanels,
  seedRemoteFixture,
  sourceKey,
  targetPanel,
  terminal,
} from './test/app-terminal-resources-fixture';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

it.each([true, false])(
  'opens the requested terminal instead of the saved active tab (direct: %s)',
  async (direct) => {
    const startRestore = await jumpToTests(false, direct);
    startRestore();
    await flush();
    expect(testState.latestArtifactPanelProps?.terminalScope).toMatchObject({
      cwd,
      sessionId: 'session-2',
    });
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
  expect(savedPanels()[sourceKey]).toMatchObject({
    open: true,
    tabs: [terminal('Source')],
  });
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  expect(document.querySelector('[data-terminal-id]')).toBeNull();
  expect(targetPanel()).toMatchObject({
    open: false,
    tabs: [terminal('Build'), terminal('Tests')],
  });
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
  expect(savedPanels()[sourceKey]).toMatchObject({
    open: true,
    tabs: [terminal('Source')],
  });
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  expect(document.querySelector('[data-terminal-id]')).toBeNull();
  expect(targetPanel()).toMatchObject({
    open: false,
    tabs: [terminal('Build'), terminal('Tests')],
  });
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

it('does not create a terminal during a pending jump into an open panel', async () => {
  const startRestore = await jumpToTests(true);
  expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
  const openTerminal = testState.latestArtifactPanelProps?.onOpenTerminal;
  expect(openTerminal).toBeDefined();
  act(() => openTerminal?.());
  expect(activeTerminal()).toBeUndefined();
  startRestore();
  await flush();
  expect(activeTerminal()).toBe('terminal:Tests');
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
  expect(
    testState.latestArtifactPanelProps?.tabs.map((tab) => tab.id),
  ).not.toContain('terminal:Tests');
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

it('drops the previous session tabs when restoring the target panel', async () => {
  const startRestore = await jumpToTests(false, true);
  startRestore();
  await flush();
  expect(testState.latestArtifactPanelProps?.terminalScope).toMatchObject({
    cwd,
    sessionId: 'session-2',
  });
  expect(activeTerminal()).toBe('terminal:Tests');
  expect(targetPanel()).toMatchObject({
    open: true,
    activeTabId: 'terminal:Tests',
  });
  expect(targetPanel().tabs.map((tab: { id: string }) => tab.id)).toEqual([
    'terminal:Build',
    'terminal:Tests',
  ]);
});

it('blocks manual terminal creation while a pending jump is restoring', async () => {
  await jumpToTests(true);
  expect(testState.latestArtifactPanelProps?.restoring).toBe(true);
  const event = new KeyboardEvent('keydown', {
    code: 'Backquote',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    document.body.dispatchEvent(event);
  });
  await flush();
  expect(event.defaultPrevented).toBe(false);
  expect(testState.latestArtifactPanelProps?.tabs ?? []).toHaveLength(0);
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
