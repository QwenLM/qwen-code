/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  captureNavigationApproval,
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
  runGuardedCreateSession,
  runNavigationWithGuardAsync,
  runWithNavigationApprovalAsync,
} from './unsaved-navigation-guard';
describe('unsaved navigation guard', () => {
  it('returns the action promise directly when no guard is active', () => {
    const pending = new Promise<number>(() => {});
    const proceed = vi.fn(() => pending);
    expect(runNavigationWithGuardAsync(proceed)).toBe(pending);
    expect(runGuardedCreateSession(proceed)).toBe(pending);
  });
  it('keeps an async guarded action pending until navigation continues', async () => {
    const proceed = vi.fn(async () => {
      const approval = captureNavigationApproval();
      await Promise.resolve();
      return runWithNavigationApprovalAsync(approval, () => 'loaded');
    });
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((callback) => {
      guarded.push(callback);
    });
    try {
      const pending = runNavigationWithGuardAsync(proceed);
      const settled = vi.fn();
      void pending.then(settled, settled);
      expect(guarded).toHaveLength(1);
      expect(proceed).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      continueGuardedNavigation(guarded[0]!);
      await expect(pending).resolves.toBe('loaded');
      expect(proceed).toHaveBeenCalledOnce();
      expect(guarded).toHaveLength(1);
    } finally {
      unregister();
    }
  });
  it('propagates async rejections and synchronous throws after continuation', async () => {
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((callback) => {
      guarded.push(callback);
    });
    try {
      const rejected = runNavigationWithGuardAsync(async () => {
        throw new Error('async failed');
      });
      continueGuardedNavigation(guarded.shift()!);
      await expect(rejected).rejects.toThrow('async failed');
      const thrown = runNavigationWithGuardAsync(() => {
        throw new Error('sync failed');
      });
      continueGuardedNavigation(guarded.shift()!);
      await expect(thrown).rejects.toThrow('sync failed');
    } finally {
      unregister();
    }
  });
  it('rejects with an AbortError and skips the action when the guard cancels', async () => {
    const proceed = vi.fn();
    const unregister = registerUnsavedNavigationGuard((_callback, cancel) => {
      cancel();
    });
    try {
      const pending = runNavigationWithGuardAsync(proceed);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(proceed).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});
