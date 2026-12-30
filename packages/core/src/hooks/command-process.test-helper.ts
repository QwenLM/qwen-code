/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';

export const createControllableMockProcess = (pid = 4321) => {
  type Listener = (...args: unknown[]) => void;
  const listeners = new Map<string, Listener[]>();
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const createStream = () => {
    const dataListeners: Listener[] = [];
    return {
      on: vi.fn((event: string, callback: Listener) => {
        if (event === 'data') dataListeners.push(callback);
      }),
      destroy: vi.fn(),
      emitData: (data: Buffer) => {
        for (const listener of dataListeners) listener(data);
      },
    };
  };
  const mockProcess = {
    ready,
    pid,
    stdin: { ...createStream(), write: vi.fn(), end: vi.fn() },
    stdout: createStream(),
    stderr: createStream(),
    killed: true,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
    unref: vi.fn(),
    on: vi.fn((event: string, callback: Listener) => {
      const eventListeners = listeners.get(event) ?? [];
      eventListeners.push(callback);
      listeners.set(event, eventListeners);
      if (listeners.has('close') && listeners.has('error')) markReady();
      return mockProcess;
    }),
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
  return mockProcess;
};

// Each stream emits its text, and the process closes, on a later tick.
export const createMockProcess = (exitCode = 0, stdout = '', stderr = '') => {
  const stream = (text: string) => ({
    on: vi.fn((event: string, callback: (data: Buffer) => void) => {
      if (event === 'data' && text) {
        setTimeout(() => callback(Buffer.from(text)), 0);
      }
    }),
  });
  return {
    stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
    stdout: stream(stdout),
    stderr: stream(stderr),
    on: vi.fn((event: string, callback: (code: number) => void) => {
      if (event === 'close') {
        setTimeout(() => callback(exitCode), 0);
      }
    }),
    kill: vi.fn(),
    unref: vi.fn(),
  };
};
