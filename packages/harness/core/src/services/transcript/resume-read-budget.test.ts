/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginResumeRead,
  ResumeReadError,
  type ResumeReadAttempt,
} from './resume-read-budget.js';

const attempts: ResumeReadAttempt[] = [];
const controllers: AbortController[] = [];

function controller(): AbortController {
  const value = new AbortController();
  controllers.push(value);
  return value;
}

async function start(
  signal = controller().signal,
): Promise<ResumeReadAttempt> {
  const attempt = await beginResumeRead({ signal });
  attempts.push(attempt);
  return attempt;
}

async function startInLastSlot(signal?: AbortSignal) {
  await Promise.all(Array.from({ length: 3 }, () => start()));
  return start(signal);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

afterEach(() => {
  for (const value of controllers.splice(0)) value.abort();
  for (const attempt of attempts.splice(0)) attempt.finish();
  vi.useRealTimers();
});

describe('resume read attempts', () => {
  it('accepts legacy unlimited reads but rejects explicit finite limits', async () => {
    const options = {
      signal: controller().signal,
      limits: { timeoutMs: Infinity, maxReadBytes: Infinity },
    };
    const attempt = await beginResumeRead(options);
    attempt.finish();
    options.limits.maxReadBytes = 1;
    await expect(beginResumeRead(options)).rejects.toThrow(/finite limits/);
  });

  it('uses one timeout from queue entry through the active read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const active = await startInLastSlot();
    const expiresInQueue = beginResumeRead({ limits: { timeoutMs: 10 } });
    const rejected = expect(expiresInQueue).rejects.toMatchObject({
      code: 'RESUME_READ_TIMEOUT',
    });
    const waiting = beginResumeRead({ limits: { timeoutMs: 30 } });
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    active.finish();
    const admitted = await waiting;
    attempts.push(admitted);
    await vi.advanceTimersByTimeAsync(19);
    admitted.check();
    await vi.advanceTimersByTimeAsync(1);
    expect(admitted.signal.reason).toMatchObject({ code: 'RESUME_READ_TIMEOUT' });
    (await start()).check();
  });

  it('reports timeout when decoding fails after the deadline but before the timer runs', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const attempt = await beginResumeRead({ limits: { timeoutMs: 100 } });
    attempts.push(attempt);
    await expect(attempt.run(async () => {
      vi.advanceTimersByTime(100);
      throw new Error('late read error');
    })).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('keeps cancellation distinct and clears even a long explicit timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const abort = controller();
    const attempt = await beginResumeRead({
      signal: abort.signal,
      limits: { timeoutMs: 2 ** 31 },
    });
    attempts.push(attempt);
    await vi.advanceTimersByTimeAsync(10);
    attempt.check();
    abort.abort();
    expect(attempt.signal.reason).toMatchObject({ code: 'RESUME_READ_CANCELLED' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps default reads and queued requests alive beyond 60 seconds until cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const abort = controller();
    const active = await startInLastSlot(abort.signal);
    let admitted = false;
    const pending = start().then((attempt) => {
      admitted = true;
      return attempt;
    });
    // Observe rejection even when the old deadline makes an earlier assertion fail.
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(active.signal.aborted).toBe(false);
    expect(admitted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(await active.run(async () => 'continued')).toBe('continued');
    abort.abort();
    expect(() => active.check()).toThrow(
      expect.objectContaining({ reason: 'cancelled' }),
    );
    const next = await pending;
    expect(admitted).toBe(true);
    next.check();
  });

  it('shares one snapshot retry across read and Writer stages without resetting cumulative work', async () => {
    const attempt = await start();
    attempt.addReadBytes(64);
    attempt.retrySnapshot();
    attempt.resetRetained();
    expect(attempt.stats.bytesRead).toBe(64);
    expect(attempt.stats.snapshotRetries).toBe(1);
    expect(() => attempt.retrySnapshot()).toThrow(expect.objectContaining({ reason: 'snapshot' }));
    (await start()).check();
  });

});

describe('process-wide resume admission and ownership', () => {
  it('holds four leases across read stages and admits waiters in FIFO order as any lease finishes', async () => {
    const active = await Promise.all(Array.from({ length: 4 }, () => start()));
    const admitted: number[] = [];
    const fifth = start().then((attempt) => {
      admitted.push(5);
      return attempt;
    });
    const sixth = start().then((attempt) => {
      admitted.push(6);
      return attempt;
    });
    expect(await active[0].run(async () => 'structure')).toBe('structure');
    expect(await active[0].run(async () => 'body')).toBe('body');
    expect(admitted).toEqual([]);
    active[3].finish();
    active[3].finish();
    await fifth;
    expect(admitted).toEqual([5]);
    active[1].finish();
    await sixth;
    expect(admitted).toEqual([5, 6]);
    active[0].check();
    expect(() => active[3].check()).toThrow(
      expect.objectContaining({ reason: 'cancelled' }),
    );
  });

  it('accepts 64 waiters, rejects the 69th request and reuses a cancelled queue slot', async () => {
    const active = await startInLastSlot();
    const signals = Array.from({ length: 64 }, () => controller());
    const pending = signals.map((value) =>
      start(value.signal).then(
        (attempt) => ({ attempt }),
        (error: unknown) => ({ error }),
      ),
    );
    await expect(start()).rejects.toMatchObject({ code: 'RESUME_READ_BUSY' });
    signals[3].abort(new Error('private-content'));
    expect(await pending[3]).toMatchObject({ error: { reason: 'cancelled' } });
    const replacement = start();
    active.finish();
    for (let index = 0; index < pending.length; index++) {
      if (index === 3) continue;
      const result = await pending[index];
      expect(result).toHaveProperty('attempt');
      if ('attempt' in result) result.attempt.finish();
    }
    (await replacement).check();
  });

  it('does not acquire a lease for a pre-aborted request or retain its raw abort reason', async () => {
    const abort = controller();
    abort.abort(new Error('/private/path and content'));
    await expect(start(abort.signal)).rejects.toMatchObject({
      reason: 'cancelled',
      message: 'Transcript resume failed: cancelled.',
    });
    (await start()).check();
  });

  it('defers finish and cancellation release until an ongoing read run has actually stopped', async () => {
    const abort = controller();
    const attempt = await startInLastSlot(abort.signal);
    const reading = deferred<void>();
    const result = attempt
      .run(() => reading.promise)
      .catch((error: unknown) => error);
    let admitted = false;
    const next = start().then((value) => {
      admitted = true;
      return value;
    });
    abort.abort();
    attempt.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(admitted).toBe(false);
    reading.resolve();
    expect(await result).toMatchObject({ reason: 'cancelled' });
    (await next).check();
  });

  it('preserves I/O errors and releases only when the owner finishes', async () => {
    const attempt = await startInLastSlot();
    const ioError = new Error('I/O operation failed');
    await expect(
      attempt.run(async () => {
        throw ioError;
      }),
    ).rejects.toBe(ioError);
    // 非恢复错误不改写终态，也不能替持有方释放共享名额。
    expect(attempt.signal.aborted).toBe(false);
    const next = start();
    let admitted = false;
    void next.then(() => {
      admitted = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(admitted).toBe(false);
    attempt.finish();
    (await next).check();
  });

  it('reuses admission and cumulative I/O when snapshot retry is handled within the run', async () => {
    const attempt = await startInLastSlot();
    let admitted = false;
    const next = start().then((value) => {
      admitted = true;
      return value;
    });
    await attempt.run(async () => {
      try {
        attempt.addReadBytes(10);
        throw new ResumeReadError('snapshot');
      } catch (error) {
        expect(error).toMatchObject({ reason: 'snapshot' });
        attempt.resetRetained();
        attempt.check();
        attempt.addReadBytes(20);
      }
    });
    expect(attempt.stats.bytesRead).toBe(30);
    expect(admitted).toBe(false);
    attempt.finish();
    (await next).check();
  });
});
