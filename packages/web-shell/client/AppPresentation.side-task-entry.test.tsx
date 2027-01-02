// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createRef } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { WebShellApi } from './App';
import {
  flush,
  mockConnection,
  mockWorkspace,
  overloadPauseStub,
  renderApp,
  testState,
} from './test/app-fixture';

beforeEach(() => {
  mockConnection.sessionId = 'parent';
  mockConnection.workspaceCwd = '/workspace';
  mockConnection.capabilities.features = ['session_side_task'];
  Object.defineProperty(window.navigator, 'keyboard', {
    configurable: true,
    value: {
      getLayoutMap: vi.fn().mockResolvedValue(new Map([['KeyN', 'n']])),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
});

function press(
  init: KeyboardEventInit = {},
  target: EventTarget = window,
  getModifierState?: (key: string) => boolean,
) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    code: 'KeyN',
    key: 'n',
    ctrlKey: true,
    altKey: true,
    ...init,
  });
  if (getModifierState) {
    Object.defineProperty(event, 'getModifierState', {
      value: getModifierState,
    });
  }
  act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

it.each(['paused', 'unsupported', 'hidden', 'no session'])(
  'leaves the chord alone when %s',
  async (reason) => {
    if (reason === 'paused') overloadPauseStub.paused = true;
    if (reason === 'unsupported') mockConnection.capabilities.features = [];
    if (reason === 'no session') mockConnection.sessionId = undefined;
    renderApp(reason === 'hidden' ? { rightPanel: { items: ['files'] } } : {});
    await flush();
    expect(press()).toBe(false);
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.kind === 'side_task',
      ),
    ).not.toBe(true);
  },
);

it('leaves the chord alone when the header hides the right panel entry', async () => {
  renderApp({ header: { items: ['title'] } });
  await flush();
  expect(press()).toBe(false);
});

it('leaves the chord alone when no chat header is rendered', async () => {
  renderApp({ header: undefined });
  await flush();
  expect(press()).toBe(false);
  expect(
    testState.latestArtifactPanelProps?.tabs.some(
      (tab) => tab.kind === 'side_task',
    ),
  ).not.toBe(true);
});

it.each([
  ['offline', () => (mockConnection.status = 'disconnected')],
  ['loading the transcript', () => (mockConnection.loadingTranscript = true)],
  ['catching up', () => (mockConnection.catchingUp = true)],
])('opens a draft like the pointer entry when %s', async (_state, arrange) => {
  arrange();
  renderApp();
  await flush();
  expect(press()).toBe(true);
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
    expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
  );
});

it('respects editing, modal and composition ownership before opening with Meta+Alt+N', async () => {
  const { container } = renderApp();
  await flush();
  for (const init of [
    { repeat: true },
    { isComposing: true },
    { keyCode: 229 },
    { shiftKey: true },
    { altKey: false },
    { metaKey: true },
  ]) {
    expect(press(init)).toBe(false);
  }
  const input = document.createElement('textarea');
  container.append(input);
  expect(press({}, input)).toBe(false);
  input.setAttribute('data-web-shell-composer-editor', '');
  expect(press({}, input)).toBe(false);
  input.remove();
  const dialog = document.createElement('div');
  dialog.dataset.slot = 'dialog-content';
  dialog.dataset.state = 'open';
  container.append(dialog);
  expect(press()).toBe(false);
  dialog.remove();
  expect(press({ ctrlKey: false, metaKey: true })).toBe(true);
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
    expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
  );
});

it('opens from the main chat editor', async () => {
  const { container } = renderApp();
  await flush();
  const chatPane = container.querySelector('[data-web-shell-chat-pane]');
  expect(chatPane).not.toBeNull();
  const editor = document.createElement('textarea');
  editor.setAttribute('data-web-shell-composer-editor', '');
  chatPane!.append(editor);
  const childPane = document.createElement('div');
  childPane.setAttribute('data-web-shell-chat-pane', '');
  const childEditor = document.createElement('textarea');
  childEditor.setAttribute('data-web-shell-composer-editor', '');
  childPane.append(childEditor);
  container.append(childPane);
  expect(press({}, childEditor)).toBe(false);
  childPane.remove();
  expect(press({}, editor)).toBe(true);
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
    expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
  );
});

it.each([
  ['Control+Alt', {}],
  ['Meta+Alt', { ctrlKey: false, metaKey: true }],
])(
  'accepts the advertised %s chord when AltGraph is reported',
  async (_label, init) => {
    renderApp();
    await flush();
    expect(press(init, window, (key) => key === 'AltGraph')).toBe(true);
    await flush();
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
    );
  },
);

