/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act } from 'react';
import type { ComponentType, ReactNode } from 'react';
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

interface CapturedProps {
  [key: string]: unknown;
}

interface RenderedApp {
  container: HTMLElement;
  root: Root;
}

const mocks = vi.hoisted(() => ({
  vscode: {
    postMessage: vi.fn(),
    getState: vi.fn(() => ({})),
    setState: vi.fn(),
  },
  embeddedProps: { current: null as CapturedProps | null },
  subscriptionProps: { current: null as CapturedProps | null },
  connectionError: { current: undefined as string | undefined },
  errorNotifications: { current: 0 },
  shellMounted: vi.fn(),
  shellUnmounted: vi.fn(),
}));

interface RewindSnapshotStub {
  promptId: string;
  daemonPromptId?: string;
  turnIndex: number;
  timestamp: string;
  diffStats: { filesChanged: number; insertions: number; deletions: number };
}

const sdkMocks = vi.hoisted(() => ({
  listWorkspaceSessionsPage: vi.fn(),
  searchWorkspaceSessions: vi.fn<
    (
      workspaceCwd: string,
      query: string,
      options?: { maxResults?: number; signal?: AbortSignal },
    ) => Promise<{
      results: Array<{ session: Record<string, unknown>; snippet: string }>;
    }>
  >(async () => ({ results: [] })),
  getSubscriptionConfig: vi.fn(),
  activateSubscription: vi.fn(),
  setSessionModel: vi.fn(),
  getRewindSnapshots: vi.fn<
    (sessionId: string) => Promise<{
      snapshots: Array<{
        turnIndex: number;
        promptId: string;
        daemonPromptId?: string;
      }>;
    }>
  >(async () => ({ snapshots: [] })),
  rewindSession: vi.fn<
    (
      sessionId: string,
      promptId: string,
      opts?: { clientId?: string; rewindFiles?: boolean },
    ) => Promise<unknown>
  >(async () => ({})),
  // Mirrors the real class from `@qwen-code/sdk/daemon`: the edit branch
  // branches on `status` to tell a transient daemon failure from a refusal.
  DaemonHttpError: class DaemonHttpError extends Error {
    readonly status: number;
    constructor(status: number) {
      super(`HTTP ${status}`);
      this.status = status;
    }
  },
}));

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  findDaemonRewindUserBlock: (
    await importOriginal<typeof import('@qwen-code/sdk/daemon')>()
  ).findDaemonRewindUserBlock,
  isDaemonRewindUserBlock: (
    await importOriginal<typeof import('@qwen-code/sdk/daemon')>()
  ).isDaemonRewindUserBlock,
  DaemonClient: class {
    workspaceByCwd() {
      return {
        listWorkspaceSessionsPage: sdkMocks.listWorkspaceSessionsPage,
        activateSubscription: sdkMocks.activateSubscription,
        updateSessionMetadata: vi.fn(async () => ({})),
        deleteSessionsData: vi.fn(async () => ({})),
      };
    }
    getSubscriptionConfig = sdkMocks.getSubscriptionConfig;
    startSubscriptionLogin = vi.fn();
    getSubscriptionLogin = vi.fn();
    cancelSubscriptionLogin = vi.fn();
    getSubscriptionUserInfo = vi.fn();
    signOutSubscription = vi.fn(async () => ({}));
    setSessionModel = sdkMocks.setSessionModel;
    getRewindSnapshots = sdkMocks.getRewindSnapshots;
    rewindSession = sdkMocks.rewindSession;
    searchWorkspaceSessions = sdkMocks.searchWorkspaceSessions;
  },
  DaemonHttpError: sdkMocks.DaemonHttpError,
}));

vi.mock('@qwen-code/web-shell', async () => {
  const { useEffect, useMemo, useRef, useState } = await import('react');
  return {
    QwenSubscriptionPanel: (props: CapturedProps) => {
      mocks.subscriptionProps.current = props;
      return <div data-testid="subscription-real" />;
    },
    WebShellWithProviders: (props: CapturedProps) => {
      mocks.embeddedProps.current = props;
      const initialSessionId = useRef(props.sessionId);
      useEffect(() => {
        const sessionId = initialSessionId.current;
        mocks.shellMounted(sessionId);
        return () => mocks.shellUnmounted(sessionId);
      }, []);
      // Mirror App.tsx's error-notification effect: while a connection error
      // persists, each distinct error value is reported once. Hosts may pass
      // an onError whose identity changes on every render, which re-runs the
      // effect without re-delivering the already-reported error.
      const onError = props.onError as ((error: Error) => void) | undefined;
      const lastReportedError = useRef<string | undefined>(undefined);
      const [churn, setChurn] = useState(0);
      // A fresh wrapper identity whenever the host's onError identity
      // changes mirrors a host passing an inline onError; the churn state
      // below additionally forces the effect to re-run after a delivery,
      // like the host re-render that delivering the error triggers.
      const unstableOnError = useMemo(
        () => (onError ? (error: Error) => onError(error) : undefined),
        [onError],
      );
      useEffect(() => {
        const message = mocks.connectionError.current;
        if (!message) {
          lastReportedError.current = undefined;
          return;
        }
        if (lastReportedError.current === message) return;
        // App.tsx returns before stamping when no handler is attached, so a
        // handler that appears later still receives the persistent error.
        if (!unstableOnError) return;
        lastReportedError.current = message;
        mocks.errorNotifications.current += 1;
        if (mocks.errorNotifications.current > 3) {
          // Value-dedup makes a notify loop impossible; fail fast if this
          // mirror ever regresses instead of hanging.
          throw new Error('onError notified in a loop');
        }
        unstableOnError(new Error(message));
        // Delivering an error re-renders the host; force one extra effect
        // run under a fresh callback identity to mirror that churn.
        if (churn < 1) setChurn((count) => count + 1);
      }, [unstableOnError, churn]);
      return null;
    },
  };
});

vi.mock('./hooks/useVSCode.js', () => ({
  useVSCode: () => mocks.vscode,
}));

const mounted: RenderedApp[] = [];

async function sendLegacySubscriptionEvent() {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'qwenSubscriptionAuth' } }),
    );
  });
}

async function renderApp(): Promise<CapturedProps> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<EmbeddedApp />);
    await Promise.resolve();
  });
  mounted.push({ container, root });
  const props = mocks.embeddedProps.current;
  expect(props).not.toBeNull();
  return props as CapturedProps;
}

function callback<T extends (...args: never[]) => unknown>(
  props: CapturedProps,
  name: string,
): T {
  const value = props[name];
  expect(typeof value).toBe('function');
  return value as T;
}

