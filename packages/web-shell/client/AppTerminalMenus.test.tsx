/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  clickSubmit,
  flush,
  mockConnection,
  mockReleaseWebTerminal,
  mockWorkspace,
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
import { act, useContext } from 'react';
import { expect, it, vi } from 'vitest';
import { TerminalTargets } from './components/terminal/TerminalAi';

it('creates a second terminal from Add panel and renames only that terminal', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const panel = () =>
    JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
    )['/tmp/project\0session-1'];
  const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Backquote',
        ctrlKey: true,
        bubbles: true,
      }),
    );
  });
  const first = panel().activeTabId;
  expect(first).toMatch(/^terminal:/);
  now.mockReturnValue(1700000001000);
  await chooseMenu(container, 'New terminal');
  const second = panel().activeTabId;
  expect(second).toMatch(/^terminal:/);
  expect(second).not.toBe(first);
  expect(container.querySelectorAll('[data-terminal-id]')).toHaveLength(2);

  await chooseMenu(container, 'Rename terminal');
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Rename terminal"]',
  )!;
  expect(input.value).toBe('Terminal (2)');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Build');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() =>
    input
      .form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click(),
  );
  expect(panel()).toMatchObject({
    activeTabId: second,
    tabs: [
      { id: first, title: 'Terminal', selectedAt: 1700000000000 },
      { id: second, title: 'Build', selectedAt: 1700000001000 },
    ],
  });
  now.mockRestore();
});

it('keeps Ctrl+Backquote working inside the floating artifact drawer', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  const originalMatchMedia = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes('min-width') && !query.includes('1001px'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  try {
    renderApp({ rightPanel: { items: ['files', 'terminal'] } });
    await flush();
    const panel = () =>
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
      )['/tmp/project\0session-1'];
    const press = async () => {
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
    };
    const drawer = () =>
      document.querySelector(
        '[data-slot="drawer-content"][data-artifact-panel-drawer="true"]',
      );

    await press();
    const terminalId = panel().activeTabId;
    expect(terminalId).toMatch(/^terminal:/);
    expect(drawer()).not.toBeNull();

    act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
    await flush();
    expect(panel().activeTabId).not.toBe(terminalId);

    await press();
    expect(panel().activeTabId).toBe(terminalId);
    expect(drawer()).not.toBeNull();

    const dialog = document.createElement('div');
    dialog.setAttribute('data-slot', 'dialog-content');
    dialog.setAttribute('data-state', 'open');
    document.body.append(dialog);
    await press();
    expect(panel().open).toBe(true);
    expect(drawer()).not.toBeNull();
    dialog.remove();

    await press();
    expect(panel().open).toBe(false);
    expect(drawer()).toBeNull();
  } finally {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: originalMatchMedia,
    });
  }
});

it('keeps an exited active terminal unavailable across a session round-trip', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  const { rerender } = renderApp({
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  const panel = () =>
    JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
    )['/tmp/project\0session-1'];
  const press = async () => {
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
  };

  await press();
  const endedId = panel().activeTabId;
  expect(endedId).toMatch(/^terminal:/);
  act(() =>
    testState.latestArtifactPanelProps?.onTerminalUnavailable?.(endedId, true),
  );
  await flush();

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  mockConnection.loadingTranscript = false;
  rerender();
  await flush();

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  mockConnection.loadingTranscript = false;
  rerender();
  await flush();

  expect(panel().activeTabId).toBe(endedId);
  expect(terminalTabs().find((tab) => tab.id === endedId)).toMatchObject({
    kind: 'terminal',
    unavailable: true,
  });
  act(() => testState.latestArtifactPanelProps?.onOpenTerminal?.());
  await flush();
  expect(panel().activeTabId).not.toBe(endedId);
  expect(
    panel().tabs.filter((tab: { kind: string }) => tab.kind === 'terminal'),
  ).toHaveLength(2);
});

it('keeps Ctrl+Backquote working in split view', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();
  const panel = () =>
    JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
    )['/tmp/project\0session-1'];
  const press = async (init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    act(() => window.dispatchEvent(event));
    await flush();
  };

  await press({ key: '\\', code: 'Backslash', ctrlKey: true });
  expect(
    document.querySelector('[data-testid="split-view-page"]'),
  ).not.toBeNull();
  await press({ key: '`', code: 'Backquote', ctrlKey: true });
  expect(panel().activeTabId).toMatch(/^terminal:/);
  expect(
    document.querySelector(
      '[data-slot="drawer-content"][data-artifact-panel-drawer="true"]',
    ),
  ).not.toBeNull();
  await press({ key: '`', code: 'Backquote', ctrlKey: true });
  expect(panel().open).toBe(false);
  expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
});

