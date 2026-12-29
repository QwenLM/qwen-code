/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';

export type Reply = {
  v: number;
  id: string;
  state: string;
  offset?: number;
  error?: string;
};

export function installBridge(finish = true) {
  let listener: ((event: MessageEvent) => void) | undefined;
  let id = '';
  const frames: Uint8Array[] = [];
  const emit = (data: unknown) =>
    listener?.(new MessageEvent('message', { data }));
  const reply = (state: string, extra: Partial<Reply> = {}) =>
    emit(JSON.stringify({ v: 1, id, state, ...extra }));
  const bridge = {
    postMessage: vi.fn((message: string | ArrayBuffer) => {
      if (typeof message === 'string') {
        const command = JSON.parse(message) as {
          v: number;
          id: string;
          op: string;
          mime?: string;
        };
        id = command.id;
        if (
          command.v !== 1 ||
          (command.op === 'begin' && typeof command.mime !== 'string')
        ) {
          reply('error', { error: 'Invalid download metadata.' });
          return;
        }
        if (command.op === 'begin') reply('ready');
        if (command.op === 'finish') {
          reply('choosing');
          if (finish) reply('saved');
        }
      } else {
        const frame = new Uint8Array(message);
        frames.push(frame);
        reply('chunk', {
          offset: new DataView(message).getUint32(32) + frame.length - 36,
        });
      }
    }),
    addEventListener: vi.fn(
      (_type: string, next: (event: MessageEvent) => void) => {
        listener = next;
      },
    ),
    removeEventListener: vi.fn(() => {
      listener = undefined;
    }),
  };
  vi.stubGlobal('qwenAndroidDownloadV1', bridge);
  return { bridge, frames, reply, emit };
}
