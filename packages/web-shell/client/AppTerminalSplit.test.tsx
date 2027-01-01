/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  deferred,
  editorCommit,
  flush,
  mockConnection,
  mockReleaseWebTerminal,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import {
  activateSplitPane,
  addSplitPane,
  chooseMenu,
  panelState,
  pressBackquote,
  setupTerminalApp,
  splitSidebar,
  terminalTabs,
} from './test/terminal-app-fixture';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

function enterSplit() {
  act(() =>
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '\\',
        code: 'Backslash',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
}

it('creates panel-menu terminals in the active split pane session and workspace', async () => {
  setupTerminalApp();
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();
  enterSplit();
  await flush();
  await addSplitPane('session-2');
  await activateSplitPane(container, 'session-2', '/tmp/review-beta');
  await pressBackquote();
  const first = panelState().activeTabId!;
  await chooseMenu(document.body, 'New terminal');
  const second = panelState().activeTabId!;
  expect(second).not.toBe(first);
  expect(panelState().tabs.find((tab) => tab.id === second)).toMatchObject({
    workspaceCwd: '/tmp/review-beta',
    sessionId: 'session-2',
  });
  expect(testState.terminalPanelProps.get(second)?.cwd).toBe(
    '/tmp/review-beta',
  );

  await activateSplitPane(container, 'session-1', '/tmp/project');
  await activateSplitPane(container, 'session-2', undefined);
  await chooseMenu(document.body, 'New terminal');
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(2);
  expect(panelState().activeTabId).toBe(second);
});

it('assigns a draft-created terminal to the materialized session before split reuse', async () => {
  setupTerminalApp();
  mockConnection.sessionId = undefined;
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-A';
    return { sessionId: 'session-A' };
  });
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();
  await pressBackquote();
  const draftTab = terminalTabs()[0];
  expect(draftTab).toBeDefined();
  expect(draftTab?.sessionId).toBeUndefined();
  const draftId = draftTab!.id;

  await act(async () => {
    testState.latestChatEditorProps?.onSubmit(
      'hello',
      undefined,
      undefined,
      editorCommit,
    );
    await vi.waitFor(() =>
      expect(mockSessionActions.createSession).toHaveBeenCalled(),
    );
  });
  await flush();
  await vi.waitFor(() => {
    expect(terminalTabs().find((tab) => tab.id === draftId)?.sessionId).toBe(
      'session-A',
    );
  });
  const key = '/tmp/project\0session-A';
  expect(panelState(key).tabs.find((tab) => tab.id === draftId)).toMatchObject({
    sessionId: 'session-A',
  });

  if (panelState(key).open) await pressBackquote();
  expect(panelState(key).open).toBe(false);
  enterSplit();
  await flush();
  await addSplitPane('session-2');
  await activateSplitPane(container, 'session-2', '/tmp/project');
  await pressBackquote();
  const betaId = panelState(key).activeTabId!;
  expect(betaId).not.toBe(draftId);
  expect(panelState(key).tabs.find((tab) => tab.id === draftId)).toMatchObject({
    sessionId: 'session-A',
  });
  expect(panelState(key).tabs.find((tab) => tab.id === betaId)).toMatchObject({
    sessionId: 'session-2',
    workspaceCwd: '/tmp/project',
  });

  await pressBackquote();
  await activateSplitPane(container, 'session-A', '/tmp/project');
  await pressBackquote();
  expect(panelState(key).activeTabId).toBe(draftId);
});