it('routes Ctrl+Backquote to the active split pane workspace and reuses each terminal', async () => {
  setupTerminalApp();
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();

  await pressBackquote();
  const alphaId = panelState().activeTabId!;
  expect(alphaId).toMatch(/^terminal:/);
  await pressBackquote();
  expect(panelState().open).toBe(false);

  const enterSplit = new KeyboardEvent('keydown', {
    key: '\\',
    code: 'Backslash',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => window.dispatchEvent(enterSplit));
  await flush();
  await addSplitPane('session-2');

  await activateSplitPane(container, 'session-1', '/tmp/project');
  await activateSplitPane(container, 'session-2', undefined);
  const unresolved = await pressBackquote();
  expect(unresolved.defaultPrevented).toBe(false);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(1);

  await activateSplitPane(container, 'session-1', '/tmp/project');
  await activateSplitPane(container, 'session-2', '/tmp/review-beta');
  await pressBackquote();
  const betaId = panelState().activeTabId!;
  expect(betaId).toMatch(/^terminal:/);
  expect(betaId).not.toBe(alphaId);
  expect(panelState().tabs.find((tab) => tab.id === betaId)).toMatchObject({
    workspaceCwd: '/tmp/review-beta',
    sessionId: 'session-2',
  });
  expect(testState.terminalPanelProps.get(betaId)?.cwd).toBe(
    '/tmp/review-beta',
  );

  await pressBackquote();
  expect(panelState().open).toBe(false);
  await activateSplitPane(container, 'session-1', '/tmp/project');
  await pressBackquote();
  expect(panelState().activeTabId).toBe(alphaId);
  expect(panelState().open).toBe(true);
});

it('assigns restored legacy terminal tabs to their own session in split reuse', async () => {
  setupTerminalApp();
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      v: 1,
      '/tmp/project\0session-1': {
        open: false,
        activeTabId: 'terminal:legacy',
        tabs: [
          {
            id: 'terminal:legacy',
            kind: 'terminal',
            title: 'Terminal',
            workspaceCwd: '/tmp/project',
          },
        ],
      },
    }),
  );
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar: splitSidebar,
  });
  await flush();
  expect(
    panelState().tabs.find((tab) => tab.id === 'terminal:legacy'),
  ).toMatchObject({ kind: 'terminal', sessionId: 'session-1' });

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
  await flush();
  await addSplitPane('session-2');
  await activateSplitPane(container, 'session-2', '/tmp/project');
  await pressBackquote();
  const betaId = panelState().activeTabId!;
  expect(betaId).not.toBe('terminal:legacy');
  expect(panelState().tabs.find((tab) => tab.id === betaId)).toMatchObject({
    sessionId: 'session-2',
    workspaceCwd: '/tmp/project',
  });

  await pressBackquote();
  await activateSplitPane(container, 'session-1', '/tmp/project');
  await pressBackquote();
  expect(panelState().activeTabId).toBe('terminal:legacy');
});

