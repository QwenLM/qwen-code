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
import { PreviewDraftContext } from './WebPreviewCapture';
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
let sessions = 0;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

function findButton(label: string) {
  return Array.from(container!.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(label),
  );
}

async function mountPanel() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <WebPreviewPanel
          state={{ url: 'http://localhost:4000/', viewport: 'desktop' }}
          onChange={() => {}}
          onAddSelection={() => true}
          onInsertContext={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

function fakeBridgeWindow() {
  const contentWindow = { postMessage: vi.fn() };
  Object.defineProperty(container!.querySelector('iframe')!, 'contentWindow', {
    value: contentWindow,
    configurable: true,
  });
  return contentWindow;
}

function sessionFor(id: number) {
  const port = 55100 + id;
  return {
    origin: `http://localhost:${port}`,
    nonce: `nonce-${id}`,
  };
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

function lastTargetUrl(fetchMock: ReturnType<typeof vi.fn>) {
  const post = fetchMock.mock.calls
    .filter(
      ([input, init]) =>
        String(input).endsWith('/api/preview-bridge/sessions') &&
        (init as RequestInit | undefined)?.method === 'POST',
    )
    .at(-1);
  return JSON.parse((post![1] as RequestInit).body as string)
    .targetUrl as string;
}

async function finishReplay(contentWindow: unknown, route: string) {
  const session = sessionFor(sessions);
  const target = new URL(route);
  await dispatchBridgeMessage(
    contentWindow,
    'bridge-ready',
    {
      href: `${session.origin}${target.pathname}${target.search}${target.hash}`,
    },
    session,
  );
}

describe('WebPreviewPanel comparison lifetime', () => {
  const trigger = () =>
    container!.querySelector<HTMLButtonElement>(
      '[aria-label="Capture preview"]',
    );
  const before = () => document.querySelector('img[alt="Before"]');
  const refresh = () =>
    container!
      .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
      .click();

  async function renderPreview(
    selectionScope = 'one',
    url = 'http://localhost:4000/',
  ) {
    if (!root) {
      container = document.body.appendChild(document.createElement('div'));
      root = createRoot(container);
    }
    await act(async () =>
      root!.render(
        <I18nProvider language="en">
          <PreviewDraftContext.Provider
            value={{ sessionKey: 'session', attach: vi.fn() }}
          >
            <WebPreviewPanel
              state={{ url, viewport: 'desktop' }}
              selectionScope={selectionScope}
              onAddSelection={() => true}
              onChange={() => {}}
            />
          </PreviewDraftContext.Provider>
        </I18nProvider>,
      ),
    );
  }

  function mockCapture() {
    const track = Object.assign(new EventTarget(), {
      getSettings: () => ({ displaySurface: 'browser' }),
      stop: vi.fn(),
      cropTo: vi.fn().mockResolvedValue(undefined),
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia: async () => ({
          getVideoTracks: () => [track],
          getTracks: () => [track],
        }),
      },
    });
    const fromElement = vi.fn().mockResolvedValue('region');
    vi.stubGlobal('CropTarget', { fromElement });
    vi.stubGlobal(
      'ImageCapture',
      class {
        async grabFrame() {
          return { width: 100, height: 100, close: vi.fn() };
        }
      },
    );
    vi.spyOn(
      HTMLIFrameElement.prototype,
      'getBoundingClientRect',
    ).mockReturnValue(new DOMRect(0, 0, 100, 100));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
      'data:image/png;base64,AAAA',
    );
    return fromElement;
  }

  async function clickDialog(label: string) {
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
      )
        .find((button) => button.textContent === label)!
        .click(),
    );
  }

  async function saveBefore() {
    await act(async () => trigger()!.click());
    await clickDialog('Share this tab for one frame');
    const fields = document.querySelectorAll<HTMLInputElement>(
      '[role=dialog] input[type=number]',
    );
    act(() => {
      for (const input of [fields[2], fields[3]]) {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, '80');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await clickDialog('Crop');
    await clickDialog('Set as before');
    expect(before()).not.toBeNull();
    await clickDialog('cancel');
  }

  it('crops the direct preview iframe and keeps Before across refresh only within its URL and scope', async () => {
    const fromElement = mockCapture();
    await renderPreview();
    const frame = container!.querySelector('iframe')!;
    expect(frame.srcdoc).toContain('http://localhost:4000/');
    await saveBefore();
    expect(fromElement.mock.calls[0][0]).toBe(frame);
    await act(async () => refresh());
    expect(container!.querySelector('iframe')).not.toBe(frame);
    await act(async () => trigger()!.click());
    expect(before()).not.toBeNull();
    await renderPreview('two');
    await act(async () => trigger()!.click());
    expect(before()).toBeNull();
    await clickDialog('cancel');
    await saveBefore();
    await renderPreview('two', 'http://localhost:4000/other');
    await act(async () => trigger()!.click());
    expect(before()).toBeNull();
  });

  it('dismisses the capture dialog before cancelling inspection', async () => {
    mockBridgeFetch();
    await renderPreview();
    await act(async () => findButton('Inspect')!.click());
    await finishReplay(fakeBridgeWindow(), 'http://localhost:4000/');
    await act(async () => trigger()!.click());
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    const dialog = document.querySelector('[role=dialog]')!;
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps Before through bridge recreation but clears it across modes and reported routes', async () => {
    mockCapture();
    mockBridgeFetch();
    await renderPreview();
    await saveBefore();
    await act(async () => findButton('Console')!.click());
    await finishReplay(fakeBridgeWindow(), 'http://localhost:4000/');
    await act(async () => trigger()!.click());
    expect(before()).toBeNull();
    await clickDialog('cancel');
    await saveBefore();
    act(refresh);
    expect(container!.querySelector('iframe')).toBeNull();
    expect(trigger()).toBeNull();
    await act(async () => {});
    const source = fakeBridgeWindow();
    await finishReplay(source, 'http://localhost:4000/');
    await act(async () => trigger()!.click());
    expect(before()).not.toBeNull();
    await dispatchBridgeMessage(
      source,
      'navigation-changed',
      { href: 'http://localhost:55102/settings' },
      sessionFor(2),
    );
    await act(async () => trigger()!.click());
    expect(before()).toBeNull();
  });
});

