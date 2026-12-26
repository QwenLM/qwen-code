/**
 * @vitest-environment jsdom
 */
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { Markdown } from '../../components/messages/Markdown';
import {
  ImageProxyContext,
  useImageProxyConfig,
} from '../../components/messages/image-proxy-auth';
import { DaemonWorkspaceProvider } from './DaemonWorkspaceProvider';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'createObjectURL',
);
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'revokeObjectURL',
);

afterEach(() => {
  vi.restoreAllMocks();
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL');
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'revokeObjectURL');
  }
});

it('publishes bearer token, baseUrl, and custom fetch to nested Markdown images via ImageProxyContext', async () => {
  const createObjectURL = vi.fn(() => 'blob:workspace-proxied-1');
  const revokeObjectURL = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: revokeObjectURL,
  });

  const customFetch = vi.fn(
    async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  );

  let observedConfig: ReturnType<typeof useImageProxyConfig>;
  function Probe() {
    observedConfig = useImageProxyConfig();
    return createElement(Markdown, {
      content: '![pr-shot](https://raw.githubusercontent.com/org/repo/a.png)',
    });
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      createElement(
        DaemonWorkspaceProvider,
        {
          baseUrl: 'https://daemon.example:4170',
          token: 'serve-secret-token',
          autoConnect: false,
          fetch: customFetch,
        },
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(
            TranscriptRenderModeProvider,
            { value: 'interactive' },
            createElement(Probe),
          ),
        ),
      ),
    );
  });

  expect(observedConfig).toEqual({
    baseUrl: 'https://daemon.example:4170',
    token: 'serve-secret-token',
    fetch: customFetch,
    pageOriginToken: undefined,
  });
  expect(customFetch).toHaveBeenCalledTimes(1);
  const [url, init] = customFetch.mock.calls[0]! as unknown as [
    string,
    RequestInit,
  ];
  expect(url).toBe(
    `https://daemon.example:4170/image-proxy?url=${encodeURIComponent('https://raw.githubusercontent.com/org/repo/a.png')}`,
  );
  expect(new Headers(init?.headers).get('Authorization')).toBe(
    'Bearer serve-secret-token',
  );
  const img = container.querySelector('img');
  expect(img?.getAttribute('src')).toBe('blob:workspace-proxied-1');
  expect(img?.getAttribute('data-markdown-image-src')).toBe(
    'https://raw.githubusercontent.com/org/repo/a.png',
  );

  act(() => root.unmount());
  container.remove();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:workspace-proxied-1');
});

it('preserves pageOriginToken across nested cross-site DaemonWorkspaceProviders without leaking remote tokens', async () => {
  const createObjectURL = vi.fn(() => 'blob:page-origin-fallback-1');
  const revokeObjectURL = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: revokeObjectURL,
  });

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }),
  );

  let observedConfig: ReturnType<typeof useImageProxyConfig>;
  function Probe() {
    observedConfig = useImageProxyConfig();
    return createElement(Markdown, {
      content: '![nested](https://raw.githubusercontent.com/org/repo/b.png)',
    });
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  // Outer context models FocusedDaemonWorkspaceProvider's page-origin auth;
  // middle provider models a cross-site focused daemon; inner provider models
  // RemoteSessionScope targeting a second cross-site daemon.
  await act(async () => {
    root.render(
      createElement(
        ImageProxyContext.Provider,
        {
          value: {
            baseUrl: window.location.origin,
            token: 'page-origin-token',
          },
        },
        createElement(
          DaemonWorkspaceProvider,
          {
            baseUrl: 'http://127.0.0.1:4171',
            token: 'remote-daemon-token-1',
            autoConnect: false,
          },
          createElement(
            DaemonWorkspaceProvider,
            {
              baseUrl: 'https://remote-host.example:4172',
              token: 'remote-daemon-token-2',
              autoConnect: false,
            },
            createElement(
              I18nProvider,
              { language: 'en' },
              createElement(
                TranscriptRenderModeProvider,
                { value: 'interactive' },
                createElement(Probe),
              ),
            ),
          ),
        ),
      ),
    );
  });

  expect(observedConfig).toEqual({
    baseUrl: 'https://remote-host.example:4172',
    token: 'remote-daemon-token-2',
    fetch: undefined,
    pageOriginToken: 'page-origin-token',
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(url).toBe(
    `/image-proxy?url=${encodeURIComponent('https://raw.githubusercontent.com/org/repo/b.png')}`,
  );
  expect(new Headers(init?.headers).get('Authorization')).toBe(
    'Bearer page-origin-token',
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    'blob:page-origin-fallback-1',
  );

  act(() => root.unmount());
  container.remove();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:page-origin-fallback-1');
});
