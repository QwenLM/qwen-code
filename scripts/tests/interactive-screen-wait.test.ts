/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { InteractiveSession } from '../../integration-tests/interactive/interactive-session.js';

let session: InteractiveSession | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await session?.close();
  session = undefined;
});

describe('interactive rendered-screen waits', () => {
  it('reads an existing screen immediately and observes later PTY output', async () => {
    session = await InteractiveSession.start({
      inheritEnv: false,
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `console.log('Type your message');
console.log('SCREEN_READY');
process.stdin.on('data', () => setTimeout(() => console.log('SCREEN_UPDATED'), 100));`,
        ],
      },
    });
    await session.waitFor('SCREEN_READY');
    await session.screen();

    vi.useFakeTimers();
    const ready = session.waitForScreen(
      (screen) => screen.includes('SCREEN_READY'),
      'existing output',
    );
    let resolved = false;
    void ready.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(true);
    expect(await ready).toContain('SCREEN_READY');
    vi.useRealTimers();

    session.pressKey('update\r');
    const updated = await session.waitForScreen(
      (screen) => screen.includes('SCREEN_UPDATED'),
      'later output',
    );
    expect(updated).toContain('SCREEN_UPDATED');
    await expect(
      session.waitForScreen(() => false, 'missing output', 50),
    ).rejects.toThrow('waiting for: missing output');
  });
});