function postMessagesOfType(
  type: string,
): Array<{ type?: string; data?: unknown }> {
  return mocks.vscode.postMessage.mock.calls
    .map(([message]) => message as { type?: string })
    .filter((message) => message.type === type);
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
  sdkMocks.getSubscriptionConfig
    .mockReset()
    .mockResolvedValue({ enabled: false });
  sdkMocks.activateSubscription.mockReset().mockResolvedValue({
    authType: 'qwen-subscription',
    modelId: 'qwen3.8-max',
    runtimeSync: { status: 'applied' },
  });
  sdkMocks.setSessionModel.mockReset().mockResolvedValue({});
  mocks.embeddedProps.current = null;
  mocks.connectionError.current = undefined;
  mocks.errorNotifications.current = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const { container, root } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('EmbeddedApp host wiring', () => {
  it('refreshes models automatically after successful native subscription sign-in', async () => {
    const props = await renderApp();
    const refreshModels = vi.fn().mockResolvedValue(undefined);
    const shellRef = props.shellRef as {
      current: { refreshModels: typeof refreshModels } | null;
    };
    shellRef.current = { refreshModels };

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'authSuccess',
            data: {
              message: 'Qwen Code is ready. Model: qwen3.8-max.',
            },
          },
        }),
      );
    });

    expect(document.body.textContent).toContain(
      'Qwen Code is ready. Model: qwen3.8-max.',
    );
    expect(refreshModels).toHaveBeenCalledOnce();
  });

  it('keeps sign-in successful when refreshing models fails', async () => {
    const props = await renderApp();
    const error = new Error('Model readback failed');
    const refreshModels = vi.fn().mockRejectedValue(error);
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const shellRef = props.shellRef as { current: unknown };
    shellRef.current = { refreshModels };
    try {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'authSuccess',
              data: { message: 'Signed in successfully.' },
            },
          }),
        );
      });
      expect(consoleError).toHaveBeenCalledWith(
        'Unable to refresh models after sign-in',
        error,
      );
      expect(document.body.textContent).toContain('Signed in successfully.');
      expect(document.body.textContent).not.toContain('Get Started');
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each(['agentConnected', 'authCancelled'])(
    'does not refresh models on %s',
    async (type) => {
      const props = await renderApp();
      const refreshModels = vi.fn().mockResolvedValue(undefined);
      const shellRef = props.shellRef as { current: unknown };
      shellRef.current = { refreshModels };
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', { data: { type } }));
      });
      expect(refreshModels).not.toHaveBeenCalled();
    },
  );

  it('forwards model connection changes so the native host can cancel stale account actions', async () => {
    const props = await renderApp();
    callback<(modelId: string, authType: string) => void>(
      props,
      'onModelChange',
    )('same-model', 'openai');
    expect(mocks.vscode.postMessage).toHaveBeenCalledWith({
      type: 'webShellModelChanged',
      data: {
        workspaceCwd: '/workspace',
        modelId: 'same-model',
        authType: 'openai',
      },
    });
  });
  it('gives native account and export commands their own source', async () => {
    const props = await renderApp();
    expect(props['additionalSlashCommands']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'account', source: 'custom-command' }),
        expect.objectContaining({ name: 'export', source: 'custom-command' }),
      ]),
    );
  });

  it.each([true, false])(
    'shows subscription slash entries only when bootstrap capability is %s',
    async (subscriptionEnabled) => {
      await renderApp();
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'webShellBootstrap',
              data: {
                baseUrl: 'http://localhost:4141',
                workspaceCwd: '/workspace',
                sessionId: 'session-1',
                hostKind: 'panel',
                subscriptionEnabled,
              },
            },
          }),
        ),
      );
      const commands = mocks.embeddedProps.current![
        'additionalSlashCommands'
      ] as Array<{ name: string }>;
      for (const name of ['logout', 'upgrade']) {
        expect(commands.some((command) => command.name === name)).toBe(
          subscriptionEnabled,
        );
      }
    },
  );

  it.each(['logout', 'upgrade'])(
    'handles subscription /%s in the native host',
    async (command) => {
      const props = await renderApp();
      let handled: boolean | undefined;
      await act(async () => {
        handled = callback<
          (input: { command: string; input: string }) => boolean
        >(
          props,
          'onSlashCommand',
        )({ command, input: '' });
      });
      expect(handled).toBe(true);
      expect(mocks.vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: command }),
      );
    },
  );
  it('keeps subscription authorization out of the sidebar on a legacy selection event', async () => {
    sdkMocks.getSubscriptionConfig.mockResolvedValue({ enabled: true });
    const props = await renderApp();
    await act(async () =>
      callback<(command: { command: string; input: string }) => boolean>(
        props,
        'onSlashCommand',
      )({ command: 'auth', input: '' }),
    );
    await sendLegacySubscriptionEvent();
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
  });

  it('keeps account switching in the native flow and only announces final sign-out explicitly', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      );
    });
    const panel = mocks.subscriptionProps.current!;
    const transport = panel.transport as {
      signOutSubscription: () => Promise<void>;
    };
    await act(async () => transport.signOutSubscription());
    expect(postMessagesOfType('qwenSubscriptionSignedOut')).toHaveLength(0);
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    act(() => callback<() => void>(panel, 'onSignedOut')());
    expect(postMessagesOfType('qwenSubscriptionSignedOut')).toEqual([
      { type: 'qwenSubscriptionSignedOut', data: { flowId: 'flow-a' } },
    ]);
  });

  it.each(['complete', 'cancel'] as const)(
    'preserves the live chat session throughout subscription %s',
    async (outcome) => {
      const props = await renderApp();
      expect(props.sessionId).toBe('session-1');
      expect(mocks.shellMounted).toHaveBeenCalledOnce();
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: true } },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'qwenSubscriptionAuth',
              data: { flowId: 'flow-a' },
            },
          }),
        );
      });
      expect.soft(mocks.shellUnmounted).not.toHaveBeenCalled();
      expect(mocks.embeddedProps.current?.viewHidden).toBe(true);
      const panel = mocks.subscriptionProps.current!;
      if (outcome === 'complete') {
        let activation!: Promise<string>;
        await act(async () => {
          activation = callback<(signal: AbortSignal) => Promise<string>>(
            panel,
            'onActivate',
          )(new AbortController().signal);
        });
        const request = postMessagesOfType('qwenSubscriptionActivate')[0]!
          .data as { flowId: string; requestId: string };
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'qwenSubscriptionActivationResult',
                data: { ...request, modelId: 'qwen3.8-max' },
              },
            }),
          );
          await activation;
          callback<(message: string) => void>(
            panel,
            'onActivated',
          )('Qwen connected');
        });
        expect(postMessagesOfType('qwenSubscriptionComplete')).toHaveLength(1);
      } else {
        act(() => callback<() => void>(panel, 'onClose')());
        expect(postMessagesOfType('qwenSubscriptionCancel')).toHaveLength(1);
      }
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'qwenSubscriptionClosed',
              data: { flowId: 'flow-a' },
            },
          }),
        );
      });
      expect.soft(mocks.shellUnmounted).not.toHaveBeenCalled();
      expect(mocks.shellMounted).toHaveBeenCalledOnce();
      expect(mocks.embeddedProps.current?.sessionId).toBe('session-1');
      expect(mocks.embeddedProps.current?.viewHidden).toBe(false);
    },
  );

  it.each(['authenticated', 'signed-out'] as const)(
    'preserves the %s session after authorization fails and is retried',
    async (initialState) => {
      await renderApp();
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: true } },
          }),
        );
      });
      if (initialState === 'signed-out') {
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent('message', { data: { type: 'authSignedOut' } }),
          );
        });
      }
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
          }),
        );
      });
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'qwenSubscriptionClosed',
              data: { flowId: 'flow-a' },
            },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'authError',
              data: { message: 'Authorization failed' },
            },
          }),
        );
      });
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'Authorization failed',
      );
      expect(document.body.textContent).not.toContain('Get Started');
      expect(mocks.embeddedProps.current?.viewHidden).toBe(false);
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-b' } },
          }),
        );
      });
      expect(mocks.shellMounted).toHaveBeenCalledOnce();
      expect(mocks.shellUnmounted).not.toHaveBeenCalled();
      expect(mocks.embeddedProps.current?.sessionId).toBe('session-1');
      expect(mocks.embeddedProps.current?.viewHidden).toBe(true);
    },
  );

  it('does not mount a hidden chat during unauthenticated subscription login', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: false } },
        }),
      );
    });
    expect(mocks.shellUnmounted).toHaveBeenCalledOnce();
    mocks.shellMounted.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    expect(document.body.textContent).not.toContain('Get Started');
    expect(mocks.shellMounted).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'flow-a' } },
        }),
      );
    });
    expect(document.body.textContent).toContain('Get Started');
    expect(mocks.shellMounted).not.toHaveBeenCalled();
  });

  it('shows selected Qwen in the sidebar with VS Code theme tokens and host-owned activation', async () => {
    await renderApp();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      ),
    );
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    expect(document.querySelector('img[alt="Qwen Code"]')).not.toBeNull();
    expect(document.body.textContent).toContain(
      'Connect a model provider to start coding with Qwen.',
    );
    expect(
      [...document.querySelectorAll('button')].some(
        (button) => button.textContent === 'Get Started',
      ),
    ).toBe(false);
    expect(document.body.textContent).not.toContain(
      'Supports Coding Plan, ModelStudio API Key, and OpenAI-compatible providers.',
    );
    const panel = mocks.subscriptionProps.current!;
    expect(panel.style).toMatchObject({
      '--background': 'var(--vscode-sideBar-background)',
    });
    const controller = new AbortController();
    let activation!: Promise<string>;
    await act(async () => {
      activation = callback<(signal: AbortSignal) => Promise<string>>(
        panel,
        'onActivate',
      )(controller.signal);
    });
    const request = postMessagesOfType('qwenSubscriptionActivate')[0]!.data as {
      flowId: string;
      requestId: string;
    };
    expect(request.flowId).toBe('flow-a');
    expect(sdkMocks.activateSubscription).not.toHaveBeenCalled();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'qwenSubscriptionActivationResult',
            data: { ...request, modelId: 'qwen3.8-max' },
          },
        }),
      ),
    );
    await expect(activation).resolves.toBe('qwen3.8-max');
  });

  it('returns a signed-in account to the existing composer after the host closes a model failure', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: false } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    expect(
      mocks.subscriptionProps.current?.onModelSelectionRequired,
    ).toBeUndefined();
    mocks.embeddedProps.current = null;
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'flow-a' } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: true } },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.embeddedProps.current).not.toBeNull();
    expect(document.body.textContent).not.toContain('Signed in successfully');
    expect(sdkMocks.setSessionModel).not.toHaveBeenCalled();
  });

  it('returns a Qwen login error to the Get Started button without clearing it', async () => {
    await renderApp();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      ),
    );
    await act(async () =>
      callback<(message: string) => void>(
        mocks.subscriptionProps.current!,
        'onAuthError',
      )('Could not authorize Qwen.'),
    );
    expect(postMessagesOfType('qwenSubscriptionError')).toEqual([
      {
        type: 'qwenSubscriptionError',
        data: { flowId: 'flow-a', message: 'Could not authorize Qwen.' },
      },
    ]);
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'flow-a' } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'authError',
            data: { message: 'Could not authorize Qwen.' },
          },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('Could not authorize Qwen.');
    expect(alert?.previousElementSibling?.textContent).toBe('Get Started');
  });

  it('ignores stale close events and keeps the current sidebar flow', async () => {
    await renderApp();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      ),
    );
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'stale' } },
        }),
      ),
    );
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    await act(async () =>
      callback<() => void>(
        mocks.subscriptionProps.current!,
        'onOtherProviders',
      )(),
    );
    expect(postMessagesOfType('qwenSubscriptionOtherProviders')).toEqual([
      { type: 'qwenSubscriptionOtherProviders', data: { flowId: 'flow-a' } },
    ]);
  });

  it.each(['auth', 'Get Started'])(
    'opens the native provider picker from %s even when subscription OAuth is enabled',
    async (entry) => {
      sdkMocks.getSubscriptionConfig.mockResolvedValue({ enabled: true });
      const props = await renderApp();
      if (entry === 'auth') {
        await act(async () =>
          callback<(command: { command: string; input: string }) => boolean>(
            props,
            'onSlashCommand',
          )({ command: 'auth', input: '' }),
        );
      } else {
        await act(async () =>
          window.dispatchEvent(
            new MessageEvent('message', {
              data: { type: 'authState', data: { authenticated: false } },
            }),
          ),
        );
        const button = [...document.querySelectorAll('button')].find(
          (item) => item.textContent === 'Get Started',
        );
        expect(button).toBeDefined();
        expect(document.body.textContent).not.toContain(
          'Supports Coding Plan, ModelStudio API Key, and OpenAI-compatible providers.',
        );
        await act(async () => button!.click());
      }
      expect(postMessagesOfType('auth')).toEqual([
        { type: 'auth', data: { subscriptionEnabled: true } },
      ]);
      expect(
        document.querySelector('[data-testid="subscription-real"]'),
      ).toBeNull();
      expect(sdkMocks.activateSubscription).not.toHaveBeenCalled();
    },
  );

  it('waits for capability before opening auth and never falls back to a preview', async () => {
    let resolve!: (value: { enabled: boolean }) => void;
    sdkMocks.getSubscriptionConfig.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const props = await renderApp();
    await act(async () => {
      callback<(command: { command: string; input: string }) => boolean>(
        props,
        'onSlashCommand',
      )({ command: 'auth', input: '' });
    });
    expect(postMessagesOfType('auth')).toHaveLength(0);
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    await act(async () => resolve({ enabled: true }));
    expect(postMessagesOfType('auth')).toHaveLength(1);
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    await sendLegacySubscriptionEvent();
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    expect(postMessagesOfType('auth')).toHaveLength(1);
  });

  it('shows the existing error on capability failure and allows another attempt', async () => {
    sdkMocks.getSubscriptionConfig.mockRejectedValueOnce(new Error('offline'));
    const props = await renderApp();
    await act(async () => {
      callback<(command: { command: string; input: string }) => boolean>(
        props,
        'onSlashCommand',
      )({ command: 'auth', input: '' });
    });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(postMessagesOfType('auth')).toHaveLength(0);
    sdkMocks.getSubscriptionConfig.mockResolvedValue({ enabled: true });
    await act(async () => {
      callback<(command: { command: string; input: string }) => boolean>(
        mocks.embeddedProps.current!,
        'onSlashCommand',
      )({ command: 'auth', input: '' });
    });
    expect(postMessagesOfType('auth')).toHaveLength(1);
    await sendLegacySubscriptionEvent();
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('allows the shared Workflow mode control in the modern webview', async () => {
    const props = await renderApp();
    expect(props.composerToolbarActions).toContain('workflowMode');
    expect(props.composerToolbarActions).toContain('addMenu');
  });

  it('attributes new sessions to the VS Code channel', async () => {
    const initialSessionId = document.body.dataset.qwenSessionId;
    delete document.body.dataset.qwenSessionId;
    try {
      const props = await renderApp();
      expect(props['sessionSourceType']).toBe('vscode');
    } finally {
      document.body.dataset.qwenSessionId = initialSessionId;
    }
  });

  it('never passes a language prop, so the shell resolves its own UI language', async () => {
    // The shell resolves the UI language from its own sources (daemon setting,
    // then browser locale). A language prop would pin the value read at mount
    // and reset the pick back to the entry's stale readLanguage reading when
    // the setting changes later; readLanguage still feeds the chrome copy.
    const previousLang = document.documentElement.lang;
    try {
      document.documentElement.lang = 'ru';
      const props = await renderApp();
      expect(props.language).toBeUndefined();
    } finally {
      document.documentElement.lang = previousLang;
    }
  });

  it('restores an existing session without setting its source', async () => {
    const props = await renderApp();
    expect(props.sessionSourceType).toBeUndefined();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              sessionId: 'cli-1',
              hostKind: 'view',
            },
          },
        }),
      );
    });
    expect(mocks.embeddedProps.current?.sessionId).toBe('cli-1');
    expect(mocks.embeddedProps.current?.sessionSourceType).toBeUndefined();
  });

  it('keeps a persisted VS Code current session visible outside the first page', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [],
      nextCursor: 'next-page',
    });
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              sessionId: 'vscode-current',
              hostKind: 'view',
            },
          },
        }),
      );
      await Promise.resolve();
    });

    expect(
      (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
    ).toBeUndefined();
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-session-id="vscode-current"]'),
      ).not.toBeNull();
    });
  });

  it('closes stale history when the host bootstraps again', async () => {
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('#qwen-session-history')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              hostKind: 'view',
            },
          },
        }),
      );
    });
    expect(container.querySelector('#qwen-session-history')).toBeNull();
  });

  it('renders the Host-gate guidance for a daemonPreAuthHostGate bootstrap error', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrapError',
            data: { reason: 'daemonPreAuthHostGate' },
          },
        }),
      );
    });
    // Runtime came from the dataset, so the error surfaces as the over-
    // transcript notice rather than the pre-bootstrap full-panel state.
    const notice = document.querySelector('[role="alert"]');
    expect(notice?.textContent).toMatch(/4170:localhost:4170/);
    expect(notice?.textContent).toMatch(/same port number/i);
  });

  it('still renders a plain bootstrap error message', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrapError',
            data: { message: 'daemon exploded' },
          },
        }),
      );
    });
    const notice = document.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain('daemon exploded');
  });

  it('attributes an internal new session to VS Code after a foreign clear', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              sessionId: 'cli-1',
              hostKind: 'view',
            },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(
      (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
    ).toBeUndefined();

    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        mocks.embeddedProps.current as CapturedProps,
        'onSessionIdChange',
      )(undefined);
      await Promise.resolve();
    });

    expect(
      (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
    ).toBe('vscode');
  });

  it('injects the active editor reference into prepared submissions', async () => {
    await renderApp();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: {
              fileName: 'editor.ts',
              filePath: '/workspace/editor.ts',
              selection: { startLine: 3, endLine: 5 },
            },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        sessionId?: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    await expect(
      prepareSubmit({ prompt: 'Explain this', inputAnnotations: [] }),
    ).resolves.toEqual({
      prompt: '@editor.ts (selected lines 3-5) Explain this',
      inputAnnotations: [
        expect.objectContaining({
          type: 'reference',
          start: 0,
          end: '@editor.ts'.length,
          reference: expect.objectContaining({
            kind: 'file',
            label: 'editor.ts',
            value: '/workspace/editor.ts',
          }),
        }),
      ],
    });
  });

  it('relativizes the active file across a symlinked workspace', async () => {
    await renderApp();

    // The daemon matches workspaces by canonical path while every
    // `activeEditorChanged` sender posts VS Code's raw `uri.fsPath`, so the
    // bootstrap carries both spellings of a symlinked folder.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              clientId: 'client-1',
              workspaceCwd: '/private/workspace',
              editorWorkspaceCwd: '/workspace',
              hostKind: 'view',
            },
          },
        }),
      );
      await Promise.resolve();
    });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: {
              fileName: 'editor.ts',
              filePath: '/workspace/nested/editor.ts',
            },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        sessionId?: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    // A bare `@editor.ts` is what the prefix strip degrades to when the two
    // sides sit in different path spaces; the agent then resolves it against
    // the workspace root and finds nothing, or the wrong sibling.
    await expect(
      prepareSubmit({ prompt: 'Explain this', inputAnnotations: [] }),
    ).resolves.toEqual({
      prompt: '@nested/editor.ts Explain this',
      inputAnnotations: [
        expect.objectContaining({
          type: 'reference',
          reference: expect.objectContaining({
            value: '/workspace/nested/editor.ts',
            serialized: '@nested/editor.ts',
          }),
        }),
      ],
    });

    // The file picker produces a true workspace-relative annotation value, so
    // the dedup has to see the same string or it attaches the file twice.
    const pickerAnnotation = {
      type: 'reference',
      start: 0,
      end: '@nested/editor.ts'.length,
      text: '@nested/editor.ts',
      reference: {
        id: 'picker:nested/editor.ts',
        kind: 'file',
        label: 'editor.ts',
        value: 'nested/editor.ts',
        serialized: '@nested/editor.ts',
      },
    };
    await expect(
      prepareSubmit({
        prompt: 'Explain this',
        inputAnnotations: [pickerAnnotation],
      }),
    ).resolves.toEqual({
      prompt: 'Explain this',
      inputAnnotations: [pickerAnnotation],
    });
  });

  it('keeps an authenticated session visible when auth is cancelled', async () => {
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: true } },
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', { data: { type: 'authCancelled' } }),
      );
      await Promise.resolve();
    });

    // The live session must not be swapped for the onboarding screen.
    expect(container.textContent).not.toContain('Get Started');
  });

  it('still shows onboarding when an unauthenticated flow is cancelled', async () => {
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: false } },
        }),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Get Started');
  });

  it.each([false, true])(
    'keeps the composer after logout and waits for explicit /auth (sidebar flow: %s)',
    async (sidebarFlow) => {
      await renderApp();
      const refreshModels = vi.fn().mockResolvedValue(undefined);
      const shellRef = mocks.embeddedProps.current?.shellRef as {
        current: unknown;
      };
      shellRef.current = { refreshModels };
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: true } },
          }),
        );
        if (sidebarFlow)
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'qwenSubscriptionAuth',
                data: { flowId: 'flow-a' },
              },
            }),
          );
      });
      mocks.embeddedProps.current = null;
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', { data: { type: 'authSignedOut' } }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: false } },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', { data: { type: 'authCancelled' } }),
        );
      });
      expect(mocks.embeddedProps.current).not.toBeNull();
      expect(document.body.textContent).not.toContain('Get Started');
      expect(
        document.querySelector('[data-testid="subscription-real"]'),
      ).toBeNull();
      expect(document.body.textContent).not.toContain(
        'Signed out of Qwen. Use /auth to sign in again.',
      );
      expect(postMessagesOfType('auth')).toHaveLength(0);
      expect(refreshModels).toHaveBeenCalledOnce();
      await act(async () => {
        callback<(sessionId: string) => void>(
          mocks.embeddedProps.current!,
          'onSessionIdChange',
        )('session-after-logout');
      });
      expect(mocks.embeddedProps.current).not.toBeNull();
      expect(document.body.textContent).not.toContain('Get Started');
      await act(async () => {
        callback<(command: { command: string; input: string }) => boolean>(
          mocks.embeddedProps.current!,
          'onSlashCommand',
        )({ command: 'auth', input: '/auth' });
      });
      expect(postMessagesOfType('auth')).toHaveLength(1);
    },
  );

  it('keeps an explicit active-file exclusion across editor changes', async () => {
    await renderApp();

    const dispatchEditorChanged = (fileName: string, filePath: string) =>
      act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'activeEditorChanged',
              data: { fileName, filePath },
            },
          }),
        );
        await Promise.resolve();
      });

    await dispatchEditorChanged('editor.ts', '/workspace/editor.ts');

    // The composer chip lives in a render prop consumed by the (mocked)
    // shell, so render it standalone to click it.
    const renderToolbar = callback<
      (args: { disabled: boolean; currentModel?: string }) => ReactNode
    >(
      mocks.embeddedProps.current as CapturedProps,
      'renderComposerToolbarStart',
    );
    const toolbarContainer = document.createElement('div');
    document.body.appendChild(toolbarContainer);
    const toolbarRoot = createRoot(toolbarContainer);

    try {
      await act(async () => {
        toolbarRoot.render(
          renderToolbar({ disabled: false, currentModel: 'm' }),
        );
        await Promise.resolve();
      });
      const chip = toolbarContainer.querySelector('.qwen-vscode-active-file');
      if (!chip) throw new Error('active-file chip did not render');
      await act(async () => {
        chip.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });

      // A selection-only change for the same file must not re-arm inclusion.
      await dispatchEditorChanged('editor.ts', '/workspace/editor.ts');
      const prepareSubmitAfterSameFile = callback<
        (submission: {
          prompt: string;
          inputAnnotations: unknown[];
        }) => Promise<
          { prompt: string; inputAnnotations: unknown[] } | undefined
        >
      >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
      await expect(
        prepareSubmitAfterSameFile({ prompt: 'hi', inputAnnotations: [] }),
      ).resolves.toBeUndefined();

      // Switching to a different file must preserve the explicit exclusion.
      await dispatchEditorChanged('other.ts', '/workspace/other.ts');
      const prepareSubmitAfterSwitch = callback<
        (submission: {
          prompt: string;
          inputAnnotations: unknown[];
        }) => Promise<
          { prompt: string; inputAnnotations: unknown[] } | undefined
        >
      >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
      await expect(
        prepareSubmitAfterSwitch({ prompt: 'hi', inputAnnotations: [] }),
      ).resolves.toBeUndefined();
    } finally {
      act(() => toolbarRoot.unmount());
      toolbarContainer.remove();
    }
  });

  it('treats a workspace-relative mention annotation as already included', async () => {
    await renderApp();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: { fileName: 'editor.ts', filePath: '/workspace/editor.ts' },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    const mention = {
      type: 'reference',
      start: 8,
      end: 18,
      text: '@editor.ts',
      reference: {
        id: 'mention-1',
        kind: 'file',
        label: 'editor.ts',
        value: 'editor.ts',
        serialized: '@editor.ts',
      },
    };

    await expect(
      prepareSubmit({
        prompt: 'Explain @editor.ts',
        inputAnnotations: [mention],
      }),
    ).resolves.toEqual({
      prompt: 'Explain @editor.ts',
      inputAnnotations: [expect.objectContaining({ start: 8, end: 18 })],
    });
  });

  it('matches typed active-file references on a whole-reference boundary', async () => {
    await renderApp();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: { fileName: 'editor.ts', filePath: '/workspace/editor.ts' },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    // A sibling-file mention must not suppress the active-file injection.
    await expect(
      prepareSubmit({ prompt: '@editor.tsx hi', inputAnnotations: [] }),
    ).resolves.toMatchObject({ prompt: '@editor.ts @editor.tsx hi' });

    // An exact mention is recognized and annotated, not duplicated.
    const prepared = await prepareSubmit({
      prompt: '@editor.ts hi',
      inputAnnotations: [],
    });
    expect(prepared).toMatchObject({ prompt: '@editor.ts hi' });
    expect(prepared?.inputAnnotations).toHaveLength(1);
    expect(prepared?.inputAnnotations[0]).toMatchObject({
      start: 0,
      end: '@editor.ts'.length,
    });
  });

  it('opens permission diffs only from authoritative tool-call content', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([
        {
          id: 'perm-write',
          kind: 'permission',
          requestId: 'req-write',
          title: 'Write new.ts',
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/new.ts',
                oldText: 'header\nconst value = 1;\nfooter',
                newText: 'header\nconst value = 2;\nfooter',
              },
            ],
          },
        },
        {
          id: 'perm-mined',
          kind: 'permission',
          requestId: 'req-mined',
          title: 'update a.txt',
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            _meta: { toolName: 'edit_file' },
            file_path: 'a.txt',
            original_content: 'X',
            new_content: 'Y',
          },
        },
      ]);
      await Promise.resolve();
    });

    const openDiffs = postMessagesOfType('openDiff');
    expect(openDiffs).toHaveLength(1);
    expect(openDiffs[0]).toEqual({
      type: 'openDiff',
      data: {
        path: '/workspace/new.ts',
        oldText: 'header\nconst value = 1;\nfooter',
        newText: 'header\nconst value = 2;\nfooter',
        source: 'web-shell',
        requestId: 'req-write',
      },
    });
    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-write' },
    });
  });

  it('keeps host permission ownership in sync while pending stays true', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );
    const permissionBlock = (id: string, path: string) => ({
      id,
      kind: 'permission',
      requestId: id,
      title: path,
      options: [],
      preview: { kind: 'key_value', rows: [] },
      toolCall: {
        content: [{ type: 'diff', path, oldText: 'old', newText: 'new' }],
      },
    });

    await act(async () => {
      onTranscriptChange([
        permissionBlock('req-a', '/workspace/a.ts'),
        permissionBlock('req-b', '/workspace/b.ts'),
      ]);
      await Promise.resolve();
    });

    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-a' },
    });

    await act(async () => {
      onTranscriptChange([
        { ...permissionBlock('req-a', '/workspace/a.ts'), resolved: true },
        permissionBlock('req-b', '/workspace/b.ts'),
      ]);
      await Promise.resolve();
    });

    // Pending stays true, but ownership moves to the remaining request so a
    // stale accept cannot vote on the wrong approval.
    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-b' },
    });
  });

  it('posts pending: false when pending permission diffs are torn down', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([
        {
          id: 'perm-a',
          kind: 'permission',
          requestId: 'req-a',
          title: 'update a.ts',
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/a.ts',
                oldText: 'old',
                newText: 'new',
              },
            ],
          },
        },
      ]);
      await Promise.resolve();
    });

    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-a' },
    });

    // Closing the host tab/view unmounts the app. The teardown must tell
    // the extension the pending set is gone; otherwise the vote gate stays
    // open for an approval the user can no longer see.
    const { container, root } = mounted.splice(mounted.length - 1, 1)[0];
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    container.remove();

    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: false },
    });
    expect(postMessagesOfType('closeDiff')).toEqual([
      {
        type: 'closeDiff',
        data: { path: '/workspace/a.ts', requestId: 'req-a' },
      },
    ]);
  });

  it('routes auth and session-change host actions to the extension', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const props = await renderApp();

    const onSlashCommand = callback<
      (command: { command: string; input: string }) => boolean | void
    >(props, 'onSlashCommand');
    await act(async () => {
      expect(onSlashCommand({ command: 'auth', input: '' })).toBe(true);
      expect(onSlashCommand({ command: 'account', input: '' })).toBe(true);
    });

    act(() => {
      callback<(sessionId: string | undefined) => void>(
        props,
        'onSessionIdChange',
      )('session-2');
      callback<(session: { sessionId?: string; sessionName?: string }) => void>(
        props,
        'onSessionInfoChange',
      )({ sessionId: 'session-2', sessionName: 'My Title' });
    });

    expect(postMessagesOfType('auth')).toHaveLength(1);
    expect(postMessagesOfType('getAccountInfo')).toHaveLength(1);
    expect(postMessagesOfType('webShellSessionChanged').at(-1)).toEqual({
      type: 'webShellSessionChanged',
      data: {
        sessionId: 'session-2',
        workspaceCwd: '/workspace',
      },
    });
    expect(postMessagesOfType('updatePanelTitle').at(-1)).toEqual({
      type: 'updatePanelTitle',
      data: { title: 'My Title' },
    });
  });

  it('notifies once when a connection error persists instead of looping', async () => {
    mocks.connectionError.current = 'daemon connection lost';

    // The mirrored effect re-runs under a fresh onError identity on every
    // re-render (like a host passing an inline onError); the value-dedup
    // must still deliver the persistent error exactly once. The mock trips
    // after three notifications instead of hanging if that ever regresses.
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    expect(mocks.errorNotifications.current).toBe(1);
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('daemon connection lost');
  });

  it('does not report or stamp an error while no onError handler is attached', async () => {
    mocks.connectionError.current = 'daemon connection lost';
    const { WebShellWithProviders } = await import('@qwen-code/web-shell');
    const WebShell =
      WebShellWithProviders as unknown as ComponentType<CapturedProps>;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ container, root });

    await act(async () => {
      root.render(<WebShell />);
      await Promise.resolve();
    });
    // App.tsx returns before stamping when no handler exists; the mirror must
    // leave the error unreported and unstamped here.
    expect(mocks.errorNotifications.current).toBe(0);

    // Because nothing was stamped, a handler attached later still receives
    // the persistent error exactly once.
    await act(async () => {
      root.render(<WebShell onError={() => {}} />);
      await Promise.resolve();
    });
    expect(mocks.errorNotifications.current).toBe(1);
  });

  it('releases the panel when a session switch times out', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-2',
          workspaceCwd: '/workspace',
          displayName: 'Other session',
        },
      ],
    });
    vi.useFakeTimers();
    try {
      await renderApp();
      const { container } = mounted[mounted.length - 1];

      const historyButton = container.querySelector(
        'button[aria-haspopup="dialog"]',
      ) as HTMLButtonElement;
      expect(historyButton).not.toBeNull();
      await act(async () => {
        historyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });

      const row = await vi.waitFor(() => {
        const session = document.querySelector(
          '[data-session-id="session-2"]',
        ) as HTMLElement;
        expect(session).not.toBeNull();
        return session;
      });
      await act(async () => {
        row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(
        (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
      ).toBeUndefined();

      expect(
        container.querySelector(
          '[role="status"][aria-label="Loading conversation…"]',
        ),
      ).not.toBeNull();

      // A retriable connection failure that never settles must not leave the
      // header loading state active forever.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(
        container.querySelector(
          '[role="status"][aria-label="Loading conversation…"]',
        ),
      ).toBeNull();
      expect(container.textContent).toContain(
        'The conversation switch timed out. Try again.',
      );
      expect(
        (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
      ).toBeUndefined();
      expect((mocks.embeddedProps.current as CapturedProps).sessionId).toBe(
        'session-2',
      );

      await act(async () => {
        callback<(sessionId: string | undefined) => void>(
          mocks.embeddedProps.current as CapturedProps,
          'onSessionIdChange',
        )('session-2');
        await Promise.resolve();
      });
      expect(postMessagesOfType('webShellSessionChanged').at(-1)).toEqual({
        type: 'webShellSessionChanged',
        data: {
          sessionId: 'session-2',
          workspaceCwd: '/workspace',
        },
      });
      expect((mocks.embeddedProps.current as CapturedProps).sessionId).toBe(
        'session-2',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists and opens workspace conversations together without a source switch', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
        },
        { sessionId: 'cli-1', displayName: 'Terminal chat' },
        {
          sessionId: 'web-1',
          sourceType: 'default',
          displayName: 'Browser chat',
        },
        { sessionId: 'legacy-1', displayName: 'Pre-upgrade chat' },
        { sessionId: 'child-1', parentSessionId: 'cli-1' },
        { sessionId: 'scheduled-1', sourceType: 'scheduled_task' },
        {
          sessionId: 'live-1',
          sourceType: 'default',
          sourceId: 'realtime_voice:call-1',
        },
      ].map((session) => ({ ...session, workspaceCwd: '/workspace' })),
    });
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(sdkMocks.listWorkspaceSessionsPage).toHaveBeenCalledExactlyOnceWith({
      pageSize: 20,
      cursor: undefined,
      archiveState: 'active',
      view: 'organized',
      group: 'all',
    });
    expect(container.querySelector('[data-session-source]')).toBeNull();
    for (const id of ['vscode-1', 'cli-1', 'web-1', 'legacy-1']) {
      const row = container.querySelector('[data-session-id="' + id + '"]');
      expect(row).not.toBeNull();
      expect(
        row?.querySelectorAll('.qwen-session-row-actions button'),
      ).toHaveLength(2);
    }
    expect(container.querySelector('[data-session-id="child-1"]')).toBeNull();
    expect(container.querySelector('[data-session-id="live-1"]')).toBeNull();
    expect(
      container.querySelector('[data-session-id="scheduled-1"]'),
    ).toBeNull();
    await act(async () => {
      (
        container.querySelector('[data-session-id="cli-1"]') as HTMLElement
      ).click();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(mocks.embeddedProps.current?.sessionId).toBe('cli-1');
    expect(mocks.embeddedProps.current?.sessionSourceType).toBeUndefined();
    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        mocks.embeddedProps.current as CapturedProps,
        'onSessionIdChange',
      )('cli-1');
    });
    expect(postMessagesOfType('webShellSessionChanged').at(-1)).toEqual({
      type: 'webShellSessionChanged',
      data: { sessionId: 'cli-1', workspaceCwd: '/workspace' },
    });
  });

  it('wires transcript search through the daemon and renders a hit', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });
    sdkMocks.searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: {
            sessionId: 'vscode-1',
            sourceType: 'vscode',
            displayName: 'VS Code chat',
            workspaceCwd: '/workspace',
          },
          snippet: 'needle in the body',
        },
      ],
    });
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    const input = container.querySelector(
      '.qwen-session-search',
    ) as HTMLInputElement;
    const valueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        valueSetter?.call(input, 'needle');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }

    expect(sdkMocks.searchWorkspaceSessions).toHaveBeenCalledWith(
      '/workspace',
      'needle',
      expect.objectContaining({
        maxResults: 50,
        signal: expect.any(AbortSignal),
      }),
    );
    const row = container.querySelector('[data-session-id="vscode-1"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('needle in the body');
  });

  it('filters transcript-search hits through the session-visibility predicate', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });
    sdkMocks.searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: {
            sessionId: 'child-1',
            parentSessionId: 'vscode-1',
            displayName: 'Child thread',
            workspaceCwd: '/workspace',
          },
          snippet: 'needle in the body',
        },
        {
          session: {
            sessionId: 'scheduled-1',
            sourceType: 'scheduled_task',
            displayName: 'Scheduled task',
            workspaceCwd: '/workspace',
          },
          snippet: 'needle in the body',
        },
      ],
    });
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    const input = container.querySelector(
      '.qwen-session-search',
    ) as HTMLInputElement;
    const valueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        valueSetter?.call(input, 'needle');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }

    expect(sdkMocks.searchWorkspaceSessions).toHaveBeenCalled();
    expect(container.querySelector('[data-session-id="child-1"]')).toBeNull();
    expect(
      container.querySelector('[data-session-id="scheduled-1"]'),
    ).toBeNull();
  });

  async function typeSearchQuery(container: HTMLElement, value: string) {
    const input = container.querySelector(
      '.qwen-session-search',
    ) as HTMLInputElement;
    const valueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      valueSetter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
  }

  function searchAlert(container: HTMLElement): Element | null {
    return container.querySelector('#qwen-session-history [role="alert"]');
  }

  it('keeps a legacy daemon silent instead of surfacing a search error', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });
    sdkMocks.searchWorkspaceSessions.mockRejectedValue(
      new sdkMocks.DaemonHttpError(404),
    );
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await typeSearchQuery(container, 'chat');
    } finally {
      vi.useRealTimers();
    }

    expect(searchAlert(container)).toBeNull();
    expect(
      container.querySelector('[data-session-id="vscode-1"]'),
    ).not.toBeNull();
  });

  it('surfaces a non-legacy search failure as a search error', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });
    sdkMocks.searchWorkspaceSessions.mockRejectedValue(
      new sdkMocks.DaemonHttpError(500),
    );
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await typeSearchQuery(container, 'chat');
    } finally {
      vi.useRealTimers();
    }

    const alert = searchAlert(container);
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Failed to search conversations.');
    expect(
      container.querySelector('[data-session-id="vscode-1"]'),
    ).not.toBeNull();
  });

  it('surfaces a search failure even when the first page is truncated', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
      truncated: true,
    });
    sdkMocks.searchWorkspaceSessions.mockRejectedValue(
      new sdkMocks.DaemonHttpError(500),
    );
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await typeSearchQuery(container, 'chat');
    } finally {
      vi.useRealTimers();
    }

    // The truncation notice must not mask the search failure: the notice
    // stays visible, and the alert names the search failure.
    expect(container.textContent).toContain(
      'Some conversations could not be loaded.',
    );
    const alert = searchAlert(container);
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Failed to search conversations.');
  });

  it('keeps a search error when a raw edit does not change the normalized query', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });
    sdkMocks.searchWorkspaceSessions.mockRejectedValue(
      new sdkMocks.DaemonHttpError(500),
    );
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await typeSearchQuery(container, 'needle');
      expect(searchAlert(container)).not.toBeNull();

      // Trailing whitespace leaves the normalized query unchanged, so no new
      // scan is scheduled and the failure must stay visible.
      await typeSearchQuery(container, 'needle ');
    } finally {
      vi.useRealTimers();
    }

    expect(searchAlert(container)).not.toBeNull();
    expect(searchAlert(container)?.textContent).toContain(
      'Failed to search conversations.',
    );
    expect(sdkMocks.searchWorkspaceSessions).toHaveBeenCalledTimes(1);
  });

  it('clears a search error once a later search succeeds', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });
    sdkMocks.searchWorkspaceSessions
      .mockRejectedValueOnce(new sdkMocks.DaemonHttpError(500))
      .mockResolvedValueOnce({ results: [] });
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await typeSearchQuery(container, 'needle');
      expect(searchAlert(container)).not.toBeNull();

      await typeSearchQuery(container, 'needle again');
    } finally {
      vi.useRealTimers();
    }
    expect(searchAlert(container)).toBeNull();
  });

  it('keeps a later search error when a superseded search resolves', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });

    let resolveSuperseded:
      | ((value: {
          results: Array<{ session: Record<string, unknown>; snippet: string }>;
        }) => void)
      | undefined;
    sdkMocks.searchWorkspaceSessions
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSuperseded = resolve;
          }),
      )
      .mockRejectedValueOnce(new sdkMocks.DaemonHttpError(500));

    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // Start the first scan and leave it in flight.
      await typeSearchQuery(container, 'first');
      expect(resolveSuperseded).toBeDefined();

      // A second query supersedes the first and fails.
      await typeSearchQuery(container, 'second');
      expect(searchAlert(container)).not.toBeNull();

      // The superseded scan resolves after its abort; its success must not
      // clear the later search's error.
      await act(async () => {
        resolveSuperseded?.({ results: [] });
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }

    expect(searchAlert(container)).not.toBeNull();
    expect(searchAlert(container)?.textContent).toContain(
      'Failed to search conversations.',
    );
  });

  it('clears a search error when the query is emptied', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
          workspaceCwd: '/workspace',
        },
      ],
    });
    sdkMocks.searchWorkspaceSessions.mockRejectedValue(
      new sdkMocks.DaemonHttpError(500),
    );
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await typeSearchQuery(container, 'needle');
      expect(searchAlert(container)).not.toBeNull();

      await typeSearchQuery(container, '');
    } finally {
      vi.useRealTimers();
    }
    expect(searchAlert(container)).toBeNull();
  });

  it('loads past a filtered page and retains the cursor after a failed request', async () => {
    sdkMocks.listWorkspaceSessionsPage
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'child-1',
            parentSessionId: 'parent-1',
            workspaceCwd: '/workspace',
          },
        ],
        nextCursor: 'opaque-page-2',
      })
      .mockRejectedValueOnce(new Error('Temporary catalog failure'))
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'cli-2',
            workspaceCwd: '/workspace',
            displayName: 'Older terminal chat',
          },
        ],
        truncated: true,
      });
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });
    const loadMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Load more',
      );
    expect(loadMore()).toBeDefined();
    expect(container.querySelector('[data-session-id="child-1"]')).toBeNull();
    await act(async () => loadMore()!.click());
    expect(container.textContent).toContain('Temporary catalog failure');
    expect(
      container.querySelector('[data-session-id="session-1"]'),
    ).not.toBeNull();
    expect(loadMore()).toBeDefined();
    await act(async () => loadMore()!.click());
    expect(sdkMocks.listWorkspaceSessionsPage).toHaveBeenLastCalledWith({
      pageSize: 20,
      cursor: 'opaque-page-2',
      archiveState: 'active',
      view: 'organized',
      group: 'all',
    });
    expect(container.querySelector('[data-session-id="cli-2"]')).not.toBeNull();
    expect(container.textContent).toContain(
      'Some conversations could not be loaded.',
    );
    expect(loadMore()).toBeUndefined();
  });
});

