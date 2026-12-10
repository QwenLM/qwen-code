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
});
