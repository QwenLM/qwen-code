/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The detector relies on real `process.stdin`/`process.stdout` globals and
// carries one-shot module-level state (detection runs once per process), so
// each case imports a fresh copy of the module against mocked TTY streams.

interface MockStdin extends EventEmitter {
  isTTY: boolean;
  isRaw: boolean;
  setRawMode: (raw: boolean) => void;
}

function installMockStreams(): { stdin: MockStdin; writes: string[] } {
  const stdin = new EventEmitter() as MockStdin;
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (raw: boolean) => {
    stdin.isRaw = raw;
  };
  const writes: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  Object.defineProperty(process, 'stdin', {
    value: stdin,
    configurable: true,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    value: true,
    configurable: true,
  });
  return { stdin, writes };
}

const KITTY_PUSH = '\x1b[>1u';

describe('kittyProtocolDetector', () => {
  const realStdin = process.stdin;
  const realStdoutIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'stdin', {
      value: realStdin,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: realStdoutIsTTY,
      configurable: true,
    });
  });

  async function detectWithSupport(stdin: MockStdin) {
    const mod = await import('./kittyProtocolDetector.js');
    const promise = mod.detectAndEnableKittyProtocol();
    // Progressive-enhancement reply (CSI ? <flags> u) then device attributes
    // (CSI ? <attrs> c) — the pair the detector waits for to enable.
    stdin.emit('data', Buffer.from('\x1b[?1u'));
    stdin.emit('data', Buffer.from('\x1b[?62;c'));
    await promise;
    return mod;
  }

  it('pushes the enable sequence when the terminal supports the protocol', async () => {
    const { stdin, writes } = installMockStreams();
    const mod = await detectWithSupport(stdin);

    expect(mod.isKittyProtocolSupported()).toBe(true);
    expect(mod.isKittyProtocolEnabled()).toBe(true);
    expect(writes).toContain(KITTY_PUSH);
  });

  it('re-pushes the flags on demand (alternate-screen re-entry)', async () => {
    const { stdin, writes } = installMockStreams();
    const mod = await detectWithSupport(stdin);

    writes.length = 0;
    mod.pushKittyProtocolFlags();

    expect(writes).toEqual([KITTY_PUSH]);
  });

  // 500ms and 900ms: both later than the old 200ms window (SSH or a browser
  // terminal); 900ms pins the window above the (500ms, 1000ms] band.
  it.each([500, 900])(
    'still enables the protocol when the replies arrive %ims after the queries',
    async (delayMs) => {
      vi.useFakeTimers();
      try {
        const { stdin, writes } = installMockStreams();
        const mod = await import('./kittyProtocolDetector.js');
        const promise = mod.detectAndEnableKittyProtocol();
        await vi.advanceTimersByTimeAsync(delayMs);
        stdin.emit('data', Buffer.from('\x1b[?1u'));
        stdin.emit('data', Buffer.from('\x1b[?62;c'));

        await expect(promise).resolves.toBe(true);
        expect(mod.isKittyProtocolEnabled()).toBe(true);
        expect(writes).toContain(KITTY_PUSH);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('waits a fresh window for the device attributes once the progressive-enhancement reply arrives', async () => {
    vi.useFakeTimers();
    try {
      const { stdin, writes } = installMockStreams();
      const mod = await import('./kittyProtocolDetector.js');
      const promise = mod.detectAndEnableKittyProtocol();
      await vi.advanceTimersByTimeAsync(300);
      stdin.emit('data', Buffer.from('\x1b[?1u'));
      // Past the first 1000ms window, inside the one re-armed at 300ms.
      await vi.advanceTimersByTimeAsync(900);
      stdin.emit('data', Buffer.from('\x1b[?62;c'));

      await expect(promise).resolves.toBe(true);
      expect(mod.isKittyProtocolEnabled()).toBe(true);
      expect(writes).toContain(KITTY_PUSH);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-arms the window only once, so later input cannot postpone detection', async () => {
    vi.useFakeTimers();
    try {
      const { stdin } = installMockStreams();
      const mod = await import('./kittyProtocolDetector.js');
      const promise = mod.detectAndEnableKittyProtocol();
      await vi.advanceTimersByTimeAsync(300);
      stdin.emit('data', Buffer.from('\x1b[?1u'));
      // Type-ahead after the reply, but no device attributes.
      await vi.advanceTimersByTimeAsync(800);
      stdin.emit('data', Buffer.from('hello'));
      // The window re-armed at 300ms ends at 1300ms, plus the 100ms drain.
      await vi.advanceTimersByTimeAsync(300);

      await expect(promise).resolves.toBe(false);
      expect(mod.isKittyProtocolEnabled()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves false when the terminal never answers', async () => {
    vi.useFakeTimers();
    try {
      const { stdin } = installMockStreams();
      const mod = await import('./kittyProtocolDetector.js');
      const promise = mod.detectAndEnableKittyProtocol();
      // Detection window plus the drain handler's 100ms.
      await vi.advanceTimersByTimeAsync(1100);

      await expect(promise).resolves.toBe(false);
      expect(mod.isKittyProtocolSupported()).toBe(false);
      expect(stdin.isRaw).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is a no-op when the protocol is unsupported', async () => {
    const { writes } = installMockStreams();
    const mod = await import('./kittyProtocolDetector.js');
    // No detection ran → unsupported. Re-push must not write anything.
    writes.length = 0;
    mod.pushKittyProtocolFlags();

    expect(writes).toEqual([]);
    expect(mod.isKittyProtocolSupported()).toBe(false);
  });
});
