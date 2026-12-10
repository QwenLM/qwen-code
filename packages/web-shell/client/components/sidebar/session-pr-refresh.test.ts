/* @vitest-environment node */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { createSessionPrRefreshAction } from './session-pr-refresh';

const binding = {
  number: 42,
  url: 'https://github.com/o/r/pull/42',
  state: 'open' as const,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('createSessionPrRefreshAction', () => {
  it('withholds standalone and legacy-daemon refresh entry points', () => {
    const client = { workspaceByCwd: vi.fn() };
    for (const [standalone, workspaceQualifiedRestCoreEnabled] of [
      [true, true],
      [false, false],
    ]) {
      const action = createSessionPrRefreshAction(
        {
          scope: { kind: 'primary', cwd: '/repo/legacy' },
          client,
          standalone,
          workspaceQualifiedRestCoreEnabled,
          refreshWorkspace: vi.fn(),
        },
        'standalone-session',
      );
      expect(action).toBeUndefined();
    }
    expect(client.workspaceByCwd).not.toHaveBeenCalled();
  });

  it('reconciles the legacy primary only after the actual successful result', async () => {
    vi.useFakeTimers();
    let resolveView!: (pr: DaemonSessionPrInfo) => void;
    const view = new Promise<DaemonSessionPrInfo>((resolve) => {
      resolveView = resolve;
    });
    const refreshSessionPr = vi.fn(() => view);
    const workspaceByCwd = vi.fn(() => ({ refreshSessionPr }));
    const refreshWorkspace = vi.fn(async () => {});
    const action = createSessionPrRefreshAction(
      {
        scope: { kind: 'primary', cwd: '/repo/legacy' },
        client: { workspaceByCwd },
        standalone: false,
        workspaceQualifiedRestCoreEnabled: true,
        refreshWorkspace,
      },
      'legacy-primary-session',
    );
    expect(action).toBeDefined();
    const refreshed = action!(binding);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(refreshWorkspace).not.toHaveBeenCalled();
    resolveView(binding);
    await refreshed;
    expect(refreshSessionPr).toHaveBeenCalledWith('legacy-primary-session', 42);
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);
    expect(refreshWorkspace).toHaveBeenCalledWith('/repo/legacy');
  });
});
