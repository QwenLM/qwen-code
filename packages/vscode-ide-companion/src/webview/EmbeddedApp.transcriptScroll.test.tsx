/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act } from 'react';
import type { ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let EmbeddedApp: ComponentType;

const mocks = vi.hoisted(() => ({
  vscode: {
    postMessage: vi.fn(),
    getState: vi.fn(() => ({})),
    setState: vi.fn(),
  },
}));

vi.mock('@qwen-code/sdk/daemon', () => ({
  findDaemonRewindUserBlock: () => undefined,
  isDaemonRewindUserBlock: () => false,
  DaemonClient: class {
    workspaceByCwd() {
      return {
        listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
        activateSubscription: vi.fn(async () => ({})),
        updateSessionMetadata: vi.fn(async () => ({})),
        deleteSessionsData: vi.fn(async () => ({})),
      };
    }
    getSubscriptionConfig = vi.fn(async () => ({ enabled: false }));
    startSubscriptionLogin = vi.fn();
    getSubscriptionLogin = vi.fn();
    cancelSubscriptionLogin = vi.fn();
    getSubscriptionUserInfo = vi.fn();
    signOutSubscription = vi.fn(async () => ({}));
    setSessionModel = vi.fn();
    getRewindSnapshots = vi.fn(async () => ({ snapshots: [] }));
    rewindSession = vi.fn(async () => ({}));
    searchWorkspaceSessions = vi.fn(async () => ({ results: [] }));
  },
  DaemonHttpError: class DaemonHttpError extends Error {
    readonly status: number;
    constructor(status: number) {
      super(`HTTP ${status}`);
      this.status = status;
    }
  },
}));

vi.mock('@qwen-code/web-shell', () => ({
  QwenSubscriptionPanel: () => null,
  WebShellWithProviders: () => null,
}));

vi.mock('./hooks/useVSCode.js', () => ({
  useVSCode: () => mocks.vscode,
}));

const mounted: Array<{ container: HTMLElement; root: Root }> = [];

async function renderApp(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<EmbeddedApp />);
    await Promise.resolve();
  });
  mounted.push({ container, root });
  const appRoot = document.querySelector<HTMLElement>('[data-vscode-context]');
  expect(appRoot).not.toBeNull();
  return appRoot!;
}

beforeAll(async () => {
  document.body.dataset.qwenDaemonBaseUrl = 'http://localhost:4141';
  document.body.dataset.qwenWorkspaceCwd = '/workspace';
  document.body.dataset.qwenSessionId = 'session-1';
  document.body.dataset.qwenHostKind = 'panel';
  ({ EmbeddedApp } = await import('./EmbeddedApp.js'));
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
});

function createScrollableTranscript(scrollTop = 1000): HTMLDivElement {
  const list = document.createElement('div');
  list.setAttribute('data-web-shell-message-list', '');
  list.tabIndex = -1;
  Object.defineProperty(list, 'scrollHeight', {
    value: 2000,
    configurable: true,
  });
  Object.defineProperty(list, 'clientHeight', {
    value: 500,
    configurable: true,
  });
  list.scrollTop = scrollTop;
  return list;
}

function createChatPane(list: HTMLDivElement): HTMLDivElement {
  const chatPane = document.createElement('div');
  chatPane.setAttribute('data-web-shell-chat-pane', '');
  chatPane.tabIndex = -1;
  chatPane.appendChild(list);
  return chatPane;
}

function dispatchScrollKey(
  key: 'ArrowUp' | 'ArrowDown' | 'PageUp' | 'PageDown',
) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event;
}

