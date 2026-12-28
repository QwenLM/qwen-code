/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createSingleFlightDisposer,
  stopSubSessionLaunchers,
} from './runtime-app-shutdown.js';

describe('runtime-app-shutdown helpers', () => {
  it('returns the in-flight disposal promise to concurrent callers', async () => {
    let release!: () => void;
    const dispose = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const target = {};
    const disposer = createSingleFlightDisposer(dispose);
    const first = disposer(target);
    const second = disposer(target);
    expect(second).toBe(first);
    expect(dispose).toHaveBeenCalledTimes(1);
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(settled).toBe(true);
    await expect(disposer(undefined)).resolves.toBeUndefined();
  });

  it('awaits async sub-session stoppers and reports their errors', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const warn = vi.fn();
    let finished = false;
    const stopping = stopSubSessionLaunchers(
      [
        async () => {
          await pending;
          finished = true;
        },
        () => {
          throw new Error('stop failed');
        },
      ],
      warn,
    );
    await Promise.resolve();
    expect(finished).toBe(false);
    release();
    await stopping;
    expect(finished).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      'sub-session launcher dispose error: stop failed',
    );
  });
});