it('selects another live terminal or creates one when a reused terminal exits', async () => {
  setupTerminalApp();
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();

  await pressBackquote();
  const first = panelState().activeTabId!;
  await chooseMenu(container, 'New terminal');
  const second = panelState().activeTabId!;
  expect(second).not.toBe(first);
  act(() => testState.latestArtifactPanelProps?.onSelectTab?.(first));
  await flush();
  await pressBackquote();
  expect(panelState().open).toBe(false);
  await pressBackquote();
  expect(panelState().activeTabId).toBe(first);

  act(() =>
    testState.terminalPanelProps.get(first)?.onUnavailable?.(first, true, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(second);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(2);

  act(() =>
    testState.terminalPanelProps.get(second)?.onUnavailable?.(second, true),
  );
  await flush();
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(2);
  expect(panelState().activeTabId).toBe(second);
});

it('creates a fresh terminal when a reused terminal has no live sibling', async () => {
  setupTerminalApp();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();

  await pressBackquote();
  const ended = panelState().activeTabId!;
  await pressBackquote();
  expect(panelState().open).toBe(false);
  await pressBackquote();
  expect(panelState().activeTabId).toBe(ended);

  act(() =>
    testState.terminalPanelProps.get(ended)?.onUnavailable?.(ended, true, true),
  );
  await flush();
  const created = panelState().activeTabId!;
  expect(created).not.toBe(ended);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(2);
  expect(testState.terminalPanelProps.get(created)).toBeDefined();
});

it('does not create a new terminal when a connected shell exits on its own', async () => {
  setupTerminalApp();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const live = panelState().activeTabId!;
  await pressBackquote();
  await pressBackquote();
  expect(panelState().activeTabId).toBe(live);
  act(() =>
    testState.terminalPanelProps.get(live)?.onUnavailable?.(live, true),
  );
  await flush();
  expect(panelState().activeTabId).toBe(live);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(1);
});

it('ignores Ctrl+Backquote until the current session panel state finishes restoring', async () => {
  setupTerminalApp();
  const view = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();

  await pressBackquote();
  const restored = panelState().activeTabId!;
  await pressBackquote();
  expect(panelState().open).toBe(false);

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-2';
  view.rerender();
  await flush();
  mockConnection.loadingTranscript = false;
  view.rerender();
  await flush();

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-1';
  view.rerender();
  await flush();
  const beforePress = terminalTabs();
  const duringRestore = await pressBackquote();
  expect(duringRestore.defaultPrevented).toBe(false);
  expect(terminalTabs()).toEqual(beforePress);

  mockConnection.loadingTranscript = false;
  view.rerender();
  await flush();
  const afterRestore = await pressBackquote();
  expect(afterRestore.defaultPrevented).toBe(true);
  expect(panelState().open).toBe(true);
  expect(panelState().activeTabId).toBe(restored);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(1);
});

it('retains an exited terminal across a deferred restore and re-enable', async () => {
  setupTerminalApp();
  const view = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();

  await pressBackquote();
  const ended = panelState().activeTabId!;
  act(() =>
    testState.latestArtifactPanelProps?.onTerminalUnavailable?.(ended, true),
  );
  await flush();

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-2';
  view.rerender();
  await flush();
  mockConnection.loadingTranscript = false;
  view.rerender();
  await flush();

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-1';
  view.rerender({ rightPanel: { items: [] } });
  await flush();
  mockConnection.loadingTranscript = false;
  view.rerender({ rightPanel: { items: [] } });
  await flush();
  view.rerender({ rightPanel: { items: ['terminal'] } });
  await flush();

  expect(terminalTabs().find((tab) => tab.id === ended)).toMatchObject({
    kind: 'terminal',
    unavailable: true,
  });
  act(() => testState.latestArtifactPanelProps?.onOpenTerminal?.());
  await flush();
  expect(panelState().activeTabId).not.toBe(ended);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(2);
});

it('restarts an exited terminal in place with a new id and follows it', async () => {
  setupTerminalApp();
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const ended = panelState().activeTabId!;
  const endedIndex = panelState().tabs.findIndex((tab) => tab.id === ended);
  const endedTab = terminalTabs().find((tab) => tab.id === ended)!;
  act(() =>
    testState.latestArtifactPanelProps?.onTerminalUnavailable?.(ended, true),
  );
  await flush();
  mockReleaseWebTerminal.mockClear();
  act(() => testState.latestArtifactPanelProps?.onRestartTerminal?.(ended));
  await flush();
  const restarted = terminalTabs();
  expect(restarted).toHaveLength(1);
  const restartedId = restarted[0]!.id;
  expect(restartedId).not.toBe(ended);
  expect(restartedId).toMatch(/^terminal:/);
  expect(restarted[0]).toMatchObject({
    kind: 'terminal',
    title: endedTab.title,
    workspaceCwd: endedTab.workspaceCwd,
  });
  expect(restarted[0]!.unavailable).toBeFalsy();
  expect(panelState().activeTabId).toBe(restartedId);
  expect(panelState().tabs.findIndex((tab) => tab.id === restartedId)).toBe(
    endedIndex,
  );
  expect(mockReleaseWebTerminal).toHaveBeenCalledExactlyOnceWith(ended);
});

it('restamps selectedAt when re-selecting an initialized terminal', async () => {
  setupTerminalApp();
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  try {
    await pressBackquote();
    const first = panelState().activeTabId!;
    now.mockReturnValue(1700000001000);
    await chooseMenu(container, 'New terminal');
    const second = panelState().activeTabId!;
    expect(second).not.toBe(first);
    now.mockReturnValue(1700000002000);
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="Terminal"]')
        ?.click();
    });
    await flush();
    expect(panelState().activeTabId).toBe(first);
    expect(panelState().tabs.find((tab) => tab.id === first)?.selectedAt).toBe(
      1700000002000,
    );
    now.mockReturnValue(1700000003000);
    await pressBackquote();
    expect(panelState().activeTabId).toBe(first);
    expect(panelState().tabs.find((tab) => tab.id === first)?.selectedAt).toBe(
      1700000002000,
    );
  } finally {
    now.mockRestore();
  }
});

