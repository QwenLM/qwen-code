/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { atob as nodeAtob, Blob as NodeBlob } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleNativeDownload, saveBlob } from './saveBlob.js';
import { installBridge, type Reply } from '../test/download-bridge';

describe('saveBlob', () => {
  afterEach(() => {
    delete (window as { qwenAndroidDownloadV1?: unknown })
      .qwenAndroidDownloadV1;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('isolates browser download clicks and defers object-URL cleanup', async () => {
    vi.useFakeTimers();
    const create = vi.fn().mockReturnValue('blob:export');
    const revoke = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
    const clicked: HTMLAnchorElement[] = [];
    const hostClick = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener('click', hostClick);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
      expect(this.isConnected).toBe(true);
      expect(
        this.dispatchEvent(
          new Event('click', { bubbles: true, cancelable: true }),
        ),
      ).toBe(true);
    });
    const blob = new Blob(['export']);
    try {
      await saveBlob(blob, 'session.html');
      expect(create).toHaveBeenCalledWith(blob);
      expect(clicked).toHaveLength(1);
      expect(clicked[0]?.download).toBe('session.html');
      expect(clicked[0]?.href).toBe('blob:export');
      expect(clicked[0]?.isConnected).toBe(false);
      expect(hostClick).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
      vi.advanceTimersByTime(999);
      expect(revoke).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:export');
    } finally {
      window.removeEventListener('click', hostClick);
    }
  });

  it('keeps standalone transcript saving browser-only even when a bridge is present', async () => {
    vi.stubEnv('MODE', 'transcript');
    vi.stubGlobal('Blob', NodeBlob);
    vi.useFakeTimers();
    const { bridge } = installBridge();
    const create = vi.fn().mockReturnValue('blob:transcript');
    const revoke = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    const blob = new Blob([new Uint8Array(16 * 1024 * 1024 + 1)]);
    await saveBlob(blob, 'transcript.bin');
    expect(create).toHaveBeenCalledExactlyOnceWith(blob);
    expect(click).toHaveBeenCalledOnce();
    expect(bridge.postMessage).not.toHaveBeenCalled();
    await expect(saveBlob(blob, 'cancelled.bin', () => true)).rejects.toThrow(
      'no longer active',
    );
    expect(create).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:transcript');
  });

  it('transfers exact binary bytes in bounded, identified, ordered frames', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames } = installBridge();
    const bytes = Uint8Array.from(
      { length: 140_123 },
      (_, index) => index % 256,
    );
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    await saveBlob(
      new Blob([bytes], { type: 'application/octet-stream' }),
      'binary.bin',
    );
    const begin = JSON.parse(bridge.postMessage.mock.calls[0][0] as string) as {
      v: number;
      id: string;
      op: string;
      size: number;
      name: string;
      mime: string;
    };
    expect(begin).toMatchObject({
      v: 1,
      op: 'begin',
      size: bytes.length,
      name: 'binary.bin',
      mime: 'application/octet-stream',
    });
    expect(begin.id).toMatch(/^[a-f0-9]{32}$/);
    const result = new Uint8Array(bytes.length);
    frames.forEach((frame, index) => {
      expect(frame.length).toBeLessThanOrEqual(65_572);
      expect(new TextDecoder().decode(frame.slice(0, 32))).toBe(begin.id);
      expect(new DataView(frame.buffer).getUint32(32)).toBe(index * 65_536);
      result.set(frame.slice(36), index * 65_536);
    });
    expect(result).toEqual(bytes);
    expect(frames).toHaveLength(3);
    expect(
      JSON.parse(bridge.postMessage.mock.calls.at(-1)![0] as string),
    ).toEqual({
      v: 1,
      id: begin.id,
      op: 'finish',
    });
    expect(anchor).not.toHaveBeenCalled();
    expect(bridge.removeEventListener).toHaveBeenCalledOnce();
  });

  it('supports empty files without an invalid empty binary frame', async () => {
    const { frames } = installBridge();
    await saveBlob(new Blob([]), 'empty.txt');
    expect(frames).toHaveLength(0);
  });

  it('stops before reading another chunk when its source changes after an acknowledgement', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames } = installBridge();
    const post = bridge.postMessage.getMockImplementation()!;
    const reads = vi.spyOn(NodeBlob.prototype, 'arrayBuffer');
    let cancelled = false;
    bridge.postMessage.mockImplementation((message) => {
      if (typeof message !== 'string') cancelled = true;
      post(message);
    });
    await expect(
      saveBlob(
        new Blob([new Uint8Array(65_537)]),
        'changing.bin',
        () => cancelled,
      ),
    ).rejects.toThrow('no longer active');
    expect(frames).toHaveLength(1);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(bridge.postMessage.mock.calls.at(-1)?.[0]).toContain(
      '"op":"cancel"',
    );
  });

  it('does not send bytes if its source changes while reading a chunk', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames } = installBridge();
    const read = NodeBlob.prototype.arrayBuffer;
    let cancelled = false;
    vi.spyOn(NodeBlob.prototype, 'arrayBuffer').mockImplementation(
      async function (this: NodeBlob) {
        const bytes = await read.call(this);
        cancelled = true;
        return bytes;
      },
    );
    await expect(
      saveBlob(new Blob(['x']), 'changing.bin', () => cancelled),
    ).rejects.toThrow('no longer active');
    expect(frames).toHaveLength(0);
    expect(bridge.postMessage).toHaveBeenCalledTimes(2);
    expect(bridge.postMessage.mock.calls.at(-1)?.[0]).toContain(
      '"op":"cancel"',
    );
  });

  it('preserves whole Unicode code points when limiting download names', async () => {
    const { bridge } = installBridge();
    const prefix = 'a'.repeat(254);
    await saveBlob(new Blob([]), `${prefix}😀suffix.txt`);
    expect(
      JSON.parse(bridge.postMessage.mock.calls[0][0] as string),
    ).toMatchObject({
      op: 'begin',
      name: `${prefix}😀`,
    });
  });

  it('bounds encoded begin metadata before native can silently drop it', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge } = installBridge();
    await saveBlob(
      new Blob([], { type: 'text/' + 'x'.repeat(5000) }),
      '😀'.repeat(1000),
    );
    const metadata = bridge.postMessage.mock.calls[0][0] as string;
    const begin = JSON.parse(metadata) as { name: string; mime: string };
    expect(Array.from(begin.name)).toHaveLength(255);
    expect(begin.mime).toHaveLength(127);
    expect(new TextEncoder().encode(metadata).byteLength).toBeLessThanOrEqual(
      2048,
    );
  });

  it('ignores malformed and wrong-version replies before accepting a valid acknowledgement', async () => {
    const { bridge, emit } = installBridge();
    const post = bridge.postMessage.getMockImplementation()!;
    bridge.postMessage.mockImplementation((message) => {
      if (typeof message === 'string' && message.includes('"op":"begin"')) {
        for (const data of [null, {}, 'not JSON', 'null', '1', '[]'])
          emit(data);
        emit(
          JSON.stringify({
            v: 2,
            id: (JSON.parse(message) as Reply).id,
            state: 'error',
            error: 'Wrong protocol',
          }),
        );
        post(message);
      } else post(message);
    });
    await expect(saveBlob(new Blob([]), 'empty')).resolves.toBeUndefined();
    expect(bridge.removeEventListener).toHaveBeenCalledOnce();
  });

  it('rejects oversize files before opening native saving', async () => {
    const { bridge } = installBridge();
    await expect(
      saveBlob(new Blob([new Uint8Array(16 * 1024 * 1024 + 1)]), 'large'),
    ).rejects.toThrow('16 MiB');
    expect(bridge.postMessage).not.toHaveBeenCalled();
  });

  it('accepts exactly 16 MiB through 256 acknowledged chunks', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames } = installBridge();
    await expect(
      saveBlob(new Blob([new Uint8Array(16 * 1024 * 1024)]), 'max.bin'),
    ).resolves.toBeUndefined();
    expect(frames).toHaveLength(256);
    expect(frames.every((frame) => frame.length === 65_572)).toBe(true);
    expect(
      JSON.parse(bridge.postMessage.mock.calls[0][0] as string),
    ).toMatchObject({
      v: 1,
      op: 'begin',
      size: 16 * 1024 * 1024,
      mime: '',
    });
    expect(bridge.removeEventListener).toHaveBeenCalledOnce();
  });

  it('waits for the user without a picker timeout and rejects concurrent exports', async () => {
    vi.useFakeTimers();
    const { bridge, reply } = installBridge(false);
    const save = saveBlob(new Blob([]), 'empty');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(saveBlob(new Blob([]), 'other')).rejects.toThrow(
      'still active',
    );
    expect(bridge.removeEventListener).not.toHaveBeenCalled();
    reply('cancelled');
    await save;
    const next = saveBlob(new Blob([]), 'next');
    await vi.advanceTimersByTimeAsync(0);
    reply('saved');
    await next;
  });

  it('propagates native failures without browser fallback', async () => {
    const { bridge, reply } = installBridge();
    const post = bridge.postMessage.getMockImplementation()!;
    bridge.postMessage.mockImplementation((message) => {
      if (typeof message === 'string' && message.includes('"op":"finish"'))
        reply('error', { error: 'Destination denied' });
      else post(message);
    });
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    await expect(saveBlob(new Blob([]), 'empty')).rejects.toThrow(
      'Destination denied',
    );
    expect(anchor).not.toHaveBeenCalled();
  });

  it('ignores foreign operation responses and times out a stalled transfer', async () => {
    vi.useFakeTimers();
    const { bridge, reply } = installBridge();
    bridge.postMessage.mockImplementation(() =>
      reply('ready', { id: 'foreign' }),
    );
    const save = saveBlob(new Blob([]), 'empty');
    void save.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(save).rejects.toThrow('timed out');
    expect(bridge.removeEventListener).toHaveBeenCalledOnce();
  });

  it('cancels native saving when its source is invalidated while the picker is open', async () => {
    vi.useFakeTimers();
    const { bridge } = installBridge(false);
    let cancelled = false;
    const isCancelled = vi.fn(() => cancelled);
    const save = saveBlob(new Blob([]), 'empty', isCancelled);
    await vi.advanceTimersByTimeAsync(0);
    cancelled = true;
    void save.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(251);
    await expect(save).rejects.toThrow('no longer active');
    expect(bridge.postMessage.mock.calls.at(-1)?.[0]).toContain(
      '"op":"cancel"',
    );
    const callsAtSettle = isCancelled.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(isCancelled).toHaveBeenCalledTimes(callsAtSettle);
    expect(bridge.removeEventListener).toHaveBeenCalledOnce();
  });

  it('rejects incorrect acknowledged offsets', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const original = installBridge();
    const post = original.bridge.postMessage.getMockImplementation()!;
    original.bridge.postMessage.mockImplementation((message) => {
      if (typeof message === 'string') post(message);
      else original.reply('chunk', { offset: 999 });
    });
    await expect(saveBlob(new Blob(['x']), 'bad')).rejects.toThrow(
      'acknowledgement',
    );
  });

  it('retains cancellation received while a Blob chunk is being read', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, reply, frames } = installBridge();
    let finishRead: ((value: ArrayBuffer) => void) | undefined;
    vi.spyOn(NodeBlob.prototype, 'arrayBuffer').mockImplementation(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          finishRead = resolve;
        }),
    );
    const save = saveBlob(new Blob(['x']), 'cancelled');
    await vi.waitFor(() => expect(finishRead).toBeDefined());
    reply('cancelled');
    finishRead!(new Uint8Array([120]).buffer);
    await save;
    expect(frames).toHaveLength(0);
    expect(bridge.postMessage).toHaveBeenCalledTimes(1);
  });

  it('retains native failure received while a Blob chunk is being read', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, reply, frames } = installBridge();
    let finishRead: ((value: ArrayBuffer) => void) | undefined;
    vi.spyOn(NodeBlob.prototype, 'arrayBuffer').mockImplementation(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          finishRead = resolve;
        }),
    );
    const save = saveBlob(new Blob(['x']), 'failed');
    await vi.waitFor(() => expect(finishRead).toBeDefined());
    reply('error', { error: 'Destination denied' });
    finishRead!(new Uint8Array([120]).buffer);
    await expect(save).rejects.toThrow('Destination denied');
    expect(frames).toHaveLength(0);
    expect(bridge.postMessage).toHaveBeenCalledTimes(2);
    const begin = JSON.parse(bridge.postMessage.mock.calls[0][0] as string) as {
      id: string;
    };
    expect(JSON.parse(bridge.postMessage.mock.calls[1][0] as string)).toEqual({
      v: 1,
      id: begin.id,
      op: 'cancel',
    });
    expect(bridge.removeEventListener).toHaveBeenCalledOnce();
  });

  it('cancels invalidated anchor exports without reporting an error', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames, reply } = installBridge();
    const post = bridge.postMessage.getMockImplementation()!;
    bridge.postMessage.mockImplementation((message) => {
      if (typeof message === 'string') post(message);
      else frames.push(new Uint8Array(message));
    });
    const anchor = document.createElement('a');
    anchor.href = 'blob:preview';
    const onError = vi.fn();
    let cancelled = false;
    handleNativeDownload(
      { currentTarget: anchor, preventDefault: vi.fn() },
      onError,
      () => cancelled,
      new Blob([new Uint8Array(65_537)]),
    );
    try {
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      cancelled = true;
      await vi.advanceTimersByTimeAsync(251);
      await vi.waitFor(() =>
        expect(bridge.postMessage.mock.calls.at(-1)?.[0]).toContain(
          '"op":"cancel"',
        ),
      );
      expect(frames).toHaveLength(1);
      expect(bridge.removeEventListener).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      reply('cancelled');
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('uses original Blob bytes and reports missing data without a CSP-blocked fetch', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames } = installBridge();
    const anchor = document.createElement('a');
    anchor.href = 'blob:preview';
    anchor.download = 'image.png';
    const onError = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const event = { currentTarget: anchor, preventDefault: vi.fn() };
    handleNativeDownload(event, onError, undefined, new Blob(['image']));
    expect(event.preventDefault).toHaveBeenCalledExactlyOnceWith();
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(
      JSON.parse(bridge.postMessage.mock.calls[0][0] as string),
    ).toMatchObject({ name: 'image.png' });
    expect(new TextDecoder().decode(frames[0].slice(36))).toBe('image');
    expect(onError).not.toHaveBeenCalled();
    handleNativeDownload(
      { currentTarget: anchor, preventDefault: vi.fn() },
      onError,
    );
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            'The original download data is unavailable. Reopen the file or save it in a browser.',
        }),
      ),
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('leaves ordinary links untouched and never fetches remote URLs through native saving', async () => {
    const anchor = document.createElement('a');
    anchor.href = 'https://example.com/file';
    const event = { currentTarget: anchor, preventDefault: vi.fn() };
    const onError = vi.fn();
    handleNativeDownload(event, onError);
    expect(event.preventDefault).not.toHaveBeenCalled();
    installBridge();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    handleNativeDownload(event, onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Open this remote download in a browser to save it.',
      }),
    );
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  const maxBytes = 16 * 1024 * 1024;
  const maxBase64Chars = Math.ceil(maxBytes / 3) * 4;
  const sizeError =
    'Android downloads are limited to 16 MiB. Use a browser for this file.';

  it.each([
    {
      reason: 'a missing comma',
      href: () => 'data:image/png',
      message: 'Invalid download data.',
    },
    {
      reason: 'an oversized base64 payload',
      href: () => 'data:text/plain;base64,' + 'A'.repeat(maxBytes * 4 + 4),
      message: sizeError,
    },
    {
      reason: 'one extra base64 quartet',
      href: () => 'data:;base64,' + 'A'.repeat(maxBase64Chars + 4),
      message: sizeError,
    },
    {
      reason: 'one extra byte at the same padded base64 length',
      href: () => 'data:;base64,' + 'A'.repeat(maxBase64Chars - 1) + '=',
      message: sizeError,
    },
    {
      reason: 'oversized UTF-8 text',
      href: () => 'data:,' + '界'.repeat(Math.ceil(maxBytes / 3)),
      message: sizeError,
    },
    {
      reason: 'one extra byte in mixed raw and escaped text',
      href: () => 'data:,' + '界'.repeat(Math.floor(maxBytes / 3)) + '%41%42',
      message: sizeError,
    },
  ])(
    'rejects data URLs with $reason before allocating a Blob or saving',
    async ({ href, message }) => {
      const blob = vi.fn(function () {
        throw new Error('Unexpected Blob allocation.');
      });
      vi.stubGlobal('Blob', blob);
      const { bridge } = installBridge();
      const anchor = document.createElement('a');
      // Avoid parsing the large payload through jsdom's URL setter.
      vi.spyOn(anchor, 'href', 'get').mockImplementation(href);
      const decode = vi.fn(() => {
        throw new Error('Unexpected base64 decoding.');
      });
      const fetch = vi.fn();
      vi.stubGlobal('atob', decode);
      vi.stubGlobal('fetch', fetch);
      const onError = vi.fn();
      const preventDefault = vi.fn();

      handleNativeDownload({ currentTarget: anchor, preventDefault }, onError);

      await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message }),
      );
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(decode).not.toHaveBeenCalled();
      expect(blob).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(bridge.postMessage).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      encoding: 'padded base64',
      href: () => 'data:;base64,' + 'A'.repeat(maxBase64Chars - 2) + '==',
    },
    {
      encoding: 'mixed raw and escaped UTF-8',
      href: () => 'data:,' + '界'.repeat(Math.floor(maxBytes / 3)) + '%41',
    },
  ])('accepts exactly 16 MiB of $encoding data', async ({ href }) => {
    vi.stubGlobal('atob', nodeAtob);
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge } = installBridge();
    const anchor = document.createElement('a');
    vi.spyOn(anchor, 'href', 'get').mockImplementation(href);
    const onError = vi.fn();
    handleNativeDownload(
      { currentTarget: anchor, preventDefault: vi.fn() },
      onError,
    );
    await vi.waitFor(() =>
      expect(bridge.removeEventListener).toHaveBeenCalledOnce(),
    );
    expect(
      JSON.parse(bridge.postMessage.mock.calls[0][0] as string),
    ).toMatchObject({
      op: 'begin',
      size: maxBytes,
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('decodes image data locally without a CSP-blocked data URL fetch', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames } = installBridge();
    const anchor = document.createElement('a');
    anchor.href = 'data:image/png;base64,AP8B';
    anchor.download = 'image.png';
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const onError = vi.fn();
    handleNativeDownload(
      { currentTarget: anchor, preventDefault: vi.fn() },
      onError,
    );
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(
      JSON.parse(bridge.postMessage.mock.calls[0][0] as string),
    ).toMatchObject({ name: 'image.png' });
    expect(Array.from(frames[0].slice(36))).toEqual([0, 255, 1]);
    expect(onError).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('decodes percent-encoded data locally without fetching', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames } = installBridge();
    const anchor = document.createElement('a');
    anchor.href = 'data:text/plain,a%20b';
    anchor.download = 'text.txt';
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const onError = vi.fn();
    handleNativeDownload(
      { currentTarget: anchor, preventDefault: vi.fn() },
      onError,
    );
    await vi.waitFor(() =>
      expect(bridge.removeEventListener).toHaveBeenCalledOnce(),
    );
    expect(frames).toHaveLength(1);
    expect(new TextDecoder().decode(frames[0].slice(36))).toBe('a b');
    expect(onError).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
