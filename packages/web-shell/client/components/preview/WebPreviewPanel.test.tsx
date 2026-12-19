// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PREVIEW_BRIDGE_CHANNEL } from './preview-bridge';
import { WebPreviewPanel } from './WebPreviewPanel';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://127.0.0.1:49152',
    token: 'daemon-token',
  }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type TauriWindow = Window & {
  __TAURI__?: {
    core?: {
      invoke?: (
        command: string,
        args?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
  };
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function renderPanel(url: string, onInsertContext?: (text: string) => void) {
  return (
    <I18nProvider language="en">
      <WebPreviewPanel
        state={{ url, viewport: 'desktop' }}
        onChange={() => {}}
        onInsertContext={onInsertContext}
      />
    </I18nProvider>
  );
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  delete (window as TauriWindow).__TAURI__;
  vi.restoreAllMocks();
});

let sessions = 0;

function mockBridgeFetch() {
  sessions = 0;
  const fetchMock = vi
    .fn()
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url.endsWith('/api/preview-bridge/sessions') &&
        init?.method === 'POST'
      ) {
        sessions += 1;
        const id = sessions;
        const port = 55100 + id;
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            bridgeId: `bridge-${id}`,
            proxyUrl: `http://localhost:${port}/`,
            proxyOrigin: `http://localhost:${port}`,
            nonce: `nonce-${id}`,
            expiresAt: Date.now() + 60_000,
          }),
        });
      }
      return Promise.resolve({ ok: true, status: 204 });
    });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function findButton(label: string) {
  return Array.from(container!.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(label),
  );
}

async function mountPanel(
  url: string,
  onInsertContext?: (text: string) => void,
) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(renderPanel(url, onInsertContext));
  });
}

function mountedIframe() {
  return container!.querySelector('iframe')!;
}

function fakeBridgeWindow() {
  const contentWindow = { postMessage: vi.fn() };
  Object.defineProperty(mountedIframe(), 'contentWindow', {
    value: contentWindow,
    configurable: true,
  });
  return contentWindow;
}

function bridgeMessage(contentWindow: unknown, type: string, payload: unknown) {
  return new MessageEvent('message', {
    origin: 'http://localhost:55101',
    source: contentWindow as MessageEventSource,
    data: {
      channel: PREVIEW_BRIDGE_CHANNEL,
      nonce: 'nonce-1',
      type,
      payload,
    },
  });
}

const PICKED_ELEMENT = {
  url: 'http://localhost:55101/home',
  selector: '#cta-btn',
  tagName: 'button',
  textPreview: 'Submit',
  outerHtmlSnippet: '<button id="cta-btn">Submit</button>',
  bounds: { x: 1, y: 2, width: 80, height: 32 },
  viewport: { width: 1280, height: 800 },
  keepInspecting: true,
};

function externalLinkHref() {
  return container!
    .querySelector<HTMLAnchorElement>('a[target="_blank"]')!
    .getAttribute('href');
}

