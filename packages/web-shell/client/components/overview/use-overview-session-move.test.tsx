// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { SessionCard } from './overview-model';
import {
  useOverviewSessionMove,
  type UseOverviewSessionMoveOptions,
} from './use-overview-session-move';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const CARD = {
  sessionId: 'session-a',
  workspaceCwd: '/repo/a',
  status: 'idle',
} as unknown as SessionCard;

const WORKSPACES: DaemonWorkspaceCapability[] = [
  { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
  { id: 'ws-b', cwd: '/repo/b', primary: false, trusted: true },
];

function makeOptions(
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
    isCurrentCard: () => false,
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

describe('useOverviewSessionMove', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useOverviewSessionMove>;

  function Harness({ options }: { options: UseOverviewSessionMoveOptions }) {
    latest = useOverviewSessionMove(options);
    return null;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('keeps move callbacks referentially stable across session/capability refreshes', () => {
    act(() => {
      root.render(<Harness options={makeOptions()} />);
    });
    const first = latest;
    expect(first.canMoveCard(CARD)).toBe(true);
    expect(first.isMoveCardRunning(CARD)).toBe(false);

    act(() => {
      root.render(
        <Harness
          options={makeOptions({
            features: ['session_move_v1'],
            registeredWorkspaces: [...WORKSPACES],
            sessionByIdentity: new Map<string, DaemonSessionSummary>(),
            moveSession: async (sessionId, options) => ({
              sessionId,
              workspaceCwd: options.targetCwd,
            }),
          })}
        />,
      );
    });
    expect(latest.canMoveCard).toBe(first.canMoveCard);
    expect(latest.isMoveCardRunning).toBe(first.isMoveCardRunning);
    expect(latest.requestMoveCards).toBe(first.requestMoveCards);
    expect(latest.canMoveCard(CARD)).toBe(true);

    act(() => {
      root.render(
        <Harness options={makeOptions({ sessionMoveEnabled: false })} />,
      );
    });
    expect(latest.canMoveCard).toBe(first.canMoveCard);
    expect(latest.canMoveCard(CARD)).toBe(false);
  });
});
