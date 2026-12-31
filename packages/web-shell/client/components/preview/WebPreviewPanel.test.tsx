// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PREVIEW_BRIDGE_CHANNEL } from './preview-bridge';
import { WebPreviewPanel } from './WebPreviewPanel';
import type { AddPreviewSelection } from './WebPreviewSelection';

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

type OnPreviewChange = (state: {
  url: string;
  viewport: 'desktop' | 'mobile';
}) => void;

const addSelection = vi.fn<AddPreviewSelection>(() => true);

type PanelRenderOptions = {
  language?: 'en' | 'ar';
  selectionScope?: string;
  canAddSelection?: boolean;
  onChange?: OnPreviewChange;
};

function renderPanel(
  url: string,
  onInsertContext?: (text: string) => void,
  options: PanelRenderOptions = {},
) {
  const canAddSelection = options.canAddSelection ?? Boolean(onInsertContext);
  const onChange = options.onChange ?? (() => {});
  return (
    <I18nProvider language={options.language ?? 'en'}>
      <WebPreviewPanel
        state={{ url, viewport: 'desktop' }}
        onChange={onChange}
        selectionScope={options.selectionScope}
        onAddSelection={canAddSelection ? addSelection : undefined}
        onInsertContext={onInsertContext}
      />
    </I18nProvider>
  );
}

afterEach(() => {
  addSelection.mockClear();
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  delete (window as TauriWindow).__TAURI__;
  vi.unstubAllGlobals();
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
  options?: PanelRenderOptions,
) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(renderPanel(url, onInsertContext, options));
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

async function openBridge(
  button: 'Inspect' | 'Console',
  options?: PanelRenderOptions,
) {
  mockBridgeFetch();
  const onInsertContext = vi.fn();
  await mountPanel('http://localhost:4000', onInsertContext, options);
  await act(async () => {
    findButton(button)!.click();
  });
  const contentWindow = fakeBridgeWindow();
  await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
    href: 'http://localhost:55101/',
  });
  return { onInsertContext, contentWindow };
}

async function dispatchBridgeMessage(
  contentWindow: unknown,
  type: string,
  payload: unknown,
  session = { origin: 'http://localhost:55101', nonce: 'nonce-1' },
) {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: session.origin,
        source: contentWindow as MessageEventSource,
        data: {
          channel: PREVIEW_BRIDGE_CHANNEL,
          nonce: session.nonce,
          type,
          payload,
        },
      }),
    );
  });
}

const PICKED_ELEMENT = {
  url: 'http://localhost:55101/home',
  selector: '#cta-btn',
  tagName: 'button',
  textPreview: 'Submit',
  outerHtmlSnippet: '<button id="cta-btn">Submit</button>',
  bounds: { x: 1, y: 2, width: 80, height: 32 },
  keepInspecting: true,
};

function externalLinkHref() {
  return container!
    .querySelector<HTMLAnchorElement>('a[target="_blank"]')!
    .getAttribute('href');
}

function removeButtons() {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>(
      'button[aria-label^="Remove"]',
    ),
  );
}