describe('web shell permission decision messages', () => {
  function installShellApi(
    api: Record<string, unknown>,
  ): Record<string, unknown> {
    const props = mocks.embeddedProps.current;
    expect(props).not.toBeNull();
    const shellRef = (props as CapturedProps)['shellRef'] as {
      current: unknown;
    };
    expect(shellRef).toBeTruthy();
    shellRef.current = api;
    return api;
  }

  async function setPendingPermission(
    props: CapturedProps,
    requestId = 'req-1',
  ) {
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );
    await act(async () => {
      onTranscriptChange([
        {
          id: 'permission-1',
          kind: 'permission',
          requestId,
          title: 'Edit fixture.txt',
          resolved: false,
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/fixture.txt',
                oldText: 'before',
                newText: 'after',
              },
            ],
          },
        },
      ]);
      await Promise.resolve();
    });
  }

  async function dispatchDecision(
    decision: string,
    source: Window | null,
    requestId = 'req-1',
  ) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellPermissionDecision',
            data: { decision, requestId },
          },
          source,
        }),
      );
      await Promise.resolve();
    });
  }

  it('forwards host-relayed decisions to the web shell', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    // Extension-host messages arrive via the webview preload frame, i.e.
    // with this frame's parent as their source.
    await dispatchDecision('allow', window.parent);

    expect(respondToPendingPermission).toHaveBeenCalledWith('req-1', 'allow');
  });

  it('ignores decisions posted by a nested iframe window', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    // MCP apps and artifact previews run in scriptable sandboxed iframes
    // inside this webview; they can postMessage to this window and must
    // not be able to vote on the pending approval, even when they know the
    // active request id. Their source is their own child window, not the
    // preload parent frame.
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    try {
      const childWindow = iframe.contentWindow;
      expect(childWindow).not.toBeNull();
      await dispatchDecision('allow', childWindow as Window);
      await dispatchDecision('reject', childWindow as Window);
    } finally {
      iframe.remove();
    }

    expect(respondToPendingPermission).not.toHaveBeenCalled();
  });

  it('ignores decisions delivered without a source window', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    // Fail closed on synthetic deliveries: real host messages always carry
    // the preload frame as their source.
    await dispatchDecision('allow', null);

    expect(respondToPendingPermission).not.toHaveBeenCalled();
  });

  // R3-5: the host-side binding gates the vote on the id the host believes is
  // pending. Only the matching-id path was exercised, so a regression that
  // dropped the comparison would have gone unnoticed.
  it('ignores a decision bound to a different request id', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props, 'req-1');

    await dispatchDecision('allow', window.parent, 'req-stale');

    expect(respondToPendingPermission).not.toHaveBeenCalled();
  });

  // R3-6: 'reject' is half the decision vocabulary and had no forwarding
  // witness; the guard admits exactly 'allow' and 'reject'.
  it('forwards a host-relayed reject', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    await dispatchDecision('reject', window.parent);

    expect(respondToPendingPermission).toHaveBeenCalledWith('req-1', 'reject');
  });

  it('surfaces a notice when the shell resolves the vote to false', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(false);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);
    const { container } = mounted[mounted.length - 1];

    await dispatchDecision('allow', window.parent);
    await act(async () => {
      await Promise.resolve();
    });

    expect(respondToPendingPermission).toHaveBeenCalledWith('req-1', 'allow');
    // A resolved `false` must not die silently: it covers both the benign
    // race (the approval was resolved elsewhere one tick earlier) and hung
    // votes (e.g. while catching up after a session switch). Notify the
    // user without the hard-error state reset of `handleShellError`.
    expect(container.textContent).toContain(
      'The approval decision could not be applied.',
    );
  });
});

