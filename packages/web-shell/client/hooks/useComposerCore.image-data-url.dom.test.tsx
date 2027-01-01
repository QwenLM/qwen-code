// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';
import type { UseComposerCoreReturn } from './useComposerCore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=';
const url = 'data:image/png;base64,' + png;

afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  vi.unstubAllGlobals();
});

async function mount(mode = 'desktop') {
  let composer!: UseComposerCoreReturn;
  const onSubmit = vi.fn(() => true);
  const onNotice = vi.fn();
  const view = await mountComposerHarness({
    coarse: mode !== 'desktop',
    expanded: mode === 'expanded',
    onSubmit,
    onImageIngestionNotice: onNotice,
    onComposer: (next) => {
      composer = next;
    },
  });
  const editor =
    mode === 'desktop'
      ? view.getCodeMirrorContent()
      : mode === 'expanded'
        ? view.getExpandedTextarea()
        : view.getTextarea();
  return {
    get composer() {
      return composer;
    },
    onSubmit,
    onNotice,
    async paste(text: string, files: File[] = []) {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files,
          items: [],
          types: ['text/plain'],
          getData: (type: string) => (type === 'text/plain' ? text : ''),
        },
      });
      act(() => editor.dispatchEvent(event));
      await vi.waitFor(async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(composer.pendingImageBatchCount).toBe(0);
      });
      return event;
    },
  };
}

it.each(['desktop', 'mobile', 'expanded'])(
  'submits a pasted data URL as one image on %s',
  async (mode) => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ close }));
    const view = await mount(mode);
    const data = mode === 'desktop' ? btoa(atob(png) + 'a'.repeat(86000)) : png;
    await view.paste('data:image/png;base64,' + data);
    expect(view.composer.pastedFiles).toEqual([]);
    expect(view.composer.getText()).toBe('');
    expect(close).toHaveBeenCalledOnce();
    act(() => view.composer.submitText());
    expect(view.onSubmit).toHaveBeenCalledOnce();
    expect(view.onSubmit.mock.calls[0]?.slice(0, 3)).toEqual([
      '',
      [{ data, media_type: 'image/png' }],
      undefined,
    ]);
  },
);

it('prefers a single file and never appends the data URL', async () => {
  const view = await mount();
  await view.paste(url, [
    new File(['file'], 'copy.png', { type: 'image/png' }),
  ]);
  expect(view.composer.pastedImages).toEqual([
    { data: btoa('file'), media_type: 'image/png' },
  ]);
  expect(view.composer.getText()).toBe('');
});

it('keeps a replacement selection and command arguments editable', async () => {
  const view = await mount();
  act(() => {
    view.composer.setText('replace me');
    view.composer.viewRef.current!.dispatch({
      selection: { anchor: 0, head: 10 },
    });
  });
  await view.paste(url);
  expect(view.composer.getText()).toBe(url);
  act(() => {
    view.composer.setText('/fork ');
    view.composer.viewRef.current!.dispatch({ selection: { anchor: 6 } });
  });
  await view.paste(url);
  expect(view.composer.getText()).toBe('/fork ' + url);
  expect(view.composer.pastedImages).toEqual([]);
  expect(view.onNotice).not.toHaveBeenCalled();
});

it('reports an unreadable image without changing the draft', async () => {
  vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error()));
  const view = await mount();
  act(() => view.composer.setText('check this'));
  await view.paste(url);
  expect(view.composer.getText()).toBe('check this');
  expect(view.composer.pastedImages).toEqual([]);
  expect(view.composer.pastedFiles).toEqual([]);
  expect(view.onNotice).toHaveBeenCalledWith(
    'error',
    '1 file(s) could not be read.',
  );
});
