// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  beforeEach(() => {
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

  it('passes live child snapshots to the right panel without cancelling the parent', async () => {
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
    });
    act(() => testState.latestTaskChipsOnSelectTask?.(child as never));

    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'session:child-1',
    );
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();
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