describe('EmbeddedApp permission diff dismissal', () => {
  const permissionBlock = {
    id: 'perm-write',
    kind: 'permission',
    requestId: 'req-write',
    title: 'Write new.ts',
    options: [],
    preview: { kind: 'key_value', rows: [] },
    toolCall: {
      content: [
        {
          type: 'diff',
          path: '/workspace/new.ts',
          oldText: 'old',
          newText: 'new',
        },
      ],
    },
  };

  function latestProps(): CapturedProps {
    const props = mocks.embeddedProps.current;
    expect(props).not.toBeNull();
    return props as CapturedProps;
  }

  async function dismiss(
    requestId: string,
    source: Window | null = window.parent,
  ): Promise<void> {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'permissionDiffClosed', data: { requestId } },
          source,
        }),
      );
      await Promise.resolve();
    });
  }

  it('hands the edit preview back when the user closes the diff unvoted', async () => {
    const props = await renderApp();
    expect(props['hostOwnsEditDiffPreview']).toBe(true);
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);

    await dismiss('req-write');

    // The row unlocks and the web shell renders the diff inline, so the user
    // can still see what they are approving (#10557).
    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(false);

    // ...and the host does not reopen the tab the user just closed.
    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);
  });

  it('takes the preview back for the next permission request', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    await dismiss('req-write');
    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(false);

    await act(async () => {
      onTranscriptChange([
        {
          ...permissionBlock,
          id: 'perm-second',
          requestId: 'req-second',
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/other.ts',
                oldText: 'x',
                newText: 'y',
              },
            ],
          },
        },
      ]);
      await Promise.resolve();
    });

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
    const opened = postMessagesOfType('openDiff');
    expect(opened).toHaveLength(2);
    expect((opened[1]?.data as { requestId?: string })?.requestId).toBe(
      'req-second',
    );
  });

  // R5-3/R5-4: the teardown half of the recovery path the Risk & Scope section
  // rests on. `closeOpenPermissionDiffs` hands the preview back and forgets the
  // dismissed id, and the dismissal handler drops the request from the
  // open-diff map — reverting any of the three lines left every test green.
  it('returns preview ownership to the host when the pending diffs are torn down', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);

    await dismiss('req-write');
    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(false);

    // Moving to an automatic approval mode tears every pending diff down.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'modeChanged', data: { modeId: 'yolo' } },
        }),
      );
      await Promise.resolve();
    });

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
    // The tab the user already closed is not closed a second time: the
    // dismissal dropped it from the open-diff map, so the teardown loop has
    // nothing left to post for that request.
    expect(postMessagesOfType('closeDiff')).toEqual([]);

    // With the dismissed id forgotten, the same request can own a native diff
    // again once the mode allows approvals.
    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(2);
  });

  it('ignores a dismissal posted by a nested iframe window', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });

    // MCP apps and artifact previews run in scriptable sandboxed iframes inside
    // this webview. Handing the edit preview back is not a vote, but it is a
    // state flip they must not be able to trigger.
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    try {
      await dismiss('req-write', iframe.contentWindow);
      await dismiss('req-write', null);
    } finally {
      iframe.remove();
    }

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
  });

  it('ignores a dismissal for a request that is not the pending one', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    await dismiss('req-stale');

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
  });
});