it('withholds the shortcut hint while keeping the fallback chord when the layout API is unavailable', async () => {
  const navigator = window.navigator as Navigator & { keyboard?: unknown };
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
  delete navigator.keyboard;
  try {
    const { container } = renderApp();
    await flush();
    await openRightPanel(container);
    expect(testState.latestArtifactPanelProps).toMatchObject({
      sideTaskShortcutKey: undefined,
    });
    expect(press()).toBe(true);
    await flush();
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
    );
  } finally {
    if (descriptor) {
      Object.defineProperty(navigator, 'keyboard', descriptor);
    } else {
      delete navigator.keyboard;
    }
  }
});

it('withholds the shortcut hint while the layout map is still loading', async () => {
  let resolveMap!: (map: ReadonlyMap<string, string>) => void;
  const keyboard = {
    getLayoutMap: vi.fn(
      () =>
        new Promise<ReadonlyMap<string, string>>((resolve) => {
          resolveMap = resolve;
        }),
    ),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const navigator = window.navigator as Navigator & { keyboard?: unknown };
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
  Object.defineProperty(navigator, 'keyboard', {
    configurable: true,
    value: keyboard,
  });
  try {
    const { container } = renderApp();
    await flush();
    await openRightPanel(container);
    expect(testState.latestArtifactPanelProps).toMatchObject({
      sideTaskShortcutKey: undefined,
    });
    await act(async () => {
      resolveMap(new Map([['KeyN', 'n']]));
      await Promise.resolve();
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.sideTaskShortcutKey).toBe('n');
  } finally {
    if (descriptor) {
      Object.defineProperty(navigator, 'keyboard', descriptor);
    } else {
      delete navigator.keyboard;
    }
  }
});

it('hides the hint during refresh and follows the new physical KeyN mapping', async () => {
  let onLayoutChange = () => {};
  let resolveFirst!: (map: ReadonlyMap<string, string>) => void;
  let resolveSecond!: (map: ReadonlyMap<string, string>) => void;
  const keyboard = {
    getLayoutMap: vi
      .fn<() => Promise<ReadonlyMap<string, string>>>()
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveFirst = resolve)),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveSecond = resolve)),
      ),
    addEventListener: vi.fn((_type: string, listener: () => void) => {
      onLayoutChange = listener;
    }),
    removeEventListener: vi.fn(),
  };
  const navigator = window.navigator as Navigator & { keyboard?: unknown };
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
  Object.defineProperty(navigator, 'keyboard', {
    configurable: true,
    value: keyboard,
  });
  try {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      resolveFirst(new Map([['KeyN', 'n']]));
      await Promise.resolve();
    });
    await openRightPanel(container);
    expect(testState.latestArtifactPanelProps?.sideTaskShortcutKey).toBe('n');
    act(() => onLayoutChange());
    expect(testState.latestArtifactPanelProps).toMatchObject({
      sideTaskShortcutKey: undefined,
    });
    await act(async () => {
      resolveSecond(
        new Map([
          ['KeyN', 'b'],
          ['KeyL', 'n'],
        ]),
      );
      await Promise.resolve();
    });
    expect(testState.latestArtifactPanelProps?.sideTaskShortcutKey).toBe('b');
    expect(press({ code: 'KeyL', key: 'n' })).toBe(false);
    expect(press({ key: 'b' })).toBe(true);
    await flush();
  } finally {
    if (descriptor) {
      Object.defineProperty(navigator, 'keyboard', descriptor);
    } else {
      delete navigator.keyboard;
    }
  }
});

it.each([
  ['empty', async () => new Map<string, string>()],
  ['missing KeyN', async () => new Map([['KeyM', 'm']])],
  [
    'rejected',
    async () => {
      throw new Error('layout unavailable');
    },
  ],
])(
  'withholds the shortcut hint when the layout map is %s',
  async (_state, getLayoutMap) => {
    const keyboard = {
      getLayoutMap: vi.fn(getLayoutMap),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const navigator = window.navigator as Navigator & { keyboard?: unknown };
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: keyboard,
    });
    try {
      const { container } = renderApp();
      await flush();
      await openRightPanel(container);
      expect(testState.latestArtifactPanelProps).toMatchObject({
        sideTaskShortcutKey: undefined,
      });
      expect(press()).toBe(true);
      await flush();
      expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
        expect.objectContaining({
          kind: 'side_task',
          parentSessionId: 'parent',
        }),
      );
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, 'keyboard', descriptor);
      } else {
        delete navigator.keyboard;
      }
    }
  },
);