it('leaves Ctrl+Backquote alone while an approval is pending', async () => {
  setupTerminalApp();
  const view = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  testState.blocks = [
    {
      id: 'perm-1',
      kind: 'permission',
      requestId: 'req-1',
      status: 'pending',
      title: 'Run shell command',
      toolName: 'run_shell_command',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  ];
  view.rerender();
  await flush();
  const event = await pressBackquote();
  expect(event.defaultPrevented).toBe(false);
  expect(
    panelState().tabs.filter((tab) => tab.kind === 'terminal'),
  ).toHaveLength(0);
});

it('leaves Ctrl+Backquote alone while the panel state is restoring', async () => {
  setupTerminalApp();
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      v: 1,
      '/tmp/project\0session-1': {
        open: true,
        activeTabId: 'terminal:old',
        tabs: [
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
  mockConnection.loadingTranscript = true;
  renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const event = await pressBackquote();
  expect(event.defaultPrevented).toBe(false);
  expect(testState.latestArtifactPanelProps?.tabs ?? []).toHaveLength(0);
});

it('refuses renaming a terminal to a sibling title from the menu dialog', async () => {
  setupTerminalApp();
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const first = panelState().activeTabId!;
  await chooseMenu(container, 'New terminal');
  const second = panelState().activeTabId!;
  await chooseMenu(container, 'Rename terminal');
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Rename terminal"]',
  )!;
  expect(input.value).toBe('Terminal (2)');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Terminal');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() =>
    input
      .form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click(),
  );
  await flush();
  expect(
    document.querySelector('input[aria-label="Rename terminal"]'),
  ).not.toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'A terminal with this title already exists.',
  );
  expect(panelState().tabs.find((tab) => tab.id === first)?.title).toBe(
    'Terminal',
  );
  expect(panelState().tabs.find((tab) => tab.id === second)?.title).toBe(
    'Terminal (2)',
  );
});

it('does not reopen a rename draft after a replay moves to another tab', async () => {
  setupTerminalApp();
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  await pressBackquote();
  const first = panelState().activeTabId!;
  await chooseMenu(container, 'New terminal');
  const second = panelState().activeTabId!;
  await pressBackquote();
  await pressBackquote();
  await chooseMenu(container, 'Rename terminal');
  const dialog = () =>
    document.querySelector('input[aria-label="Rename terminal"]');
  expect(dialog()).not.toBeNull();
  act(() =>
    testState.terminalPanelProps.get(second)!.onUnavailable!(
      second,
      true,
      true,
    ),
  );
  await flush();
  expect(panelState().activeTabId).toBe(first);
  expect(dialog()).toBeNull();
  act(() => testState.latestArtifactPanelProps!.onSelectTab(second));
  await flush();
  expect(panelState().activeTabId).toBe(second);
  expect(dialog()).toBeNull();
});

it('restamps the terminal activated by closing the current tab', async () => {
  setupTerminalApp();
  const { container } = renderApp({
    rightPanel: { items: ['terminal', 'files'] },
  });
  await flush();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    await pressBackquote();
    const first = panelState().activeTabId!;
    await chooseMenu(container, 'New terminal');
    const second = panelState().activeTabId!;
    await chooseMenu(container, 'New terminal');
    const third = panelState().activeTabId!;
    now.mockReturnValue(1700000001000);
    act(() => testState.latestArtifactPanelProps!.onSelectTab(first));
    await flush();
    act(() => testState.latestArtifactPanelProps!.onSelectTab(third));
    await flush();
    now.mockReturnValue(1700000002000);
    act(() => testState.latestArtifactPanelProps!.onCloseTab(third));
    await flush();
    expect(panelState().activeTabId).toBe(second);
    expect(panelState().tabs.find((tab) => tab.id === second)?.selectedAt).toBe(
      1700000002000,
    );
    act(() => testState.latestArtifactPanelProps!.onOpenFiles!());
    await flush();
    expect(panelState().activeTabId).not.toBe(second);
    await pressBackquote();
    expect(panelState().activeTabId).toBe(second);
  } finally {
    confirm.mockRestore();
    now.mockRestore();
  }
});

