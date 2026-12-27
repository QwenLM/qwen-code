/* @vitest-environment node */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  SESSION_PR_REFRESH_FEATURE,
  createSessionPrRefreshAction,
  createSessionPrRefreshFactory,
  resolveHostSessionPrWorkspaceScope,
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
  it('withholds standalone and legacy-daemon refresh entry points (including daemons with workspace_qualified_rest_core only)', () => {
    const client = { workspaceByCwd: vi.fn() };
    for (const [standalone, sessionPrRefreshEnabled] of [
      [true, true],
      [false, false],
    ]) {
      const action = createSessionPrRefreshAction(
        {
          scope: { kind: 'primary', cwd: '/repo/legacy' },
          client,
          standalone,
          sessionPrRefreshEnabled,
          refreshWorkspace: vi.fn(),
        },
        'standalone-session',
      );
      expect(action).toBeUndefined();
    }
    const previousReleaseFactory = createSessionPrRefreshFactory({
      resolveScope: (session) =>
        resolveSessionPrWorkspaceScope({
          sessionWorkspaceCwd: session.workspaceCwd,
          workspaces: undefined,
          primaryWorkspaceCwd: '/repo/legacy',
        }),
      features: ['workspace_qualified_rest_core'],
      client,
      refreshWorkspace: vi.fn(),
    });
    expect(
      previousReleaseFactory({
        sessionId: 'legacy-s',
        workspaceCwd: '/repo/legacy',
      }),
    ).toBeUndefined();
    const currentReleaseFactory = createSessionPrRefreshFactory({
      resolveScope: (session) =>
        resolveSessionPrWorkspaceScope({
          sessionWorkspaceCwd: session.workspaceCwd,
          workspaces: undefined,
          primaryWorkspaceCwd: '/repo/legacy',
        }),
      features: ['workspace_qualified_rest_core', SESSION_PR_REFRESH_FEATURE],
      client,
      refreshWorkspace: vi.fn(),
    });
    expect(
      currentReleaseFactory({
        sessionId: 'current-s',
        workspaceCwd: '/repo/legacy',
      }),
    ).toBeDefined();
    expect(client.workspaceByCwd).not.toHaveBeenCalled();
  });

  it('returns the committed PR snapshot even if catalog reconciliation fails, and reconciles only after actual completion', async () => {
    vi.useFakeTimers();
    const updated: DaemonSessionPrInfo = {
      ...binding,
      activity: {
        observedAt: '2026-12-10T10:05:00Z',
        headSha: 'b'.repeat(40),
        checks: 'passing',
      },
    };
    let resolveView!: (pr: DaemonSessionPrInfo) => void;
    const view = new Promise<DaemonSessionPrInfo>((resolve) => {
      resolveView = resolve;
    });
    const refreshSessionPr = vi.fn(() => view);
    const workspaceByCwd = vi.fn(() => ({ refreshSessionPr }));
    const refreshWorkspace = vi.fn(async () => {
      throw new Error('catalog temporarily unavailable');
    });
    const action = createSessionPrRefreshAction(
      {
        scope: { kind: 'primary', cwd: '/repo/legacy' },
        client: { workspaceByCwd },
        standalone: false,
        sessionPrRefreshEnabled: true,
        refreshWorkspace,
      },
      'legacy-primary-session',
    );
    expect(action).toBeDefined();
    const refreshed = action!(binding);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(refreshWorkspace).not.toHaveBeenCalled();
    resolveView(updated);
    await expect(refreshed).resolves.toEqual(updated);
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

    expect(
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: undefined,
        workspaces: [],
        primaryWorkspaceCwd: '/repo/stale',
        allowImplicitPrimaryFallback: true,
      }),
    ).toEqual({ kind: 'primary', cwd: '/repo/stale' });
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

  it('uses resolveScope as the single resolution path in createSessionPrRefreshFactory', () => {
    const client = { workspaceByCwd: vi.fn() };
    const strictFactory = createSessionPrRefreshFactory({
      resolveScope: (session) =>
        resolveSessionPrWorkspaceScope({
          sessionWorkspaceCwd: session.workspaceCwd,
          workspaces: [],
          primaryWorkspaceCwd: '/repo/primary',
        }),
      features: [SESSION_PR_REFRESH_FEATURE],
      client,
      refreshWorkspace: vi.fn(),
    });
    expect(strictFactory({ sessionId: 's1' })).toBeUndefined();

    const fallbackFactory = createSessionPrRefreshFactory({
      resolveScope: (session) =>
        resolveSessionPrWorkspaceScope({
          sessionWorkspaceCwd: session.workspaceCwd,
          workspaces: [],
          primaryWorkspaceCwd: '/repo/primary',
          allowImplicitPrimaryFallback: true,
        }),
      features: [SESSION_PR_REFRESH_FEATURE],
      client,
      refreshWorkspace: vi.fn(),
    });
    expect(fallbackFactory({ sessionId: 's1' })).toBeDefined();

    const customResolveScope = vi.fn(() => ({
      kind: 'primary' as const,
      cwd: '/repo/from-host',
    }));
    const delegatedFactory = createSessionPrRefreshFactory({
      resolveScope: customResolveScope,
      features: [SESSION_PR_REFRESH_FEATURE],
      client,
      refreshWorkspace: vi.fn(),
    });
    expect(delegatedFactory({ sessionId: 's2' })).toBeDefined();
    expect(customResolveScope).toHaveBeenCalledWith({ sessionId: 's2' });
  });
});

describe('resolveHostSessionPrWorkspaceScope', () => {
  it('resolves the unadvertised legacy host by its capability workspace cwd', () => {
    const legacyHost = {
      connectionCapabilities: { workspaceCwd: '/repo/legacy' },
    };
    expect(
      resolveHostSessionPrWorkspaceScope({
        ...legacyHost,
        sessionWorkspaceCwd: '/repo/legacy',
      }),
    ).toEqual({ kind: 'primary', cwd: '/repo/legacy' });

    expect(
      resolveHostSessionPrWorkspaceScope({
        ...legacyHost,
        sessionWorkspaceCwd: '/repo/other',
      }),
    ).toEqual({ kind: 'unknown', cwd: '/repo/other' });

    expect(
      resolveHostSessionPrWorkspaceScope({
        ...legacyHost,
        sessionWorkspaceCwd: undefined,
      }),
    ).toEqual({ kind: 'primary', cwd: '/repo/legacy' });
  });

  it('uses the registered primary and workspace capability cwd before the connection fallback', () => {
    const workspaces = [
      { id: 'primary', cwd: '/repo/primary', primary: true, trusted: true },
      { id: 'second', cwd: '/repo/second', primary: false, trusted: true },
    ];
    const host = {
      workspaces,
      workspaceCapabilities: { workspaces, workspaceCwd: '/repo/primary' },
      connectionCapabilities: {
        workspaces,
        workspaceCwd: '/repo/connection',
      },
      connectionWorkspaceCwd: '/repo/connection',
    };
    expect(
      resolveHostSessionPrWorkspaceScope({
        ...host,
        sessionWorkspaceCwd: '/repo/primary',
      }),
    ).toEqual({ kind: 'primary', cwd: '/repo/primary' });
    expect(
      resolveHostSessionPrWorkspaceScope({
        ...host,
        sessionWorkspaceCwd: '/repo/second',
      }),
    ).toMatchObject({ kind: 'restricted', cwd: '/repo/second' });
    expect(
      resolveHostSessionPrWorkspaceScope({
        ...host,
        sessionWorkspaceCwd: '/repo/ghost',
      }),
    ).toEqual({ kind: 'unknown', cwd: '/repo/ghost' });
  });
});
