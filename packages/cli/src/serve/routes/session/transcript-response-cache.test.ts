/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TranscriptFlushCoalescer,
  TranscriptResponseCache,
  TranscriptSingleFlight,
  createStrongTranscriptEtag,
} from './transcript-response-cache.js';

describe('createStrongTranscriptEtag', () => {
  it('produces a deterministic quoted strong ETag', () => {
    const first = createStrongTranscriptEtag('material-a');
    const second = createStrongTranscriptEtag('material-a');
    const other = createStrongTranscriptEtag('material-b');
    expect(first).toBe(second);
    expect(first).toMatch(/^"tr-[A-Za-z0-9_-]{27}"$/);
    expect(first.startsWith('W/')).toBe(false);
    expect(other).not.toBe(first);
  });
});

describe('TranscriptResponseCache', () => {
  it('evicts the least recently used entry at the entry limit', () => {
    const cache = new TranscriptResponseCache({ maxEntries: 2 });
    cache.set('a', '"a"', 'a-body');
    cache.set('b', '"b"', 'b-body');
    expect(cache.get('a')?.body).toBe('a-body');
    cache.set('c', '"c"', 'c-body');
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('c')).toBe(true);
    expect(cache.size).toBe(2);
  });

  it('enforces the total and per-entry byte budgets', () => {
    const cache = new TranscriptResponseCache({
      maxEntries: 10,
      maxTotalBytes: 10,
      maxEntryBytes: 8,
    });
    cache.set('oversized', '"o"', '123456789');
    expect(cache.size).toBe(0);
    cache.set('a', '"a"', '12345');
    cache.set('b', '"b"', '67890');
    expect(cache.bytes).toBe(10);
    cache.set('c', '"c"', 'xyz');
    expect(cache.has('a')).toBe(false);
    expect(cache.has('b')).toBe(true);
    expect(cache.has('c')).toBe(true);
    expect(cache.bytes).toBe(8);
  });

  it('replaces an existing entry without double-counting bytes', () => {
    const cache = new TranscriptResponseCache({
      maxTotalBytes: 10,
      maxEntryBytes: 10,
    });
    cache.set('a', '"a1"', '12345');
    cache.set('a', '"a2"', '1234');
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(4);
    expect(cache.get('a')).toEqual({ etag: '"a2"', body: '1234' });
  });
});

describe('TranscriptSingleFlight', () => {
  it('shares one run across concurrent callers', async () => {
    const flight = new TranscriptSingleFlight<number>();
    const runner = vi.fn(async () => 7);
    const results = await Promise.all([
      flight.run('key', undefined, runner),
      flight.run('key', undefined, runner),
      flight.run('key', undefined, runner),
    ]);
    expect(results).toEqual([7, 7, 7]);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(flight.inFlightCount).toBe(0);
  });

  it('isolates one caller abort from other waiters', async () => {
    const flight = new TranscriptSingleFlight<string>();
    const first = new AbortController();
    const second = new AbortController();
    let release!: (value: string) => void;
    const internalSignals: AbortSignal[] = [];
    const runner = vi.fn(
      (signal: AbortSignal) =>
        new Promise<string>((resolve) => {
          internalSignals.push(signal);
          release = resolve;
        }),
    );
    const one = flight.run('key', first.signal, runner);
    const two = flight.run('key', second.signal, runner);
    first.abort(new DOMException('one gone', 'AbortError'));
    await expect(one).rejects.toThrow('one gone');
    expect(internalSignals[0]?.aborted).toBe(false);
    release('ok');
    await expect(two).resolves.toBe('ok');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('aborts the internal run once every waiter has aborted', async () => {
    const flight = new TranscriptSingleFlight<void>();
    const caller = new AbortController();
    let internalSignal: AbortSignal | undefined;
    const runner = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          internalSignal = signal;
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const pending = flight.run('key', caller.signal, runner);
    caller.abort(new DOMException('gone', 'AbortError'));
    await expect(pending).rejects.toThrow('gone');
    expect(internalSignal?.aborted).toBe(true);
  });
});

describe('TranscriptFlushCoalescer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces concurrent flushes and reuses an idle fresh completion', async () => {
    let now = 1_000;
    const coalescer = new TranscriptFlushCoalescer({
      freshReuseMs: 250,
      now: () => now,
    });
    let release!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const state = { active: false, summaryStamp: 's1' };
    const params = {
      key: 'k',
      state,
      captureState: () => state,
      run,
    };
    const one = coalescer.flush(params);
    const two = coalescer.flush(params);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([one, two]);

    now += 10;
    await coalescer.flush(params);
    expect(run).toHaveBeenCalledTimes(1);

    now += 300;
    const thirdRun = vi.fn(async () => {});
    await coalescer.flush({ ...params, run: thirdRun });
    expect(thirdRun).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a fresh completion while the session is active or stamp changed', async () => {
    let now = 1_000;
    const coalescer = new TranscriptFlushCoalescer({
      freshReuseMs: 250,
      now: () => now,
    });
    const idle = { active: false, summaryStamp: 's1' };
    const firstRun = vi.fn(async () => {});
    await coalescer.flush({
      key: 'k',
      state: idle,
      captureState: () => idle,
      run: firstRun,
    });
    now += 10;

    const activeRun = vi.fn(async () => {});
    await coalescer.flush({
      key: 'k',
      state: { active: true, summaryStamp: 's1' },
      captureState: () => idle,
      run: activeRun,
    });
    expect(activeRun).toHaveBeenCalledTimes(1);

    const changedRun = vi.fn(async () => {});
    await coalescer.flush({
      key: 'k',
      state: { active: false, summaryStamp: 's2' },
      captureState: () => idle,
      run: changedRun,
    });
    expect(changedRun).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed flush', async () => {
    let now = 1_000;
    const coalescer = new TranscriptFlushCoalescer({
      freshReuseMs: 250,
      now: () => now,
    });
    const state = { active: false, summaryStamp: 's1' };
    const failedRun = vi.fn(async () => {
      throw new Error('flush failed');
    });
    await expect(
      coalescer.flush({
        key: 'k',
        state,
        captureState: () => state,
        run: failedRun,
      }),
    ).rejects.toThrow('flush failed');
    now += 10;
    const retryRun = vi.fn(async () => {});
    await coalescer.flush({
      key: 'k',
      state,
      captureState: () => state,
      run: retryRun,
    });
    expect(retryRun).toHaveBeenCalledTimes(1);
  });

  it('rejects only the aborted waiter while the shared flush completes', async () => {
    const coalescer = new TranscriptFlushCoalescer();
    const state = { active: false, summaryStamp: 's1' };
    let release!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const first = new AbortController();
    const one = coalescer.flush({
      key: 'k',
      signal: first.signal,
      state,
      captureState: () => state,
      run,
    });
    const two = coalescer.flush({
      key: 'k',
      state,
      captureState: () => state,
      run,
    });
    first.abort(new DOMException('gone', 'AbortError'));
    await expect(one).rejects.toThrow('gone');
    release();
    await expect(two).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