it('ignores terminal actions until the open panel is restored', async () => {
  setupTerminalApp();
  const { container, rerender } = renderApp({
    rightPanel: { items: ['terminal', 'files'] },
  });
  await flush();
  await pressBackquote();
  const first = panelState().activeTabId!;
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  expect(testState.latestArtifactPanelProps!.restoring).toBe(true);
  act(() => testState.latestArtifactPanelProps!.onOpenFiles!());
  await flush();
  await chooseMenu(container, 'New terminal');
  act(() => testState.latestArtifactPanelProps!.onOpenTerminal!());
  await flush();
  expect(testState.latestArtifactPanelProps!.tabs).toMatchObject([
    { kind: 'files' },
  ]);
  mockConnection.loadingTranscript = false;
  rerender();
  await flush();
  expect(
    panelState()
      .tabs.filter((tab) => tab.kind === 'terminal')
      .map((tab) => tab.id),
  ).toEqual([first]);
  await chooseMenu(container, 'New terminal');
  expect(
    panelState()
      .tabs.filter((tab) => tab.kind === 'terminal')
      .map((tab) => tab.title),
  ).toEqual(['Terminal', 'Terminal (2)']);
});

it('keeps a staged command through shell mode and hides terminal actions in dialogs', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  let menu: { stage(command: string, id?: string): void } | undefined;
  function MenuProbe() {
    menu = useContext(TerminalTargets);
    return null;
  }
  const { container } = renderApp({
    rightPanel: { items: ['terminal'] },
    renderFooter: MenuProbe,
  });
  await flush();
  expect(menu).toBeDefined();
  act(() => menu?.stage('ls'));
  await flush();
  expect(testState.latestArtifactPanelProps?.terminalBridge?.command).toBe(
    'ls',
  );

  act(() => testState.latestChatEditorProps?.onShellModeChange?.(true));
  await flush();
  expect(menu).toBeDefined();
  expect(testState.latestArtifactPanelProps?.terminalBridge?.command).toBe(
    'ls',
  );
  act(() => testState.latestChatEditorProps?.onShellModeChange?.(false));
  await flush();
  expect(testState.latestArtifactPanelProps?.terminalBridge?.command).toBe(
    'ls',
  );

  testState.prompt = '/settings';
  await clickSubmit(container);
  await flush();
  expect(menu).toBeUndefined();
  expect(testState.latestArtifactPanelProps?.terminalBridge).toBeUndefined();
});

it('hides terminal actions while restored panel tabs are committing', async () => {
  mockConnection.capabilities.features = [];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      v: 1,
      '/tmp/project\0session-1': {
        open: true,
        activeTabId: 'file:/tmp/project:README.md',
        tabs: [
          {
            id: 'file:/tmp/project:README.md',
            kind: 'file',
            title: 'README.md',
            workspacePath: 'README.md',
            workspaceCwd: '/tmp/project',
          },
          {
            id: 'terminal:stored',
            kind: 'terminal',
            title: 'Terminal',
            workspaceCwd: '/tmp/project',
          },
        ],
      },
    }),
  );
  const seen: boolean[] = [];
  let menu: { stage(command: string, id?: string): void } | undefined;
  function MenuProbe() {
    menu = useContext(TerminalTargets);
    seen.push(Boolean(menu));
    return null;
  }
  const { rerender } = renderApp({
    rightPanel: { items: ['terminal'] },
    renderFooter: MenuProbe,
  });
  await flush();
  expect(menu).toBeUndefined();

  mockConnection.capabilities.features = ['web_terminal'];
  seen.length = 0;
  rerender({ rightPanel: { items: ['terminal'] }, renderFooter: MenuProbe });
  await flush();
  expect(seen).toContain(false);
  expect(menu).toBeDefined();
  expect(testState.latestArtifactPanelProps?.terminalBridge).toBeDefined();
});

it('drops terminal actions while the transcript reloads with the panel closed', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  let menu: { stage(command: string, id?: string): void } | undefined;
  function MenuProbe() {
    menu = useContext(TerminalTargets);
    return null;
  }
  const { rerender } = renderApp({
    rightPanel: { items: ['terminal'] },
    renderFooter: MenuProbe,
  });
  await flush();
  expect(menu).toBeDefined();

  mockConnection.loadingTranscript = true;
  rerender({ rightPanel: { items: ['terminal'] }, renderFooter: MenuProbe });
  await flush();
  expect(menu).toBeUndefined();

  mockConnection.loadingTranscript = false;
  rerender({ rightPanel: { items: ['terminal'] }, renderFooter: MenuProbe });
  await flush();
  expect(menu).toBeDefined();
});
