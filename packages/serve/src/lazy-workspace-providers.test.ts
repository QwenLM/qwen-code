/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createLazyDaemonStatusProvider,
  createLazyWorkspaceProvidersStatusProvider,
  createDeferredWorkspaceSkillsStatusProvider,
} from './lazy-workspace-providers.js';

describe('lazy workspace providers', () => {
  it('defers DaemonStatusProvider construction until first call and caches the instance', async () => {
    const envStatus = { ok: true };
    const cells = [{ name: 'cell' }];
    const getEnvStatus = vi.fn(async () => envStatus as never);
    const getDaemonPreflightCells = vi.fn(async () => cells as never);
    const factory = vi.fn(() => ({
      getEnvStatus,
      getDaemonPreflightCells,
    }));

    const lazy = createLazyDaemonStatusProvider(factory);
    expect(factory).not.toHaveBeenCalled();

    // Forward the inner result, not just the call: a wrapper that drops the
    // return value would satisfy a call-count-only assertion.
    expect(await lazy.getEnvStatus('/ws/a', false)).toBe(envStatus);
    expect(await lazy.getDaemonPreflightCells('/ws/a')).toBe(cells);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(getEnvStatus).toHaveBeenCalledWith('/ws/a', false);
    expect(getDaemonPreflightCells).toHaveBeenCalledWith('/ws/a');
  });

  it('defers WorkspaceProvidersStatusProvider construction until first call', async () => {
    const status = { providers: [] };
    const inner = vi.fn(async () => status as never);
    const factory = vi.fn(() => inner);

    const lazy = createLazyWorkspaceProvidersStatusProvider(factory);
    expect(factory).not.toHaveBeenCalled();

    expect(await lazy('/ws/a', true)).toBe(status);
    expect(await lazy('/ws/a', false)).toBe(status);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(2);
    expect(inner).toHaveBeenNthCalledWith(1, '/ws/a', true);
    expect(inner).toHaveBeenNthCalledWith(2, '/ws/a', false);
  });

  it('keeps invalidate() and dispose() zero-cost no-ops when WorkspaceSkillsStatusProvider was never read', async () => {
    const invalidate = vi.fn();
    const dispose = vi.fn(async () => {});
    const status = { skills: [] };
    const snapshot = vi.fn(async () => ({
      workspaceCwd: '/ws/a',
      skills: [],
    }));
    const inner = Object.assign(
      vi.fn(async () => status as never),
      {
        invalidate,
        dispose,
        snapshot,
      },
    );
    const factory = vi.fn(() => inner);

    const lazy = createDeferredWorkspaceSkillsStatusProvider(factory);
    lazy.invalidate?.('/ws/a');
    await lazy.dispose?.();
    expect(factory).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();

    expect(await lazy('/ws/a')).toBe(status);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(await lazy.snapshot('/ws/a')).toEqual({
      workspaceCwd: '/ws/a',
      skills: [],
    });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledWith('/ws/a');
    lazy.invalidate?.('/ws/a');
    await lazy.dispose?.();
    expect(invalidate).toHaveBeenCalledWith('/ws/a');
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
