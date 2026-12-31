/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  type App,
  editorCommit,
  flush,
  mockConnection,
  mockReleaseWebTerminal,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

function setupTerminalApp() {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
}

const panelState = (key = '/tmp/project\0session-1') => {
  const raw = window.localStorage.getItem(
    'qwen-code-web-shell-right-panel-state',
  );
  const states = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return (states[key] ?? {
    open: false,
    activeTabId: null,
    tabs: [],
  }) as {
    open: boolean;
    activeTabId: string | null;
    tabs: Array<{
      id: string;
      kind: string;
      title: string;
      workspaceCwd?: string;
      sessionId?: string;
      selectedAt?: number;
    }>;
  };
};

async function pressBackquote(): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {
    code: 'Backquote',
    key: '`',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => document.body.dispatchEvent(event));
  await flush();
  return event;
}

async function chooseMenu(container: HTMLElement, label: string) {
  act(() => {
    container
      .querySelector('button[aria-label="Add panel"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  await flush();
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((node) => node.textContent === label);
  expect(item).toBeDefined();
  act(() => item!.click());
  await flush();
}

async function addSplitPane(sessionId: string) {
  const props = testState.latestSplitViewProps!;
  const current = props.sessionIds ?? [];
  const ids =
    current.length > 0 ? current : [mockConnection.sessionId ?? 'session-1'];
  if (!ids.includes(sessionId)) {
    act(() => props.onPanesChange?.([...ids, sessionId]));
    await flush();
  }
}

async function activateSplitPane(
  container: HTMLElement,
  sessionId: string,
  workspaceCwd: string | undefined,
) {
  testState.splitPaneWorkspaces[sessionId] = workspaceCwd;
  const pane = container.querySelector<HTMLButtonElement>(
    `[data-testid="split-pane-${sessionId}"]`,
  );
  expect(pane).not.toBeNull();
  act(() => pane!.click());
  await flush();
}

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
  const sidebar: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['splitView'] },
  };
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar,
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
  const sidebar: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['splitView'] },
  };
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar,
  });
  await flush();
  await pressBackquote();
  const draftTab = testState.latestArtifactPanelProps?.tabs.find(
    (tab) => tab.kind === 'terminal',
  );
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
    expect(
      testState.latestArtifactPanelProps?.tabs.find((tab) => tab.id === draftId)
        ?.sessionId,
    ).toBe('session-A');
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
  act(() => testState.terminalPanelProps.get(live)?.onLive?.(live));
  await flush();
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
  const sidebar: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['splitView'] },
  };
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar,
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
  const sidebar: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['splitView'] },
  };
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar,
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
