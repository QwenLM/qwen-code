/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    sessionLogger: { ...actual.sessionLogger, event: vi.fn() },
  };
});

import { sessionLogger } from '@qwen-code/core';
import {
  classifyFatalCliCrash,
  reportConfirmedCliCrash,
  resetConfirmedCliCrashForTesting,
} from './confirmedCrash.js';

describe('confirmed Crash reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConfirmedCliCrashForTesting();
  });

  it('classifies JavaScript-visible OOM errors', () => {
    expect(
      classifyFatalCliCrash(
        Object.assign(new Error('worker stopped'), {
          code: 'ERR_WORKER_OUT_OF_MEMORY',
        }),
        'uncaught_exception',
      ),
    ).toBe('oom');
    expect(
      classifyFatalCliCrash(
        new Error('FATAL ERROR: JavaScript heap out of memory'),
        'unhandled_rejection',
      ),
    ).toBe('oom');
  });

  it('keeps the caller fallback for non-OOM failures', () => {
    expect(
      classifyFatalCliCrash(
        new Error('ordinary failure'),
        'unhandled_rejection',
      ),
    ).toBe('unhandled_rejection');
    expect(
      classifyFatalCliCrash(
        new Error('HTTP 503: model out of memory'),
        'unhandled_rejection',
      ),
    ).toBe('unhandled_rejection');
  });

  it('emits only the first confirmed Crash for a process', () => {
    const common = {
      errorOrigin: 'cli' as const,
      exitCode: 1,
      exitReason: 'error' as const,
    };

    expect(
      reportConfirmedCliCrash({
        ...common,
        error: new Error('first'),
        errorLocation: 'gemini.uncaughtException',
        fallbackCrashType: 'uncaught_exception',
      }),
    ).toBe(true);
    expect(
      reportConfirmedCliCrash({
        ...common,
        error: new Error('second'),
        errorLocation: 'gemini.unhandledRejection',
        fallbackCrashType: 'unhandled_rejection',
      }),
    ).toBe(false);

    expect(sessionLogger.event).toHaveBeenCalledTimes(1);
    expect(sessionLogger.event).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'cli.crash',
        data: expect.objectContaining({
          crash_type: 'uncaught_exception',
          error_location: 'gemini.uncaughtException',
        }),
      }),
    );
  });
});
