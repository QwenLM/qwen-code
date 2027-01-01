/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mocks = vi.hoisted(() => ({
  vscode: {
    postMessage: vi.fn(),
    getState: vi.fn(() => ({})),
    setState: vi.fn(),
  },
}));

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  findDaemonRewindUserBlock: (
    await importOriginal<typeof import('@qwen-code/sdk/daemon')>()
  ).findDaemonRewindUserBlock,
  isDaemonRewindUserBlock: (
    await importOriginal<typeof import('@qwen-code/sdk/daemon')>()
  ).isDaemonRewindUserBlock,
  DaemonHttpError: class DaemonHttpError extends Error {
    readonly status: number;
    constructor(status: number) {
      super(`HTTP ${status}`);
      this.status = status;
    }
  },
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
    setSessionModel = vi.fn(async () => ({}));
  },
}));

vi.mock('@qwen-code/web-shell', () => ({
  WebShellWithProviders: () => <div data-testid="web-shell-mounted" />,
  QwenSubscriptionPanel: () => null,
}));

vi.mock('./hooks/useVSCode.js', () => ({
  useVSCode: () => mocks.vscode,
}));

import { EmbeddedApp } from './EmbeddedApp.js';

describe('EmbeddedApp bootstrap and runtime stderr UI', () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    delete document.body.dataset.qwenDaemonBaseUrl;
    delete document.body.dataset.qwenDaemonToken;
    delete document.body.dataset.qwenWorkspaceCwd;
    document.documentElement.lang = 'en';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.documentElement.lang = '';
  });

  async function renderEmbedded() {
    await act(async () => {
      root.render(<EmbeddedApp />);
    });
  }

  async function dispatchHostMessage(data: Record<string, unknown>) {
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data }));
    });
  }

  function findButton(label: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    if (!button) {
      throw new Error(`Expected button "${label}" to exist`);
    }
    return button;
  }

  it('renders vertical startup failure layout with pre-wrap stderr and Retry / View Logs actions', async () => {
    await renderEmbedded();
    mocks.vscode.postMessage.mockClear();

    const stderrText =
      'Error: Unknown hook tool "run_shell_command"\n  at ~/.qwen/settings.json:12';
    await dispatchHostMessage({
      type: 'webShellBootstrapError',
      data: {
        message: 'Qwen daemon exited before startup (code=1, signal=null)',
        stderr: stderrText,
      },
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      'Qwen daemon exited before startup (code=1, signal=null)',
    );

    const pre = container.querySelector(
      '[data-testid="bootstrap-error-stderr"]',
    ) as HTMLPreElement | null;
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe(stderrText);
    expect(pre?.style.whiteSpace).toBe('pre-wrap');
    expect(pre?.style.wordBreak).toBe('break-word');

    await act(async () => {
      findButton('View Logs').click();
    });
    expect(mocks.vscode.postMessage).toHaveBeenCalledWith({
      type: 'webShellShowOutput',
      data: {},
    });

    mocks.vscode.postMessage.mockClear();
    await act(async () => {
      findButton('Retry').click();
    });
    expect(mocks.vscode.postMessage).toHaveBeenCalledWith({
      type: 'webShellReady',
      data: {},
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Starting Qwen Code...',
    );
  });

  it('renders multiline stderr in runtime crash notice with Reload / View Logs and clears on recovery', async () => {
    await renderEmbedded();
    await dispatchHostMessage({
      type: 'webShellBootstrap',
      data: {
        baseUrl: 'http://127.0.0.1:4101',
        token: 'token-1',
        workspaceCwd: '/workspace',
        hostKind: 'view',
      },
    });
    expect(
      container.querySelector('[data-testid="web-shell-mounted"]'),
    ).not.toBeNull();
    mocks.vscode.postMessage.mockClear();

    const stderrText = 'Line 1: uncaught exception\nLine 2: stack trace';
    await dispatchHostMessage({
      type: 'webShellBootstrapError',
      data: {
        message: 'Qwen Code stopped unexpectedly (exit code 1).',
        stderr: stderrText,
      },
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      'Qwen Code stopped unexpectedly (exit code 1).',
    );
    const pre = container.querySelector(
      '[data-testid="host-notice-stderr"]',
    ) as HTMLPreElement | null;
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe(stderrText);
    expect(pre?.style.whiteSpace).toBe('pre-wrap');
    expect(pre?.style.wordBreak).toBe('break-word');

    await act(async () => {
      findButton('View Logs').click();
    });
    expect(mocks.vscode.postMessage).toHaveBeenCalledWith({
      type: 'webShellShowOutput',
      data: {},
    });

    mocks.vscode.postMessage.mockClear();
    await act(async () => {
      findButton('Reload').click();
    });
    expect(mocks.vscode.postMessage).toHaveBeenCalledWith({
      type: 'webShellReady',
      data: {},
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Starting Qwen Code...',
    );

    // If a new bootstrap succeeds after a crash banner, the banner stays cleared.
    await dispatchHostMessage({
      type: 'webShellBootstrapError',
      data: { message: '   ', stderr: 'boom' },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Qwen Code failed to start.',
    );
    await dispatchHostMessage({
      type: 'webShellBootstrap',
      data: {
        baseUrl: 'http://127.0.0.1:4102',
        token: 'token-2',
        workspaceCwd: '/workspace',
        hostKind: 'view',
      },
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="web-shell-mounted"]'),
    ).not.toBeNull();
  });
});
