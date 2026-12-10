/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createLazyDaemonStatusProvider,
  createLazyWorkspaceProvidersStatusProvider,
  createLazyWorkspaceSkillsStatusProvider,
} from './lazy-workspace-providers.js';

describe('lazy workspace providers', () => {
  it('defers DaemonStatusProvider construction until first call and caches the instance', async () => {
    const getEnvStatus = vi.fn(async () => ({ ok: true }) as never);
    const getDaemonPreflightCells = vi.fn(async () => [] as never);
    const factory = vi.fn(() => ({
      getEnvStatus,
      getDaemonPreflightCells,
    }));

    const lazy = createLazyDaemonStatusProvider(factory);
    expect(factory).not.toHaveBeenCalled();

    await lazy.getEnvStatus('/ws/a', false);
    await lazy.getDaemonPreflightCells('/ws/a');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(getEnvStatus).toHaveBeenCalledWith('/ws/a', false);
    expect(getDaemonPreflightCells).toHaveBeenCalledWith('/ws/a');
  });

  it('defers WorkspaceProvidersStatusProvider construction until first call', async () => {
    const inner = vi.fn(async () => ({ providers: [] }) as never);
    const factory = vi.fn(() => inner);

    const lazy = createLazyWorkspaceProvidersStatusProvider(factory);
    expect(factory).not.toHaveBeenCalled();

    await lazy('/ws/a', true);
    await lazy('/ws/a', false);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('keeps invalidate() and dispose() zero-cost no-ops when WorkspaceSkillsStatusProvider was never read', async () => {
    const invalidate = vi.fn();
    const dispose = vi.fn(async () => {});
    const inner = Object.assign(
      vi.fn(async () => ({ skills: [] }) as never),
      { invalidate, dispose },
    );
    const factory = vi.fn(() => inner);

    const lazy = createLazyWorkspaceSkillsStatusProvider(factory);
    lazy.invalidate?.('/ws/a');
    await lazy.dispose?.();
    expect(factory).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();

    await lazy('/ws/a');
    expect(factory).toHaveBeenCalledTimes(1);
    lazy.invalidate?.('/ws/a');
    await lazy.dispose?.();
    expect(invalidate).toHaveBeenCalledWith('/ws/a');
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
