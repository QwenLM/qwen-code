/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { resolveAppLiveStateWorkspaceCwds } from './app-live-state-workspaces';

const isAbs = (cwd: string) => cwd.startsWith('/');

function ws(
  cwd: string,
  overrides: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: cwd,
    cwd,
    primary: false,
    trusted: true,
    ...overrides,
  };
}

describe('resolveAppLiveStateWorkspaceCwds', () => {
  it('fills only overview workspaces not covered by another live-state owner when the sidebar is enabled', () => {
    const workspaces = [
      ws('/w1', { primary: true }),
      ws('/w2'),
      ws('/w3'),
      ws('/live', { kind: 'live' }),
      ws('/untrusted', { trusted: false }),
      ws('relative/path'),
    ];
    const counts: Record<string, number> = {
      '/w1': 1, // covered by sidebar
      '/w2': 1, // covered only by App itself
      '/w3': 0, // uncovered
    };
    const result = resolveAppLiveStateWorkspaceCwds({
      sidebarEnabled: true,
      workspaces,
      trustedLiveWorkspaces: [workspaces[3]!],
      splitPaneWorkspaces: ['/w3'],
      overviewLiveStateWorkspaceCwds: [
        '/w1',
        '/w2',
        '/w3',
        '/live',
        '/untrusted',
        'relative/path',
      ],
      getLiveStateUserCount: (cwd) => counts[cwd] ?? 0,
      selfRetainedCwds: new Set(['/w2']),
      isAbsolutePath: isAbs,
    });
    expect(result).toEqual(['/w2', '/w3']);
  });

  it('releases a self-retained workspace once a second owner retains it', () => {
    const result = resolveAppLiveStateWorkspaceCwds({
      sidebarEnabled: true,
      workspaces: [ws('/w1', { primary: true }), ws('/w2')],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: ['/w1', '/w2'],
      getLiveStateUserCount: (cwd) => (cwd === '/w2' ? 2 : 1),
      selfRetainedCwds: new Set(['/w2']),
      isAbsolutePath: isAbs,
    });
    expect(result).toEqual([]);
  });

  it('handles legacy single-workspace daemons without a workspaces list', () => {
    const sidebarResult = resolveAppLiveStateWorkspaceCwds({
      sidebarEnabled: true,
      workspaces: [],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: ['/legacy'],
      connectionWorkspaceCwd: '/legacy',
      getLiveStateUserCount: () => 0,
      isAbsolutePath: isAbs,
    });
    expect(sidebarResult).toEqual(['/legacy']);

    const sidebarlessResult = resolveAppLiveStateWorkspaceCwds({
      sidebarEnabled: false,
      workspaces: [],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: ['/legacy'],
      connectionWorkspaceCwd: '/legacy',
      getLiveStateUserCount: () => 0,
      isAbsolutePath: isAbs,
    });
    expect(sidebarlessResult).toEqual(['/legacy']);

    const relativeResult = resolveAppLiveStateWorkspaceCwds({
      sidebarEnabled: false,
      workspaces: [],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: ['relative'],
      connectionWorkspaceCwd: 'relative',
      getLiveStateUserCount: () => 0,
      isAbsolutePath: isAbs,
    });
    expect(relativeResult).toEqual([]);
  });

  it('returns empty when sidebar is enabled and overview reports nothing', () => {
    const result = resolveAppLiveStateWorkspaceCwds({
      sidebarEnabled: true,
      workspaces: [ws('/w1', { primary: true })],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: ['/w1'],
      overviewLiveStateWorkspaceCwds: [],
      connectionSessionId: 's1',
      connectionWorkspaceCwd: '/w1',
      getLiveStateUserCount: () => 0,
      isAbsolutePath: isAbs,
    });
    expect(result).toEqual([]);
  });

  it('derives the open overview scope before any report, honouring the host lock and trust filters', () => {
    const workspaces = [
      ws('/w1', { primary: true }),
      ws('/w2'),
      ws('/untrusted', { trusted: false }),
      ws('/live', { kind: 'live' }),
      ws('relative'),
    ];
    const base = {
      sidebarEnabled: true,
      workspaces,
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: [],
      overviewOpen: true,
      getLiveStateUserCount: (cwd: string) => (cwd === '/w1' ? 1 : 0),
      isAbsolutePath: isAbs,
    };
    // Only /w1 is already covered by the sidebar; /w2 is the gap.
    expect(resolveAppLiveStateWorkspaceCwds(base)).toEqual(['/w2']);
    // A host-locked shell shows only its own workspace.
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        lockedWorkspaceCwd: '/w2',
      }),
    ).toEqual(['/w2']);
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        lockedWorkspaceCwd: '/w1',
      }),
    ).toEqual([]);
    // Closed overview must not widen coverage.
    expect(
      resolveAppLiveStateWorkspaceCwds({ ...base, overviewOpen: false }),
    ).toEqual([]);
  });

  it('covers trusted Live connection workspaces from the App poller in sidebar layouts', () => {
    const liveA = ws('/live-a', { kind: 'live' });
    const liveB = ws('/live-b', { kind: 'live' });
    const liveUntrusted = ws('/live-untrusted', {
      kind: 'live',
      trusted: false,
    });
    const liveRelative = ws('relative-live', { kind: 'live' });
    const base = {
      sidebarEnabled: true,
      workspaces: [liveA, liveB, liveUntrusted, liveRelative],
      trustedLiveWorkspaces: [liveA, liveB, liveUntrusted, liveRelative],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: [],
      connectionSessionId: 'live-session',
      connectionSessionContextKind: 'live',
      getLiveStateUserCount: () => 0,
      isAbsolutePath: isAbs,
    };
    expect(resolveAppLiveStateWorkspaceCwds(base)).toEqual([
      '/live-a',
      '/live-b',
    ]);
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        getLiveStateUserCount: (cwd: string) => (cwd === '/live-a' ? 1 : 0),
      }),
    ).toEqual(['/live-b']);
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        connectionSessionId: undefined,
      }),
    ).toEqual([]);
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        connectionSessionContextKind: 'local',
      }),
    ).toEqual([]);
  });

  it('keeps live, untrusted and relative workspaces out of the derived overview scope in sidebarless mode', () => {
    // The sidebarless branch filters only trust + absolute path, so the derived
    // overview scope must exclude `kind: 'live'` itself.
    const result = resolveAppLiveStateWorkspaceCwds({
      sidebarEnabled: false,
      workspaces: [
        ws('/w1', { primary: true }),
        ws('/live', { kind: 'live' }),
        ws('/untrusted', { trusted: false }),
        ws('relative'),
      ],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: [],
      overviewOpen: true,
      getLiveStateUserCount: () => 0,
      isAbsolutePath: isAbs,
    });
    expect(result).toEqual(['/w1']);
  });

  it('derives the legacy single-workspace overview scope only for an absolute unlocked cwd', () => {
    const base = {
      sidebarEnabled: true,
      workspaces: [],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: [],
      overviewOpen: true,
      getLiveStateUserCount: () => 0,
      isAbsolutePath: isAbs,
    };
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        connectionWorkspaceCwd: '/legacy',
      }),
    ).toEqual(['/legacy']);
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        connectionWorkspaceCwd: 'relative',
      }),
    ).toEqual([]);
    expect(
      resolveAppLiveStateWorkspaceCwds({
        ...base,
        connectionWorkspaceCwd: '/legacy',
        lockedWorkspaceCwd: '/elsewhere',
      }),
    ).toEqual([]);
  });
});