it('continues following dead reuse candidates before creating a fresh terminal', async () => {
  setupTerminalApp();
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const first = panelState().activeTabId!;
  await chooseMenu(container, 'New terminal');
  const second = panelState().activeTabId!;
  act(() => testState.latestArtifactPanelProps?.onSelectTab?.(first));
  await flush();
  await pressBackquote();
  await pressBackquote();
  expect(panelState().activeTabId).toBe(first);

  act(() =>
    testState.terminalPanelProps.get(first)?.onUnavailable?.(first, true, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(second);
  act(() =>
    testState.terminalPanelProps
      .get(second)
      ?.onUnavailable?.(second, true, true),
  );
  await flush();
  const third = panelState().activeTabId!;
  expect(third).not.toBe(first);
  expect(third).not.toBe(second);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(3);
});

it('stops the reuse fallback when the user selects another tab manually', async () => {
  setupTerminalApp();
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const first = panelState().activeTabId!;
  await chooseMenu(container, 'New terminal');
  const second = panelState().activeTabId!;
  act(() => testState.latestArtifactPanelProps?.onSelectTab?.(first));
  await flush();
  await pressBackquote();
  await pressBackquote();
  act(() =>
    testState.terminalPanelProps.get(first)?.onUnavailable?.(first, true, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(second);
  act(() => testState.latestArtifactPanelProps?.onSelectTab?.(first));
  await flush();
  act(() =>
    testState.terminalPanelProps
      .get(second)
      ?.onUnavailable?.(second, true, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(first);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(2);
});

it('does not move off a healthy reused terminal after a later replayed exit', async () => {
  setupTerminalApp();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const live = panelState().activeTabId!;
  await pressBackquote();
  await pressBackquote();
  expect(panelState().activeTabId).toBe(live);
  const disconnect = testState.terminalPanelProps.get(live)!.onLive!(live);
  disconnect();
  act(() =>
    testState.terminalPanelProps.get(live)?.onUnavailable?.(live, true, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(live);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(1);
});

it('ignores Ctrl+Backquote while the active split pane awaits approval', async () => {
  setupTerminalApp();
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();
  enterSplit();
  await flush();
  await addSplitPane('session-2');
  await activateSplitPane(container, 'session-2', '/tmp/review-beta');
  act(() =>
    testState.latestSplitViewProps?.onPendingPanesChange?.(['session-2']),
  );
  const blocked = await pressBackquote();
  expect(blocked.defaultPrevented).toBe(false);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(0);

  act(() => testState.latestSplitViewProps?.onPendingPanesChange?.([]));
  await pressBackquote();
  expect(panelState().activeTabId).toMatch(/^terminal:/);
  expect(
    panelState().tabs.find((tab) => tab.kind === 'terminal'),
  ).toMatchObject({
    workspaceCwd: '/tmp/review-beta',
    sessionId: 'session-2',
  });
});

it('creates the split replacement terminal in the pane workspace after a replayed exit', async () => {
  setupTerminalApp();
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();
  enterSplit();
  await flush();
  await addSplitPane('session-2');
  await activateSplitPane(container, 'session-2', '/tmp/review-beta');
  await pressBackquote();
  const first = panelState().activeTabId!;
  await pressBackquote();
  await pressBackquote();
  expect(panelState().activeTabId).toBe(first);
  act(() =>
    testState.terminalPanelProps.get(first)?.onUnavailable?.(first, true, true),
  );
  await flush();
  const created = panelState().activeTabId!;
  expect(created).not.toBe(first);
  expect(panelState().tabs.find((tab) => tab.id === created)).toMatchObject({
    workspaceCwd: '/tmp/review-beta',
    sessionId: 'session-2',
  });
  expect(testState.terminalPanelProps.get(created)?.cwd).toBe(
    '/tmp/review-beta',
  );
});

it('confirms before closing a restored background terminal and keeps it when canceled', async () => {
  setupTerminalApp();
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      v: 1,
      '/tmp/project\0session-1': {
        open: true,
        activeTabId: 'terminal:two',
        tabs: [
          {
            id: 'terminal:one',
            kind: 'terminal',
            title: 'Terminal',
            workspaceCwd: '/tmp/project',
          },
          {
            id: 'terminal:two',
            kind: 'terminal',
            title: 'Terminal (2)',
            workspaceCwd: '/tmp/project',
          },
        ],
      },
    }),
  );
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  try {
    const close = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Terminate and close: Terminal"]',
    );
    expect(close).not.toBeNull();
    act(() => close!.click());
    await flush();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Terminal'));
    expect(
      panelState().tabs.filter((tab) => tab.kind === 'terminal'),
    ).toHaveLength(2);
    expect(mockReleaseWebTerminal).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    act(() => close!.click());
    await flush();
    expect(
      panelState().tabs.filter((tab) => tab.kind === 'terminal'),
    ).toHaveLength(1);
    expect(mockReleaseWebTerminal).toHaveBeenCalledWith('terminal:one');
  } finally {
    confirm.mockRestore();
  }
});

it('skips both exited candidates when replay notifications arrive together', async () => {
  setupTerminalApp();
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const first = panelState().activeTabId!;
  await chooseMenu(container, 'New terminal');
  const second = panelState().activeTabId!;
  const disconnect = testState.terminalPanelProps.get(second)!.onLive!(second);
  await pressBackquote();
  disconnect();
  await pressBackquote();
  expect(panelState().activeTabId).toBe(second);

  act(() => {
    for (const id of [second, first]) {
      testState.terminalPanelProps.get(id)!.onUnavailable!(id, true, true);
    }
  });
  await flush();
  const { tabs, activeTabId } = panelState();
  expect(tabs).toHaveLength(3);
  expect(activeTabId).toBe(tabs[2].id);
  expect(testState.terminalPanelProps.get(activeTabId!)?.enabled).toBe(true);
});

it('keeps a reselected live terminal on its later reconnect exit', async () => {
  setupTerminalApp();
  renderApp({ rightPanel: { items: ['terminal', 'files'] } });
  await flush();
  await pressBackquote();
  const id = panelState().activeTabId!;
  const disconnect = testState.terminalPanelProps.get(id)!.onLive!(id);
  act(() => testState.latestArtifactPanelProps!.onOpenFiles!());
  await flush();
  expect(panelState().activeTabId).not.toBe(id);
  await pressBackquote();
  expect(panelState().activeTabId).toBe(id);
  disconnect();
  act(() =>
    testState.terminalPanelProps.get(id)!.onUnavailable!(id, true, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(id);
  expect(testState.terminalPanelProps.get(id)?.unavailable).toBe(true);
});

it('cancels a pending open when the user switches away and back', async () => {
  setupTerminalApp();
  renderApp({ rightPanel: { items: ['terminal', 'files'] } });
  await flush();
  await pressBackquote();
  const id = panelState().activeTabId!;
  await pressBackquote();
  await pressBackquote();
  act(() => testState.latestArtifactPanelProps!.onOpenFiles!());
  await flush();
  expect(panelState().activeTabId).not.toBe(id);
  act(() => testState.latestArtifactPanelProps!.onSelectTab(id));
  await flush();
  expect(panelState().activeTabId).toBe(id);
  act(() =>
    testState.terminalPanelProps.get(id)!.onUnavailable!(id, true, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(id);
  expect(testState.terminalPanelProps.get(id)?.unavailable).toBe(true);
});

it('carries a deferred terminal exit from the draft to the new session', async () => {
  setupTerminalApp();
  mockConnection.sessionId = undefined;
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-1';
    return { sessionId: 'session-1' };
  });
  const withTerminal = { rightPanel: { items: ['terminal' as const] } };
  const { rerender } = renderApp(withTerminal);
  await flush();
  await pressBackquote();
  const id = testState.latestArtifactPanelProps!.activeTabId!;
  act(() => testState.terminalPanelProps.get(id)!.onUnavailable!(id, true));
  await flush();
  expect(testState.terminalPanelProps.get(id)?.unavailable).toBe(true);
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  mockConnection.sessionId = undefined;
  rerender({ rightPanel: { items: [] } });
  await flush();
  expect(document.querySelector('[data-terminal-id]')).toBeNull();
  await act(async () => {
    testState.latestChatEditorProps!.onSubmit(
      'hello',
      undefined,
      undefined,
      editorCommit,
    );
    await vi.waitFor(() =>
      expect(mockSessionActions.createSession).toHaveBeenCalled(),
    );
  });
  await flush();
  expect(panelState().tabs.some((tab) => tab.id === id)).toBe(true);
  rerender(withTerminal);
  await flush();
  expect(terminalTabs().find((tab) => tab.id === id)).toMatchObject({
    sessionId: 'session-1',
    unavailable: true,
  });
});

it('does not reuse a split session terminal after returning to a draft in the same workspace', async () => {
  setupTerminalApp();
  mockConnection.sessionId = undefined;
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();
  enterSplit();
  await flush();
  await addSplitPane('session-2');
  await activateSplitPane(container, 'session-2', '/tmp/project');
  await pressBackquote();
  const splitId = testState.latestArtifactPanelProps!.activeTabId!;
  expect(terminalTabs().find((tab) => tab.id === splitId)).toMatchObject({
    kind: 'terminal',
    sessionId: 'session-2',
  });
  await pressBackquote();
  enterSplit();
  await flush();
  expect(
    container.querySelector('[data-testid="split-pane-session-2"]'),
  ).toBeNull();
  expect(mockConnection.sessionId).toBeUndefined();
  await pressBackquote();
  const { activeTabId } = testState.latestArtifactPanelProps!;
  expect(activeTabId).not.toBe(splitId);
  expect(terminalTabs()).toHaveLength(2);
  expect(terminalTabs().find((tab) => tab.id === activeTabId)).toMatchObject({
    kind: 'terminal',
    workspaceCwd: '/tmp/project',
    sessionId: undefined,
  });
});

it('waits for a deferred terminal to finish restoring on the same session', async () => {
  setupTerminalApp();
  const taskSnapshot = {
    v: 1,
    sessionId: 'session-1',
    now: 6000,
    tasks: [
      {
        kind: 'monitor',
        id: 'monitor-1',
        label: 'monitor-label',
        description: 'watch server log',
        status: 'running',
        startTime: 1000,
        runtimeMs: 5000,
        command: 'tail -f server.log',
        eventCount: 3,
      },
    ],
  };
  mockSessionActions.getTasks.mockResolvedValue(taskSnapshot);
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-1': {
        open: false,
        activeTabId: 'terminal:old',
        tabs: [
          {
            id: 'monitor:monitor-1',
            kind: 'monitor',
            title: 'watch server log',
            taskId: 'monitor-1',
          },
          {
            id: 'terminal:old',
            kind: 'terminal',
            title: 'Terminal',
            workspaceCwd: '/tmp/project',
          },
        ],
      },
    }),
  );
  const { rerender } = renderApp({ rightPanel: { items: [] } });
  await flush();
  expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(1);
  const tasks = deferred<typeof taskSnapshot>();
  mockSessionActions.getTasks.mockReturnValue(tasks.promise);
  rerender({ rightPanel: { items: ['terminal'] } });
  await flush();
  expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(2);
  expect(panelState().tabs.some((tab) => tab.id === 'terminal:old')).toBe(true);
  const during = await pressBackquote();
  await act(async () => tasks.resolve(taskSnapshot));
  await flush();
  expect(during.defaultPrevented).toBe(false);
  expect(panelState().open).toBe(false);
  expect((await pressBackquote()).defaultPrevented).toBe(true);
  expect(panelState().activeTabId).toBe('terminal:old');
  expect(terminalTabs().map((tab) => tab.id)).toEqual(['terminal:old']);
});
