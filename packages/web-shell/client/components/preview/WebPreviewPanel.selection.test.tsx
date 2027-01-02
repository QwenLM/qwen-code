/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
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

let root: Root | undefined;
let container: HTMLDivElement | undefined;

const addSelection = vi.fn<AddPreviewSelection>(() => true);

type PanelRenderOptions = {
  language?: 'en' | 'ar';
  selectionScope?: string;
  canAddSelection?: boolean;
};

function renderPanel(
  url: string,
  onInsertContext?: (text: string) => void,
  options: PanelRenderOptions = {},
) {
  const canAddSelection = options.canAddSelection ?? Boolean(onInsertContext);
  return (
    <I18nProvider language={options.language ?? 'en'}>
      <WebPreviewPanel
        state={{ url, viewport: 'desktop' }}
        onChange={() => {}}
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

function fakeBridgeWindow() {
  const contentWindow = { postMessage: vi.fn() };
  Object.defineProperty(container!.querySelector('iframe')!, 'contentWindow', {
    value: contentWindow,
    configurable: true,
  });
  return contentWindow;
}

async function openBridge(button: 'Inspect' | 'Console') {
  mockBridgeFetch();
  const onInsertContext = vi.fn();
  await mountPanel('http://localhost:4000', onInsertContext);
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

describe('WebPreviewPanel selection review', () => {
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

  it('deduplicates the same route selector after bounds change and preserves the open review row', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    const details = container!.querySelector('details')!;
    details.open = true;
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      bounds: { x: 50, y: 60, width: 80, height: 32 },
    });
    expect(container!.querySelectorAll('summary')).toHaveLength(1);
    expect(container!.querySelector('details')).toBe(details);
    expect(details.open).toBe(true);
    expect(container!.textContent).toContain('1/10');
    await act(async () => findButton('Add to draft')!.click());
    expect(addSelection).toHaveBeenCalledTimes(1);
    expect(addSelection.mock.calls[0]![0]).toHaveLength(1);
    expect(addSelection.mock.calls[0]![0][0]!.serialized).toContain(
      'bounds=50,60 80x32',
    );
    expect(addSelection.mock.calls[0]![0][0]!.serialized).not.toContain(
      'bounds=1,2 80x32',
    );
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
    const addButton = findButton('Add to draft')!;
    expect(addButton.disabled).toBe(true);
    const describedBy = addButton.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'Preview elements cannot be added to this draft right now.',
    );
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

  it('auto-dismisses and re-announces blocked Add notices', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    vi.useFakeTimers();
    try {
      act(() => {
        addSelection.mockReturnValue(false);
      });
      await act(async () => findButton('Add to draft')!.click());
      const firstAlert = container!.querySelector('[role="alert"]');
      expect(firstAlert?.textContent).toBe(
        'Preview elements cannot be added to this draft right now.',
      );
      await act(async () => findButton('Add to draft')!.click());
      const secondAlert = container!.querySelector('[role="alert"]');
      expect(secondAlert).not.toBeNull();
      expect(secondAlert).not.toBe(firstAlert);
      await act(async () => {
        vi.advanceTimersByTime(4000);
      });
      expect(container!.querySelector('[role="alert"]')).toBeNull();
    } finally {
      addSelection.mockReturnValue(true);
      vi.useRealTimers();
    }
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
      'Preview elements cannot be added to this draft right now.',
    );
    await act(async () => findButton('Add to draft')!.click());
    expect(addSelection).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({
          kind: 'preview-selection',
          value: '#other',
          metadata: { previewUrl: 'http://localhost:4000/home' },
        }),
      ],
      'Make it green',
    );
    expect(container!.querySelector('textarea')).toBeNull();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows a draft-full message when the composer rejects the batch at capacity', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    addSelection.mockReturnValueOnce('draft-full');
    await act(async () => findButton('Add to draft')!.click());
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
      'This draft is full: remove a preview element before adding more.',
    );
    expect(container!.querySelectorAll('summary')).toHaveLength(1);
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
});
