// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  deferred,
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('externally controlled split intent', () => {
  it('publishes reconciled newer additions and deletions after old classification rejects another pane', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    const classification = deferred<never>();
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: mockConnection.workspaceCwd,
    };
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: mockConnection.workspaceCwd,
      features: ['standalone_sessions_v1'],
    };
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) =>
        sessionId === 's2'
          ? classification.promise
          : Promise.reject(
              new DaemonHttpError(
                404,
                { code: 'standalone_session_not_found' },
                'not found',
              ),
            ),
    );
    const onSplitSessionIdsChange = vi.fn();
    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: ['session-1', 's1'],
      onSplitSessionIdsChange,
    });
    await flush();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      mockWorkspace.client.getStandaloneSession.mock.calls.map(
        ([sessionId]) => sessionId,
      ),
    ).toEqual(['session-1', 's1']);
    expect(testState.latestSplitViewProps?.sessionIds).toEqual([
      'session-1',
      's1',
    ]);

    act(() => {
      testState.latestSplitViewProps?.onPanesChange?.([
        'session-1',
        's1',
        's2',
      ]);
    });
    rerender({
      splitSessionIds: ['session-1', 's1', 's2'],
      onSplitSessionIdsChange,
    });
    await flush();
    onSplitSessionIdsChange.mockClear();

    // The host has accepted s2, but its classification is still pending.
    // A newly created id and a later close then race the older result.
    act(() => {
      testState.latestSplitViewProps?.onPanesChange?.([
        'session-1',
        's1',
        's-created-1',
      ]);
      testState.latestSplitViewProps?.onPanesChange?.([
        'session-1',
        's-created-1',
      ]);
    });
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'session-1',
      's2',
      's-created-1',
    ]);

    await act(async () => {
      classification.reject(
        new DaemonHttpError(
          503,
          { code: 'standalone_session_unavailable' },
          'classification failed',
        ),
      );
    });
    await flush();

    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'session-1',
      's-created-1',
    ]);
    rerender({
      splitSessionIds: ['session-1', 's-created-1'],
      onSplitSessionIdsChange,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toBe('session-1,s-created-1');
  });

  it('keeps a newer unaccepted intent pending, but out of rendered panes after classification', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: mockConnection.workspaceCwd,
    };
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: mockConnection.workspaceCwd,
      features: ['standalone_sessions_v1'],
    };
    const classification = deferred<never>();
    const notStandalone = new DaemonHttpError(
      404,
      { code: 'standalone_session_not_found' },
      'not found',
    );
    const initial = ['session-1', 's1'];
    const accepted = [...initial, 's2'];
    const pending = [...accepted, 's-later'];
    mockWorkspace.client.getStandaloneSession.mockRejectedValue(notStandalone);
    const onSplitSessionIdsChange = vi.fn();
    const { rerender } = renderApp({
      sidebar: false,
      splitSessionIds: initial,
      onSplitSessionIdsChange,
    });
    await flush();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(initial);

    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) =>
        sessionId === 's2'
          ? classification.promise
          : Promise.reject(notStandalone),
    );
    act(() => {
      testState.latestSplitViewProps?.onPanesChange?.(accepted);
    });
    rerender({ splitSessionIds: accepted, onSplitSessionIdsChange });
    await flush();
    expect(
      mockWorkspace.client.getStandaloneSession.mock.calls.map(
        ([sessionId]) => sessionId,
      ),
    ).toContain('s2');

    act(() => {
      testState.latestSplitViewProps?.onPanesChange?.(pending);
    });
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith(pending);

    await act(async () => classification.reject(notStandalone));
    await flush();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(accepted);
    expect(
      testState.latestSplitViewProps?.pendingIntentIdsRef?.current,
    ).toEqual(pending);

    rerender({ splitSessionIds: pending, onSplitSessionIdsChange });
    await flush();
    expect(testState.latestSplitViewProps?.sessionIds).toEqual(pending);
  });

  it('uses the existing host lifecycle for sessions created inside the split', async () => {
    const onSessionCreated = vi.fn();
    renderApp({
      sidebar: false,
      onSessionCreated,
      splitSessionIds: ['session-1', 's1'],
    });
    await flush();
    const createForPane = testState.latestSplitViewProps?.onSessionCreated;
    expect(createForPane).toBeTypeOf('function');
    if (!createForPane) throw new Error('split lifecycle is not wired');

    let ready!: () => void;
    onSessionCreated.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
    );
    let settled = false;
    const waiting = createForPane('split-created').then(() => {
      settled = true;
    });
    await flush();
    expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith('split-created');
    expect(settled).toBe(false);

    await act(async () => {
      ready();
      await waiting;
    });
    expect(settled).toBe(true);
    expect(onSessionCreated).toHaveBeenCalledOnce();
  });

  it('does not let an older classification revive an abandoned intent after the writer is removed', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: mockConnection.workspaceCwd,
    };
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: mockConnection.workspaceCwd,
      features: ['standalone_sessions_v1'],
    };
    const classification = deferred<never>();
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) =>
        sessionId === 's-retired'
          ? classification.promise
          : Promise.reject(
              new DaemonHttpError(
                404,
                { code: 'standalone_session_not_found' },
                'not found',
              ),
            ),
    );
    const onSplitSessionIdsChange = vi.fn();
    const { rerender } = renderApp({
      sidebar: false,
      splitSessionIds: ['session-1', 's1'],
      onSplitSessionIdsChange,
    });
    await flush();
    act(() => {
      testState.latestSplitViewProps?.onPanesChange?.([
        'session-1',
        's1',
        's-retired',
      ]);
    });
    await flush();
    rerender({
      splitSessionIds: ['session-1', 's1', 's-retired'],
      onSplitSessionIdsChange: undefined,
    });
    await flush();

    act(() => {
      testState.latestSplitViewProps?.onPaneCreationAbandoned?.('s-retired');
    });
    await act(async () => {
      classification.reject(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'not found',
        ),
      );
    });
    await flush();

    expect(testState.latestSplitViewProps?.sessionIds).toEqual([
      'session-1',
      's1',
    ]);

    expect(testState.latestSplitViewProps?.sessionIds).not.toContain(
      's-retired',
    );
  });

  it('keeps the mounted split while an empty classification result has newer pane intent', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    const classification = deferred<never>();
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: mockConnection.workspaceCwd,
      features: ['standalone_sessions_v1'],
    };
    mockWorkspace.client.getStandaloneSession.mockImplementation(
      (sessionId: string) =>
        sessionId === 's2'
          ? classification.promise
          : Promise.reject(
              new DaemonHttpError(
                404,
                { code: 'standalone_session_not_found' },
                'not found',
              ),
            ),
    );
    const onSplitSessionIdsChange = vi.fn();
    const { container, rerender } = renderApp({
      sidebar: false,
      splitSessionIds: ['session-1', 's1'],
      onSplitSessionIdsChange,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-initial"]'),
    ).not.toBeNull();

    act(() => {
      testState.latestSplitViewProps?.onPanesChange?.([
        'session-1',
        's1',
        's2',
      ]);
    });
    rerender({ splitSessionIds: ['s2'], onSplitSessionIdsChange });
    await flush();
    onSplitSessionIdsChange.mockClear();
    act(() => {
      testState.latestSplitViewProps?.onPanesChange?.(['s-created-1']);
    });
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      's2',
      's-created-1',
    ]);

    await act(async () => {
      classification.reject(
        new DaemonHttpError(
          503,
          { code: 'standalone_session_unavailable' },
          'classification failed',
        ),
      );
    });
    await flush();

    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith(['s-created-1']);
    expect(
      container.querySelector('[data-testid="split-initial"]'),
    ).not.toBeNull();
  });
});