describe('WebPreviewPanel', () => {
  it('mounts the preview iframe immediately outside the desktop shell', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });

  it('registers the preview origin with the desktop shell before mounting the iframe and clears it on unmount', async () => {
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const invoke = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    const [firstCommand, firstArgs] = invoke.mock.calls[0]!;
    expect(firstCommand).toBe('set_web_preview_origin');
    expect(firstArgs).toEqual({
      id: expect.any(String),
      url: 'http://localhost:4000/',
    });
    const panelId = (firstArgs as { id: string }).id;
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      root!.render(renderPanel('http://localhost:5173/app'));
    });

    expect(invoke).toHaveBeenNthCalledWith(2, 'set_web_preview_origin', {
      id: panelId,
      url: 'http://localhost:5173/app',
    });

    await act(async () => {
      resolveFirst();
    });
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      resolveSecond();
    });
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain(
      'http://localhost:5173/app',
    );

    await act(async () => {
      root!.unmount();
    });
    root = undefined;
    expect(invoke).toHaveBeenLastCalledWith('set_web_preview_origin', {
      id: panelId,
      url: null,
    });
  });

  it('waits for the newest registration before remounting the preview iframe', async () => {
    const settled: Array<() => void> = [];
    const invoke = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settled.push(resolve);
        }),
    );
    (window as TauriWindow).__TAURI__ = { core: { invoke } };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });
    await act(async () => {
      settled[0]!();
    });
    expect(container.querySelector('iframe')).not.toBeNull();

    await act(async () => {
      root!.render(renderPanel('http://localhost:5173/app'));
    });
    expect(container.querySelector('iframe')).toBeNull();

    // Switching back before the replacement settles must not reuse the
    // readiness the first registration left behind.
    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      settled[2]!();
    });
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });

  it('falls back to mounting the iframe if the desktop shell rejects set_web_preview_origin', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error('unknown command set_web_preview_origin'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000'));
    });

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });

  it('starts a preview bridge when Inspect is clicked, forwards picked elements and diagnostics to composer, and deletes the bridge on unmount', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (
          url.endsWith('/api/preview-bridge/sessions') &&
          init?.method === 'POST'
        ) {
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({
              bridgeId: 'bridge-1',
              proxyUrl: 'http://localhost:55123/',
              proxyOrigin: 'http://localhost:55123',
              nonce: 'nonce-abc',
              expiresAt: Date.now() + 60_000,
            }),
          });
        }
        return Promise.resolve({ ok: true, status: 204 });
      });
    vi.stubGlobal('fetch', fetchMock);
    const onInsertContext = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('http://localhost:4000', onInsertContext));
    });

    const inspectButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Inspect'),
    )!;
    expect(inspectButton.disabled).toBe(false);

    await act(async () => {
      inspectButton.click();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49152/api/preview-bridge/sessions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          authorization: 'Bearer daemon-token',
        }),
      }),
    );

    const iframe = container.querySelector('iframe')!;
    expect(iframe.getAttribute('src')).toBe('http://localhost:55123/');

    const fakeContentWindow = { postMessage: vi.fn() };
    Object.defineProperty(iframe, 'contentWindow', {
      value: fakeContentWindow,
      configurable: true,
    });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'http://localhost:55123',
          source: fakeContentWindow as unknown as MessageEventSource,
          data: {
            channel: PREVIEW_BRIDGE_CHANNEL,
            nonce: 'nonce-abc',
            type: 'element-picked',
            payload: {
              url: 'http://localhost:55123/home',
              selector: '#cta-btn',
              tagName: 'button',
              textPreview: 'Submit',
              outerHtmlSnippet: '<button id="cta-btn">Submit</button>',
              bounds: { x: 1, y: 2, width: 80, height: 32 },
              viewport: { width: 1280, height: 800 },
            },
          },
        }),
      );
    });

    expect(onInsertContext).toHaveBeenCalledTimes(1);
    expect(onInsertContext.mock.calls[0]![0]).toContain(
      'http://localhost:4000/home',
    );
    expect(onInsertContext.mock.calls[0]![0]).toContain('`#cta-btn`');

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'http://localhost:55123',
          source: fakeContentWindow as unknown as MessageEventSource,
          data: {
            channel: PREVIEW_BRIDGE_CHANNEL,
            nonce: 'nonce-abc',
            type: 'diagnostic-event',
            payload: {
              id: 'd-1',
              kind: 'runtime-error',
              timestamp: 123,
              message: 'ReferenceError: foo is not defined',
            },
          },
        }),
      );
    });

    const consoleButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Console'),
    )!;
    expect(consoleButton.textContent).toContain('1');
    await act(async () => {
      consoleButton.click();
    });
    const sendButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Send to chat'),
    )!;
    await act(async () => {
      sendButton.click();
    });
    expect(onInsertContext).toHaveBeenCalledTimes(2);
    expect(onInsertContext.mock.calls[1]![0]).toContain(
      'ReferenceError: foo is not defined',
    );

    await act(async () => {
      root!.unmount();
    });
    root = undefined;
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49152/api/preview-bridge/sessions/bridge-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
    vi.unstubAllGlobals();
  });

  it('disables Inspect for non-loopback preview URLs', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(renderPanel('https://example.com/docs', vi.fn()));
    });

    const inspectButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Inspect'),
    )!;
    expect(inspectButton.disabled).toBe(true);
  });

  it('revokes the bridge session and restores the direct preview when Stop capture is clicked', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel('http://localhost:4000', vi.fn());

    await act(async () => {
      findButton('Inspect')!.click();
    });
    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55101/');

    await act(async () => {
      findButton('Stop capture')!.click();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49152/api/preview-bridge/sessions/bridge-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
    // Capture stopped, so the panel must fall back to the direct srcDoc frame.
    const directIframe = mountedIframe();
    expect(directIframe.getAttribute('src')).toBeNull();
    expect(directIframe.getAttribute('srcdoc')).toContain(
      'http://localhost:4000/',
    );
    expect(findButton('Stop capture')).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('mints a fresh bridge session and revokes the previous one on refresh', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel('http://localhost:4000', vi.fn());

    await act(async () => {
      findButton('Inspect')!.click();
    });
    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55101/');

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh preview"]',
        )!
        .click();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49152/api/preview-bridge/sessions/bridge-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55102/');
    vi.unstubAllGlobals();
  });

  it('forwards a picked element only while inspection is active', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);

    await act(async () => {
      findButton('Inspect')!.click();
    });
    const contentWindow = fakeBridgeWindow();

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'element-picked', PICKED_ELEMENT),
      );
    });
    expect(onInsertContext).toHaveBeenCalledTimes(1);

    // The page turns inspection off (Escape); a later pick from the same frame
    // must not reach the composer.
    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'inspect-mode-changed', {
          enabled: false,
        }),
      );
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'element-picked', PICKED_ELEMENT),
      );
    });
    expect(onInsertContext).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('never lets the previewed page turn inspection on during a Console-only session', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);

    await act(async () => {
      findButton('Console')!.click();
    });
    const contentWindow = fakeBridgeWindow();

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'inspect-mode-changed', {
          enabled: true,
        }),
      );
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'element-picked', PICKED_ELEMENT),
      );
    });
    expect(onInsertContext).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('cancels inspection on Escape pressed while the host holds focus', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);

    await act(async () => {
      findButton('Inspect')!.click();
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    const contentWindow = fakeBridgeWindow();

    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    expect(contentWindow.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'set-inspect-mode',
        payload: { enabled: false },
      }),
      'http://localhost:55101',
    );

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'element-picked', PICKED_ELEMENT),
      );
    });
    expect(onInsertContext).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('drops bridge messages whose payload does not match the declared shape', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);

    await act(async () => {
      findButton('Inspect')!.click();
    });
    const contentWindow = fakeBridgeWindow();

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'element-picked', {
          ...PICKED_ELEMENT,
          bounds: { x: 1, y: 2 },
        }),
      );
    });
    expect(onInsertContext).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('points Open externally back at the direct target after Stop capture', async () => {
    mockBridgeFetch();
    await mountPanel('http://localhost:4000', vi.fn());

    await act(async () => {
      findButton('Inspect')!.click();
    });
    const contentWindow = fakeBridgeWindow();

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'navigation-changed', {
          href: 'http://localhost:55101/settings',
          title: 'Settings',
        }),
      );
    });
    expect(externalLinkHref()).toBe('http://localhost:4000/settings');

    await act(async () => {
      findButton('Stop capture')!.click();
    });
    // The direct iframe shows the original target again, so must the link.
    expect(externalLinkHref()).toBe('http://localhost:4000/');
    vi.unstubAllGlobals();
  });

  it('keeps a page-forged non-http href out of the Open externally link', async () => {
    mockBridgeFetch();
    await mountPanel('http://localhost:4000', vi.fn());

    await act(async () => {
      findButton('Inspect')!.click();
    });
    const contentWindow = fakeBridgeWindow();

    // The page can read its own inline bridge script, so it can forge a
    // navigation-changed href that is not on the proxy origin at all.
    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'navigation-changed', {
          href: 'javascript:alert(1)',
          title: 'Forged',
        }),
      );
    });
    expect(externalLinkHref()).toBe('http://localhost:4000/');
    vi.unstubAllGlobals();
  });

  it('closes the diagnostics drawer when the preview target changes', async () => {
    mockBridgeFetch();
    await mountPanel('http://localhost:4000', vi.fn());

    await act(async () => {
      findButton('Inspect')!.click();
    });
    const contentWindow = fakeBridgeWindow();

    await act(async () => {
      window.dispatchEvent(
        bridgeMessage(contentWindow, 'diagnostic-event', {
          id: 'd-1',
          kind: 'console-error',
          timestamp: 123,
          message: 'boom',
        }),
      );
    });
    await act(async () => {
      findButton('Console')!.click();
    });
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]'),
    ).not.toBeNull();

    await act(async () => {
      root!.render(renderPanel('http://localhost:5173/app', vi.fn()));
    });
    expect(sessions).toBe(1);
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]'),
    ).toBeNull();
    vi.unstubAllGlobals();
  });
});
