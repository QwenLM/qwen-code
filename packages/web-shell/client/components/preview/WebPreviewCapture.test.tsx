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
});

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
