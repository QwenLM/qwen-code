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

interface CapturedProps {
  [key: string]: unknown;
}

const mocks = vi.hoisted(() => ({
  vscode: {
    postMessage: vi.fn(),
    getState: vi.fn(() => ({})),
    setState: vi.fn(),
  },
  embeddedProps: { current: null as CapturedProps | null },
  daemonClientOptions: [] as Array<Record<string, unknown>>,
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
    constructor(opts: Record<string, unknown>) {
      mocks.daemonClientOptions.push(opts);
    }
    workspaceByCwd() {
      return {
        listWorkspaceSessionsPage: vi.fn(async () => ({ items: [] })),
        activateSubscription: vi.fn(async () => ({
          runtimeSync: { status: 'applied' },
        })),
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
  WebShellWithProviders: (props: CapturedProps) => {
    mocks.embeddedProps.current = props;
    return null;
  },
  QwenSubscriptionPanel: () => null,
}));

vi.mock('./hooks/useVSCode.js', () => ({
  useVSCode: () => mocks.vscode,
}));

import { EmbeddedApp } from './EmbeddedApp.js';

describe('EmbeddedApp host-proxy daemon transport', () => {
  let container: HTMLElement;
  let root: Root;

  const bootstrap = async (data: Record<string, unknown>) => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          data: { type: 'webShellBootstrap', data },
        }),
      );
    });
  };

  const expectNoProxyRequest = () => {
    expect(mocks.vscode.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'daemonProxyRequest' }),
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.embeddedProps.current = null;
    mocks.daemonClientOptions.length = 0;
    delete document.body.dataset.qwenDaemonBaseUrl;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('passes a postMessage-backed fetch to WebShellWithProviders and DaemonClient, and refreshes it on re-bootstrap', async () => {
    await act(async () => {
      root.render(<EmbeddedApp />);
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://qwen-daemon.invalid',
              daemonTransport: 'host-proxy',
              workspaceCwd: '/remote/workspace',
              hostKind: 'view',
            },
          },
        }),
      );
    });

    const firstFetch = mocks.embeddedProps.current?.fetch as
      | typeof globalThis.fetch
      | undefined;
    expect(typeof firstFetch).toBe('function');
    expect(mocks.embeddedProps.current?.token).toBeUndefined();
    expect(mocks.daemonClientOptions.at(-1)?.fetch).toBe(firstFetch);

    // Calling the proxied fetch emits a daemonProxyRequest over postMessage.
    const fetchPromise = firstFetch!('http://qwen-daemon.invalid/health');
    await Promise.resolve();
    const proxyCall = mocks.vscode.postMessage.mock.calls
      .map(
        ([msg]) =>
          msg as {
            type?: string;
            data?: { requestId?: string; url?: string };
          },
      )
      .find((msg) => msg.type === 'daemonProxyRequest');
    expect(proxyCall?.data?.url).toBe('http://qwen-daemon.invalid/health');
    const requestId = proxyCall?.data?.requestId;

    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'daemonProxyResponse',
          data: {
            requestId,
            status: 204,
            statusText: 'No Content',
            headers: [],
            hasBody: false,
          },
        },
        origin: window.location.origin,
      }),
    );
    const response = await fetchPromise;
    expect(response.status).toBe(204);

    // Re-bootstrapping in proxy mode mints a new fetch function so
    // DaemonWorkspaceProvider rebuilds its client even though baseUrl/token
    // stay constant.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://qwen-daemon.invalid',
              daemonTransport: 'host-proxy',
              workspaceCwd: '/remote/workspace-2',
              hostKind: 'view',
            },
          },
        }),
      );
    });
    const secondFetch = mocks.embeddedProps.current?.fetch as
      | typeof globalThis.fetch
      | undefined;
    expect(typeof secondFetch).toBe('function');
    expect(secondFetch).not.toBe(firstFetch);
  });

  it('leaves a direct-mode bootstrap on the browser fetch with its token intact', async () => {
    await act(async () => {
      root.render(<EmbeddedApp />);
    });
    await bootstrap({
      baseUrl: 'http://127.0.0.1:4101',
      token: 'direct-token',
      workspaceCwd: '/local/workspace',
      hostKind: 'view',
    });

    expect(mocks.embeddedProps.current?.fetch).toBeUndefined();
    expect(mocks.embeddedProps.current?.token).toBe('direct-token');
    expect(mocks.daemonClientOptions.at(-1)?.fetch).toBeUndefined();
    expectNoProxyRequest();
  });

  it('rejects an already-aborted request without asking the host to proxy it', async () => {
    await act(async () => {
      root.render(<EmbeddedApp />);
    });
    await bootstrap({
      baseUrl: 'http://qwen-daemon.invalid',
      daemonTransport: 'host-proxy',
      workspaceCwd: '/remote/workspace',
      hostKind: 'view',
    });
    const proxyFetch = mocks.embeddedProps.current?.fetch as
      | typeof globalThis.fetch
      | undefined;
    const controller = new AbortController();
    controller.abort(new DOMException('Aborted before send', 'AbortError'));

    await expect(
      proxyFetch!('http://qwen-daemon.invalid/pre-aborted', {
        signal: controller.signal,
      }),
    ).rejects.toThrow('Aborted before send');
    expectNoProxyRequest();
  });
});
