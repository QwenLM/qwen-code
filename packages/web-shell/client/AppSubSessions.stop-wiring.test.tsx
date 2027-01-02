/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  deferred,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App sub-session Stop wiring', () => {
  const callerCwd = '/tmp/project';
  const targetCwd = '/tmp/backend';
  const mockClientCancel = vi.fn();
  const originalClientCancel = (
    mockWorkspace.client as { cancel?: typeof mockClientCancel }
  ).cancel;

  beforeEach(() => {
    mockClientCancel.mockReset().mockResolvedValue(undefined);
    (mockWorkspace.client as { cancel?: typeof mockClientCancel }).cancel =
      mockClientCancel;
    mockConnection.capabilities.features = ['session_sub_session_send'];
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'caller-id',
          cwd: callerCwd,
          displayName: targetCwd,
          primary: true,
          trusted: true,
        },
        { id: 'target-id', cwd: targetCwd, primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
  });

  afterEach(() => {
    if (originalClientCancel === undefined) {
      delete (mockWorkspace.client as { cancel?: typeof mockClientCancel })
        .cancel;
    } else {
      (mockWorkspace.client as { cancel?: typeof mockClientCancel }).cancel =
        originalClientCancel;
    }
  });

  it('shares the sub-session cancel handler and pending state with composer fleet controls', async () => {
    const child = {
      kind: 'session',
      id: 'task:child-1',
      sessionId: 'child-1',
      workspaceCwd: targetCwd,
      label: 'Child 1',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      byPerson: false,
      waitingForInput: true,
    } as const;
    const sibling = {
      ...child,
      id: 'task:child-2',
      sessionId: 'child-2',
      label: 'Child 2',
      waitingForInput: false,
    } as const;
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 1,
      tasks: [],
      subSessions: [child, sibling],
    });
    const first = deferred<void>();
    const second = deferred<void>();
    mockClientCancel.mockImplementation((sessionId: string) =>
      sessionId === 'child-1' ? first.promise : second.promise,
    );
    testState.captureArtifactPanelOnly = true;
    const { container } = renderApp();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(testState.latestTaskChipsOnSelectTask).toBeTypeOf('function');
      expect(testState.latestArtifactPanelProps?.subSessionTasks).toEqual([
        child,
        sibling,
      ]);
      expect(testState.latestArtifactPanelProps?.onCancelSubSession).toBeTypeOf(
        'function',
      );
    });
    expect(testState.latestArtifactPanelProps?.onCancelSubSession).toBe(
      testState.latestTaskChipsSubSessionFleet?.onCancelSubSession,
    );

    act(() => testState.latestTaskChipsOnSelectTask?.(child as never));
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'session:child-1',
    );

    // Start child-1 from the panel and child-2 from the fleet chip, and verify
    // cross-surface deduplication plus independent reverse-order settlement.
    act(() => {
      void testState.latestArtifactPanelProps?.onCancelSubSession?.(child);
    });
    expect(
      testState.latestArtifactPanelProps?.cancellingSubSessionIds?.has(
        'child-1',
      ),
    ).toBe(true);
    expect(
      (
        testState.latestTaskChipsSubSessionFleet?.cancellingSubSessionIds as
          | ReadonlySet<string>
          | undefined
      )?.has('child-1'),
    ).toBe(true);

    // A duplicate click from the fleet surface while panel cancel is in flight
    // must not issue a second cancel request.
    act(() => {
      void (
        testState.latestTaskChipsSubSessionFleet?.onCancelSubSession as
          | ((task: typeof child) => Promise<void> | void)
          | undefined
      )?.(child);
      void testState.latestArtifactPanelProps?.onCancelSubSession?.(sibling);
    });
    expect(mockClientCancel).toHaveBeenCalledTimes(2);
    expect(mockClientCancel).toHaveBeenNthCalledWith(1, 'child-1', undefined, {
      cancelReason: 'user',
    });
    expect(mockClientCancel).toHaveBeenNthCalledWith(2, 'child-2', undefined, {
      cancelReason: 'user',
    });
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();

    // Resolve child-2 first; child-1 must stay pending.
    await act(async () => {
      second.resolve();
      await second.promise;
      await Promise.resolve();
    });
    expect(
      testState.latestArtifactPanelProps?.cancellingSubSessionIds?.has(
        'child-1',
      ),
    ).toBe(true);
    expect(
      testState.latestArtifactPanelProps?.cancellingSubSessionIds?.has(
        'child-2',
      ),
    ).toBe(false);

    await act(async () => {
      first.resolve();
      await first.promise;
      await Promise.resolve();
    });
    expect(
      testState.latestArtifactPanelProps?.cancellingSubSessionIds?.has(
        'child-1',
      ),
    ).toBe(false);
    // Successful cancel bumps cancelRefreshNonce to refresh tasks immediately.
    await vi.waitFor(() =>
      expect(mockSessionActions.getTasks.mock.calls.length).toBeGreaterThan(1),
    );
  });

  it('surfaces the unified stop error toast and allows retry without closing the tab', async () => {
    const child = {
      kind: 'session',
      id: 'task:child-1',
      sessionId: 'child-1',
      workspaceCwd: targetCwd,
      label: 'Child 1',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      byPerson: false,
      waitingForInput: false,
    } as const;
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 1,
      tasks: [],
      subSessions: [child],
    });
    mockClientCancel
      .mockRejectedValueOnce(new Error('synthetic cancel failure'))
      .mockResolvedValueOnce(undefined);
    testState.captureArtifactPanelOnly = true;
    const { container } = renderApp();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(testState.latestArtifactPanelProps?.onCancelSubSession).toBeTypeOf(
        'function',
      );
    });
    act(() => testState.latestTaskChipsOnSelectTask?.(child as never));

    await act(async () => {
      await testState.latestArtifactPanelProps?.onCancelSubSession?.(child);
    });
    expect(
      testState.toastRequestScopes.some((entry) =>
        entry.message.toLowerCase().includes('stop'),
      ),
    ).toBe(true);
    expect(
      testState.latestArtifactPanelProps?.cancellingSubSessionIds?.has(
        'child-1',
      ),
    ).toBe(false);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'session:child-1',
    );

    await act(async () => {
      await testState.latestArtifactPanelProps?.onCancelSubSession?.(child);
    });
    expect(mockClientCancel).toHaveBeenCalledTimes(2);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'session:child-1',
    );
  });

  it('retains the Stop wiring while a sub-session refresh is in flight', async () => {
    const child = {
      kind: 'session',
      id: 'task:child-1',
      sessionId: 'child-1',
      workspaceCwd: targetCwd,
      label: 'Child 1',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      byPerson: false,
      waitingForInput: false,
    } as const;
    mockSessionActions.getTasks.mockResolvedValueOnce({
      v: 1,
      sessionId: 'session-1',
      now: 1,
      tasks: [],
      subSessions: [child],
    });
    testState.captureArtifactPanelOnly = true;
    const { container, rerender } = renderApp();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(testState.latestArtifactPanelProps?.subSessionTasks).toEqual([
        child,
      ]);
    });

    const pending =
      deferred<Awaited<ReturnType<typeof mockSessionActions.getTasks>>>();
    mockSessionActions.getTasks.mockReturnValueOnce(pending.promise);
    act(() => {
      testState.workspaceEventSignals = {
        ...testState.workspaceEventSignals,
        subSessionTaskVersions: { 'session-1': 1 },
      };
      rerender();
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(2),
    );
    expect(testState.latestArtifactPanelProps?.subSessionTasks).toEqual([
      child,
    ]);
  });
});
