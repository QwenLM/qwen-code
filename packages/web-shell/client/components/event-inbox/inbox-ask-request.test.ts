/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonInboxAnalysis } from '@qwen-code/sdk/daemon';
import {
  analyzeInboxWithBusyRetry,
  INBOX_BUSY_RETRY_DELAYS_MS,
  isInboxAnalysisBusyError,
} from './inbox-ask-request';

const busyError = () =>
  Object.assign(
    new Error('POST /daemon/inbox/agent: Inbox analysis in progress'),
    {
      status: 429,
      body: { error: 'Inbox analysis in progress' },
    },
  );

afterEach(() => {
  vi.useRealTimers();
});

describe('inbox-ask-request', () => {
  it('retries only the explicit inbox-busy 429 response', () => {
    expect(isInboxAnalysisBusyError(busyError())).toBe(true);
    expect(
      isInboxAnalysisBusyError(
        Object.assign(new Error('Inbox analysis in progress'), {
          status: 429,
        }),
      ),
    ).toBe(true);
    expect(
      isInboxAnalysisBusyError(
        Object.assign(new Error('Inbox analysis in progress'), {
          status: 429,
          body: { error: 'rate limited' },
        }),
      ),
    ).toBe(false);
    expect(
      isInboxAnalysisBusyError(
        Object.assign(new Error('Inbox analysis in progress'), { status: 500 }),
      ),
    ).toBe(false);
    expect(isInboxAnalysisBusyError(new Error('boom'))).toBe(false);
  });

  it('backs off and returns the retried response', async () => {
    vi.useFakeTimers();
    const reply = { answer: 'Recovered' } as DaemonInboxAnalysis;
    const analyzeInbox = vi
      .fn()
      .mockRejectedValueOnce(busyError())
      .mockResolvedValueOnce(reply);
    const pending = analyzeInboxWithBusyRetry(
      { analyzeInbox },
      { modelServiceId: 'model-a', question: 'latest' },
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(INBOX_BUSY_RETRY_DELAYS_MS[0]);
    await expect(pending).resolves.toBe(reply);
    expect(analyzeInbox).toHaveBeenCalledTimes(2);
  });

  it('stops after the bounded retry budget and rethrows the busy error', async () => {
    vi.useFakeTimers();
    const error = busyError();
    const analyzeInbox = vi.fn().mockRejectedValue(error);
    const pending = analyzeInboxWithBusyRetry(
      { analyzeInbox },
      { modelServiceId: 'model-a', question: 'busy' },
      new AbortController().signal,
    );
    const rejection = pending.catch((caught: unknown) => caught);
    for (const delay of INBOX_BUSY_RETRY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(await rejection).toBe(error);
    expect(analyzeInbox).toHaveBeenCalledTimes(
      INBOX_BUSY_RETRY_DELAYS_MS.length + 1,
    );
  });

  it('cancels a pending retry wait on abort without issuing another request', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const analyzeInbox = vi
      .fn()
      .mockRejectedValueOnce(busyError())
      .mockResolvedValue({ answer: 'Late' } as DaemonInboxAnalysis);
    const pending = analyzeInboxWithBusyRetry(
      { analyzeInbox },
      { modelServiceId: 'model-a', question: 'cancel me' },
      controller.signal,
    );
    const rejection = pending.catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyzeInbox).toHaveBeenCalledTimes(1);
    controller.abort();
    const error = await rejection;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('cancelled');
    await vi.advanceTimersByTimeAsync(1000);
    expect(analyzeInbox).toHaveBeenCalledTimes(1);
  });

  it('does not retry when the request is no longer current', async () => {
    const error = busyError();
    const analyzeInbox = vi.fn().mockRejectedValue(error);
    await expect(
      analyzeInboxWithBusyRetry(
        { analyzeInbox },
        { modelServiceId: 'model-a', question: 'stale' },
        new AbortController().signal,
        { canRetry: () => false },
      ),
    ).rejects.toBe(error);
    expect(analyzeInbox).toHaveBeenCalledTimes(1);
  });

  it('retries non-busy errors zero times and preserves the original rejection', async () => {
    const error = new Error('network down');
    const analyzeInbox = vi.fn().mockRejectedValue(error);
    await expect(
      analyzeInboxWithBusyRetry(
        { analyzeInbox },
        { modelServiceId: 'model-a', question: 'fail' },
        new AbortController().signal,
      ),
    ).rejects.toBe(error);
    expect(analyzeInbox).toHaveBeenCalledTimes(1);
  });

  it('does not retry when aborted before a busy rejection settles', async () => {
    const deferred = Promise.withResolvers<DaemonInboxAnalysis>();
    const controller = new AbortController();
    const analyzeInbox = vi.fn().mockReturnValue(deferred.promise);
    const pending = analyzeInboxWithBusyRetry(
      { analyzeInbox },
      { modelServiceId: 'model-a', question: 'abort first' },
      controller.signal,
    );
    const rejection = pending.catch((caught: unknown) => caught);
    controller.abort();
    deferred.reject(busyError());
    expect(await rejection).toBeInstanceOf(Error);
    expect(analyzeInbox).toHaveBeenCalledTimes(1);
  });
});