describe('WebPreviewPanel route recovery', () => {
  it('keeps tracked routes across capture failure for retry but resets on Stop', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = mockBridgeFetch();
      await mountPanel();
      await act(async () => findButton('Inspect')!.click());
      let contentWindow = fakeBridgeWindow();
      await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
        href: 'http://localhost:55101/',
      });
      await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
        href: 'http://localhost:55101/settings',
      });
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
          .click();
      });
      expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/settings');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(container!.textContent).toContain('Could not start');
      expect(container!.querySelector('input')!.value).toBe(
        'http://localhost:4000/',
      );
      await act(async () => findButton('Retry capture')!.click());
      expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/settings');
      contentWindow = fakeBridgeWindow();
      await finishReplay(contentWindow, 'http://localhost:4000/settings');
      expect(container!.querySelector('input')!.value).toBe(
        'http://localhost:4000/settings',
      );
      const session = sessionFor(sessions);
      await dispatchBridgeMessage(
        contentWindow,
        'navigation-changed',
        { href: `${session.origin}/later` },
        session,
      );
      await act(async () => {
        container!.querySelector('iframe')!.dispatchEvent(new Event('load'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await act(async () => findButton('Retry capture')!.click());
      expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/later');
      await act(async () => findButton('Stop capture')!.click());
      await act(async () => findButton('Inspect')!.click());
      expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries the capture mode selected while the bridge was connecting', async () => {
    vi.useFakeTimers();
    try {
      mockBridgeFetch().mockImplementationOnce(() => new Promise(() => {}));
      await mountPanel();
      await act(async () => findButton('Console')!.click());
      await act(async () => findButton('Inspect')!.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await act(async () => findButton('Retry capture')!.click());
      await finishReplay(fakeBridgeWindow(), 'http://localhost:4000/');
      expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
      expect(findButton('Console')!.getAttribute('aria-pressed')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries Console mode when it was selected while Inspect was connecting', async () => {
    vi.useFakeTimers();
    try {
      mockBridgeFetch().mockImplementationOnce(() => new Promise(() => {}));
      await mountPanel();
      await act(async () => findButton('Inspect')!.click());
      await act(async () => findButton('Console')!.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await act(async () => findButton('Retry capture')!.click());
      await finishReplay(fakeBridgeWindow(), 'http://localhost:4000/');
      expect(findButton('Console')!.getAttribute('aria-pressed')).toBe('true');
      expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
      expect(
        container!.querySelector('[data-web-shell-preview-diagnostics]'),
      ).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes the latest reported route while the replayed document is loading', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    let contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    for (const route of ['a', 'b']) {
      await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
        href: `http://localhost:55101/${route}`,
      });
    }
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>(
          '[aria-label="Reload previous preview address"]',
        )!
        .click(),
    );
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/a');
    contentWindow = fakeBridgeWindow();
    await finishReplay(contentWindow, 'http://localhost:4000/a');
    const session = sessionFor(sessions);
    await dispatchBridgeMessage(
      contentWindow,
      'navigation-changed',
      { href: `${session.origin}/c` },
      session,
    );
    await act(async () => {
      container!.querySelector('iframe')!.dispatchEvent(new Event('load'));
    });
    expect(container!.querySelector('input')!.value).toBe(
      'http://localhost:4000/c',
    );
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
        .click(),
    );
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/c');
  });

  it('clears diagnostics on Stop and when replaying a different route', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    let contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    await dispatchBridgeMessage(contentWindow, 'diagnostic-event', {
      id: 'd-1',
      kind: 'console-error',
      message: 'page-A',
    });
    expect(findButton('Console')!.textContent).toContain('1');
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]')!
        .textContent,
    ).toContain('page-A');

    await act(async () => findButton('Stop capture')!.click());
    await act(async () => findButton('Console')!.click());
    contentWindow = fakeBridgeWindow();
    await finishReplay(contentWindow, 'http://localhost:4000/');
    expect(findButton('Console')!.textContent).not.toContain('1');
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]')!
        .textContent,
    ).not.toContain('page-A');

    const session = sessionFor(sessions);
    await dispatchBridgeMessage(
      contentWindow,
      'navigation-changed',
      { href: `${session.origin}/settings` },
      session,
    );
    await dispatchBridgeMessage(
      contentWindow,
      'diagnostic-event',
      { id: 'd-2', kind: 'console-error', message: 'page-B' },
      session,
    );
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]')!
        .textContent,
    ).toContain('page-B');
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/');
    act(() => findButton('Warnings')!.click());
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>(
          '[aria-label="Reload previous preview address"]',
        )!
        .click(),
    );
    contentWindow = fakeBridgeWindow();
    await finishReplay(contentWindow, 'http://localhost:4000/');
    expect(
      container!.querySelector('[data-web-shell-preview-diagnostics]')!
        .textContent,
    ).not.toContain('page-B');
    expect(findButton('Console')!.textContent).not.toContain('1');
    expect(findButton('Before refresh')).toBeUndefined();
    expect(findButton('Current')).toBeUndefined();
    expect(findButton('All')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('clears route diagnostics when the original entry is submitted manually', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    const frame = fakeBridgeWindow();
    const input = container!.querySelector('input')!;
    const entry = input.value;
    await finishReplay(frame, entry);
    input.focus();
    await dispatchBridgeMessage(frame, 'navigation-changed', {
      href: 'http://localhost:55101/settings',
    });
    expect(input.value).toBe(`${entry}settings`);
    expect(document.activeElement).toBe(input);
    await dispatchBridgeMessage(frame, 'diagnostic-event', {
      id: 'settings',
      kind: 'console-error',
      message: 'settings-only-error',
    });
    expect(container!.textContent).toContain('settings-only-error');
    expect(findButton('Draft fix')).toBeDefined();

    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, entry);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => findButton('Open')!.click());
    expect(sessions).toBe(2);
    expect(lastTargetUrl(fetchMock)).toBe(entry);
    await finishReplay(fakeBridgeWindow(), entry);
    expect(container!.textContent).toContain(
      'No console warnings or runtime errors',
    );
    expect(findButton('Before refresh')).toBeUndefined();
    expect(container!.textContent).not.toContain('settings-only-error');
    expect(findButton('Draft fix')).toBeUndefined();
  });

  it('truncates forward routes after going back and reporting a new route', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    let contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    for (const route of ['b', 'c']) {
      await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
        href: `http://localhost:55101/${route}`,
      });
    }
    const previous = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Reload previous preview address"]',
    )!;
    previous.focus();
    await act(async () => previous.click());
    expect(previous.isConnected).toBe(true);
    expect(document.activeElement).toBe(previous);
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/b');
    contentWindow = fakeBridgeWindow();
    await finishReplay(contentWindow, 'http://localhost:4000/b');
    const next = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Reload next preview address"]',
    )!;
    next.focus();
    const session = sessionFor(sessions);
    await dispatchBridgeMessage(
      contentWindow,
      'navigation-changed',
      { href: `${session.origin}/d` },
      session,
    );
    expect(next.disabled).toBe(true);
    expect(document.activeElement).toBe(previous);
    await act(async () => previous.click());
    contentWindow = fakeBridgeWindow();
    await finishReplay(contentWindow, 'http://localhost:4000/b');
    expect(next.disabled).toBe(false);
    next.focus();
    const input = container!.querySelector('input')!;
    input.focus();
    await act(async () => next.click());
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/d');
    expect(document.activeElement).toBe(input);
  });

  it('steps through routes and keeps arrow focus while a replay is loading', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    let contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    for (const route of ['a', 'b']) {
      await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
        href: `http://localhost:55101/${route}`,
      });
    }
    const previous = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Reload previous preview address"]',
    )!;
    previous.focus();
    await act(async () => previous.click());
    expect(previous.isConnected).toBe(true);
    expect(document.activeElement).toBe(previous);
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/a');
    await act(async () => previous.click());
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/');
    contentWindow = fakeBridgeWindow();
    await finishReplay(contentWindow, 'http://localhost:4000/');
    const next = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Reload next preview address"]',
    )!;
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);
    await act(async () => next.click());
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/a');
    expect(document.activeElement).toBe(next);
    await act(async () => next.click());
    expect(lastTargetUrl(fetchMock)).toBe('http://localhost:4000/b');
    expect(document.activeElement).toBe(previous);
  });

  it('ignores route reports that arrive before bridge-ready', async () => {
    mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    const contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'http://localhost:55101/premature',
    });
    expect(container!.querySelector('input')!.value).toBe(
      'http://localhost:4000/',
    );
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/ready',
    });
    expect(container!.querySelector('input')!.value).toBe(
      'http://localhost:4000/ready',
    );
    expect(
      container!.querySelector(
        '[aria-label="Reload previous preview address"]',
      ),
    ).toBeNull();
    expect(
      container!.querySelector('[aria-label="Reload next preview address"]'),
    ).toBeNull();
  });

  it('keeps inspection armed when a closer document-capture handler consumes Escape', async () => {
    mockBridgeFetch();
    let preventedBeforeDocumentHandler = false;
    const observeEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        preventedBeforeDocumentHandler = event.defaultPrevented;
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', observeEscape, true);
    try {
      await mountPanel();
      await act(async () => findButton('Console')!.click());
      const contentWindow = fakeBridgeWindow();
      await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
        href: 'http://localhost:55101/',
      });
      await act(async () => findButton('Inspect')!.click());
      expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        document.body.dispatchEvent(event);
      });
      expect(preventedBeforeDocumentHandler).toBe(false);
      expect(event.defaultPrevented).toBe(true);
      expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    } finally {
      document.removeEventListener('keydown', observeEscape, true);
    }
  });

  it('ignores composing IME Escape in the host listener without a draft', async () => {
    mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    const contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    await act(async () => findButton('Inspect')!.click());
    const input = container!.querySelector('input')!;
    expect(input.dataset.webPreviewDraft).toBe('false');
    for (const keyCode of [undefined, 229]) {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: keyCode === undefined,
        bubbles: true,
        cancelable: true,
      });
      if (keyCode !== undefined) {
        Object.defineProperty(event, 'keyCode', { value: keyCode });
      }
      await act(async () => {
        input.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('true');
    }
  });

  it('clears the capture failure alert when refreshing the direct fallback', async () => {
    vi.useFakeTimers();
    try {
      mockBridgeFetch();
      await mountPanel();
      await act(async () => findButton('Console')!.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
        'Could not start',
      );
      expect(findButton('Retry capture')).toBeDefined();
      const frameBefore = container!.querySelector('iframe');
      expect(frameBefore).not.toBeNull();
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
          .click();
      });
      expect(container!.querySelector('iframe')).not.toBe(frameBefore);
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(findButton('Retry capture')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps tracked routes at 50 entries', async () => {
    const fetchMock = mockBridgeFetch();
    await mountPanel();
    await act(async () => findButton('Console')!.click());
    let contentWindow = fakeBridgeWindow();
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55101/',
    });
    for (let index = 1; index <= 51; index += 1) {
      await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
        href: `http://localhost:55101/r${index}`,
      });
    }
    for (let step = 0; step < 49; step += 1) {
      const previous = container!.querySelector<HTMLButtonElement>(
        '[aria-label="Reload previous preview address"]',
      )!;
      expect(previous.disabled).toBe(false);
      await act(async () => previous.click());
      const expectedRoute = `http://localhost:4000/r${50 - step}`;
      expect(lastTargetUrl(fetchMock)).toBe(expectedRoute);
      contentWindow = fakeBridgeWindow();
      await finishReplay(contentWindow, expectedRoute);
    }
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[aria-label="Reload previous preview address"]',
      )!.disabled,
    ).toBe(true);
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[aria-label="Reload next preview address"]',
      )!.disabled,
    ).toBe(false);
  });
});
