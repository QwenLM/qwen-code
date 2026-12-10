/* @vitest-environment node */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  createSessionPrRefreshAction,
  resolveSessionPrWorkspaceScope,
} from './session-pr-refresh';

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

describe('resolveSessionPrWorkspaceScope', () => {
  const workspaces = [
    { id: 'w-primary', cwd: '/repo/primary', primary: true, trusted: true },
    { id: 'w-second', cwd: '/repo/second', primary: false, trusted: true },
    {
      id: 'w-untrusted',
      cwd: '/repo/untrusted',
      primary: false,
      trusted: false,
    },
  ];

  it('resolves trusted primary (explicit and omitted cwd) and trusted secondary workspaces', () => {
    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: '/repo/primary',
        workspaces,
        primaryWorkspaceCwd: '/repo/primary',
      }),
    ).toEqual({ kind: 'primary', cwd: '/repo/primary' });

    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: undefined,
        workspaces,
        primaryWorkspaceCwd: '/repo/primary',
      }),
    ).toEqual({ kind: 'primary', cwd: '/repo/primary' });

    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: '/repo/second',
        workspaces,
        primaryWorkspaceCwd: '/repo/primary',
      }),
    ).toEqual({
      kind: 'restricted',
      cwd: '/repo/second',
      workspace: workspaces[1],
    });
  });

  it('marks untrusted workspaces (including untrusted primary) and unregistered advertised cwds non-refreshable', () => {
    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: '/repo/untrusted',
        workspaces,
        primaryWorkspaceCwd: '/repo/primary',
      }).kind,
    ).toBe('untrusted');

    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: '/repo/primary',
        workspaces: [{ ...workspaces[0]!, trusted: false }],
        primaryWorkspaceCwd: '/repo/primary',
      }).kind,
    ).toBe('untrusted');

    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: '/repo/ghost',
        workspaces,
        primaryWorkspaceCwd: '/repo/primary',
      }),
    ).toEqual({ kind: 'unknown', cwd: '/repo/ghost' });

    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: undefined,
        workspaces: [],
        primaryWorkspaceCwd: '/repo/stale',
      }),
    ).toEqual({ kind: 'unknown', cwd: '/repo/stale' });
  });

  it('handles unadvertised legacy single-workspace daemons strictly by primary cwd', () => {
    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: '/repo/legacy',
        workspaces: undefined,
        primaryWorkspaceCwd: '/repo/legacy',
      }),
    ).toEqual({ kind: 'primary', cwd: '/repo/legacy' });

    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: '/repo/other',
        workspaces: undefined,
        primaryWorkspaceCwd: '/repo/legacy',
      }),
    ).toEqual({ kind: 'unknown', cwd: '/repo/other' });
  });
});
