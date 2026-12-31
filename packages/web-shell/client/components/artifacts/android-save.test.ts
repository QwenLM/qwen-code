/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  downloadBlobFile,
  downloadSessionHtml,
} from './artifact-download-utils';

function installBridge() {
  const messages: (string | ArrayBuffer)[] = [];
  const bridge = {
    postMessage: (message: string | ArrayBuffer) => messages.push(message),
    onmessage: null as ((event: MessageEvent<string>) => void) | null,
  };
  const host = { QwenAndroidSave: bridge };
  vi.stubGlobal('window', Object.assign(host, { top: host }));
  return {
    messages,
    metadata: (index = 0) =>
      JSON.parse(messages[index] as string) as { id: number },
    reply: (id: number, status: string) =>
      bridge.onmessage!(
        new MessageEvent('message', { data: `${id}:${status}` }),
      ),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Android document saves', () => {
  it('sends only the requested range and waits for the provider to close', async () => {
    const { messages, metadata, reply } = installBridge();
    const chunk = 256 * 1024;
    const bytes = Uint8Array.from({ length: chunk + 3 }, (_, i) => i % 256);
    const saved = vi.fn();
    const result = downloadBlobFile(new Blob([bytes]), '数据.bin').then(saved);
    const { id } = metadata();
    expect(metadata()).toMatchObject({ name: '数据.bin', size: bytes.length });
    reply(id, 'choosing');
    expect(messages).toHaveLength(1);
    await expect(downloadBlobFile(new Blob(), 'second')).rejects.toThrow(
      'progress',
    );
    for (const [index, offset] of [0, chunk].entries()) {
      reply(id, String(offset));
      await vi.waitFor(() => expect(messages).toHaveLength(index + 2));
      const frame = messages[index + 1] as ArrayBuffer;
      expect(new DataView(frame).getInt32(0)).toBe(id);
      expect(new DataView(frame).getInt32(4)).toBe(offset);
      expect(
        Buffer.from(frame, 8).equals(bytes.slice(offset, offset + chunk)),
      ).toBe(true);
      expect(saved).not.toHaveBeenCalled();
    }
    reply(id, 'saved');
    await result;
    expect(saved).toHaveBeenCalledWith(true);
  });

  it('allows a long picker, cancellation and retry without stale completion', async () => {
    vi.useFakeTimers();
    const { messages, metadata, reply } = installBridge();
    const first = downloadSessionHtml({
      content: 'html',
      filename: '记录.html',
    });
    const { id } = metadata();
    expect(metadata()).toMatchObject({ mime: 'text/html', size: 4 });
    reply(id, 'choosing');
    await vi.advanceTimersByTimeAsync(90_000);
    reply(id, 'cancelled');
    await expect(first).resolves.toBe(false);
    const retry = downloadBlobFile(new Blob(), '.empty');
    expect(messages).toHaveLength(2);
    reply(id, 'error');
    reply(metadata(1).id, 'saved');
    await expect(retry).resolves.toBe(true);
  });

  it('stops the native transfer when its export dialog closes', async () => {
    const { metadata, reply } = installBridge();
    const controller = new AbortController();
    const result = downloadBlobFile(
      new Blob(['zip']),
      'a.zip',
      controller.signal,
    );
    const { id } = metadata();
    reply(id, 'choosing');
    controller.abort();
    await expect(result).resolves.toBe(false);
    expect(metadata(1)).toEqual({ id, abort: true });
  });

  it('rejects a missing bridge acknowledgement and cancels the request', async () => {
    vi.useFakeTimers();
    const { metadata } = installBridge();
    const result = downloadBlobFile(new Blob(), 'a');
    vi.advanceTimersByTime(30_000);
    await expect(result).rejects.toThrow('timed out');
    expect(metadata(1)).toEqual({ id: metadata().id, abort: true });
  });

  it('rejects oversized input and failed or out-of-order writes without a browser download', async () => {
    const { messages, metadata, reply } = installBridge();
    const blob = new Blob();
    Object.defineProperty(blob, 'size', { value: 100 * 1024 * 1024 + 1 });
    await expect(downloadBlobFile(blob, 'big')).rejects.toThrow('100 MiB');
    expect(messages).toHaveLength(0);
    for (const status of ['saved', '1', 'error']) {
      const index = messages.length;
      const result = downloadBlobFile(new Blob(['abc']), 'a');
      reply(metadata(index).id, status);
      await expect(result).rejects.toThrow('Could not save');
    }
  });
});
