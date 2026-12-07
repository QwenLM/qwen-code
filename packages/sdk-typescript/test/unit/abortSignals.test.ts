/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { composeAbortSignals } from '../../src/daemon/abortSignals.js';

/**
 * Coverage for the MANUAL fallback of `composeAbortSignals` (the path
 * runtimes without `AbortSignal.any` take — the web-shell browser
 * floor is below the native in some engines). Node 22 always provides
 * the native, so each test hides it; a test that does not hide it
 * measures the native path and proves nothing about the fallback.
 */
describe('composeAbortSignals manual fallback', () => {
  const nativeAny = (AbortSignal as unknown as { any?: unknown }).any;

  afterEach(() => {
    (AbortSignal as unknown as { any?: unknown }).any = nativeAny;
  });

  const hideNativeAny = (): void => {
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });
  };

  it('composes an already-aborted input to an aborted signal with the same reason', () => {
    hideNativeAny();
    const reason = new DOMException('gone', 'AbortError');
    const dead = new AbortController();
    dead.abort(reason);
    const live = new AbortController();

    const composed = composeAbortSignals([dead.signal, live.signal]);

    expect(composed.aborted).toBe(true);
    expect(composed.reason).toBe(reason);
    // Composing never aborts the inputs: each consumer owns teardown.
    expect(live.signal.aborted).toBe(false);
  });

  it('aborts when a live input aborts after composition, with its reason', () => {
    hideNativeAny();
    const a = new AbortController();
    const b = new AbortController();
    const composed = composeAbortSignals([a.signal, b.signal]);
    expect(composed.aborted).toBe(false);

    const reason = new DOMException('stop', 'AbortError');
    b.abort(reason);

    expect(composed.aborted).toBe(true);
    expect(composed.reason).toBe(reason);
    expect(a.signal.aborted).toBe(false);

    // The listeners were detached: aborting the other input after the
    // fact must not throw on a dead composed controller.
    expect(() => a.abort()).not.toThrow();
    expect(composed.reason).toBe(reason);
  });

  it('propagates the aborting input\'s reason verbatim (not just DOMException)', () => {
    hideNativeAny();
    const a = new AbortController();
    const b = new AbortController();
    const composed = composeAbortSignals([a.signal, b.signal]);

    const reasonA = new Error('a');
    a.abort(reasonA);

    expect(composed.aborted).toBe(true);
    expect(composed.reason).toBe(reasonA);
  });
});
