/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { PreviewDraftContext, WebPreviewCapture } from './WebPreviewCapture';
import { WebPreviewComparison } from './WebPreviewComparison';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([undefined, true])(
  'distinguishes the mode toggle from the divider with initialSlider=%s',
  (initialSlider) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    const before = { src: 'before.png', width: 10, height: 10 };
    const after = { ...before, src: 'after.png' };
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebPreviewComparison
              images={{ before, after }}
              clear={vi.fn()}
              initialSlider={initialSlider}
            />
          </I18nProvider>,
        );
      });
      const toggle = container.querySelector<HTMLInputElement>(
        'input[type=checkbox]',
      )!;
      expect(toggle.labels?.[0]?.textContent).toBe('Comparison slider');
      expect(toggle.checked).toBe(initialSlider ?? false);
      if (!initialSlider) {
        expect(container.querySelector('input[type=range]')).toBeNull();
        act(() => toggle.click());
      }
      expect(
        container
          .querySelector('input[type=range]')
          ?.getAttribute('aria-label'),
      ).toBe('Comparison divider position');
      act(() => toggle.click());
      expect(container.querySelector('input[type=range]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  },
);

it.each(['session', 'workspace', 'target', 'unmount'])(
  'drops a reviewed capture on %s change',
  async (change) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const frame = { current: document.createElement('iframe') };
    const close = vi.fn();
    const stop = vi.fn();
    const track = Object.assign(new EventTarget(), {
      stop,
      getSettings: () => ({ displaySurface: 'browser' }),
      cropTo: vi.fn(),
    });
    const getDisplayMedia = vi.fn().mockResolvedValue({
      getVideoTracks: () => [track],
      getTracks: () => [track],
    });
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
    vi.stubGlobal('CropTarget', { fromElement: vi.fn() });
    vi.stubGlobal(
      'ImageCapture',
      class {
        async grabFrame() {
          return { width: 20, height: 20, close };
        }
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      fill: vi.fn(),
      strokeRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
      'data:image/png;base64,AAAA',
    );
    const attach = vi.fn();
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const render = (sessionKey = 'a\0one', target = 'url') =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <PreviewDraftContext.Provider value={{ sessionKey, attach }}>
              <WebPreviewCapture key={target} frame={frame} />
            </PreviewDraftContext.Provider>
          </I18nProvider>,
        ),
      );
    const click = async (label: string) =>
      act(async () => {
        Array.from(document.querySelectorAll('button'))
          .find((b) =>
            (b.getAttribute('aria-label') ?? b.textContent)?.startsWith(label),
          )!
          .click();
      });
    try {
      render();
      await click('Capture preview');
      expect(getDisplayMedia).not.toHaveBeenCalled();
      await click('Share this tab');
      expect(stop).toHaveBeenCalledOnce();
      expect(document.body.textContent).not.toContain('Set as before');
      const inputs =
        document.querySelectorAll<HTMLInputElement>('input[type=number]');
      for (const input of [inputs[2]!, inputs[3]!])
        act(() => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )!.set!.call(input, '10');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      await click('Crop');
      await click('Set as before');
      expect(close).toHaveBeenCalledOnce();
      expect(
        document.querySelector('img[alt=Before]')?.getAttribute('src'),
      ).toBe('data:image/png;base64,AAAA');
      if (change === 'unmount') act(() => root.render(null));
      render(
        change === 'session'
          ? 'a\0two'
          : change === 'workspace'
            ? 'b\0one'
            : 'a\0one',
        change === 'target' ? 'other' : 'url',
      );
      await click('Capture preview');
      expect(document.querySelector('input[type=file]')).not.toBeNull();
      expect(document.querySelector('img')).toBeNull();
      expect(getDisplayMedia).toHaveBeenCalledOnce();
      expect(attach).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  },
);
