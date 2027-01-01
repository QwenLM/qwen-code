/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { SessionCard } from './overview-model';
import type { UseOverviewSessionMoveOptions } from './use-overview-session-move';

export const CARD = {
  sessionId: 'session-a',
  workspaceCwd: '/repo/a',
  status: 'idle',
} as unknown as SessionCard;

export const WORKSPACES: DaemonWorkspaceCapability[] = [
  { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
  { id: 'ws-b', cwd: '/repo/b', primary: false, trusted: true },
];

export function makeOverviewMoveOptions(
  overrides: Partial<UseOverviewSessionMoveOptions> = {},
): UseOverviewSessionMoveOptions {
  return {
    sessionMoveEnabled: true,
    features: ['session_move_v1'],
    registeredWorkspaces: WORKSPACES,
    primaryCwd: '/repo/a',
    batchBusy: false,
    sessionByIdentity: new Map<string, DaemonSessionSummary>(),
    cardHasLiveWork: () => false,
    moveSession: async (sessionId, options) => ({
      sessionId,
      workspaceCwd: options.targetCwd,
    }),
    refreshWorkspace: vi.fn(),
    reloadData: vi.fn(async () => undefined),
    setRowSelection: vi.fn(),
    setActionError: vi.fn(),
    onOpenSession: vi.fn(),
    panelRef: { current: null },
    t: (key) => key,
    ...overrides,
  };
}
