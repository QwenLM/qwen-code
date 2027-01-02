/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { fireEvent, screen } from '@testing-library/dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  capturePreviewFrame,
  PreviewDraftContext,
  WebPreviewCapture,
} from './WebPreviewCapture';

const iframe = document.createElement('iframe');
function setup(surface = 'browser') {
  const track = Object.assign(new EventTarget(), {
    getSettings: () => ({ displaySurface: surface }),
    stop: vi.fn(),
    cropTo: vi.fn().mockResolvedValue(undefined),
  });
  const other = Object.assign(new EventTarget(), { stop: vi.fn() });
  const stream = {
    getTracks: () => [track, other],
    getVideoTracks: () => [track],
  };
  const getDisplayMedia = vi.fn().mockResolvedValue(stream);
  const fromElement = vi.fn().mockResolvedValue('region');
  const grabFrame = vi.fn().mockResolvedValue('pixels');
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
  vi.stubGlobal('CropTarget', { fromElement });
  vi.stubGlobal(
    'ImageCapture',
    class {
      grabFrame = grabFrame;
    },
  );
  const controller = new AbortController();
  return {
    track,
    other,
    fromElement,
    grabFrame,
    getDisplayMedia,
    controller,
    stream,
    capture: () => capturePreviewFrame(iframe, controller.signal),
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function dialog() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const media = setup();
  const drawImage = vi.fn();
  const strokeRect = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    strokeRect,
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    'data:image/png;base64,AAAA',
  );
  const bitmap = { width: 100, height: 80, close: vi.fn() };
  media.grabFrame.mockResolvedValue(bitmap);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const viewport = document.createElement('div');
  const attach = vi.fn();
  const render = (active = true, geometry = '100%', revision = 0) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <PreviewDraftContext.Provider value={{ sessionKey: 'a', attach }}>
            <WebPreviewCapture
              frame={{ current: iframe }}
              active={active}
              geometry={geometry}
              viewport={{ current: viewport }}
              revision={revision}
            />
          </PreviewDraftContext.Provider>
        </I18nProvider>,
      ),
    );
  render();
  const click = async (name: RegExp | string) => {
    await act(async () => screen.getByRole('button', { name }).click());
  };
  const region = (...values: number[]) =>
    act(() => {
      values.forEach((value, i) =>
        fireEvent.change(screen.getAllByRole('spinbutton')[i]!, {
          target: { value: String(value) },
        }),
      );
    });
  return {
    ...media,
    viewport,
    bitmap,
    attach,
    render,
    drawImage,
    strokeRect,
    click,
    region,
    dispose() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it('reports isolation denial but quietly closes on picker denial', async () => {
  const d = dialog();
  try {
    const denied = new DOMException('wrong tab', 'NotAllowedError');
    d.track.cropTo.mockRejectedValue(denied);
    await d.click('Capture preview');
    await d.click(/Share this tab/);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(d.grabFrame).not.toHaveBeenCalled();
    d.getDisplayMedia.mockRejectedValue(denied);
    await d.click(/Share this tab/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Capture preview' }),
    );
  } finally {
    d.dispose();
  }
});

it('restores crop-local annotations and clamps typed bounds on the current canvas', async () => {
  const d = dialog();
  try {
    await d.click('Capture preview');
    await d.click(/Share this tab/);
    d.region(10, 20, 200, 40);
    expect(
      document.querySelector('svg rect[stroke]')?.getAttribute('width'),
    ).toBe('90');
    await d.click('Crop');
    d.region(2, 3, 95, 70);
    await d.click('Add box');
    d.render(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(d.bitmap.close).not.toHaveBeenCalled();
    d.strokeRect.mockClear();
    d.render();
    expect(d.strokeRect).toHaveBeenCalledWith(2, 3, 88, 37);
    expect(document.querySelector('canvas')?.width).toBe(90);
  } finally {
    d.dispose();
  }
});

it('measures the shared viewport after permission UI resizes it', async () => {
  const d = dialog();
  try {
    const bounds = vi
      .spyOn(iframe, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 100, 110));
    let sharedHeight = 80;
    d.grabFrame.mockImplementation(async () => {
      bounds.mockReturnValue(new DOMRect(0, 0, 100, sharedHeight));
      return { ...d.bitmap, close: vi.fn() };
    });
    d.track.stop.mockImplementation(() => {
      bounds.mockReturnValue(new DOMRect(0, 0, 100, 110));
    });
    await d.click('Capture preview');
    await d.click(/Share this tab/);
    d.region(10, 20, 40, 40);
    await d.click('Crop');
    await d.click('Set as before');
    await d.click('Compare current result');
    expect(screen.getByRole('slider')).toBeTruthy();
    sharedHeight = 90;
    await d.click('Compare current result');
    expect(screen.getByRole('status').textContent).toContain(
      'Select the region again',
    );
    expect(screen.queryByRole('slider')).toBeNull();
  } finally {
    d.dispose();
  }
});

it.each(['same', 'zoom', 'pixels', 'scroll'])(
  'recaptures a reviewed region after reload: %s',
  async (change) => {
    const d = dialog();
    try {
      await d.click('Capture preview');
      await d.click(/Share this tab/);
      d.region(12, 15, 41, 33);
      await d.click('Crop');
      await d.click('Set as before');
      if (change === 'scroll') d.viewport.scrollLeft = 400;
      d.render(true, change === 'zoom' ? '75%' : '100%', 1);
      await d.click('Capture preview');
      const next = {
        width: change === 'pixels' ? 101 : 100,
        height: 80,
        close: vi.fn(),
      };
      d.grabFrame.mockResolvedValue(next);
      expect(d.getDisplayMedia).toHaveBeenCalledOnce();
      await d.click('Compare current result');
      expect(d.getDisplayMedia).toHaveBeenCalledTimes(2);
      expect(d.attach).not.toHaveBeenCalled();
      if (change === 'same') {
        expect(d.drawImage).toHaveBeenLastCalledWith(
          next,
          12,
          15,
          41,
          33,
          0,
          0,
          41,
          33,
        );
        expect(screen.getByRole('slider')).toBeTruthy();
        expect(next.close).toHaveBeenCalledOnce();
        await d.click('Clear Before');
        expect(screen.queryByText('Compare current result')).toBeNull();
      } else {
        expect(screen.getByRole('status').textContent).toContain(
          'Select the region again',
        );
        expect(screen.getAllByRole('spinbutton')).toHaveLength(4);
        expect(screen.queryByRole('slider')).toBeNull();
      }
    } finally {
      d.dispose();
    }
  },
);

it('only samples the target after successful isolation, then releases all tracks', async () => {
  const { capture, getDisplayMedia, fromElement, track, grabFrame, other } =
    setup();
  expect(await capture()).toBe('pixels');
  expect(getDisplayMedia).toHaveBeenCalledWith({
    video: true,
    audio: false,
    preferCurrentTab: true,
  });
  expect(fromElement).toHaveBeenCalledWith(iframe);
  expect(track.cropTo).toHaveBeenCalledWith('region');
  expect(track.cropTo).toHaveBeenCalledBefore(grabFrame);
  expect(track.stop).toHaveBeenCalledOnce();
  expect(other.stop).toHaveBeenCalledOnce();
});

it.each(['monitor', 'window', 'unknown', 'browser'])(
  'does not sample an unverified %s',
  async (surface) => {
    const { capture, track, grabFrame } = setup(surface);
    track.cropTo.mockRejectedValue(new Error('wrong tab'));
    await expect(capture()).rejects.toThrow();
    expect(track.cropTo).toHaveBeenCalledTimes(surface === 'browser' ? 1 : 0);
    expect(grabFrame).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
  },
);

it('retries a transient empty rejection once on the same cropped track', async () => {
  const { capture, grabFrame, track, getDisplayMedia } = setup();
  grabFrame.mockRejectedValueOnce(undefined);
  expect(await capture()).toBe('pixels');
  expect(grabFrame).toHaveBeenCalledTimes(2);
  expect(getDisplayMedia).toHaveBeenCalledOnce();
  expect(track.cropTo).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
});

it('does not retry a failed grab after cancellation', async () => {
  const { capture, grabFrame, controller } = setup();
  grabFrame.mockImplementation(() => {
    controller.abort();
    return Promise.reject(undefined);
  });
  await expect(capture()).rejects.toThrow();
  expect(grabFrame).toHaveBeenCalledOnce();
});

it('does not access pixels after denial', async () => {
  const { capture, getDisplayMedia, grabFrame } = setup();
  getDisplayMedia.mockRejectedValue(
    new DOMException('denied', 'NotAllowedError'),
  );
  await expect(capture()).rejects.toMatchObject({ name: 'NotAllowedError' });
  expect(grabFrame).not.toHaveBeenCalled();
});

it('stops a late grant after cancellation', async () => {
  const { capture, controller, track, grabFrame } = setup();
  const result = capture();
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(grabFrame).not.toHaveBeenCalled();
});

it('releases a late bitmap when sharing ends during decode', async () => {
  const { capture, track, grabFrame } = setup();
  const close = vi.fn();
  const decoded = Promise.withResolvers<{ close: typeof close }>();
  grabFrame.mockImplementation(() => {
    queueMicrotask(() => track.dispatchEvent(new Event('ended')));
    return decoded.promise;
  });
  await expect(capture()).rejects.toThrow();
  expect(track.stop).toHaveBeenCalledOnce();
  decoded.resolve({ close });
  await decoded.promise;
  expect(close).toHaveBeenCalledOnce();
});

it('closes a frame resolved in the same turn as cancellation', async () => {
  const { capture, controller, track, grabFrame } = setup();
  const close = vi.fn();
  grabFrame.mockImplementation(() => {
    queueMicrotask(() => controller.abort());
    return Promise.resolve({ close });
  });
  await expect(capture()).rejects.toThrow();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('bounds a stalled crop', async () => {
  vi.useFakeTimers();
  const { capture, track, grabFrame } = setup();
  track.cropTo.mockReturnValue(new Promise(() => {}));
  const result = capture().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toBeInstanceOf(Error);
  expect(track.cropTo).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(grabFrame).not.toHaveBeenCalled();
});

it.each(['session', 'tab', 'dialog'])(
  'drops a pending picker on %s change',
  async (change) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { getDisplayMedia, track, stream, grabFrame } = setup();
    grabFrame.mockResolvedValue({ width: 10, height: 10, close: vi.fn() });
    const grant = Promise.withResolvers<typeof stream>();
    getDisplayMedia.mockReturnValue(grant.promise);
    const attach = vi.fn();
    const root = createRoot(
      document.body.appendChild(document.createElement('div')),
    );
    const render = (sessionKey: string) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <PreviewDraftContext.Provider
              value={{
                sessionKey: change === 'session' ? sessionKey : 'one',
                attach,
                blocked: change === 'dialog' && sessionKey === 'two',
              }}
            >
              <WebPreviewCapture
                active={change !== 'tab' || sessionKey === 'one'}
                frame={{ current: iframe }}
              />
            </PreviewDraftContext.Provider>
          </I18nProvider>,
        ),
      );
    try {
      render('one');
      act(() =>
        document
          .querySelector<HTMLButtonElement>('[aria-label="Capture preview"]')!
          .click(),
      );
      expect(getDisplayMedia).not.toHaveBeenCalled();
      act(() =>
        Array.from(document.querySelectorAll('button'))
          .find((b) => b.textContent?.includes('Share this tab'))!
          .click(),
      );
      expect(getDisplayMedia).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'cancel' }),
      );
      render('two');
      render('one');
      await act(async () => grant.resolve(stream));
      expect(document.querySelector('[role=dialog]')).toBeNull();
      expect(track.stop).toHaveBeenCalledOnce();
      expect(grabFrame).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  },
);