async function typeRequest(value: string) {
  const input = container!.querySelector<HTMLTextAreaElement>('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('WebPreviewPanel', () => {
  it('resizes the same iframe and clips only its scaled footprint', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const url = 'http://localhost:4000';
    await act(async () => root!.render(renderPanel(url)));
    const frame = container.querySelector('iframe')!;
    const src = frame.srcdoc;
    await act(async () =>
      root!.render(
        <I18nProvider language="en">
          <WebPreviewPanel
            state={{ url, viewport: { width: 1280, height: 720, zoom: 75 } }}
            onChange={() => {}}
          />
        </I18nProvider>,
      ),
    );
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame.srcdoc).toBe(src);
    expect(frame.style.width).toBe('1280px');
    expect(frame.style.height).toBe('720px');
    expect(frame.style.transform).toBe('scale(0.75)');
    expect(frame.parentElement!.style.width).toBe('960px');
    expect(frame.parentElement!.style.height).toBe('540px');
    await act(async () => root!.render(renderPanel(url)));
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame.style.width).toBe('100%');
    expect(frame.style.transform).toBe('');
  });

  it('gates failures on a dedicated port and discards them on drawer close', async () => {
    const { contentWindow, onInsertContext } = await openBridge('Console');
    const port = {
      postMessage: vi.fn(),
      close: vi.fn(),
      onmessage: null as null | ((event: { data: unknown }) => void),
    };
    const remote = {};
    vi.stubGlobal(
      'MessageChannel',
      class {
        port1 = port;
        port2 = remote;
      },
    );
    const toggle = () =>
      container!.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(toggle().checked).toBe(false);
    const failure = { status: 502, method: 'GET', path: '/*', ms: 12 };
    expect(contentWindow.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'observe-requests' }),
      expect.anything(),
      expect.anything(),
    );
    act(() => toggle().click());
    expect(contentWindow.postMessage).toHaveBeenCalledWith(
      {
        channel: PREVIEW_BRIDGE_CHANNEL,
        nonce: 'nonce-1',
        type: 'observe-requests',
      },
      'http://localhost:55101',
      [remote],
    );
    act(() => port.onmessage!({ data: failure }));
    expect(container!.textContent).not.toContain('502 GET');
    act(() => {
      port.onmessage!({ data: 'ready' });
      port.onmessage!({ data: failure });
    });
    expect(container!.textContent).toContain('502 GET /* · 12 ms');
    expect(findButton('Draft')).toBeUndefined();
    act(() => findButton('Console')!.click());
    expect(port.postMessage).toHaveBeenCalledWith('stop');
    expect(port.close).toHaveBeenCalled();
    expect(port.onmessage).toBeNull();
    act(() => findButton('Console')!.click());
    expect(toggle().checked).toBe(false);
    expect(container!.textContent).not.toContain('502 GET');
    expect(onInsertContext).not.toHaveBeenCalled();
  });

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

  it('starts a preview bridge when Inspect is clicked, stages picked elements for review, forwards diagnostics to composer, and deletes the bridge on unmount', async () => {
    const fetchMock = mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);
    const inspectButton = findButton('Inspect')!;
    expect(inspectButton.disabled).toBe(false);
    expect(inspectButton.title).toContain('review');
    expect(inspectButton.title).not.toContain('Shift + click');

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

    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55101/');
    const contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      keepInspecting: false,
    });
    expect(inspectButton.getAttribute('aria-pressed')).toBe('false');
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(container!.querySelector('summary')?.textContent).toContain(
      'Submit',
    );
    await act(async () => findButton('Add to draft')!.click());
    expect(container!.querySelector('summary')).toBeNull();
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(addSelection).toHaveBeenCalledTimes(1);
    expect(addSelection).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          label: '<button> Submit',
          removable: true,
          serialized: expect.stringContaining('http://localhost:4000/home'),
        }),
      ],
      '',
    );
    expect(addSelection.mock.calls[0]![0][0]!.serialized).toContain(
      '`#cta-btn`',
    );

    await dispatchBridgeMessage(contentWindow, 'diagnostic-event', {
      id: 'd-1',
      kind: 'runtime-error',
      message: 'ReferenceError: foo is not defined',
    });
    const consoleButton = findButton('Console')!;
    expect(consoleButton.textContent).toContain('1');
    await act(async () => {
      consoleButton.click();
    });
    await act(async () => {
      findButton('Draft fix')!.click();
    });
    expect(onInsertContext).toHaveBeenCalledTimes(1);
    expect(onInsertContext.mock.calls[0]![0]).toContain(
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
  });

  it('disables Inspect for non-loopback preview URLs', async () => {
    await mountPanel('https://example.com/docs', vi.fn());
    const inspectButton = findButton('Inspect')!;
    expect(inspectButton.disabled).toBe(true);
  });

  it('keeps direct preview but disables capture with a remote daemon', async () => {
    const initial = window.location.href;
    try {
      history.replaceState(null, '', '?daemon=https://remote.example');
      await mountPanel('http://localhost:4000', vi.fn());
      expect(findButton('Inspect')!.disabled).toBe(true);
      expect(findButton('Console')).toBeUndefined();
      expect(mountedIframe().getAttribute('srcdoc')).toContain(
        'localhost:4000',
      );
    } finally {
      history.replaceState(null, '', initial);
    }
  });

  it('does not treat a slow frame or its load event as a reachability verdict', async () => {
    vi.useFakeTimers();
    const holdLoad = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement) event.stopPropagation();
    };
    document.addEventListener('load', holdLoad, true);
    try {
      await mountPanel('https://example.org/');
      expect(container!.textContent).toContain('Loading preview');
      expect(container!.textContent).toContain('local daemon');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(container!.textContent).toContain('Blank page?');
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      await act(async () =>
        container!
          .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
          .click(),
      );
      expect(container!.textContent).toContain('Loading preview');
      document.removeEventListener('load', holdLoad, true);
      await act(async () => {
        mountedIframe().dispatchEvent(new Event('load'));
      });
      expect(container!.textContent).not.toContain('Blank page?');
      expect(container!.textContent).not.toContain('Loading preview');
      expect(container!.querySelector('[role="alert"]')).toBeNull();
    } finally {
      document.removeEventListener('load', holdLoad, true);
      vi.useRealTimers();
    }
  });

  it('bounds creation waits and retries the requested inspection mode', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = mockBridgeFetch().mockImplementationOnce(
        () => new Promise(() => {}),
      );
      await mountPanel('http://localhost:4000', vi.fn());
      expect(container!.textContent).toContain('First use of Inspect');
      await act(async () => findButton('Inspect')!.click());
      expect(container!.textContent).toContain(
        'Waiting for the capture bridge',
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
      expect(mountedIframe().getAttribute('srcdoc')).toContain(
        'localhost:4000',
      );
      await act(async () =>
        root!.render(
          <I18nProvider language="en">
            <WebPreviewPanel
              state={{ url: 'http://localhost:4000', viewport: 'desktop' }}
              onChange={() => {}}
              onAddSelection={addSelection}
            />
          </I18nProvider>,
        ),
      );
      await act(async () => findButton('Retry capture')!.click());
      const frame = fakeBridgeWindow();
      await dispatchBridgeMessage(frame, 'bridge-ready', {
        href: 'http://localhost:55101/',
      });
      expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
      expect(container!.textContent).toContain('Shift + click');
      expect(container!.textContent).toContain('Stopping capture');
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      await dispatchBridgeMessage(frame, 'element-picked', PICKED_ELEMENT);
      expect(container!.querySelector('summary')?.textContent).toContain(
        'Submit',
      );
      expect(addSelection).not.toHaveBeenCalled();
      await act(async () => findButton('Add to draft')!.click());
      expect(addSelection).toHaveBeenCalledTimes(1);
      expect(addSelection).toHaveBeenCalledWith(
        [expect.objectContaining({ value: '#cta-btn' })],
        '',
      );
      expect(container!.querySelector('summary')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores focus to Console when the last pick is removed after the target disappears', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);
    await act(async () => findButton('Inspect')!.click());
    const contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    await act(async () =>
      root!.render(
        renderPanel('http://localhost:4000', onInsertContext, {
          canAddSelection: false,
        }),
      ),
    );
    expect(findButton('Inspect')!.disabled).toBe(true);
    removeButtons()[0]!.focus();
    await act(async () => removeButtons()[0]!.click());
    expect(container!.querySelector('summary')).toBeNull();
    expect(document.activeElement).toBe(findButton('Console'));
  });

  it('opens Console on the first retry after session creation fails without a composer callback', async () => {
    mockBridgeFetch().mockRejectedValueOnce(new Error('preview unavailable'));
    await mountPanel('http://localhost:4000');
    await act(async () => findButton('Console')!.click());
    expect(container!.textContent).not.toContain('preview unavailable');
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not start',
    );
    expect(externalLinkHref()).toBe('http://localhost:4000/');
    await act(async () => findButton('Retry capture')!.click());
    await dispatchBridgeMessage(fakeBridgeWindow(), 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    expect(container!.textContent).not.toContain('preview unavailable');
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]'),
    ).not.toBeNull();
  });

  it('falls back to a working retry when the selection target disappears after a failure', async () => {
    mockBridgeFetch().mockRejectedValueOnce(new Error('preview unavailable'));
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);
    await act(async () => findButton('Inspect')!.click());
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not start',
    );
    await act(async () =>
      root!.render(
        renderPanel('http://localhost:4000', onInsertContext, {
          canAddSelection: false,
        }),
      ),
    );
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not start',
    );
    expect(findButton('Retry capture')).toBeDefined();
    expect(findButton('Inspect')!.disabled).toBe(true);
    await act(async () => findButton('Retry capture')!.click());
    await dispatchBridgeMessage(fakeBridgeWindow(), 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]'),
    ).not.toBeNull();
    expect(findButton('Inspect')!.disabled).toBe(true);
  });

  it('revokes a session that never becomes ready and allows a retry', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = mockBridgeFetch();
      await mountPanel('http://localhost:4000', vi.fn());
      await act(async () => findButton('Inspect')!.click());
      expect(container!.textContent).not.toContain('Shift + click');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(container!.textContent).toContain('Could not start');
      expect(mountedIframe().getAttribute('srcdoc')).toContain(
        'localhost:4000',
      );
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/sessions/bridge-1'),
        expect.objectContaining({ method: 'DELETE' }),
      );
      await act(async () => findButton('Inspect')!.click());
      expect(mountedIframe().getAttribute('src')).toBe(
        'http://localhost:55102/',
      );
      const contentWindow = fakeBridgeWindow();
      await act(async () => {
        mountedIframe().dispatchEvent(new Event('load'));
      });
      expect(contentWindow.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'check-ready', nonce: 'nonce-2' }),
        'http://localhost:55102',
      );
    } finally {
      vi.useRealTimers();
    }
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
  });

  it('forwards a picked element only while inspection is active', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');

    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(container!.querySelectorAll('summary')).toHaveLength(1);

    // The page turns inspection off (Escape); a later pick from the same frame
    // must not reach the composer.
    await dispatchBridgeMessage(contentWindow, 'inspect-mode-changed', {
      enabled: false,
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');

    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(container!.querySelectorAll('summary')).toHaveLength(1);
    expect(onInsertContext).not.toHaveBeenCalled();
  });

  it('reviews Shift picks as text, removes one and appends only the retained item', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      selector: '#other',
      textPreview: 'Other',
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    expect(findButton('Inspect')!.title).toContain('Shift + click');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    const details = container!.querySelectorAll('details');
    expect(details).toHaveLength(2);
    expect(details[0]!.open).toBe(false);
    details[0]!.querySelector('summary')!.click();
    expect(details[0]!.open).toBe(true);
    expect(details[0]!.textContent).toContain(PICKED_ELEMENT.outerHtmlSnippet);
    expect(details[0]!.querySelector('button')).toBeNull();
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label^="Remove"]')!
        .click(),
    );
    expect(container!.querySelector('summary')!.textContent).toContain('Other');
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(addSelection).not.toHaveBeenCalled();
    const input = container!.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(input, 'Make it green');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    addSelection.mockReturnValueOnce(false);
    await act(async () => findButton('Add to draft')!.click());
    expect(container!.querySelector('textarea')!.value).toBe('Make it green');
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
      'Preview elements require a regular message draft, not a slash command.',
    );
    await act(async () => findButton('Add to draft')!.click());
    expect(addSelection).toHaveBeenLastCalledWith(
      [expect.objectContaining({ value: '#other' })],
      'Make it green',
    );
    expect(container!.querySelector('textarea')).toBeNull();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it('deduplicates picking the same element twice', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(container!.querySelectorAll('summary')).toHaveLength(1);
    expect(container!.textContent).toContain('1/10');
    expect(container!.querySelector('summary')?.textContent).toContain(
      'Submit',
    );
    await act(async () => findButton('Add to draft')!.click());
    expect(addSelection).toHaveBeenCalledTimes(1);
    expect(addSelection.mock.calls[0]![0]).toHaveLength(1);
    expect(addSelection.mock.calls[0]![0][0]!.serialized).toContain('Submit');
  });

  it('keeps picks with the same selector from different SPA routes', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      url: 'http://localhost:55101/home',
      textPreview: 'Home CTA',
    });
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      url: 'http://localhost:55101/about',
      textPreview: 'About CTA',
    });
    expect(container!.querySelectorAll('summary')).toHaveLength(2);
    expect(container!.textContent).toContain('2/10');
    const summaries = Array.from(
      container!.querySelectorAll('summary'),
      (summary) => summary.textContent ?? '',
    );
    expect(summaries[0]).toContain('Home CTA');
    expect(summaries[1]).toContain('About CTA');
  });

  it('keeps the request when removing the last pick and re-picking', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    await typeRequest('Make it green');
    await act(async () => removeButtons()[0]!.click());
    expect(container!.querySelector('textarea')).toBeNull();
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      selector: '#other',
      textPreview: 'Other',
    });
    expect(container!.querySelector('textarea')!.value).toBe('Make it green');
  });

  it('clears pending picks, request and inspection when the selection scope changes', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext, {
      selectionScope: 'first',
    });
    await act(async () => findButton('Inspect')!.click());
    const contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    await typeRequest('Make it green');
    await act(async () =>
      root!.render(
        renderPanel('http://localhost:4000', onInsertContext, {
          selectionScope: 'second',
        }),
      ),
    );
    expect(container!.querySelector('summary')).toBeNull();
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    await act(async () => findButton('Inspect')!.click());
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(container!.querySelector('textarea')!.value).toBe('');
  });

  it('keeps pending picks and disarms inspection when the selection target disappears', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);
    await act(async () => findButton('Inspect')!.click());
    const contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(container!.querySelector('summary')?.textContent).toContain(
      'Submit',
    );
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    await act(async () =>
      root!.render(
        renderPanel('http://localhost:4000', onInsertContext, {
          canAddSelection: false,
        }),
      ),
    );
    expect(container!.querySelector('summary')?.textContent).toContain(
      'Submit',
    );
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    expect(findButton('Inspect')!.disabled).toBe(true);
    expect(findButton('Add to draft')!.disabled).toBe(true);
  });

  it('restores focus to the next remove button and then Inspect after removing picks', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      selector: '#other',
      textPreview: 'Other',
    });
    expect(removeButtons()).toHaveLength(2);
    removeButtons()[0]!.focus();
    await act(async () => removeButtons()[0]!.click());
    expect(removeButtons()).toHaveLength(1);
    expect(document.activeElement).toBe(removeButtons()[0]);
    removeButtons()[0]!.focus();
    await act(async () => removeButtons()[0]!.click());
    expect(removeButtons()).toHaveLength(0);
    expect(document.activeElement).toBe(findButton('Inspect'));
  });

  it('renders the picked selector with LTR bidi isolation', async () => {
    mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext, {
      language: 'ar',
    });
    await act(async () => findButton('فحص')!.click());
    const contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    const selector = '#زر-cta';
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      selector,
      textPreview: '',
    });
    const label = container!.querySelector(
      '[data-web-shell-preview-selection] summary bdi[dir="auto"]',
    );
    expect(label?.textContent).toBe('<button>');
    expect(label?.textContent).not.toContain(selector);
    expect(
      container!.querySelector(
        '[data-web-shell-preview-selection] bdi[dir="ltr"]',
      )?.textContent,
    ).toBe(selector);
  });

  it('stops at capacity and drops pending picks on refresh', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');
    for (let i = 0; i < 11; i++) {
      await dispatchBridgeMessage(contentWindow, 'element-picked', {
        ...PICKED_ELEMENT,
        selector: `#cta-${i}`,
        textPreview: `Submit ${i}`,
      });
    }
    expect(container!.querySelectorAll('summary')).toHaveLength(10);
    expect(findButton('Inspect')!.disabled).toBe(true);
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
        .click(),
    );
    expect(container!.querySelector('summary')).toBeNull();
    expect(onInsertContext).not.toHaveBeenCalled();
  });

  it('never lets the previewed page turn inspection on during a Console-only session', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Console');

    await dispatchBridgeMessage(contentWindow, 'inspect-mode-changed', {
      enabled: true,
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');

    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(container!.querySelector('summary')).toBeNull();
  });

  it('cancels inspection on Escape pressed while the host holds focus', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    const input = container!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'localhost:5000');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(input.value).toBe('http://localhost:4000/');
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');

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

    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(container!.querySelector('summary')).toBeNull();
  });

  it('lets an open viewport popover dismiss before cancelling inspection on Escape', async () => {
    const { onInsertContext } = await openBridge('Inspect');
    const trigger = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) =>
      button.getAttribute('aria-label')?.startsWith('Viewport'),
    )!;
    await act(async () => {
      trigger.click();
    });
    const popover = document.querySelector<HTMLElement>(
      '[data-slot="popover-content"]',
    );
    expect(popover).not.toBeNull();
    const input = popover!.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    expect(input).not.toBeNull();

    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    expect(onInsertContext).not.toHaveBeenCalled();
  });

  it('drops bridge messages whose payload does not match the declared shape', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');

    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      bounds: { x: 1, y: 2 },
    });
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(container!.querySelector('summary')).toBeNull();
  });

  it('points Open externally back at the direct target after Stop capture', async () => {
    const { contentWindow } = await openBridge('Inspect');

    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'http://localhost:55101/settings',
    });
    expect(externalLinkHref()).toBe('http://localhost:4000/settings');

    await act(async () => {
      findButton('Stop capture')!.click();
    });
    // The direct iframe shows the original target again, so must the link.
    expect(externalLinkHref()).toBe('http://localhost:4000/');
  });

  it('keeps a page-forged non-http href out of the Open externally link', async () => {
    const { contentWindow } = await openBridge('Inspect');

    // The page can read its own inline bridge script, so it can forge a
    // navigation-changed href that is not on the proxy origin at all.
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'javascript:alert(1)',
    });
    expect(externalLinkHref()).toBe('http://localhost:4000/');
  });

  it('expands localhost only on submission and still rejects protected addresses', async () => {
    await mountPanel('');
    const input = container!.querySelector('input')!;
    const submit = async (address: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, address);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => findButton('Open')!.click());
    };
    for (const address of [
      'localhost:49152',
      'localhost:0',
      'localhost:4000@other.test',
      'example.org:4000',
    ]) {
      await submit(address);
      expect(input.getAttribute('aria-invalid')).toBe('true');
    }
    await submit('localhost:4000/test?q=1#x');
    expect(input.getAttribute('aria-invalid')).toBe('false');
  });

  it('only replays validated bridge routes and keeps drafts separate', async () => {
    const { contentWindow } = await openBridge('Console');
    const input = container!.querySelector('input')!;
    expect(
      container!.querySelector(
        '[aria-label="Reload previous preview address"]',
      ),
    ).toBeNull();
    expect(
      container!.querySelector('[aria-label="Reload next preview address"]'),
    ).toBeNull();
    const next = 'http://localhost:4000/next?q=1#part';
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'http://localhost:55101/next?q=1#part',
    });
    expect(input.value).toBe(next);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'localhost:5000');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'http://localhost:55101/last',
    });
    expect(input.value).toBe('localhost:5000');
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[aria-label="Reload next preview address"]',
      )!.disabled,
    ).toBe(true);
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[aria-label="Reload previous preview address"]',
      )!.disabled,
    ).toBe(false);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(input.value).toBe('http://localhost:4000/last');
    for (const href of [
      'https://example.org/',
      'http://localhost:55101@other.test/',
      'http://127.0.0.1:49152/',
    ]) {
      await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
        href,
      });
      expect(externalLinkHref()).toBe(input.value);
      expect(input.value).toBe('http://localhost:4000/last');
    }
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>(
          '[aria-label="Reload previous preview address"]',
        )!
        .click(),
    );
    expect(input.value).toBe(next);
    expect(externalLinkHref()).toBe(next);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/sessions'),
      expect.objectContaining({ body: expect.stringContaining(next) }),
    );
    expect(
      container!.querySelector('[aria-label="Reload next preview address"]'),
    ).toBeNull();
  });

  it('refreshes the reported route without navigating the host', async () => {
    const { contentWindow } = await openBridge('Inspect');
    const initial = window.location.href;
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'http://localhost:55101/settings',
    });
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
        .click(),
    );
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/sessions'),
      expect.objectContaining({
        body: expect.stringContaining('http://localhost:4000/settings'),
      }),
    );
    expect(window.location.href).toBe(initial);
  });

  it('closes the diagnostics drawer when the preview target changes', async () => {
    const { contentWindow } = await openBridge('Inspect');

    await dispatchBridgeMessage(contentWindow, 'diagnostic-event', {
      id: 'd-1',
      kind: 'console-error',
      message: 'boom',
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
  });

  it('reloads the current route on an unedited submit without retiring capture', async () => {
    const onChange = vi.fn();
    const { contentWindow } = await openBridge('Inspect', { onChange });
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'http://localhost:55101/settings',
    });
    await dispatchBridgeMessage(contentWindow, 'diagnostic-event', {
      id: 'd-1',
      kind: 'console-error',
      message: 'boom',
    });
    const input = container!.querySelector('input')!;
    expect(input.value).toBe('http://localhost:4000/settings');
    await act(async () => findButton('Open')!.click());
    expect(onChange).not.toHaveBeenCalled();
    expect(findButton('Stop capture')).toBeDefined();
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/sessions'),
      expect.objectContaining({
        body: expect.stringContaining('http://localhost:4000/settings'),
      }),
    );
    const replayWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(
      replayWindow,
      'bridge-ready',
      { href: 'http://localhost:55102/settings' },
      { origin: 'http://localhost:55102', nonce: 'nonce-2' },
    );
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    expect(findButton('Console')!.textContent).not.toContain('1');
    await act(async () => findButton('Console')!.click());
    const drawer = container!.querySelector(
      '[data-web-shell-preview-diagnostics]',
    )!;
    expect(drawer.textContent).toContain('No new logs');
    expect(findButton('Before refresh')!.textContent).toContain('1');
    await act(async () => findButton('Before refresh')!.click());
    expect(drawer.textContent).toContain('boom');
  });

  it('collapses the idle status line after a fast direct load', async () => {
    const holdLoad = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement) event.stopPropagation();
    };
    document.addEventListener('load', holdLoad, true);
    try {
      await mountPanel('http://localhost:4000', vi.fn());
      expect(container!.textContent).toContain('Loading preview');
      document.removeEventListener('load', holdLoad, true);
      await act(async () => {
        mountedIframe().dispatchEvent(new Event('load'));
      });
      expect(container!.textContent).not.toContain('Loading preview');
      expect(container!.textContent).not.toContain('Blank page?');
      expect(container!.textContent).toContain('First use of Inspect');
    } finally {
      document.removeEventListener('load', holdLoad, true);
    }
  });

  it('keeps address input focus and resets stale drafts when the entry changes', async () => {
    function Harness() {
      const [state, setState] = useState<{
        url: string;
        viewport: 'desktop' | 'mobile';
      }>({ url: 'http://localhost:4000/', viewport: 'desktop' });
      return (
        <I18nProvider language="en">
          <WebPreviewPanel
            state={state}
            onChange={setState}
            onInsertContext={vi.fn()}
          />
          <button
            type="button"
            onClick={() =>
              setState({
                url: 'http://localhost:5173/external',
                viewport: 'desktop',
              })
            }
          >
            External entry
          </button>
        </I18nProvider>
      );
    }
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness />);
    });
    const input = container.querySelector('input')!;
    input.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '127.0.0.1:5173/app');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => findButton('Open')!.click());
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('http://127.0.0.1:5173/app');
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'localhost:9999');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('localhost:9999');
    await act(async () => findButton('External entry')!.click());
    expect(input.value).toBe('http://localhost:5173/external');
  });
});
