// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  cleanupPanel,
  container,
  createPanelRoot,
  findButton,
  mountedIframe,
  mountPanel,
  renderPanel,
  renderPanelWithViewport,
  root,
  unmountPanel,
} from './WebPreviewPanel.test-helpers';
import type { TauriWindow } from './WebPreviewPanel.test-helpers';

afterEach(cleanupPanel);

describe('WebPreviewPanel', () => {
  it('resizes the same iframe and clips only its scaled footprint', async () => {
    createPanelRoot();
    const url = 'http://localhost:4000';
    await act(async () => root!.render(renderPanel(url)));
    const frame = container.querySelector('iframe')!;
    const src = frame.srcdoc;
    await act(async () =>
      root!.render(
        renderPanelWithViewport(url, {
          width: 1280,
          height: 720,
          zoom: 75,
        }),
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

  it('mounts the preview iframe immediately outside the desktop shell', async () => {
    await mountPanel('http://localhost:4000');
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

    createPanelRoot();
    await act(async () => root!.render(renderPanel('http://localhost:4000')));
    expect(invoke).toHaveBeenCalledTimes(1);
    const [firstCommand, firstArgs] = invoke.mock.calls[0]!;
    expect(firstCommand).toBe('set_web_preview_origin');
    expect(firstArgs).toEqual({
      id: expect.any(String),
      url: 'http://localhost:4000/',
    });
    const panelId = (firstArgs as { id: string }).id;
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () =>
      root!.render(renderPanel('http://localhost:5173/app')),
    );
    expect(invoke).toHaveBeenNthCalledWith(2, 'set_web_preview_origin', {
      id: panelId,
      url: 'http://localhost:5173/app',
    });
    await act(async () => resolveFirst());
    expect(container.querySelector('iframe')).toBeNull();
    await act(async () => resolveSecond());
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain(
      'http://localhost:5173/app',
    );

    unmountPanel();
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

    createPanelRoot();
    await act(async () => root!.render(renderPanel('http://localhost:4000')));
    await act(async () => settled[0]!());
    expect(container.querySelector('iframe')).not.toBeNull();
    await act(async () =>
      root!.render(renderPanel('http://localhost:5173/app')),
    );
    expect(container.querySelector('iframe')).toBeNull();
    await act(async () => root!.render(renderPanel('http://localhost:4000')));
    expect(container.querySelector('iframe')).toBeNull();
    await act(async () => settled[2]!());
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });

  it('falls back to mounting the iframe if the desktop shell rejects set_web_preview_origin', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error('unknown command set_web_preview_origin'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };

    await mountPanel('http://localhost:4000');
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('srcdoc')).toContain('http://localhost:4000/');
  });

  it('disables Inspect for non-loopback preview URLs', async () => {
    await mountPanel('https://example.com/docs', vi.fn());
    expect(findButton('Inspect')!.disabled).toBe(true);
  });

  it('folds secondary guidance without hiding reload warnings or replacing the frame', async () => {
    await mountPanel('http://localhost:4000', vi.fn());
    const frame = mountedIframe();
    const details = container!.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('Initial address');
    expect(details.textContent).not.toContain('First use of Inspect');
    expect(container!.textContent).toContain('First use of Inspect');
    expect(
      container!.querySelector('button[aria-label="Viewport"]'),
    ).not.toBeNull();
    expect(findButton('Inspect')!.getAttribute('aria-pressed')).toBe('false');
    details.querySelector('summary')!.click();
    expect(details.open).toBe(true);
    expect(mountedIframe()).toBe(frame);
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
      expect(
        container!.querySelector('[role="status"]')!.textContent,
      ).toContain('Blank page?');
      expect(container!.textContent!.match(/Blank page\?/g)).toHaveLength(1);
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      await act(async () =>
        container!
          .querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!
          .click(),
      );
      const status = container!.querySelector('[role="status"]')!;
      expect(status.textContent).toContain('Loading preview');
      document.removeEventListener('load', holdLoad, true);
      await act(async () => mountedIframe().dispatchEvent(new Event('load')));
      expect(container!.querySelector('[role="status"]')).toBe(status);
      expect(status.textContent).toContain('Blank page?');
      const details = container!.querySelector('details')!;
      expect(details.open).toBe(false);
      expect(details.textContent).not.toContain('Blank page?');
      expect(container!.querySelector('[role="alert"]')).toBeNull();
    } finally {
      document.removeEventListener('load', holdLoad, true);
      vi.useRealTimers();
    }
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
});