it('leaves AltGr-produced characters to the main composer editor', async () => {
  const { container } = renderApp();
  await flush();
  const chatPane = container.querySelector('[data-web-shell-chat-pane]');
  expect(chatPane).not.toBeNull();
  const editor = document.createElement('textarea');
  editor.setAttribute('data-web-shell-composer-editor', '');
  chatPane!.append(editor);
  expect(press({ key: 'ń' }, editor)).toBe(false);
  await flush();
  expect(
    testState.latestArtifactPanelProps?.tabs.some(
      (tab) => tab.kind === 'side_task',
    ),
  ).not.toBe(true);
});

it('accepts the active layout base letter for Ctrl+Alt+N', async () => {
  const keyboard = {
    getLayoutMap: vi.fn().mockResolvedValue(new Map([['KeyN', 'т']])),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const navigator = window.navigator as Navigator & { keyboard?: unknown };
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
  Object.defineProperty(navigator, 'keyboard', {
    configurable: true,
    value: keyboard,
  });
  try {
    renderApp();
    await flush();
    await act(async () => {
      await Promise.resolve();
    });
    expect(keyboard.getLayoutMap).toHaveBeenCalled();
    expect(press({ key: 'т' })).toBe(true);
    await flush();
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
    );
  } finally {
    if (descriptor) {
      Object.defineProperty(navigator, 'keyboard', descriptor);
    } else {
      delete navigator.keyboard;
    }
  }
});

function setCanDockRightPanel(canDock: boolean) {
  const original = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches:
        query.includes('min-width') && (canDock || !query.includes('1001px')),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: original,
    });
  };
}

async function openRightPanel(container: HTMLElement) {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      )
      ?.click();
    await Promise.resolve();
  });
  await flush();
  await act(async () => {
    await Promise.resolve();
  });
}

it('suppresses the chord and hint while the floating right panel is open', async () => {
  const restore = setCanDockRightPanel(false);
  try {
    const { container } = renderApp();
    await flush();
    await openRightPanel(container);
    expect(testState.latestArtifactPanelProps?.sideTasksLoading).toBe(false);
    expect(testState.latestArtifactPanelProps?.sideTaskAvailable).toBe(true);
    expect(testState.latestArtifactPanelProps).toMatchObject({
      sideTaskShortcutKey: undefined,
    });
    expect(press()).toBe(false);
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.kind === 'side_task',
      ),
    ).not.toBe(true);
  } finally {
    restore();
  }
});

it('suppresses the chord and hint while the mobile sidebar drawer is open', async () => {
  const shellRef = createRef<WebShellApi>();
  const { container } = renderApp({ sidebar: true, shellRef });
  await flush();
  await openRightPanel(container);
  expect(testState.latestArtifactPanelProps?.sideTaskShortcutKey).toBe('n');
  await act(async () => {
    shellRef.current?.openSessionDrawer();
    await Promise.resolve();
  });
  await flush();
  expect(
    container.querySelector('[data-sidebar-shell][role="dialog"]'),
  ).not.toBeNull();
  expect(testState.latestArtifactPanelProps).toMatchObject({
    sideTaskShortcutKey: undefined,
  });
  expect(press()).toBe(false);
  expect(
    testState.latestArtifactPanelProps?.tabs.some(
      (tab) => tab.kind === 'side_task',
    ),
  ).not.toBe(true);
});

it('suppresses the chord and hint while the open panel loads side tasks', async () => {
  const { container } = renderApp();
  await flush();
  mockWorkspace.client.listWorkspaceSessions.mockClear();
  let finishCatalog: (() => void) | undefined;
  mockWorkspace.client.listWorkspaceSessions.mockImplementation(
    () =>
      new Promise<never[]>((resolve) => {
        finishCatalog = () => resolve([]);
      }),
  );
  try {
    await openRightPanel(container);
    expect(mockWorkspace.client.listWorkspaceSessions).toHaveBeenCalled();
    expect(finishCatalog).toBeDefined();
    expect(testState.latestArtifactPanelProps?.sideTasksLoading).toBe(true);
    expect(testState.latestArtifactPanelProps).toMatchObject({
      sideTaskShortcutKey: undefined,
    });
    expect(press()).toBe(false);
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.kind === 'side_task',
      ),
    ).not.toBe(true);
  } finally {
    await act(async () => {
      finishCatalog?.();
      await Promise.resolve();
    });
  }
});
