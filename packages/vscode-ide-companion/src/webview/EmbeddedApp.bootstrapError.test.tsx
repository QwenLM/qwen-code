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
  embeddedProps: { current: null as Record<string, unknown> | null },
  rewindSession: vi.fn(async () => ({})),
  createNewSession: vi.fn<() => Promise<boolean>>(() => new Promise(() => {})),
  listWorkspaceSessionsPage: vi.fn(async () => ({
    sessions: [
      {
        sessionId: 'session-2',
        workspaceCwd: '/workspace',
        displayName: 'Second Session',
      },
    ],
  })),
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
        listWorkspaceSessionsPage: mocks.listWorkspaceSessionsPage,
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
    getRewindSnapshots = vi.fn(async () => ({ snapshots: [] }));
    rewindSession = mocks.rewindSession;
  },
}));

vi.mock('@qwen-code/web-shell', () => ({
  WebShellWithProviders: (props: Record<string, unknown>) => {
    mocks.embeddedProps.current = props;
    const shellRef = props.shellRef as
      | { current: { createNewSession?: () => Promise<boolean> } | null }
      | undefined;
    if (shellRef) {
      shellRef.current = { createNewSession: mocks.createNewSession };
    }
    const renderComposerHeader = props.renderComposerHeader as
      | (() => React.ReactNode)
      | undefined;
    return (
      <div data-testid="web-shell-mounted">{renderComposerHeader?.()}</div>
    );
  },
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
    mocks.embeddedProps.current = null;
    mocks.createNewSession.mockImplementation(() => new Promise(() => {}));
    delete document.body.dataset.qwenDaemonBaseUrl;
    delete document.body.dataset.qwenDaemonToken;
    delete document.body.dataset.qwenWorkspaceCwd;
    document.documentElement.lang = 'en';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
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

  async function dispatchHostMessage(
    data: Record<string, unknown>,
    options?: {
      origin?: string;
      source?: MessageEventSource | null;
    },
  ) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data,
          origin: options?.origin ?? window.location.origin,
          source: options?.source ?? null,
        }),
      );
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

    const stderrText = [
      'Settings name 0.28 tools:',
      'hooks.PreToolUse[0].matcher: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
    ].join('\n');
    // Real VS Code host preload messages share window.location.origin while
    // `event.source` does not match the reassigned `window.parent`.
    await dispatchHostMessage(
      {
        type: 'webShellBootstrapError',
        data: {
          message: 'Qwen daemon exited before startup (code=1, signal=null)',
          stderr: stderrText,
        },
      },
      { source: null, origin: window.location.origin },
    );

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

  it('ignores webShellBootstrapError posted from foreign or opaque iframe origins', async () => {
    await renderEmbedded();

    for (const origin of ['http://127.0.0.1:4101', 'null']) {
      await dispatchHostMessage(
        {
          type: 'webShellBootstrapError',
          data: {
            message: 'IFRAME_MESSAGE',
            stderr: 'IFRAME_STDERR',
          },
        },
        { origin },
      );
    }

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('IFRAME_MESSAGE');
    expect(container.textContent).not.toContain('IFRAME_STDERR');
  });

  it('renders non-dismissible runtime crash banner preserved across subsequent notices', async () => {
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
    expect(alert?.querySelector('button[aria-label="Dismiss"]')).toBeNull();
    const pre = container.querySelector(
      '[data-testid="host-notice-stderr"]',
    ) as HTMLPreElement | null;
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe(stderrText);
    expect(pre?.style.whiteSpace).toBe('pre-wrap');
    expect(pre?.style.wordBreak).toBe('break-word');

    // A later transient host error must not overwrite the crash banner.
    await dispatchHostMessage({
      type: 'error',
      data: { message: 'later transient error' },
    });
    expect(
      container.querySelector('[data-testid="host-notice-stderr"]')
        ?.textContent,
    ).toBe(stderrText);
    expect(() => findButton('Reload')).not.toThrow();
    expect(() => findButton('View Logs')).not.toThrow();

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

    // Whitespace-only message falls back to boot.failed and clears on bootstrap.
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

  it('clears switchingSessionId, creatingSession, editingMessage, and authError on Reload', async () => {
    vi.useFakeTimers();
    await renderEmbedded();
    await dispatchHostMessage({
      type: 'webShellBootstrap',
      data: {
        baseUrl: 'http://127.0.0.1:4101',
        token: 'token-1',
        workspaceCwd: '/workspace',
        sessionId: 'session-1',
        hostKind: 'view',
      },
    });

    // Trigger a pending New session creation that never resolves.
    const newSessionBtn = container.querySelector(
      'button[aria-label="New session"]',
    ) as HTMLButtonElement | null;
    expect(newSessionBtn).not.toBeNull();
    await act(async () => {
      newSessionBtn?.click();
    });
    expect(newSessionBtn?.disabled).toBe(true);
    expect(
      container.querySelector('[aria-label="Starting new session…"]'),
    ).not.toBeNull();

    // Enter editing state via WebShell's transcript + edit request callback.
    const onTranscriptChange = mocks.embeddedProps.current
      ?.onTranscriptChange as ((blocks: unknown[]) => void) | undefined;
    const onUserMessageEditRequest = mocks.embeddedProps.current
      ?.onUserMessageEditRequest as
      | ((turnIndex: number, content: string) => boolean)
      | undefined;
    expect(onUserMessageEditRequest).toBeTypeOf('function');
    await act(async () => {
      onTranscriptChange?.([
        {
          id: 'block-1',
          kind: 'user',
          text: 'original prompt',
          promptId: 'daemon-p1',
        },
      ]);
      onUserMessageEditRequest?.(0, 'original prompt');
    });
    expect(container.textContent).toContain('Editing message');

    // Also record a pre-crash authError on the unauthenticated onboarding state.
    await dispatchHostMessage({
      type: 'authState',
      data: { authenticated: false },
    });
    await dispatchHostMessage({
      type: 'authError',
      data: { message: 'STALE_AUTH_FAILURE' },
    });
    expect(container.textContent).toContain('STALE_AUTH_FAILURE');

    // Crash, click Reload, and re-bootstrap with unauthenticated replay.
    await dispatchHostMessage({
      type: 'webShellBootstrapError',
      data: {
        message: 'Qwen Code stopped unexpectedly (exit code 1).',
        stderr: 'crash',
      },
    });
    await act(async () => {
      findButton('Reload').click();
    });
    await dispatchHostMessage({
      type: 'webShellBootstrap',
      data: {
        baseUrl: 'http://127.0.0.1:4102',
        token: 'token-2',
        workspaceCwd: '/workspace',
        sessionId: 'session-1',
        hostKind: 'view',
      },
    });
    await dispatchHostMessage({
      type: 'authState',
      data: { authenticated: false },
    });
    expect(container.textContent).not.toContain('STALE_AUTH_FAILURE');

    // Sign in so WebShell mounts and verify creatingSession / editingMessage /
    // timeout effects are all cleared.
    await dispatchHostMessage({
      type: 'authState',
      data: { authenticated: true },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });

    const recoveredHistoryBtn = container.querySelector(
      'button[aria-label="Past conversations"]',
    ) as HTMLButtonElement | null;
    const recoveredNewBtn = container.querySelector(
      'button[aria-label="New session"]',
    ) as HTMLButtonElement | null;
    expect(recoveredHistoryBtn?.disabled).toBe(false);
    expect(recoveredNewBtn?.disabled).toBe(false);
    expect(
      container.querySelector('[aria-label="Starting new session…"]'),
    ).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('Editing message');
    expect(container.textContent).not.toContain('timed out');

    const prepareSubmit = mocks.embeddedProps.current?.prepareSubmit as
      | ((submission: {
          prompt: string;
          sessionId?: string;
          inputAnnotations: unknown[];
        }) => Promise<unknown>)
      | undefined;
    await act(async () => {
      await prepareSubmit?.({
        prompt: 'new normal prompt',
        sessionId: 'session-1',
        inputAnnotations: [],
      });
    });
    expect(mocks.rewindSession).not.toHaveBeenCalled();
  });

  it('clears an armed sessionSwitchTimerRef on Reload so it cannot cancel a subsequent switch', async () => {
    vi.useFakeTimers();
    await renderEmbedded();
    await dispatchHostMessage({
      type: 'webShellBootstrap',
      data: {
        baseUrl: 'http://127.0.0.1:4101',
        token: 'token-1',
        workspaceCwd: '/workspace',
        sessionId: 'session-1',
        hostKind: 'view',
      },
    });

    const startSwitchToSecondSession = async () => {
      const historyBtn = container.querySelector(
        'button[aria-label="Past conversations"]',
      ) as HTMLButtonElement | null;
      expect(historyBtn).not.toBeNull();
      await act(async () => {
        historyBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const sessionOption = Array.from(
        container.querySelectorAll('[role="option"]'),
      ).find((candidate) =>
        candidate.textContent?.includes('Second Session'),
      ) as HTMLElement | undefined;
      expect(sessionOption).toBeDefined();
      await act(async () => {
        sessionOption?.click();
      });
    };

    // Start switching to session-2 and arm the <=120ms min-visible ref timer.
    await startSwitchToSecondSession();
    const onSessionIdChange = mocks.embeddedProps.current?.onSessionIdChange as
      | ((sessionId: string | undefined) => void)
      | undefined;
    await act(async () => {
      onSessionIdChange?.('session-2');
    });

    // Crash and Reload BEFORE the 120ms timer fires.
    await dispatchHostMessage({
      type: 'webShellBootstrapError',
      data: {
        message: 'Qwen Code stopped unexpectedly (exit code 1).',
        stderr: 'crash',
      },
    });
    await act(async () => {
      findButton('Reload').click();
    });
    await dispatchHostMessage({
      type: 'webShellBootstrap',
      data: {
        baseUrl: 'http://127.0.0.1:4102',
        token: 'token-2',
        workspaceCwd: '/workspace',
        sessionId: 'session-1',
        hostKind: 'view',
      },
    });

    // Start a fresh switch on the recovered shell, then advance past 120ms
    // (but well below 15s): the cleared timer from before Reload must not clear
    // the new switchingSessionId.
    await startSwitchToSecondSession();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    const historyBtnAfter = container.querySelector(
      'button[aria-label="Past conversations"]',
    ) as HTMLButtonElement | null;
    expect(historyBtnAfter?.disabled).toBe(true);
  });
});
