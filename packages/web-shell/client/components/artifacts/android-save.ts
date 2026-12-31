/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

interface SaveBridge {
  postMessage(data: string | ArrayBuffer): void;
  onmessage: ((event: MessageEvent<string>) => void) | null;
}

const CHUNK = 256 * 1024;
export const MAX_BYTES = 100 * 1024 * 1024;

export function androidSaveBridge() {
  if (typeof window === 'undefined' || window.top !== window) {
    return undefined;
  }
  return (window as Window & { QwenAndroidSave?: SaveBridge }).QwenAndroidSave;
}

export async function saveOnAndroid(
  bridge: SaveBridge,
  blob: Blob,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (bridge.onmessage) throw new Error('A save is already in progress.');
  if (blob.size > MAX_BYTES) {
    throw new Error('Open Web Shell in a browser to save files over 100 MiB.');
  }
  const id = crypto.getRandomValues(new Int32Array(1))[0];
  let offset = 0;
  let reading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;

  try {
    return await new Promise<boolean>((resolve, reject) => {
      abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort);
      // Android owns the write timeout. Never time out the user's picker.
      timer = setTimeout(() => reject(new Error('Save timed out.')), 30_000);
      bridge.onmessage = ({ data }) => {
        if (!data.startsWith(`${id}:`)) return;
        clearTimeout(timer);
        const status = data.slice(data.indexOf(':') + 1);
        if (status === 'choosing') return;
        if (status === 'cancelled') return resolve(false);
        if (status === 'saved' && !reading && offset === blob.size)
          return resolve(true);
        if (status === 'busy') {
          return reject(new Error('A save is already in progress.'));
        }
        if (reading || status !== String(offset) || offset >= blob.size) {
          return reject(new Error('Could not save the file on Android.'));
        }
        const start = offset;
        offset = Math.min(start + CHUNK, blob.size);
        const header = new DataView(new ArrayBuffer(8));
        header.setInt32(0, id);
        header.setInt32(4, start);
        reading = true;
        const listener = bridge.onmessage;
        void new Blob([header, blob.slice(start, offset)])
          .arrayBuffer()
          .then((frame) => {
            reading = false;
            if (!signal?.aborted && bridge.onmessage === listener)
              bridge.postMessage(frame);
          })
          .catch(reject);
      };
      bridge.postMessage(
        JSON.stringify({
          id,
          name: Array.from(name).slice(0, 512).join(''),
          mime: blob.type.split(';')[0],
          size: blob.size,
        }),
      );
    });
  } catch (error) {
    bridge.postMessage(JSON.stringify({ id, abort: true }));
    if (signal?.aborted) return false;
    throw error;
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
    bridge.onmessage = null;
  }
}
