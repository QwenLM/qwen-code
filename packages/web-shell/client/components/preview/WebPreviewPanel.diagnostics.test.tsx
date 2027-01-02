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

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function findButton(label: string) {
  return Array.from(container!.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(label),
  );
}

function mockBridgeFetch() {
  let sessions = 0;
  const fetchMock = vi
    .fn()
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url.endsWith('/api/preview-bridge/sessions') &&
        init?.method === 'POST'
      ) {
        sessions += 1;
        const port = 55100 + sessions;
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            bridgeId: `bridge-${sessions}`,
            proxyUrl: `http://localhost:${port}/`,
            proxyOrigin: `http://localhost:${port}`,
            nonce: `nonce-${sessions}`,
          }),
        });
      }
      return Promise.resolve({ ok: true, status: 204 });
    });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function mountPanel(
  url: string,
  onInsertContext?: (text: string) => void,
) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <WebPreviewPanel
          state={{ url, viewport: 'desktop' }}
          onChange={() => {}}
          onInsertContext={onInsertContext}
        />
      </I18nProvider>,
    );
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

async function dispatchBridgeMessage(
  contentWindow: unknown,
  type: string,
  payload: unknown,
  session = 1,
) {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: `http://localhost:${55100 + session}`,
        source: contentWindow as MessageEventSource,
        data: {
          channel: PREVIEW_BRIDGE_CHANNEL,
          nonce: `nonce-${session}`,
          type,
          payload,
        },
      }),
    );
  });
}

async function openBridge() {
  mockBridgeFetch();
  const onInsertContext = vi.fn();
  await mountPanel('http://localhost:4000', onInsertContext);
  await act(async () => findButton('Console')!.click());
  const contentWindow = fakeBridgeWindow();
  await dispatchBridgeMessage(
    contentWindow,
    'bridge-ready',
    { href: 'http://localhost:55101/' },
    1,
  );
  return { contentWindow, onInsertContext };
}

async function refreshPreview(session: number) {
  await act(async () => {
    container!
      .querySelector<HTMLButtonElement>('button[aria-label="Refresh preview"]')!
      .click();
  });
  expect(mountedIframe().getAttribute('src')).toBe(
    `http://localhost:${55100 + session}/`,
  );
  const contentWindow = fakeBridgeWindow();
  await dispatchBridgeMessage(
    contentWindow,
    'bridge-ready',
    { href: `http://localhost:${55100 + session}/` },
    session,
  );
  return contentWindow;
}