describe('EmbeddedApp transcript focus and scroll fallback', () => {
  it('focuses the scrollable transcript list directly on pointerdown inside the transcript', async () => {
    const appRoot = await renderApp();
    const list = createScrollableTranscript();
    const paragraph = document.createElement('p');
    list.appendChild(paragraph);
    appRoot.appendChild(list);

    paragraph.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(document.activeElement).toBe(list);
  });

  it('scrolls and focuses the transcript list on ArrowUp/ArrowDown/PageUp/PageDown when focus is on an outer container', async () => {
    const appRoot = await renderApp();
    const list = createScrollableTranscript(1000);
    const chatPane = createChatPane(list);
    appRoot.appendChild(chatPane);

    appRoot.focus();
    const upEvent = dispatchScrollKey('ArrowUp');
    expect(upEvent.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(960);
    expect(document.activeElement).toBe(list);

    chatPane.focus();
    const downEvent = dispatchScrollKey('ArrowDown');
    expect(downEvent.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(1000);
    expect(document.activeElement).toBe(list);

    chatPane.focus();
    const pageUpEvent = dispatchScrollKey('PageUp');
    expect(pageUpEvent.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(540);
    expect(document.activeElement).toBe(list);

    appRoot.focus();
    const pageDownEvent = dispatchScrollKey('PageDown');
    expect(pageDownEvent.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(1000);
    expect(document.activeElement).toBe(list);
  });

  it('clamps outer-focus scrolling at the top (0) and bottom (scrollHeight - clientHeight) bounds', async () => {
    const appRoot = await renderApp();
    const list = createScrollableTranscript(20);
    const chatPane = createChatPane(list);
    appRoot.appendChild(chatPane);

    chatPane.focus();
    const upAtTop = dispatchScrollKey('ArrowUp');
    expect(upAtTop.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(0);

    list.scrollTop = 100;
    chatPane.focus();
    const pageUpAtTop = dispatchScrollKey('PageUp');
    expect(pageUpAtTop.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(0);

    list.scrollTop = 1480;
    chatPane.focus();
    const downAtBottom = dispatchScrollKey('ArrowDown');
    expect(downAtBottom.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(1500);

    list.scrollTop = 1200;
    appRoot.focus();
    const pageDownAtBottom = dispatchScrollKey('PageDown');
    expect(pageDownAtBottom.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(1500);
  });

  it('does not hijack scroll keys when focus is already inside the transcript list', async () => {
    const appRoot = await renderApp();
    const list = createScrollableTranscript(1000);
    const childLink = document.createElement('a');
    childLink.href = '#';
    list.appendChild(childLink);
    appRoot.appendChild(createChatPane(list));

    list.focus();
    for (const key of ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'] as const) {
      const event = dispatchScrollKey(key);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(list.scrollTop).toBe(1000);

    childLink.focus();
    const nestedUp = dispatchScrollKey('ArrowUp');
    expect(nestedUp.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(1000);
  });

  it('scopes outer-focus rescue to the active chat pane and requires the stable data-web-shell-chat-pane contract', async () => {
    const appRoot = await renderApp();
    const firstList = createScrollableTranscript(1000);
    const secondList = createScrollableTranscript(1000);
    const firstPane = createChatPane(firstList);
    const secondPane = createChatPane(secondList);
    const legacyTestIdPane = document.createElement('div');
    legacyTestIdPane.setAttribute('data-testid', 'chat-pane-container');
    legacyTestIdPane.tabIndex = -1;
    appRoot.append(firstPane, secondPane, legacyTestIdPane);

    // Focus on the second pane scrolls only the second pane's transcript even
    // without data-pane-active.
    secondPane.focus();
    const paneKey = dispatchScrollKey('ArrowDown');
    expect(paneKey.defaultPrevented).toBe(true);
    expect(firstList.scrollTop).toBe(1000);
    expect(secondList.scrollTop).toBe(1040);
    expect(document.activeElement).toBe(secondList);

    // Focus on appRoot targets the active pane when multiple panes exist.
    secondPane.setAttribute('data-pane-active', '');
    appRoot.focus();
    const rootKey = dispatchScrollKey('ArrowUp');
    expect(rootKey.defaultPrevented).toBe(true);
    expect(firstList.scrollTop).toBe(1000);
    expect(secondList.scrollTop).toBe(1000);
    expect(document.activeElement).toBe(secondList);

    // Explicit focus on the first pane still scopes to the first pane even when
    // a sibling pane carries data-pane-active.
    firstPane.focus();
    const firstPaneKey = dispatchScrollKey('ArrowDown');
    expect(firstPaneKey.defaultPrevented).toBe(true);
    expect(firstList.scrollTop).toBe(1040);
    expect(secondList.scrollTop).toBe(1000);
    expect(document.activeElement).toBe(firstList);

    // Bare data-testid without data-web-shell-chat-pane is not matched.
    legacyTestIdPane.focus();
    const legacyKey = dispatchScrollKey('ArrowUp');
    expect(legacyKey.defaultPrevented).toBe(false);
    expect(firstList.scrollTop).toBe(1040);
    expect(secondList.scrollTop).toBe(1000);
  });

  it('ignores a message list without tabindex to stay aligned with pointerdown focus targeting', async () => {
    const appRoot = await renderApp();
    const list = createScrollableTranscript(1000);
    list.removeAttribute('tabindex');
    const chatPane = createChatPane(list);
    appRoot.appendChild(chatPane);

    chatPane.focus();
    const event = dispatchScrollKey('ArrowUp');
    expect(event.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(1000);
  });

  it('does not hijack ArrowUp when an editable control or modal dialog is active', async () => {
    const appRoot = await renderApp();
    const list = createScrollableTranscript(1000);
    const input = document.createElement('input');
    appRoot.appendChild(list);
    appRoot.appendChild(input);

    input.focus();
    const inputUp = dispatchScrollKey('ArrowUp');
    expect(inputUp.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(1000);

    appRoot.focus();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    appRoot.appendChild(dialog);
    const dialogUp = dispatchScrollKey('ArrowUp');
    expect(dialogUp.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(1000);
  });
});
