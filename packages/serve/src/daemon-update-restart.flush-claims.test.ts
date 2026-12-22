/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDaemonForUpdateRestart } from './daemon-update-restart.js';
import { installServeAppLifecycle } from './serve-app-lifecycle.js';
import {
  isWorktreeRetentionFlushError,
  WorktreeRetentionFlushError,
} from './server/workspace-shutdown.js';

describe('update restart with final ownership capture outcomes', () => {
  const servers = new Set<Server>();

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.clear();
  });

  it('forwards the deferral so an aborted update restart keeps the listener open (R7-C1)', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const hostDrain = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(
        new WorktreeRetentionFlushError([new Error('claim write refused')]),
      );
    lifecycle.bindServer(server, { drainHost: hostDrain });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    const target = { killAllSync: vi.fn(), activeProcessCount: 0 };
    const logWarning = vi.fn();
    const predicate = vi.fn(() => true);
    await expect(
      closeDaemonForUpdateRestart({
        lifecycle,
        deferCloseUntilDrain: predicate,
        hasBlockingShutdownState: () => false,
        getCleanupTargets: () => [target],
        logWarning,
      }),
    ).rejects.toBeInstanceOf(WorktreeRetentionFlushError);
    expect(predicate).toHaveBeenCalled();
    expect(server.listening).toBe(true);
    expect(lifecycle.isListenerClosed()).toBe(false);
    expect(target.killAllSync).not.toHaveBeenCalled();
    expect(logWarning).toHaveBeenCalledOnce();
  });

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