describe('WebPreviewPanel diagnostics state', () => {
  it('keeps round and filter across in-page navigation while discarding request capture', async () => {
    const { contentWindow } = await openBridge();
    await dispatchBridgeMessage(
      contentWindow,
      'diagnostic-event',
      { id: '1', kind: 'console-error', message: 'boom' },
      1,
    );
    const secondWindow = await refreshPreview(2);
    await dispatchBridgeMessage(
      secondWindow,
      'diagnostic-event',
      { id: '2', kind: 'console-error', message: 'second' },
      2,
    );
    act(() => findButton('Errors')!.click());
    act(() => findButton('Before refresh')!.click());
    expect(findButton('Errors')!.getAttribute('aria-pressed')).toBe('true');
    expect(findButton('Before refresh')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(container!.textContent).toContain('boom');

    const port = {
      postMessage: vi.fn(),
      close: vi.fn(),
      onmessage: null as null | ((event: { data: unknown }) => void),
    };
    vi.stubGlobal(
      'MessageChannel',
      class {
        port1 = port;
        port2 = {};
      },
    );
    const toggle = () =>
      container!.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    act(() => toggle().click());
    act(() => {
      port.onmessage!({ data: 'ready' });
      port.onmessage!({
        data: { status: 502, method: 'GET', path: '/*', ms: 5 },
      });
    });
    expect(container!.textContent).toContain('502 GET /* · 5 ms');

    await dispatchBridgeMessage(
      secondWindow,
      'navigation-changed',
      { href: 'http://localhost:55102/next' },
      2,
    );
    act(() => {
      mountedIframe().dispatchEvent(new Event('load'));
    });
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]'),
    ).toBeNull();
    await dispatchBridgeMessage(
      secondWindow,
      'bridge-ready',
      { href: 'http://localhost:55102/' },
      2,
    );
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]'),
    ).not.toBeNull();
    expect(findButton('Errors')!.getAttribute('aria-pressed')).toBe('true');
    expect(findButton('Before refresh')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(container!.textContent).toContain('boom');
    expect(container!.textContent).not.toContain('502 GET');
    expect(toggle().checked).toBe(false);
    act(() => findButton('Current')!.click());
    expect(container!.textContent).toContain('second');
    expect(container!.textContent).not.toContain('boom');
  });

  it('does not fabricate a previous round on refresh and clears both rounds', async () => {
    await openBridge();
    const secondWindow = await refreshPreview(2);
    expect(findButton('Before refresh')).toBeUndefined();
    expect(container!.textContent).toContain(
      'No console warnings or runtime errors captured yet.',
    );
    expect(container!.textContent).not.toContain('No new logs');

    await dispatchBridgeMessage(
      secondWindow,
      'diagnostic-event',
      { id: '1', kind: 'console-error', message: 'boom' },
      2,
    );
    const thirdWindow = await refreshPreview(3);
    await dispatchBridgeMessage(
      thirdWindow,
      'diagnostic-event',
      { id: '3', kind: 'console-error', message: 'fresh' },
      3,
    );
    const previousButton = findButton('Before refresh');
    expect(previousButton).toBeDefined();
    expect(previousButton!.textContent).toContain('1');
    act(() => previousButton!.click());
    expect(container!.textContent).toContain('boom');

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[aria-label="Clear captured diagnostics"]',
        )!
        .click();
    });
    expect(findButton('Before refresh')).toBeUndefined();
    expect(container!.textContent).not.toContain('fresh');
    expect(
      container!.querySelectorAll('[data-web-shell-preview-diagnostics] li'),
    ).toHaveLength(0);
    expect(container!.textContent).toContain(
      'No console warnings or runtime errors captured yet.',
    );
  });

  it('times out request diagnostics when the bridge never acknowledges', async () => {
    vi.useFakeTimers();
    try {
      await openBridge();
      const port = {
        postMessage: vi.fn(),
        close: vi.fn(),
        onmessage: null as null | ((event: { data: unknown }) => void),
      };
      vi.stubGlobal(
        'MessageChannel',
        class {
          port1 = port;
          port2 = {};
        },
      );
      const toggle = () =>
        container!.querySelector<HTMLInputElement>('input[type=checkbox]')!;
      act(() => toggle().click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(container!.textContent).toContain(
        'Request diagnostics unavailable.',
      );
      expect(port.postMessage).toHaveBeenCalledWith('stop');
      expect(port.close).toHaveBeenCalled();
      expect(port.onmessage).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards both diagnostic rounds when capture stops', async () => {
    const { contentWindow } = await openBridge();
    await dispatchBridgeMessage(
      contentWindow,
      'diagnostic-event',
      { id: '1', kind: 'console-error', message: 'boom' },
      1,
    );
    const secondWindow = await refreshPreview(2);
    await dispatchBridgeMessage(
      secondWindow,
      'diagnostic-event',
      { id: 'current', kind: 'console-error', message: 'before-stop' },
      2,
    );
    expect(findButton('Before refresh')).toBeDefined();
    expect(findButton('Console')!.textContent).toContain('1');
    act(() => findButton('Errors')!.click());
    expect(findButton('Errors')!.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      findButton('Stop capture')!.click();
    });
    expect(findButton('Stop capture')).toBeUndefined();
    expect(findButton('Console')!.textContent).not.toContain('1');

    await act(async () => {
      findButton('Console')!.click();
    });
    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55103/');
    const thirdWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(
      thirdWindow,
      'bridge-ready',
      { href: 'http://localhost:55103/' },
      3,
    );
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]'),
    ).not.toBeNull();
    expect(findButton('Before refresh')).toBeUndefined();
    expect(findButton('All')!.getAttribute('aria-pressed')).toBe('true');
    expect(container!.textContent).not.toContain('boom');
    expect(container!.textContent).not.toContain('before-stop');
    expect(
      container!.querySelectorAll('[data-web-shell-preview-diagnostics] li'),
    ).toHaveLength(0);
    await dispatchBridgeMessage(
      thirdWindow,
      'diagnostic-event',
      { id: '2', kind: 'console-warn', message: 'after-stop-warn' },
      3,
    );
    expect(container!.textContent).toContain('after-stop-warn');
  });

  it('sums error occurrences in the Console badge without counting warnings', async () => {
    const { contentWindow } = await openBridge();
    for (const [id, kind, message] of [
      ['1', 'console-error', 'boom'],
      ['2', 'console-error', 'boom'],
      ['3', 'console-warn', 'slow'],
      ['4', 'console-error', 'other'],
    ] as const) {
      await dispatchBridgeMessage(
        contentWindow,
        'diagnostic-event',
        { id, kind, message },
        1,
      );
    }
    expect(findButton('Console')!.textContent).toContain('3');
    expect(findButton('Console')!.textContent).not.toContain('4');
  });

  it('resets round and severity selection on refresh', async () => {
    const { contentWindow } = await openBridge();
    await dispatchBridgeMessage(
      contentWindow,
      'diagnostic-event',
      { id: '1', kind: 'console-error', message: 'boom' },
      1,
    );
    const secondWindow = await refreshPreview(2);
    await dispatchBridgeMessage(
      secondWindow,
      'diagnostic-event',
      { id: '2', kind: 'console-error', message: 'second' },
      2,
    );
    act(() => findButton('Errors')!.click());
    act(() => findButton('Before refresh')!.click());
    expect(findButton('Errors')!.getAttribute('aria-pressed')).toBe('true');
    expect(findButton('Before refresh')!.getAttribute('aria-pressed')).toBe(
      'true',
    );

    await refreshPreview(3);
    expect(findButton('All')!.getAttribute('aria-pressed')).toBe('true');
    expect(findButton('Current')!.getAttribute('aria-pressed')).toBe('true');
    expect(findButton('Before refresh')!.getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(container!.textContent).toContain('No new logs');
    expect(container!.textContent).not.toContain('second');
  });
});
