// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { PREVIEW_BRIDGE_CHANNEL } from './preview-bridge';
import {
  addSelection,
  cleanupPanel,
  container,
  dispatchBridgeMessage,
  externalLinkHref,
  fakeBridgeWindow,
  findButton,
  mockBridgeFetch,
  mountedIframe,
  mountPanel,
  openBridge,
  PICKED_ELEMENT,
  renderPanel,
  renderPanelWithSelection,
  root,
  selectionSummary,
  sessions,
  unmountPanel,
} from './WebPreviewPanel.test-helpers';

afterEach(cleanupPanel);

describe('WebPreviewPanel preview flow', () => {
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
    await dispatchBridgeMessage(contentWindow, 'request-error', failure);
    expect(container!.textContent).not.toContain('502 GET');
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

  it('starts a preview bridge when Inspect is clicked, forwards picked elements and diagnostics to composer, and deletes the bridge on unmount', async () => {
    const fetchMock = mockBridgeFetch();
    const onInsertContext = vi.fn();
    await mountPanel('http://localhost:4000', onInsertContext);
    const inspectButton = findButton('Inspect')!;
    expect(inspectButton.disabled).toBe(false);
    await act(async () => inspectButton.click());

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
    expect(container!.querySelector(selectionSummary)?.textContent).toContain(
      'Submit',
    );
    await act(async () => findButton('Add to draft')!.click());
    expect(container!.querySelector(selectionSummary)).toBeNull();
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
    await act(async () => consoleButton.click());
    await act(async () => findButton('Draft fix')!.click());
    expect(onInsertContext).toHaveBeenCalledTimes(1);
    expect(onInsertContext.mock.calls[0]![0]).toContain(
      'ReferenceError: foo is not defined',
    );

    unmountPanel();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49152/api/preview-bridge/sessions/bridge-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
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
        root!.render(renderPanelWithSelection('http://localhost:4000')),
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
      expect(container!.querySelector(selectionSummary)?.textContent).toContain(
        'Submit',
      );
      expect(addSelection).not.toHaveBeenCalled();
      await act(async () => findButton('Add to draft')!.click());
      expect(addSelection).toHaveBeenCalledTimes(1);
      expect(addSelection).toHaveBeenCalledWith(
        [expect.objectContaining({ value: '#cta-btn' })],
        '',
      );
      expect(container!.querySelector(selectionSummary)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens Console on the first retry after session creation fails', async () => {
    mockBridgeFetch().mockRejectedValueOnce(new Error('preview unavailable'));
    await mountPanel('http://localhost:4000', vi.fn());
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
      await act(async () => mountedIframe().dispatchEvent(new Event('load')));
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
    await act(async () => findButton('Inspect')!.click());
    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55101/');
    await act(async () => findButton('Stop capture')!.click());

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49152/api/preview-bridge/sessions/bridge-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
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
    await act(async () => findButton('Inspect')!.click());
    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55101/');
    const contentWindow = fakeBridgeWindow();
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh preview"]',
        )!
        .click(),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49152/api/preview-bridge/sessions/bridge-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(mountedIframe().getAttribute('src')).toBe('http://localhost:55102/');
    await dispatchBridgeMessage(contentWindow, 'bridge-ready', {
      href: 'http://localhost:55102/',
    });
    expect(mountedIframe().contentWindow).toBe(contentWindow);
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      url: 'http://localhost:55102/home',
    });
    expect(container!.querySelector(selectionSummary)?.textContent).toContain(
      'Submit',
    );
  });

  it('forwards a picked element only while inspection is active', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(container!.querySelectorAll(selectionSummary)).toHaveLength(1);
    await dispatchBridgeMessage(contentWindow, 'inspect-mode-changed', {
      enabled: false,
    });
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    await dispatchBridgeMessage(
      contentWindow,
      'element-picked',
      PICKED_ELEMENT,
    );
    expect(container!.querySelectorAll(selectionSummary)).toHaveLength(1);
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
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    const details = container!.querySelectorAll<HTMLDetailsElement>(
      '[data-web-shell-preview-selection] details',
    );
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
    expect(container!.querySelector(selectionSummary)!.textContent).toContain(
      'Other',
    );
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
    await act(async () => findButton('Add to draft')!.click());
    expect(addSelection).toHaveBeenLastCalledWith(
      [expect.objectContaining({ value: '#other' })],
      'Make it green',
    );
    expect(container!.querySelector('textarea')).toBeNull();
  });

  it('stops at capacity and drops pending picks on refresh', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');
    for (let i = 0; i < 11; i++) {
      await dispatchBridgeMessage(
        contentWindow,
        'element-picked',
        PICKED_ELEMENT,
      );
    }
    expect(container!.querySelectorAll(selectionSummary)).toHaveLength(10);
    expect(findButton('Inspect')!.disabled).toBe(true);
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
        .click(),
    );
    expect(container!.querySelector(selectionSummary)).toBeNull();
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
    expect(container!.querySelector(selectionSummary)).toBeNull();
  });

  it('cancels inspection on Escape pressed while the host holds focus', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');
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
    expect(container!.querySelector(selectionSummary)).toBeNull();
  });

  it('drops bridge messages whose payload does not match the declared shape', async () => {
    const { onInsertContext, contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(contentWindow, 'element-picked', {
      ...PICKED_ELEMENT,
      bounds: { x: 1, y: 2 },
    });
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(container!.querySelector(selectionSummary)).toBeNull();
  });

  it('points Open externally back at the direct target after Stop capture', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'http://localhost:55101/settings',
    });
    expect(externalLinkHref()).toBe('http://localhost:4000/settings');
    await act(async () => findButton('Stop capture')!.click());
    expect(externalLinkHref()).toBe('http://localhost:4000/');
  });

  it('keeps a page-forged non-http href out of the Open externally link', async () => {
    const { contentWindow } = await openBridge('Inspect');
    await dispatchBridgeMessage(contentWindow, 'navigation-changed', {
      href: 'javascript:alert(1)',
    });
    expect(externalLinkHref()).toBe('http://localhost:4000/');
  });

  it('only replays validated bridge routes and keeps drafts separate', async () => {
    const { contentWindow } = await openBridge('Console');
    const input = container!.querySelector('input')!;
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
    await act(async () => findButton('Console')!.click());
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
});