describe('EmbeddedApp permission diff request-id wiring', () => {
  function permission(requestId: string, path: string) {
    return {
      id: `block-${requestId}`,
      kind: 'permission',
      requestId,
      title: `Edit ${path}`,
      resolved: false,
      options: [],
      preview: { kind: 'key_value', rows: [] },
      toolCall: {
        content: [{ type: 'diff', path, oldText: 'before', newText: 'after' }],
      },
    };
  }

  // R3-16: the host used to open a native diff for every pending permission.
  // Only the first one gets a tab now, and nothing asserted the count.
  it('opens a native diff only for the first pending permission', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([
        permission('req-a', '/workspace/a.txt'),
        permission('req-b', '/workspace/b.txt'),
      ]);
      await Promise.resolve();
    });

    const opened = postMessagesOfType('openDiff');
    expect(opened).toHaveLength(1);
    expect((opened[0]?.data as { requestId?: string })?.requestId).toBe(
      'req-a',
    );
  });

  // R3-13: the host file-open hand-off had zero coverage in either package.
  // It is what makes a workspace file open in a real VS Code editor instead of
  // the web shell's own attachment panel.
  it('routes a workspace file open to the extension host', async () => {
    const props = await renderApp();
    const onWorkspaceFileOpen = callback<(path: string) => void>(
      props,
      'onWorkspaceFileOpen',
    );

    await act(async () => {
      onWorkspaceFileOpen('src/app.ts');
      await Promise.resolve();
    });

    expect(postMessagesOfType('openFile')).toEqual([
      { type: 'openFile', data: { path: 'src/app.ts' } },
    ]);
  });

  // R3-4: the cleanup loop closes by (path, requestId) rather than by path, so
  // a resolved approval cannot close a diff another request owns.
  it('closes the diff scoped to the request that no longer needs it', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permission('req-a', '/workspace/a.txt')]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);

    await act(async () => {
      onTranscriptChange([
        { ...permission('req-a', '/workspace/a.txt'), resolved: true },
      ]);
      await Promise.resolve();
    });

    const closed = postMessagesOfType('closeDiff');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toEqual({
      type: 'closeDiff',
      data: { path: '/workspace/a.txt', requestId: 'req-a' },
    });
  });
});

