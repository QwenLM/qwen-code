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

  it('skips a child card covered by the parent group move and clears both selections', async () => {
    const parent = {
      ...CARD,
      sessionId: 'parent',
      workspaceCwd: '/repo/a',
    } as SessionCard;
    const child = {
      ...CARD,
      sessionId: 'child',
      workspaceCwd: '/repo/a',
    } as SessionCard;
    const moveSession = vi.fn(
      async (sessionId: string, options: { targetCwd: string }) => {
        if (sessionId === 'parent') {
          return {
            sessionId,
            workspaceCwd: options.targetCwd,
            movedSessionIds: ['parent', 'child'],
          };
        }
        throw new Error('child should not be moved separately');
      },
    );
    const setRowSelection = vi.fn();
    const onOpenSession = vi.fn();
    act(() => {
      root.render(
        <Harness
          options={makeOptions({
            moveSession,
            setRowSelection,
            onOpenSession,
            isCurrentCard: (card) => card.sessionId === 'child',
          })}
        />,
      );
    });

    act(() => {
      latest.requestMoveCards([parent, child]);
    });
    expect(latest.moveTarget).not.toBeNull();
    await act(async () => {
      await latest.submitMove('/repo/b');
    });

    expect(moveSession).toHaveBeenCalledTimes(1);
    expect(moveSession).toHaveBeenCalledWith('parent', {
      targetCwd: '/repo/b',
      workspaceCwd: '/repo/a',
    });
    expect(latest.moveError).toBeUndefined();
    expect(latest.moveTarget).toBeNull();
    const updater = setRowSelection.mock.calls[0]?.[0] as
      | ((previous: Record<string, boolean>) => Record<string, boolean>)
      | undefined;
    expect(updater).toBeTypeOf('function');
    expect(
      updater!({
        '/repo/a\0parent': true,
        '/repo/a\0child': true,
        '/repo/a\0other': true,
      }),
    ).toEqual({ '/repo/a\0other': true });
    expect(onOpenSession).toHaveBeenCalledWith('child', '/repo/b');
  });

  it('keeps moveSubmitting busy while reloadData is pending and blocks a second submit', async () => {
    const reload = Promise.withResolvers<void>();
    const reloadStarted = Promise.withResolvers<void>();
    const reloadData = vi.fn(() => {
      reloadStarted.resolve();
      return reload.promise;
    });
    const moveSession = vi.fn(
      async (sessionId: string, options: { targetCwd: string }) => ({
        sessionId,
        workspaceCwd: options.targetCwd,
      }),
    );
    act(() => {
      root.render(
        <Harness options={makeOptions({ moveSession, reloadData })} />,
      );
    });
    act(() => {
      latest.requestMoveCards([CARD]);
    });
    let submission: Promise<void> | undefined;
    await act(async () => {
      submission = latest.submitMove('/repo/b');
      await reloadStarted.promise;
    });
    expect(moveSession).toHaveBeenCalledTimes(1);
    expect(latest.moveSubmitting).toBe(true);

    await act(async () => {
      await latest.submitMove('/repo/b');
    });
    expect(moveSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      reload.resolve();
      await submission;
    });
    expect(latest.moveSubmitting).toBe(false);
  });

  it('tracks all moved IDs and follows with history replacement', async () => {
    const fromTo = vi.fn();
    const trackSessionMove = vi.fn(() => fromTo);
    const onOpenSession = vi.fn();
    const moveSession = vi.fn(
      async (sessionId: string, options: { targetCwd: string }) => ({
        sessionId,
        workspaceCwd: options.targetCwd,
        movedSessionIds: [sessionId],
      }),
    );
    act(() => {
      root.render(
        <Harness
          options={makeOptions({
            moveSession,
            navigation: { trackSessionMove },
            onOpenSession,
            isCurrentCard: () => true,
          })}
        />,
      );
    });
    act(() => {
      latest.requestMoveCards([CARD]);
    });
    await act(async () => {
      await latest.submitMove('/repo/b');
    });

    expect(trackSessionMove).toHaveBeenCalledWith('session-a', undefined);
    expect(fromTo).toHaveBeenCalledWith('ws-b');
    expect(onOpenSession).toHaveBeenCalledWith(
      'session-a',
      '/repo/b',
      undefined,
      undefined,
      { historyMode: 'replace' },
    );
  });
});
