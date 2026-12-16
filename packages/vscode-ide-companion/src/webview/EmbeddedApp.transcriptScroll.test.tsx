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
    const chatPane = document.createElement('div');
    chatPane.setAttribute('data-testid', 'chat-pane-container');
    chatPane.tabIndex = -1;
    const list = createScrollableTranscript(1000);
    chatPane.appendChild(list);
    appRoot.appendChild(chatPane);

    appRoot.focus();
    const upEvent = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(upEvent);
    expect(upEvent.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(960);
    expect(document.activeElement).toBe(list);

    chatPane.focus();
    const pageUpEvent = new KeyboardEvent('keydown', {
      key: 'PageUp',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(pageUpEvent);
    expect(pageUpEvent.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(500);
    expect(document.activeElement).toBe(list);
  });

  it('does not hijack ArrowUp when an editable control or modal dialog is active', async () => {
    const appRoot = await renderApp();
    const list = createScrollableTranscript(1000);
    const input = document.createElement('input');
    appRoot.appendChild(list);
    appRoot.appendChild(input);

    input.focus();
    const inputUp = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(inputUp);
    expect(inputUp.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(1000);

    appRoot.focus();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    appRoot.appendChild(dialog);
    const dialogUp = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(dialogUp);
    expect(dialogUp.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(1000);
  });
});
