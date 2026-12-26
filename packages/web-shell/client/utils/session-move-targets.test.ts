/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import {
  getBulkMoveTargets,
  getMoveTargetsForSession,
  hasSessionMoveCapability,
  planSessionMoves,
} from './session-move-targets';

const WORKSPACES: DaemonWorkspaceCapability[] = [
  { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
  { id: 'ws-b', cwd: '/repo/b', primary: false, trusted: true },
  { id: 'ws-c', cwd: '/repo/c', primary: false, trusted: true },
  {
    id: 'ws-untrusted',
    cwd: '/repo/untrusted',
    primary: false,
    trusted: false,
  },
  {
    id: 'ws-live',
    cwd: '/repo/live',
    primary: false,
    trusted: true,
    kind: 'live',
  },
  {
    id: 'ws-ssh',
    cwd: '/repo/ssh',
    primary: false,
    trusted: true,
    ssh: { host: 'example.test', directory: '/repo/ssh' },
  },
];

describe('session-move-targets', () => {
  it('orders selected ancestors across gaps within each workspace', () => {
    const parent = { workspaceCwd: '/a', sessionId: 'parent' };
    const middle = {
      ...parent,
      sessionId: 'middle',
      parentSessionId: 'parent',
    };
    const child = { ...middle, sessionId: 'child', parentSessionId: 'middle' };
    const other = { ...parent, workspaceCwd: '/b' };
    expect(planSessionMoves([child, other, parent], '/a', [middle])).toEqual([
      { session: parent },
      { session: child, parent },
      { session: other },
    ]);
  });

  it('gates worktree sessions behind session_move_worktree_v1', () => {
    expect(hasSessionMoveCapability(['session_move_v1'], false)).toBe(true);
    expect(hasSessionMoveCapability(['session_move_v1'], true)).toBe(false);
    expect(
      hasSessionMoveCapability(
        ['session_move_v1', 'session_move_worktree_v1'],
        true,
      ),
    ).toBe(true);
  });

  it('returns eligible targets for worktree sessions only when session_move_worktree_v1 is advertised', () => {
    const wtSession = {
      sessionId: 's1',
      workspaceCwd: '/repo/a',
      worktree: {
        slug: 'feat-1',
        path: '/repo/a/.qwen/worktrees/feat-1',
        branch: 'feat-1',
      },
    };
    expect(
      getMoveTargetsForSession(wtSession, {
        features: ['session_move_v1'],
        workspaces: WORKSPACES,
      }),
    ).toEqual([]);

    expect(
      getMoveTargetsForSession(wtSession, {
        features: ['session_move_v1', 'session_move_worktree_v1'],
        workspaces: WORKSPACES,
      }).map((t) => t.cwd),
    ).toEqual(['/repo/b', '/repo/c']);
  });

  it('computes bulk targets for single-source and multi-source selections', () => {
    const singleSource = getBulkMoveTargets(
      [
        { sessionId: 's1', workspaceCwd: '/repo/a' },
        { sessionId: 's2', workspaceCwd: '/repo/a' },
      ],
      {
        features: ['session_move_v1'],
        workspaces: WORKSPACES,
      },
    );
    expect(singleSource.movableSessions).toHaveLength(2);
    expect(singleSource.targets.map((t) => t.cwd)).toEqual([
      '/repo/b',
      '/repo/c',
    ]);

    const multiSource = getBulkMoveTargets(
      [
        { sessionId: 's1', workspaceCwd: '/repo/a' },
        { sessionId: 's2', workspaceCwd: '/repo/b' },
      ],
      {
        features: ['session_move_v1'],
        workspaces: WORKSPACES,
      },
    );
    expect(multiSource.movableSessions).toHaveLength(2);
    expect(multiSource.targets.map((t) => t.cwd)).toEqual([
      '/repo/a',
      '/repo/b',
      '/repo/c',
    ]);
  });
});