describe('EmbeddedApp message edit rewind', () => {
  interface PrepareSubmission {
    sessionId?: string;
    prompt: string;
    inputAnnotations: unknown[];
    source?: 'mcp-app';
  }

  function snapshot(turnIndex: number): RewindSnapshotStub {
    return {
      promptId: `prompt-${turnIndex}`,
      daemonPromptId: `daemon-${turnIndex}`,
      turnIndex,
      timestamp: '2026-09-06T00:00:00.000Z',
      diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
    };
  }

  async function startEditing(
    props: CapturedProps,
    turnIndex: number,
  ): Promise<(submission: PrepareSubmission) => Promise<unknown>> {
    const onEdit = callback<(turnIndex: number, content: string) => boolean>(
      props,
      'onUserMessageEditRequest',
    );
    await act(async () => {
      onEdit(turnIndex, 'original text');
      await Promise.resolve();
    });
    const latest = mocks.embeddedProps.current;
    expect(latest).not.toBeNull();
    return callback<(submission: PrepareSubmission) => Promise<unknown>>(
      latest as CapturedProps,
      'prepareSubmit',
    );
  }

  beforeEach(() => {
    sdkMocks.getRewindSnapshots.mockResolvedValue({ snapshots: [] });
    sdkMocks.rewindSession.mockResolvedValue({});
  });

  function userBlock(id: string, text: string): Record<string, unknown> {
    return { id, kind: 'user', text, promptId: `daemon-${id.slice(1)}` };
  }

  async function deliverTranscript(
    props: CapturedProps,
    blocks: Array<Record<string, unknown>>,
  ): Promise<void> {
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );
    await act(async () => {
      onTranscriptChange(blocks);
      await Promise.resolve();
    });
  }

  // Mirrors the shell's `prepareSubmitRef.current = prepareSubmit`: a real send
  // invokes the latest closure, so assertions must not reuse one captured
  // before the state change they are checking.
  async function expectNextSubmitIsOrdinary(
    sessionId = 'session-1',
  ): Promise<void> {
    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.rewindSession.mockClear();
    const nextSubmit = callback<
      (submission: PrepareSubmission) => Promise<unknown>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        nextSubmit({
          sessionId,
          prompt: 'unrelated',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  }

  // The daemon-backed edit/rewind shipped with the cutover but nothing ever
  // exercised it: getRewindSnapshots and rewindSession appeared in this file
  // only as mock stubs (#9911).
  it('keeps a pending composer edit intact when preparing an MCP App message', async () => {
    const props = await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: {
              fileName: 'editor.ts',
              filePath: '/workspace/editor.ts',
              selection: { startLine: 3, endLine: 5 },
            },
          },
        }),
      );
    });
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });
    sdkMocks.getRewindSnapshots.mockResolvedValue({ snapshots: [snapshot(3)] });
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'Analyze selected failures',
          inputAnnotations: [],
          source: 'mcp-app',
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();

    const prepareComposer = callback<
      (submission: PrepareSubmission) => Promise<unknown>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        prepareComposer({
          sessionId: 'session-1',
          prompt: 'Edited composer message',
          inputAnnotations: [],
        }),
      ).resolves.toEqual({
        prompt: '@editor.ts (selected lines 3-5) Edited composer message',
        inputAnnotations: [
          expect.objectContaining({
            type: 'reference',
            reference: expect.objectContaining({
              id: 'vscode-active-file:/workspace/editor.ts',
              value: '/workspace/editor.ts',
            }),
          }),
        ],
      });
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      { rewindFiles: false },
    );
  });

  it('rewinds to the snapshot for the edited turn, not the newest one', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [
      userBlock('u2', 'earlier'),
      userBlock('u3', 'original text'),
    ]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, [userBlock('u2', 'earlier')]);
    });
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(2), snapshot(5), snapshot(3)],
    });
    const prepareSubmit = await startEditing(props, 1);

    await act(async () => {
      await prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledWith('session-1');
    // Visible turn 1 maps to raw snapshot 3, not the newer snapshot 5.
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      expect.objectContaining({ rewindFiles: false }),
    );
    // The rewind must be unattributed: the daemon only accepts the client id
    // it registered for the session at create/load (`client_<uuid>`), which a
    // raw DaemonClient never learns — the host's own `vscode-<uuid>` is not
    // registered, and passing it makes the daemon reject the rewind with 400
    // `invalid_client_id`, surfacing as the localized "Failed to edit the
    // message" toast on every edit attempt.
    expect(sdkMocks.rewindSession.mock.lastCall?.[2]).not.toHaveProperty(
      'clientId',
    );
  });

  it('refuses a stale edit ordinal without touching the composer or arming rewind', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      userBlock('u1', 'second'),
    ]);
    const composer = { clear: vi.fn(), setText: vi.fn(), focus: vi.fn() };
    (props.composerRef as { current: typeof composer | null }).current =
      composer;
    const onEdit = callback<(turnIndex: number, content: string) => boolean>(
      props,
      'onUserMessageEditRequest',
    );
    await act(async () => {
      expect(onEdit(5, 'stale target')).toBe(false);
    });
    expect(composer.clear).not.toHaveBeenCalled();
    expect(composer.setText).not.toHaveBeenCalled();
    expect(composer.focus).not.toHaveBeenCalled();
    await expectNextSubmitIsOrdinary();
  });

  it('explains a legacy checkpoint with no daemon identity before refusing the edit', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u0', 'original text')]);
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [{ promptId: 'legacy-prompt', turnIndex: 0 }],
    });
    const prepareSubmit = await startEditing(props, 0);
    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('This checkpoint has no prompt identity to rewind to.');
    });
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  });

  it('refuses the edit when the turn no longer has a snapshot', async () => {
    const props = await renderApp();
    await deliverTranscript(
      props,
      Array.from({ length: 8 }, (_, index) =>
        userBlock(`u${index}`, `turn ${index}`),
      ),
    );
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(2)],
    });
    const prepareSubmit = await startEditing(props, 7);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('The original message can no longer be edited.');
    });

    // The rejection is what the web shell now surfaces to the user; rewinding
    // to some other turn would silently discard different work.
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  });

  it('edits the turn the web shell numbered, skipping an injected row', async () => {
    const props = await renderApp();
    const injectedRow = {
      id: 'n1',
      kind: 'user',
      text: 'injected note',
      promptId: 'daemon-1',
      meta: { source: 'mid_turn_message_injected' },
    };
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      injectedRow,
      userBlock('u1', 'original text'),
    ]);
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(1)],
    });
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, [userBlock('u0', 'first'), injectedRow]);
    });
    // The web shell numbers only `role === 'user'` rows and the injected row
    // renders as `role: 'system'`, so ordinal 1 is u1, not n1.
    const prepareSubmit = await startEditing(props, 1);

    await act(async () => {
      await prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-1',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  // The clear has to happen before the branch can throw, not after the
  // snapshot fetch: with no session there is no rewind to retry, so a refused
  // send must leave edit mode instead of re-entering the branch every time.
  it('leaves edit mode when the submission has no session to rewind', async () => {
    const initialSessionId = document.body.dataset.qwenSessionId;
    delete document.body.dataset.qwenSessionId;
    try {
      const props = await renderApp();
      await deliverTranscript(props, [userBlock('u0', 'original text')]);
      const prepareSubmit = await startEditing(props, 0);

      await act(async () => {
        await expect(
          prepareSubmit({ prompt: 'edited text', inputAnnotations: [] }),
        ).rejects.toThrow(
          'The message cannot be edited before the session is ready.',
        );
      });
      expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();

      await expectNextSubmitIsOrdinary('session-1');
    } finally {
      document.body.dataset.qwenSessionId = initialSessionId;
    }
  });

  it('leaves edit mode after a refused edit so the next send is not stuck', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u0', 'original text')]);
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('The original message can no longer be edited.');
    });
    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledOnce();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();

    sdkMocks.getRewindSnapshots.mockClear();
    const nextSubmit = callback<
      (submission: PrepareSubmission) => Promise<unknown>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        nextSubmit({
          sessionId: 'session-1',
          prompt: 'unrelated',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  });

  // The localized toast says "Please try again", so a transient daemon failure
  // must leave the edit armed: a retry that skipped the rewind would append
  // the edited text as a new turn instead of replacing the original.
  it('re-arms the edit after a transient snapshot failure so the retry rewinds', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });
    sdkMocks.getRewindSnapshots.mockRejectedValueOnce(
      new sdkMocks.DaemonHttpError(503),
    );
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.rewindSession.mockClear();
    sdkMocks.getRewindSnapshots.mockResolvedValue({ snapshots: [snapshot(3)] });
    // The shell always invokes the latest closure, so the retry has to come
    // from the re-rendered props, not the one captured before the failure.
    const retry = callback<(submission: PrepareSubmission) => Promise<unknown>>(
      mocks.embeddedProps.current as CapturedProps,
      'prepareSubmit',
    );
    await act(async () => {
      await expect(
        retry({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });

    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledWith('session-1');
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  // The 400 `invalid_client_id` documented above is a permanent refusal: if it
  // re-armed the edit, every later send would retry a rewind that can never
  // succeed — the wedged composer this change exists to remove.
  it('keeps edit mode cleared when the rewind is refused permanently', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(3)],
    });
    sdkMocks.rewindSession.mockRejectedValueOnce(
      new sdkMocks.DaemonHttpError(400),
    );
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    await expectNextSubmitIsOrdinary();
  });

  // A failure that lands after the user switched sessions must not re-arm the
  // edit: the retry would rewind the session they are now looking at back to a
  // turn index that belongs to the one they left.
  it('does not re-arm the edit when the session switched during the failed fetch', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    let rejectSnapshots!: (error: unknown) => void;
    sdkMocks.getRewindSnapshots.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSnapshots = reject;
        }),
    );
    const prepareSubmit = await startEditing(props, 0);
    let submission!: Promise<unknown>;
    await act(async () => {
      submission = prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        props,
        'onSessionIdChange',
      )('session-2');
      await Promise.resolve();
    });

    await act(async () => {
      rejectSnapshots(new Error('network down'));
      await expect(submission).rejects.toThrow(
        'Failed to edit the message. Please try again.',
      );
    });

    await expectNextSubmitIsOrdinary('session-2');
  });

  // The other half of the invariant: a successful edit must not leave the next
  // send inside the branch, or every later prompt would rewind the session.
  it('treats the send after a successful edit as an ordinary prompt', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u0', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(0)],
    });
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-0',
      expect.objectContaining({ rewindFiles: false }),
    );

    await expectNextSubmitIsOrdinary();
  });

  it('rewinds the session captured before the snapshot fetch, not the one navigated to', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });

    // Hold the snapshot fetch open so the session can switch while it is in
    // flight.
    let resolveSnapshots!: (value: { snapshots: RewindSnapshotStub[] }) => void;
    sdkMocks.getRewindSnapshots.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshots = resolve;
        }),
    );

    const prepareSubmit = await startEditing(props, 0);
    let submission!: Promise<unknown>;
    await act(async () => {
      submission = prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    // The user navigates to another session before the fetch resolves; the
    // rewind must still target the session the submission was captured for.
    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        props,
        'onSessionIdChange',
      )('session-2');
      await Promise.resolve();
    });

    await act(async () => {
      resolveSnapshots({ snapshots: [snapshot(2), snapshot(3), snapshot(5)] });
      await submission;
    });

    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledWith('session-1');
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  // The daemon delivers `session.rewound` on the session stream after the
  // rewind HTTP response resolves. Returning from prepareSubmit before the
  // event lands lets the web shell add its optimistic user message, and the
  // late truncation then wipes that message from the view while the turn
  // itself proceeds correctly — the message only reappears after a reload.
  it('holds the submit until the rewind lands in the transcript', async () => {
    const props = await renderApp();
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(3)],
    });
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      userBlock('u1', 'second'),
      userBlock('u2', 'third'),
      userBlock('u3', 'original text'),
    ]);
    const prepareSubmit = await startEditing(props, 3);

    let settled = false;
    let submission!: Promise<void>;
    await act(async () => {
      submission = prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      }).then(() => {
        settled = true;
      });
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledOnce();
    expect(settled).toBe(false);

    // The `session.rewound` event truncates the transcript to the target turn.
    await act(async () => {
      await deliverTranscript(props, [
        userBlock('u0', 'first'),
        userBlock('u1', 'second'),
        userBlock('u2', 'third'),
      ]);
      await submission;
    });
    expect(settled).toBe(true);
  });

  it('aborts the submit when the rewind does not land in the transcript', async () => {
    const props = await renderApp();
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(3)],
    });
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      userBlock('u1', 'second'),
      userBlock('u2', 'third'),
      userBlock('u3', 'original text'),
    ]);
    const prepareSubmit = await startEditing(props, 3);

    vi.useFakeTimers();
    try {
      let rejection: unknown;
      let submission!: Promise<unknown>;
      await act(async () => {
        submission = prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }).catch((error) => {
          rejection = error;
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
        await submission;
      });
      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toContain(
        'Could not confirm the rewind.',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('EmbeddedApp rewind preflight localization', () => {
  it('rethrows a localized error when getRewindSnapshots rejects', async () => {
    await renderApp();
    const props = mocks.embeddedProps.current as CapturedProps;
    await act(async () => {
      callback<(blocks: unknown[]) => void>(
        props,
        'onTranscriptChange',
      )([
        {
          id: 'u0',
          kind: 'user',
          text: 'original text',
          promptId: 'daemon-localized',
        },
      ]);
    });

    const onUserMessageEditRequest = callback<
      (turnIndex: number, content: string) => boolean
    >(props, 'onUserMessageEditRequest');
    await act(async () => {
      onUserMessageEditRequest(0, 'original text');
      await Promise.resolve();
    });

    sdkMocks.getRewindSnapshots.mockRejectedValueOnce(new Error('HTTP 503'));

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    await act(async () => {
      await expect(
        prepareSubmit({ prompt: 'edited text', inputAnnotations: [] }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    // A failure without an HTTP status is a network blip, not a refusal: the
    // edit stays armed, so the retry re-enters the branch and rewinds instead
    // of appending the edited text as a new turn.
    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.getRewindSnapshots.mockResolvedValueOnce({
      snapshots: [
        { turnIndex: 0, promptId: 'p-1', daemonPromptId: 'daemon-localized' },
      ],
    });
    sdkMocks.rewindSession.mockImplementationOnce(async () => {
      callback<(blocks: unknown[]) => void>(props, 'onTranscriptChange')([]);
    });
    const retry = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        retry({ prompt: 'edited text', inputAnnotations: [] }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'p-1',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  it('rethrows a localized error when rewindSession rejects', async () => {
    await renderApp();
    const props = mocks.embeddedProps.current as CapturedProps;
    await act(async () => {
      callback<(blocks: unknown[]) => void>(
        props,
        'onTranscriptChange',
      )([
        {
          id: 'u0',
          kind: 'user',
          text: 'original text',
          promptId: 'daemon-localized',
        },
      ]);
    });

    const onUserMessageEditRequest = callback<
      (turnIndex: number, content: string) => boolean
    >(props, 'onUserMessageEditRequest');
    await act(async () => {
      onUserMessageEditRequest(0, 'original text');
      await Promise.resolve();
    });

    sdkMocks.getRewindSnapshots.mockResolvedValueOnce({
      snapshots: [
        { turnIndex: 0, promptId: 'p-1', daemonPromptId: 'daemon-localized' },
      ],
    });
    sdkMocks.rewindSession.mockRejectedValueOnce(new Error('HTTP 503'));

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    await act(async () => {
      await expect(
        prepareSubmit({ prompt: 'edited text', inputAnnotations: [] }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    // Same transient contract at the rewind call site: the retry must rewind
    // again rather than send the edited text as a new prompt.
    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.getRewindSnapshots.mockResolvedValueOnce({
      snapshots: [
        { turnIndex: 0, promptId: 'p-1', daemonPromptId: 'daemon-localized' },
      ],
    });
    sdkMocks.rewindSession.mockImplementationOnce(async () => {
      callback<(blocks: unknown[]) => void>(props, 'onTranscriptChange')([]);
    });
    const retry = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        retry({ prompt: 'edited text', inputAnnotations: [] }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledOnce();
    expect(sdkMocks.rewindSession).toHaveBeenCalledTimes(2);
    expect(sdkMocks.rewindSession).toHaveBeenLastCalledWith(
      'session-1',
      'p-1',
      expect.objectContaining({ rewindFiles: false }),
    );
  });
});

describe('EmbeddedApp selection copy keep-focus', () => {
  it('focuses the app root on pointerdown outside controls so a transcript selection survives VS Code copy', async () => {
    await renderApp();
    const appRoot = document.querySelector<HTMLElement>(
      '[data-vscode-context]',
    );
    expect(appRoot).not.toBeNull();
    expect(appRoot!.getAttribute('tabindex')).toBe('-1');

    const transcriptRow = document.createElement('p');
    appRoot!.appendChild(transcriptRow);
    transcriptRow.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true }),
    );
    expect(document.activeElement).toBe(appRoot);
  });

  it('does not move focus away from a control the pointer pressed', async () => {
    await renderApp();
    const appRoot = document.querySelector<HTMLElement>(
      '[data-vscode-context]',
    );
    const button = document.createElement('button');
    appRoot!.appendChild(button);
    button.focus();
    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(document.activeElement).toBe(button);
  });

  it('focuses the scrollable transcript list directly on pointerdown inside the transcript', async () => {
    await renderApp();
    const appRoot = document.querySelector<HTMLElement>(
      '[data-vscode-context]',
    );
    const list = document.createElement('div');
    list.setAttribute('data-web-shell-message-list', '');
    list.tabIndex = -1;
    const paragraph = document.createElement('p');
    list.appendChild(paragraph);
    appRoot!.appendChild(list);

    paragraph.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(document.activeElement).toBe(list);
  });

  it('scrolls and focuses the transcript list on ArrowUp/ArrowDown/PageUp/PageDown when focus is on an outer container', async () => {
    await renderApp();
    const appRoot = document.querySelector<HTMLElement>(
      '[data-vscode-context]',
    );
    const chatPane = document.createElement('div');
    chatPane.setAttribute('data-testid', 'chat-pane-container');
    chatPane.tabIndex = -1;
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
    list.scrollTop = 1000;
    chatPane.appendChild(list);
    appRoot!.appendChild(chatPane);

    appRoot!.focus();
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
    await renderApp();
    const appRoot = document.querySelector<HTMLElement>(
      '[data-vscode-context]',
    );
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
    list.scrollTop = 1000;
    const input = document.createElement('input');
    appRoot!.appendChild(list);
    appRoot!.appendChild(input);

    input.focus();
    const inputUp = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(inputUp);
    expect(inputUp.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(1000);

    appRoot!.focus();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    appRoot!.appendChild(dialog);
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
