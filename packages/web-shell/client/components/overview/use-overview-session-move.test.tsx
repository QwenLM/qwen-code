// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionMoveResult } from '@qwen-code/sdk/daemon';
import {
  CARD,
  makeOverviewMoveOptions as makeOptions,
  WORKSPACES,
} from './use-overview-session-move.test-fixtures';
import {
  useOverviewSessionMove,
  type UseOverviewSessionMoveOptions,
} from './use-overview-session-move';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('useOverviewSessionMove', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useOverviewSessionMove>;

  function Harness({ options }: { options: UseOverviewSessionMoveOptions }) {
    latest = useOverviewSessionMove(options);
    return null;
  }

  function renderRaw(options: UseOverviewSessionMoveOptions) {
    act(() => {
      root.render(<Harness options={options} />);
    });
  }

  function renderWith(overrides: Partial<UseOverviewSessionMoveOptions> = {}) {
    renderRaw(makeOptions(overrides));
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
    renderWith();
    const first = latest;
    expect(first.canMoveCard(CARD)).toBe(true);
    expect(first.isMoveCardRunning(CARD)).toBe(false);

    renderWith({ registeredWorkspaces: [...WORKSPACES] });
    expect(latest.canMoveCard).toBe(first.canMoveCard);
    expect(latest.isMoveCardRunning).toBe(first.isMoveCardRunning);
    expect(latest.requestMoveCards).toBe(first.requestMoveCards);
    expect(latest.canMoveCard(CARD)).toBe(true);

    renderWith({ sessionMoveEnabled: false });
    expect(latest.canMoveCard).toBe(first.canMoveCard);
    expect(latest.canMoveCard(CARD)).toBe(false);
  });

  it('keeps a selected family together for retry if its parent move fails', async () => {
    const parent = { ...CARD, sessionId: 'parent' };
    const child = { ...CARD, sessionId: 'child', parentSessionId: 'parent' };
    const moveSession = vi
      .fn()
      .mockResolvedValueOnce({ workspaceCwd: '/repo/b' })
      .mockRejectedValue({ body: { code: 'session_busy' } });
    const trackSessionMove = vi.fn(() => vi.fn());
    const onOpenSession = vi.fn();
    const client = {};
    const overrides = {
      client,
      navigation: { trackSessionMove },
      onOpenSession,
      currentSessionId: CARD.sessionId,
      currentSessionIdentity: '/repo/a\0session-a',
      t: (key: string, counts?: Record<string, string | number>) =>
        counts ? `${counts.moved}/${counts.failed}` : key,
    };
    renderWith({ ...overrides, moveSession });
    act(() => latest.requestMoveCards([CARD, child, parent]));
    await act(() => latest.submitMove('/repo/b'));
    expect(moveSession.mock.calls.map(([id]) => id)).toEqual([
      CARD.sessionId,
      'parent',
    ]);
    expect(trackSessionMove).toHaveBeenCalledWith(CARD.sessionId, undefined);
    expect(latest.moveError).toBe('1/2 sidebar.moveRunningDisabled');
    expect(latest.moveTarget?.cards).toEqual([child, parent]);
    expect(onOpenSession).not.toHaveBeenCalled();

    // The panel binds a new moveSession function on every render while the
    // client object stays stable; a retry must still follow the moved session.
    const retryMoveSession = vi.fn(
      async (sessionId: string, options: { targetCwd: string }) => ({
        sessionId,
        workspaceCwd: options.targetCwd,
      }),
    );
    renderRaw(makeOptions({ ...overrides, moveSession: retryMoveSession }));
    await act(() => latest.submitMove('/repo/b'));
    expect(retryMoveSession).toHaveBeenCalled();
    expect(onOpenSession).toHaveBeenCalledWith('session-a', '/repo/b');
  });

  it('moves the parent group even when the child card comes first', async () => {
    const parent = { ...CARD, sessionId: 'parent' };
    const child = { ...CARD, sessionId: 'child', parentSessionId: 'parent' };
    const moveSession = vi.fn().mockResolvedValue({
      sessionId: 'parent',
      workspaceCwd: '/repo/b',
      movedSessionIds: ['parent', 'child'],
    });
    const setRowSelection = vi.fn();
    const onOpenSession = vi.fn();
    const release = vi.fn(() => true);
    const holdSessionForMove = vi.fn(() => release);
    renderWith({
      moveSession,
      setRowSelection,
      onOpenSession,
      navigation: {
        revision: 1,
        trackSessionMove: vi.fn(() => vi.fn()),
        holdSessionForMove,
      },
      currentSessionId: 'child',
      currentSessionIdentity: '/repo/a\0child',
    });
    act(() => {
      latest.requestMoveCards([child, parent]);
    });
    expect(latest.moveTarget).not.toBeNull();
    await act(() => latest.submitMove('/repo/b'));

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
    expect(holdSessionForMove).toHaveBeenCalledWith('child');
    expect(onOpenSession).toHaveBeenCalledWith(
      'child',
      '/repo/b',
      undefined,
      undefined,
      { historyMode: 'replace' },
    );
    onOpenSession.mockClear();
    act(() => latest.requestMoveCards([parent]));
    await act(() => latest.submitMove('/repo/b'));
    expect(onOpenSession).toHaveBeenCalledWith(
      'child',
      '/repo/b',
      undefined,
      undefined,
      { historyMode: 'replace' },
    );
  });

  it('does not follow a same-id session moved from another workspace', async () => {
    const onOpenSession = vi.fn();
    const moveSession = vi.fn().mockResolvedValue({
      sessionId: 'child',
      workspaceCwd: '/repo/c',
      movedSessionIds: ['child'],
    });
    renderWith({
      moveSession,
      onOpenSession,
      currentSessionId: 'child',
      currentSessionIdentity: '/repo/b\0child',
    });
    const otherWorkspaceChild = {
      ...CARD,
      sessionId: 'child',
      workspaceCwd: '/repo/a',
    };
    act(() => latest.requestMoveCards([otherWorkspaceChild]));
    await act(() => latest.submitMove('/repo/c'));
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('skips follow when in-app navigation revision changes during the move', async () => {
    const request = Promise.withResolvers<DaemonSessionMoveResult>();
    const onOpenSession = vi.fn();
    const navigation = {
      revision: 1,
      trackSessionMove: vi.fn(() => vi.fn()),
    };
    const options = makeOptions({
      moveSession: vi.fn(() => request.promise),
      navigation,
      onOpenSession,
      currentSessionId: 'session-a',
      currentSessionIdentity: '/repo/a\0session-a',
    });
    renderRaw(options);
    act(() => latest.requestMoveCards([CARD]));
    let submission: Promise<void> | undefined;
    act(() => {
      submission = latest.submitMove('/repo/b');
    });
    renderRaw({ ...options, navigation: { ...navigation, revision: 2 } });
    await act(async () => {
      request.resolve({ sessionId: 'session-a', workspaceCwd: '/repo/b' });
      await submission;
    });
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('keeps moveSubmitting busy while reloadData is pending and blocks a second submit', async () => {
    const reload = Promise.withResolvers<void>();
    const reloadStarted = Promise.withResolvers<void>();
    const reloadData = vi.fn(() => {
      reloadStarted.resolve();
      return reload.promise;
    });
    const moveSession = vi.fn(makeOptions().moveSession!);
    const onOpenSession = vi.fn();
    const options = makeOptions({
      moveSession,
      reloadData,
      onOpenSession,
      currentSessionId: 'session-a',
      currentSessionIdentity: '/repo/a\0session-a',
    });
    renderRaw(options);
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
    renderRaw({
      ...options,
      currentSessionId: 'other',
      currentSessionIdentity: '/repo/a\0other',
    });
    await act(async () => {
      await latest.submitMove('/repo/b');
    });
    expect(moveSession).toHaveBeenCalledTimes(1);
    await act(async () => {
      reload.resolve();
      await submission;
    });
    expect(latest.moveSubmitting).toBe(false);
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('stops submitting after a client switch', async () => {
    const request = Promise.withResolvers<DaemonSessionMoveResult>();
    const moveSession = vi.fn(() => request.promise);
    const options = makeOptions({ moveSession, client: {} });
    renderRaw(options);
    act(() => latest.requestMoveCards([CARD, { ...CARD, sessionId: 'other' }]));
    let submission: Promise<void> | undefined;
    act(() => {
      submission = latest.submitMove('/repo/b');
    });
    renderRaw({ ...options, client: {} });
    await act(async () => {
      request.resolve({ sessionId: CARD.sessionId, workspaceCwd: '/repo/b' });
      await submission;
    });
    expect(moveSession).toHaveBeenCalledOnce();
    expect(options.reloadData).not.toHaveBeenCalled();
    expect(latest.moveTarget).toBeNull();
  });

  it('tracks all moved IDs and follows with history replacement', async () => {
    const fromTo = vi.fn();
    const release = vi.fn(() => true);
    const trackSessionMove = vi.fn(() => fromTo);
    const holdSessionForMove = vi.fn(() => release);
    const onOpenSession = vi.fn();
    const moveSession = vi.fn().mockResolvedValue({
      sessionId: 'session-a',
      workspaceCwd: '/repo/b',
      movedSessionIds: ['session-a', 'child-b'],
    });
    renderWith({
      moveSession,
      navigation: { trackSessionMove, holdSessionForMove },
      onOpenSession,
      currentSessionId: 'session-a',
      currentSessionIdentity: '/repo/a\0session-a',
    });
    act(() => {
      latest.requestMoveCards([CARD]);
    });
    await act(async () => {
      await latest.submitMove('/repo/b');
    });
    expect(trackSessionMove).toHaveBeenCalledWith('session-a', undefined);
    expect(trackSessionMove).toHaveBeenCalledWith('child-b', undefined);
    expect(fromTo).toHaveBeenCalledWith('ws-b');
    expect(holdSessionForMove).toHaveBeenCalledWith('session-a');
    expect(release).toHaveBeenCalledWith(true);
    expect(onOpenSession).toHaveBeenCalledWith(
      'session-a',
      '/repo/b',
      undefined,
      undefined,
      { historyMode: 'replace' },
    );
  });

  it('skips follow when the held navigation changed', async () => {
    const onOpenSession = vi.fn();
    renderWith({
      navigation: {
        trackSessionMove: vi.fn(() => vi.fn()),
        holdSessionForMove: vi.fn(() => () => false),
      },
      onOpenSession,
      currentSessionId: 'session-a',
      currentSessionIdentity: '/repo/a\0session-a',
    });
    act(() => latest.requestMoveCards([CARD]));
    await act(() => latest.submitMove('/repo/b'));
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('follows a moved current session after the daemon clears it', async () => {
    const request = Promise.withResolvers<DaemonSessionMoveResult>();
    const onOpenSession = vi.fn();
    const release = vi.fn(() => true);
    const options = makeOptions({
      moveSession: vi.fn(() => request.promise),
      navigation: {
        trackSessionMove: vi.fn(() => vi.fn()),
        holdSessionForMove: vi.fn(() => release),
      },
      onOpenSession,
      currentSessionId: 'session-a',
      currentSessionIdentity: '/repo/a\0session-a',
    });
    renderRaw(options);
    act(() => latest.requestMoveCards([CARD]));
    let submission: Promise<void> | undefined;
    act(() => {
      submission = latest.submitMove('/repo/b');
    });
    renderRaw({
      ...options,
      currentSessionId: undefined,
      currentSessionIdentity: null,
    });
    await act(async () => {
      request.resolve({ sessionId: 'session-a', workspaceCwd: '/repo/b' });
      await submission;
    });
    expect(onOpenSession).toHaveBeenCalledWith(
      'session-a',
      '/repo/b',
      undefined,
      undefined,
      { historyMode: 'replace' },
    );
  });
});
