/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { closeDaemonForUpdateRestart } from './daemon-update-restart.js';
import {
  isWorktreeRetentionFlushError,
  WorktreeRetentionFlushError,
} from './server/workspace-shutdown.js';

describe('update restart with final ownership capture outcomes', () => {
  it.each([false, true] as const)(
    'rejects retention flush failures even when the listener is closed (wrapped=%s)',
    async (wrapped) => {
      const inner = new WorktreeRetentionFlushError([
        new Error('claim write refused'),
      ]);
      const failure = wrapped
        ? new AggregateError([inner], 'Serve app drain is incomplete')
        : inner;
      const lifecycle = {
        close: vi.fn().mockRejectedValue(failure),
        isListenerClosed: () => true,
      };
      const target = { killAllSync: vi.fn(), activeProcessCount: 0 };
      const logWarning = vi.fn();

      const rejection = closeDaemonForUpdateRestart({
        lifecycle,
        hasBlockingShutdownState: () => false,
        getCleanupTargets: () => [target],
        logWarning,
      });
      if (wrapped) {
        await expect(rejection).rejects.toBe(failure);
      } else {
        await expect(rejection).rejects.toBe(inner);
      }
      expect(target.killAllSync).not.toHaveBeenCalled();
      expect(isWorktreeRetentionFlushError(failure)).toBe(true);
      expect(logWarning).toHaveBeenCalledOnce();
    },
  );

  it('retains ordinary incomplete-shutdown fallback', async () => {
    const target = { killAllSync: vi.fn(), activeProcessCount: 0 };
    const logWarning = vi.fn();
    await closeDaemonForUpdateRestart({
      lifecycle: {
        close: vi.fn().mockRejectedValue(new Error('ordinary teardown issue')),
        isListenerClosed: () => true,
      },
      hasBlockingShutdownState: () => false,
      getCleanupTargets: () => [target],
      logWarning,
    });
    expect(target.killAllSync).toHaveBeenCalledOnce();
    expect(logWarning).toHaveBeenCalledOnce();
  });
});
