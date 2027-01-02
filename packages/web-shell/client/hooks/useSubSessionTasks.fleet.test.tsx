// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionLiveState,
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { subSessionSummaryKey } from '../components/panels/sub-session-fleet-model';

const harness = vi.hoisted(() => {
  const cancelMock = vi.fn(async () => {});
  const getTasksMock = vi.fn(async () => ({
    sessionId: 'parent-1',
    subSessions: [] as DaemonSessionSubSessionTaskStatus[],
  }));
  const peekSessionSummary = vi.fn<
    (sessionId: string, cwd?: string) => DaemonSessionSummary | undefined
  >(() => undefined);
  const unsubscribeMock = vi.fn();
  const subscriptions: Array<{ cwd: string; listener: () => void }> = [];
  const liveSubscriptions: Array<{ cwd: string; listener: () => void }> = [];
  const subscribeWorkspacePages = vi.fn((cwd: string, listener: () => void) => {
    subscriptions.push({ cwd, listener });
    return unsubscribeMock;
  });
  const subscribeLiveSessions = vi.fn((cwd: string, listener: () => void) => {
    liveSubscriptions.push({ cwd, listener });
    return unsubscribeMock;
  });
  const getLiveSession = vi.fn<
    (cwd: string, sessionId: string) => DaemonSessionLiveState | undefined
  >(() => undefined);
  const toastMock = vi.fn();
  const client = { cancel: cancelMock };
  const workspaceValue = { client };
  const actionsValue = { getTasks: getTasksMock };
  const ownerGuardValue = {
    capture: vi.fn(() => ({ isCurrent: () => true })),
  };
  return {
    cancelMock,
    getTasksMock,
    peekSessionSummary,
    subscribeWorkspacePages,
    subscribeLiveSessions,
    getLiveSession,
    subscriptions,
    liveSubscriptions,
    unsubscribeMock,
    toastMock,
    workspaceValue,
    actionsValue,
    ownerGuardValue,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => harness.actionsValue,
  useDaemonSessionOwnerGuard: () => harness.ownerGuardValue,
  useWorkspace: () => harness.workspaceValue,
  useWorkspaceEventSignals: () => ({ subSessionTaskVersions: {} }),
}));

vi.mock('../session-catalog/session-catalog-store', () => ({
  getSessionCatalogStore: () => ({
    peekSessionSummary: harness.peekSessionSummary,
    subscribeWorkspacePages: harness.subscribeWorkspacePages,
    subscribeLiveSessions: harness.subscribeLiveSessions,
    getLiveSession: harness.getLiveSession,
  }),
}));

vi.mock('../components/ToastHost', () => ({
  requestToast: harness.toastMock,
}));

const { useEnvironmentSubSessions } = await import('./useSubSessionTasks');

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  harness.cancelMock.mockReset().mockResolvedValue(undefined);
  harness.getTasksMock.mockReset();
  harness.peekSessionSummary.mockReset();
  harness.subscribeWorkspacePages.mockClear();
  harness.subscribeLiveSessions.mockClear();
  harness.getLiveSession.mockReset().mockReturnValue(undefined);
  harness.subscriptions.length = 0;
  harness.liveSubscriptions.length = 0;
  harness.unsubscribeMock.mockClear();
  harness.toastMock.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container.remove();
});

const localTask: DaemonSessionSubSessionTaskStatus = {
  kind: 'session',
  id: 'sub-local',
  sessionId: 'child-local',
  workspaceCwd: '/work/qwen-code',
  label: 'Local Worker',
  status: 'running',
  startTime: 1,
  runtimeMs: 100,
  byPerson: false,
};

const remoteTask: DaemonSessionSubSessionTaskStatus = {
  kind: 'session',
  id: 'sub-remote',
  sessionId: 'child-remote',
  workspaceCwd: '/remote/repo',
  daemonLink: 'devbox',
  label: 'Remote Worker',
  status: 'running',
  startTime: 2,
  runtimeMs: 50,
  byPerson: false,
};

function makeLive(
  sessionId: string,
  overrides: Partial<DaemonSessionLiveState> = {},
): DaemonSessionLiveState {
  return {
    sessionId,
    clientCount: 1,
    hasActivePrompt: true,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    ...overrides,
  };
}

function makeProbe(
  ref: { current?: ReturnType<typeof useEnvironmentSubSessions> },
  setOpen = vi.fn(),
  persistOpen = vi.fn(),
  routes?: Pick<
    Parameters<typeof useEnvironmentSubSessions>[0],
    'openLocal' | 'openRemote' | 'openManaged'
  >,
) {
  return function Probe({
    refreshKey = 0,
    sessionId = 'parent-1',
    onRender,
  }: {
    refreshKey?: number;
    sessionId?: string;
    onRender?: (tasks: readonly DaemonSessionSubSessionTaskStatus[]) => void;
  }) {
    ref.current = useEnvironmentSubSessions({
      connection: {
        sessionId,
        status: 'connected',
        workspaceCwd: '/work/qwen-code',
        capabilities: { features: ['session_sub_session_send'] },
      },
      refreshKey,
      workspaceCwd: '/work/qwen-code',
      logicalSessionKey: sessionId,
      artifactPanelOpenRef: { current: false },
      environmentOpenRef: {
        current: { sessionKey: sessionId, open: false },
      },
      preserveEnvironmentPanelRef: { current: false },
      openLocal: vi.fn(),
      openRemote: vi.fn(),
      ...routes,
      setEnvironmentPanelOpen: setOpen,
      persistEnvironmentPanelOpen: persistOpen,
    });
    onRender?.(ref.current.tasks);
    return null;
  };
}

describe('useEnvironmentSubSessions fleet wiring', () => {
  it('routes Managed tasks by workspace without local reads, cancellation or linked fallback', async () => {
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const routes = {
      openLocal: vi.fn(),
      openRemote: vi.fn(),
      openManaged: vi.fn(),
    };
    const Probe = makeProbe(ref, undefined, undefined, routes);
    const task = {
      ...localTask,
      workspaceCwd: 'managed:w1',
      managedWorkspaceId: 'w1',
    };
    const mixed = { ...task, daemonLink: 'devbox' };
    const mismatch = { ...task, workspaceCwd: 'managed:w2' };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [task, mixed, mismatch],
    });
    await act(async () => root!.render(<Probe />));
    expect(harness.getTasksMock).toHaveBeenCalledWith({
      silent: true,
      includeSubSessions: true,
      includeRemoteSubSessions: true,
      includeManagedSubSessions: true,
    });
    expect(ref.current!.tasks).toEqual([task]);
    expect(ref.current!.fleet.hasOverviewHistory).toBe(false);
    expect(harness.peekSessionSummary).not.toHaveBeenCalled();
    expect(harness.subscribeWorkspacePages).not.toHaveBeenCalled();
    ref.current!.fleet.onOpenSubSession(task);
    ref.current!.props.onOpenSubSession(mixed);
    ref.current!.props.onOpenSubSession(mismatch);
    await ref.current!.props.onCancelSubSession!(task);
    expect(routes.openManaged).toHaveBeenCalledExactlyOnceWith(
      task.sessionId,
      'w1',
    );
    expect(routes.openLocal).not.toHaveBeenCalled();
    expect(routes.openRemote).not.toHaveBeenCalled();
    expect(harness.cancelMock).not.toHaveBeenCalled();

    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [task, localTask, remoteTask],
    });
    await act(async () => root!.render(<Probe refreshKey={1} />));
    expect(ref.current!.fleet.hasOverviewHistory).toBe(true);
    expect(ref.current!.overviewTasks).toEqual([localTask, remoteTask]);
  });

  it('persists only acknowledged attempts and keeps full panel history', async () => {
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    const failed = { ...localTask, status: 'failed' as const, endTime: 200 };
    const interrupted = { ...remoteTask, status: 'interrupted' as const };
    const waiting = { ...localTask, id: 'wait', waitingForInput: true };
    const tasks = [failed, interrupted, waiting];
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: tasks,
    });
    await act(async () => root!.render(<Probe />));
    act(() => ref.current!.fleet.onAcknowledge!([failed]));
    expect(ref.current!.fleet.subSessions).toEqual([interrupted, waiting]);
    expect(ref.current!.currentTasks).toEqual(tasks);
    expect(ref.current!.acknowledgedTasks?.has(failed)).toBe(true);
    act(() => ref.current!.fleet.onAcknowledge!([interrupted]));
    act(() => root!.render(null));
    await act(async () => root!.render(<Probe />));
    expect(ref.current!.currentTasks).toEqual(tasks);
    const acknowledgedTasks = ref.current!.acknowledgedTasks!;
    expect(acknowledgedTasks.size).toBe(2);
    expect(acknowledgedTasks.has(failed)).toBe(true);
    expect(acknowledgedTasks.has(interrupted)).toBe(true);
    expect(acknowledgedTasks.has(waiting)).toBe(false);
    expect(ref.current!.props.subSessions).toEqual(tasks);
    expect(ref.current!.props.subSessions[0]).toBe(failed);
    const acknowledged = ref.current!.props.acknowledgedSubSessions!;
    expect(acknowledged.size).toBe(2);
    expect(acknowledged.has(failed)).toBe(true);
    expect(acknowledged.has(interrupted)).toBe(true);
    expect(acknowledged.has(waiting)).toBe(false);
    const retry = { ...failed, endTime: 300 };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [retry, interrupted],
    });
    await act(async () => root!.render(<Probe refreshKey={1} />));
    expect(ref.current!.fleet.subSessions).toEqual([retry]);
  });

  it('restores an acknowledged issue task to the fleet after live recovery', async () => {
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    const failed = {
      ...localTask,
      status: 'failed' as const,
      startTime: 1,
      endTime: 100,
    };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [failed],
    });
    harness.peekSessionSummary.mockReturnValue({
      sessionId: 'child-local',
      workspaceCwd: '/work/qwen-code',
      hasActivePrompt: true,
      hasTurnError: false,
    });
    await act(async () => root!.render(<Probe />));
    act(() => ref.current!.fleet.onAcknowledge!([failed]));
    expect(ref.current!.acknowledgedTasks?.has(failed)).toBe(true);
    expect(ref.current!.fleet.subSessions).toEqual([failed]);
    expect(ref.current!.props.subSessions).toEqual([failed]);
    expect(ref.current!.props.acknowledgedSubSessions?.has(failed)).toBe(true);
  });

  it('hides a collapsed acknowledged failure without resurfacing earlier attempts', async () => {
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    const older = {
      ...localTask,
      id: 'sub-older',
      status: 'failed' as const,
      startTime: 1,
      endTime: 100,
    };
    const latest = {
      ...localTask,
      id: 'sub-latest',
      status: 'failed' as const,
      startTime: 2,
      endTime: 200,
    };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [older, latest],
    });
    await act(async () => root!.render(<Probe />));
    act(() => ref.current!.fleet.onAcknowledge!([latest]));
    expect(ref.current!.acknowledgedTasks?.has(latest)).toBe(true);
    expect(ref.current!.fleet.subSessions).toEqual([]);
    expect(ref.current!.props.subSessions).toEqual([older, latest]);
  });

  it('withholds the overview entry until a snapshot for this session succeeds', async () => {
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    harness.getTasksMock
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        sessionId: 'parent-1',
        subSessions: [localTask],
      });
    await act(async () => root!.render(<Probe />));
    expect(ref.current?.hasTaskSnapshot).toBe(false);
    expect(ref.current?.fleet.hasOverviewHistory).toBe(false);
    await act(async () => root!.render(<Probe refreshKey={1} />));
    expect(ref.current?.hasTaskSnapshot).toBe(true);
    expect(ref.current?.fleet.hasOverviewHistory).toBe(true);
    expect(ref.current?.tasks).toEqual([localTask]);
  });

  it.each(['owner', 'session ID'])(
    'drops the last successful snapshot when the %s changes',
    async (change) => {
      let current = true;
      harness.ownerGuardValue.capture.mockReturnValueOnce({
        isCurrent: () => current,
      });
      harness.getTasksMock
        .mockResolvedValueOnce({
          sessionId: 'parent-1',
          subSessions: [localTask],
        })
        .mockRejectedValueOnce(new Error('offline'));
      const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } =
        {};
      const Probe = makeProbe(ref);
      await act(async () => root!.render(<Probe />));
      expect(ref.current?.hasTaskSnapshot).toBe(true);

      current = change !== 'owner';
      const sessionId = change === 'owner' ? 'parent-1' : 'parent-2';
      const renderedTasks: Array<readonly DaemonSessionSubSessionTaskStatus[]> =
        [];
      await act(async () =>
        root!.render(
          <Probe
            sessionId={sessionId}
            onRender={(t) => renderedTasks.push(t)}
          />,
        ),
      );
      expect(harness.getTasksMock).toHaveBeenCalledTimes(2);
      expect(ref.current?.hasTaskSnapshot).toBe(false);
      expect(ref.current?.tasks).toEqual([]);
      expect(renderedTasks.length).toBeGreaterThan(0);
      expect(renderedTasks.every((t) => t.length === 0)).toBe(true);
    },
  );

  it('withdraws recommendations but keeps panel rows after a failed refresh', async () => {
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    harness.getTasksMock
      .mockResolvedValueOnce({
        sessionId: 'parent-1',
        subSessions: [localTask],
      })
      .mockRejectedValueOnce(new Error('offline'));
    await act(async () => root!.render(<Probe />));
    expect(ref.current?.currentTasks).toEqual([localTask]);
    expect(ref.current?.hasTaskSnapshot).toBe(true);
    await act(async () => root!.render(<Probe refreshKey={1} />));
    expect(ref.current?.currentTasks).toBeUndefined();
    expect(ref.current?.hasTaskSnapshot).toBe(true);
    expect(ref.current?.tasks).toEqual([localTask]);
    expect(harness.getTasksMock).toHaveBeenCalledTimes(2);
  });
  it('peeks and subscribes only local workspaces, preserves catalog identity, and wires banner panel opener', async () => {
    harness.getTasksMock.mockImplementation(async () => ({
      sessionId: 'parent-1',
      subSessions: [localTask, remoteTask],
    }));
    harness.peekSessionSummary.mockImplementation((sessionId) => {
      if (sessionId === 'child-local') {
        return {
          sessionId: 'child-local',
          workspaceCwd: '/work/qwen-code',
          branch: { name: 'feat/fleet' },
          turnError: { message: 'boom' },
          backgroundTurn: { turnId: 't1', taskId: 'k1', kind: 'agent' },
        };
      }
      if (sessionId === 'child-remote') {
        return {
          sessionId: 'child-remote',
          workspaceCwd: '/remote/repo',
          branch: { name: 'remote/branch' },
        };
      }
      return undefined;
    });

    const ref: {
      current?: ReturnType<typeof useEnvironmentSubSessions>;
    } = {};
    const setOpen = vi.fn();
    const persistOpen = vi.fn();
    const Probe = makeProbe(ref, setOpen, persistOpen);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });

    expect(
      ref.current!.props.subSessionCatalogSummaries.get(
        subSessionSummaryKey('child-local', '/work/qwen-code'),
      )?.branch?.name,
    ).toBe('feat/fleet');
    expect(
      ref.current!.props.subSessionCatalogSummaries.has('child-remote'),
    ).toBe(false);
    expect(
      harness.peekSessionSummary.mock.calls.map(([sessionId]) => sessionId),
    ).toContain('child-local');
    expect(
      harness.peekSessionSummary.mock.calls.map(([sessionId]) => sessionId),
    ).not.toContain('child-remote');
    expect(harness.subscribeWorkspacePages).toHaveBeenCalledTimes(1);
    expect(harness.subscribeLiveSessions).toHaveBeenCalledTimes(1);
    expect(harness.subscribeWorkspacePages.mock.calls[0]?.[0]).toBe(
      '/work/qwen-code',
    );
    expect(harness.subscribeLiveSessions.mock.calls[0]?.[0]).toBe(
      '/work/qwen-code',
    );
    expect(
      harness.subscriptions.map((subscription) => subscription.cwd),
    ).toEqual(['/work/qwen-code']);

    // Fresh object identities with equal error/background turn payloads keep
    // the summary map identity stable.
    const beforeEquivalentRefresh =
      ref.current!.props.subSessionCatalogSummaries;
    harness.peekSessionSummary.mockImplementation((sessionId) =>
      sessionId === 'child-local'
        ? {
            sessionId: 'child-local',
            workspaceCwd: '/work/qwen-code',
            branch: { name: 'feat/fleet' },
            turnError: { message: 'boom' },
            backgroundTurn: { turnId: 't1', taskId: 'k1', kind: 'agent' },
          }
        : undefined,
    );
    await act(async () => {
      harness.subscriptions[0]!.listener();
    });
    expect(ref.current!.props.subSessionCatalogSummaries).toBe(
      beforeEquivalentRefresh,
    );

    // A catalog page update refreshes summaries in place without re-subscribing.
    harness.peekSessionSummary.mockImplementation((sessionId) =>
      sessionId === 'child-local'
        ? {
            sessionId: 'child-local',
            workspaceCwd: '/work/qwen-code',
            branch: { name: 'feat/updated' },
          }
        : undefined,
    );
    await act(async () => {
      harness.subscriptions[0]!.listener();
    });
    expect(
      ref.current!.props.subSessionCatalogSummaries.get(
        subSessionSummaryKey('child-local', '/work/qwen-code'),
      )?.branch?.name,
    ).toBe('feat/updated');
    expect(harness.subscribeWorkspacePages).toHaveBeenCalledTimes(1);

    // A task refresh with a fresh array identity but the same local cwds key
    // refreshes summaries without tearing down or re-subscribing.
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe refreshKey={1} />
        </I18nProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harness.getTasksMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(harness.subscribeWorkspacePages).toHaveBeenCalledTimes(1);
    expect(harness.unsubscribeMock).not.toHaveBeenCalled();

    // Fleet panel opener persists + opens
    ref.current!.fleet.onOpenPanel?.();
    expect(persistOpen).toHaveBeenCalledWith(true);
    expect(setOpen).toHaveBeenCalledWith(true);

    // Fleet props carry the row opener and cancel wiring used by the popover.
    expect(typeof ref.current!.fleet.onOpenSubSession).toBe('function');
    expect(typeof ref.current!.fleet.onCancelSubSession).toBe('function');

    // Remote launch cancel is a no-op
    await act(async () => {
      await ref.current!.props.onCancelSubSession?.(remoteTask);
    });
    expect(harness.cancelMock).not.toHaveBeenCalled();

    await act(async () => {
      await ref.current!.fleet.onCancelSubSession?.(localTask);
    });
    expect(harness.cancelMock).toHaveBeenCalledWith('child-local', undefined, {
      cancelReason: 'user',
    });

    act(() => root!.unmount());
    root = null;
    expect(harness.unsubscribeMock).toHaveBeenCalledTimes(2);
  });

  it('routes fleet row opens through the preserving opener for local and remote launches', async () => {
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [localTask, remoteTask],
    });
    const preserveRef = { current: false };
    const openLocal = vi.fn();
    const openRemote = vi.fn();
    const ref: {
      current?: ReturnType<typeof useEnvironmentSubSessions>;
    } = {};
    function Probe() {
      ref.current = useEnvironmentSubSessions({
        connection: {
          sessionId: 'parent-1',
          status: 'connected',
          workspaceCwd: '/work/qwen-code',
          capabilities: { features: ['session_sub_session_send'] },
        },
        refreshKey: 0,
        workspaceCwd: '/work/qwen-code',
        logicalSessionKey: 'parent-1',
        artifactPanelOpenRef: { current: false },
        environmentOpenRef: {
          current: { sessionKey: 'parent-1', open: true },
        },
        preserveEnvironmentPanelRef: preserveRef,
        openLocal,
        openRemote,
      });
      return null;
    }
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });

    ref.current!.fleet.onOpenSubSession?.(localTask);
    expect(openLocal).toHaveBeenCalledWith(localTask);
    expect(preserveRef.current).toBe(true);

    preserveRef.current = false;
    ref.current!.fleet.onOpenSubSession?.(remoteTask);
    expect(openRemote).toHaveBeenCalledWith(remoteTask, false, {
      beforeOpen: expect.any(Function),
    });
    const options = openRemote.mock.calls[0]?.[2] as { beforeOpen: () => void };
    options.beforeOpen();
    expect(preserveRef.current).toBe(true);
  });

  it('keeps duplicate session ids workspace-scoped and refreshes live wait reasons', async () => {
    const start = Date.now() - 10_000;
    const taskA = {
      ...localTask,
      id: 'sub-a',
      sessionId: 'shared',
      workspaceCwd: '/work/a',
      startTime: start,
      waitingForInput: true,
    };
    const taskB = {
      ...localTask,
      id: 'sub-b',
      sessionId: 'shared',
      workspaceCwd: '/work/b',
      startTime: start,
      waitingForInput: true,
    };
    const taskC = {
      ...localTask,
      id: 'sub-c',
      sessionId: 'offpage',
      workspaceCwd: '/work/c',
      startTime: start,
      waitingForInput: true,
    };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [taskA, taskB, taskC],
    });
    const liveByCwd = new Map<string, DaemonSessionLiveState>([
      [
        '/work/a',
        makeLive('shared', {
          isWaitingForPermission: true,
          recencyAt: new Date(start + 100).toISOString(),
        }),
      ],
      [
        '/work/b',
        makeLive('shared', {
          isWaitingForUserQuestion: true,
          recencyAt: new Date(start + 250).toISOString(),
        }),
      ],
      [
        '/work/c',
        makeLive('offpage', {
          isWaitingForPermission: true,
          recencyAt: new Date(start + 300).toISOString(),
        }),
      ],
    ]);
    const summaryFor = (
      workspaceCwd: string,
      branch: string,
      pr: number,
      recencyAt: number,
      flags: Partial<
        Pick<
          DaemonSessionSummary,
          'isWaitingForPermission' | 'isWaitingForUserQuestion'
        >
      > = {},
    ): DaemonSessionSummary => ({
      sessionId: 'shared',
      workspaceCwd,
      branch: { name: branch },
      worktree: {
        path: `${workspaceCwd}/wt`,
        branch,
        slug: `${workspaceCwd.split('/').pop()}-wt`,
      },
      prs: [
        {
          number: pr,
          url: `https://github.com/org/repo/pull/${pr}`,
          state: 'open',
        },
      ],
      recencyAt: new Date(recencyAt).toISOString(),
      ...flags,
    });
    let summaryA = summaryFor('/work/a', 'feat/a', 11, start + 150, {
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });
    let summaryB = summaryFor('/work/b', 'feat/b', 22, start + 200);
    harness.peekSessionSummary.mockImplementation((sessionId, cwd) => {
      if (sessionId !== 'shared') return undefined;
      if (cwd === '/work/a') return summaryA;
      if (cwd === '/work/b') return summaryB;
      return undefined;
    });
    harness.getLiveSession.mockImplementation((cwd, sessionId) => {
      const live = liveByCwd.get(cwd);
      return live?.sessionId === sessionId ? live : undefined;
    });

    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });

    const keyA = subSessionSummaryKey('shared', '/work/a');
    const keyB = subSessionSummaryKey('shared', '/work/b');
    const keyC = subSessionSummaryKey('offpage', '/work/c');
    const summaries = ref.current!.props.subSessionCatalogSummaries;
    expect(summaries.size).toBe(3);
    expect(summaries.get(keyA)?.branch?.name).toBe('feat/a');
    expect(summaries.get(keyA)?.recencyAt).toBe(
      new Date(start + 150).toISOString(),
    );
    expect(summaries.get(keyA)?.isWaitingForPermission).toBe(false);
    expect(summaries.get(keyA)?.isWaitingForUserQuestion).toBe(false);
    expect(summaries.get(keyB)?.branch?.name).toBe('feat/b');
    expect(summaries.get(keyB)?.recencyAt).toBe(
      new Date(start + 250).toISOString(),
    );
    expect(summaries.get(keyB)?.isWaitingForUserQuestion).toBe(true);
    expect(summaries.get(keyC)).toMatchObject({
      sessionId: 'offpage',
      workspaceCwd: '/work/c',
      recencyAt: new Date(start + 300).toISOString(),
      isWaitingForPermission: true,
      isWaitingForUserQuestion: false,
    });
    expect(summaries.get(keyC)?.branch).toBeUndefined();
    expect(
      harness.subscribeLiveSessions.mock.calls.map(([cwd]) => cwd).sort(),
    ).toEqual(['/work/a', '/work/b', '/work/c']);

    const beforeEquivalentRefresh =
      ref.current!.props.subSessionCatalogSummaries;
    summaryA = summaryFor('/work/a', 'feat/a', 11, start + 150, {
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });
    summaryB = summaryFor('/work/b', 'feat/b', 22, start + 200);
    await act(async () => {
      for (const subscription of harness.subscriptions.filter(
        ({ cwd }) => cwd === '/work/a',
      )) {
        subscription.listener();
      }
    });
    expect(ref.current!.props.subSessionCatalogSummaries).toBe(
      beforeEquivalentRefresh,
    );

    const nextRecency = new Date(start + 400).toISOString();
    liveByCwd.set(
      '/work/a',
      makeLive('shared', {
        isWaitingForPermission: false,
        isWaitingForUserQuestion: true,
        recencyAt: nextRecency,
      }),
    );
    await act(async () => {
      for (const subscription of harness.liveSubscriptions.filter(
        ({ cwd }) => cwd === '/work/a',
      )) {
        subscription.listener();
      }
      summaryA = summaryFor('/work/a', 'feat/a', 11, start + 400, {
        isWaitingForPermission: false,
        isWaitingForUserQuestion: true,
      });
      await Promise.resolve();
    });
    const updatedA = ref.current!.props.subSessionCatalogSummaries.get(keyA);
    expect(updatedA?.recencyAt).toBe(nextRecency);
    expect(updatedA?.isWaitingForPermission).toBe(false);
    expect(updatedA?.isWaitingForUserQuestion).toBe(true);
    expect(updatedA?.branch?.name).toBe('feat/a');
    expect(
      ref.current!.props.subSessionCatalogSummaries.get(keyB)
        ?.isWaitingForUserQuestion,
    ).toBe(true);
  });

  it('fills missing catalog recency and wait flags from live state', async () => {
    const start = Date.now() - 10_000;
    const task = {
      ...localTask,
      id: 'live-only',
      sessionId: 'live-only',
      workspaceCwd: '/work/qwen-code',
      startTime: start,
      waitingForInput: true,
    };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [task],
    });
    harness.peekSessionSummary.mockReturnValue({
      sessionId: 'live-only',
      workspaceCwd: '/work/qwen-code',
      branch: { name: 'feat/live-only' },
    });
    const recencyAt = new Date(start + 500).toISOString();
    harness.getLiveSession.mockReturnValue(
      makeLive('live-only', {
        isWaitingForUserQuestion: true,
        recencyAt,
      }),
    );
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });
    expect(
      ref.current!.props.subSessionCatalogSummaries.get(
        subSessionSummaryKey('live-only', '/work/qwen-code'),
      ),
    ).toMatchObject({
      branch: { name: 'feat/live-only' },
      recencyAt,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: true,
    });
  });

  it('rebuilds summaries when only live wait flags change', async () => {
    const start = Date.now() - 10_000;
    const task = {
      ...localTask,
      id: 'flags-only',
      sessionId: 'flags-only',
      workspaceCwd: '/work/qwen-code',
      startTime: start,
      waitingForInput: true,
    };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [task],
    });
    const recencyAt = new Date(start + 100).toISOString();
    const catalogSummary: DaemonSessionSummary = {
      sessionId: 'flags-only',
      workspaceCwd: '/work/qwen-code',
      branch: { name: 'feat/flags' },
      worktree: {
        path: '/work/qwen-code/wt',
        branch: 'feat/flags',
        slug: 'wt-flags',
      },
      prs: [
        {
          number: 7,
          url: 'https://github.com/org/repo/pull/7',
          state: 'open',
        },
      ],
      recencyAt,
    };
    harness.peekSessionSummary.mockReturnValue(catalogSummary);
    const liveByCwd = new Map<string, DaemonSessionLiveState>([
      ['/work/qwen-code', makeLive('flags-only', { recencyAt })],
    ]);
    harness.getLiveSession.mockImplementation((cwd, sessionId) => {
      const live = liveByCwd.get(cwd);
      return live?.sessionId === sessionId ? live : undefined;
    });
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });
    const key = subSessionSummaryKey('flags-only', '/work/qwen-code');
    const firstMap = ref.current!.props.subSessionCatalogSummaries;
    expect(firstMap.get(key)).toMatchObject({
      recencyAt,
      branch: { name: 'feat/flags' },
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });

    const applyLiveFlags = async (
      flags: Partial<
        Pick<
          DaemonSessionLiveState,
          'isWaitingForPermission' | 'isWaitingForUserQuestion'
        >
      >,
    ) => {
      liveByCwd.set(
        '/work/qwen-code',
        makeLive('flags-only', { recencyAt, ...flags }),
      );
      await act(async () => {
        for (const subscription of harness.liveSubscriptions.filter(
          ({ cwd }) => cwd === '/work/qwen-code',
        )) {
          subscription.listener();
        }
        await Promise.resolve();
      });
      return ref.current!.props.subSessionCatalogSummaries.get(key);
    };

    const questionOnly = await applyLiveFlags({
      isWaitingForUserQuestion: true,
    });
    expect(questionOnly).toMatchObject({
      recencyAt,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: true,
      branch: { name: 'feat/flags' },
      worktree: { slug: 'wt-flags' },
    });
    expect(questionOnly?.prs?.[0]?.number).toBe(7);
    expect(ref.current!.props.subSessionCatalogSummaries).not.toBe(firstMap);

    const cleared = await applyLiveFlags({
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });
    expect(cleared).toMatchObject({
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });

    const permissionOnly = await applyLiveFlags({
      isWaitingForPermission: true,
    });
    expect(permissionOnly).toMatchObject({
      recencyAt,
      isWaitingForPermission: true,
      isWaitingForUserQuestion: false,
    });

    const clearedAgain = await applyLiveFlags({
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });
    expect(clearedAgain).toMatchObject({
      recencyAt,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });
  });

  it('falls back to the base workspace for a local task with no workspaceCwd', async () => {
    const fallbackTask = {
      ...localTask,
      id: 'sub-fallback',
      sessionId: 'fallback-session',
      workspaceCwd: '',
    };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [fallbackTask],
    });
    harness.peekSessionSummary.mockImplementation((sessionId, cwd) =>
      sessionId === 'fallback-session' && cwd === '/work/qwen-code'
        ? {
            sessionId: 'fallback-session',
            workspaceCwd: '/work/qwen-code',
            branch: { name: 'feat/fallback' },
          }
        : undefined,
    );
    harness.getLiveSession.mockImplementation((cwd, sessionId) =>
      cwd === '/work/qwen-code' && sessionId === 'fallback-session'
        ? makeLive('fallback-session', { isWaitingForPermission: true })
        : undefined,
    );
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });
    const key = subSessionSummaryKey('fallback-session', '/work/qwen-code');
    expect(
      ref.current!.props.subSessionCatalogSummaries.get(key),
    ).toMatchObject({
      workspaceCwd: '/work/qwen-code',
      branch: { name: 'feat/fallback' },
      isWaitingForPermission: true,
    });
    expect(harness.subscribeWorkspacePages).toHaveBeenCalledWith(
      '/work/qwen-code',
      expect.any(Function),
    );
    expect(harness.subscribeLiveSessions).toHaveBeenCalledWith(
      '/work/qwen-code',
      expect.any(Function),
    );
  });

  it('fills missing live fields while preserving defined summary flags and rejecting foreign summaries', async () => {
    const start = Date.now() - 10_000;
    const makeTask = (id: string) => ({
      ...localTask,
      id,
      sessionId: id,
      workspaceCwd: '/work/qwen-code',
      startTime: start,
      waitingForInput: true,
    });
    const recencyFlags = makeTask('recency-flags');
    const oneFlag = makeTask('one-flag');
    const foreign = makeTask('foreign');
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [recencyFlags, oneFlag, foreign],
    });
    harness.peekSessionSummary.mockImplementation((sessionId) => {
      if (sessionId === 'recency-flags') {
        return {
          sessionId,
          workspaceCwd: '/work/qwen-code',
          isWaitingForPermission: false,
          isWaitingForUserQuestion: true,
          recencyAt: new Date(start + 100).toISOString(),
        };
      }
      if (sessionId === 'one-flag') {
        return {
          sessionId,
          workspaceCwd: '/work/qwen-code',
          isWaitingForPermission: false,
          recencyAt: new Date(start + 100).toISOString(),
        };
      }
      if (sessionId === 'foreign') {
        return {
          sessionId,
          workspaceCwd: '/work/other',
          branch: { name: 'wrong-workspace' },
          isWaitingForPermission: true,
        };
      }
      return undefined;
    });
    harness.getLiveSession.mockImplementation((cwd, sessionId) => {
      if (cwd !== '/work/qwen-code') return undefined;
      if (sessionId === 'recency-flags') {
        return makeLive(sessionId, {
          isWaitingForPermission: true,
          isWaitingForUserQuestion: false,
          recencyAt: new Date(start + 250).toISOString(),
        });
      }
      if (sessionId === 'one-flag') {
        return makeLive(sessionId, {
          isWaitingForPermission: true,
          isWaitingForUserQuestion: true,
          recencyAt: new Date(start + 200).toISOString(),
        });
      }
      if (sessionId === 'foreign') {
        return makeLive(sessionId, {
          isWaitingForUserQuestion: true,
          recencyAt: new Date(start + 300).toISOString(),
        });
      }
      return undefined;
    });
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });
    const summaries = ref.current!.props.subSessionCatalogSummaries;
    const key = (id: string) => subSessionSummaryKey(id, '/work/qwen-code');
    expect(summaries.get(key('recency-flags'))).toMatchObject({
      isWaitingForPermission: false,
      isWaitingForUserQuestion: true,
      recencyAt: new Date(start + 250).toISOString(),
    });
    expect(summaries.get(key('one-flag'))).toMatchObject({
      isWaitingForPermission: false,
      isWaitingForUserQuestion: true,
      recencyAt: new Date(start + 200).toISOString(),
    });
    expect(summaries.get(key('foreign'))).toMatchObject({
      workspaceCwd: '/work/qwen-code',
      isWaitingForPermission: false,
      isWaitingForUserQuestion: true,
      recencyAt: new Date(start + 300).toISOString(),
    });
    expect(summaries.get(key('foreign'))?.branch).toBeUndefined();
  });

  it('replaces resolved summary keys at the same map size', async () => {
    const taskA = {
      ...localTask,
      id: 'child-a',
      sessionId: 'child-a',
    };
    const taskB = {
      ...localTask,
      id: 'child-b',
      sessionId: 'child-b',
    };
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [taskA],
    });
    harness.peekSessionSummary.mockImplementation((sessionId) => ({
      sessionId,
      workspaceCwd: '/work/qwen-code',
      branch: { name: `feat/${sessionId}` },
    }));
    const ref: { current?: ReturnType<typeof useEnvironmentSubSessions> } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });
    const keyA = subSessionSummaryKey('child-a', '/work/qwen-code');
    expect(ref.current!.props.subSessionCatalogSummaries.has(keyA)).toBe(true);
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [taskB],
    });
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe refreshKey={1} />
        </I18nProvider>,
      );
    });
    const summaries = ref.current!.props.subSessionCatalogSummaries;
    const keyB = subSessionSummaryKey('child-b', '/work/qwen-code');
    expect(summaries.size).toBe(1);
    expect(summaries.has(keyA)).toBe(false);
    expect(summaries.get(keyB)?.branch?.name).toBe('feat/child-b');
  });

  it('surfaces in-flight cancel state, coalesces concurrent clicks, re-reads tasks after cancel, and toasts failures', async () => {
    let currentTasks: DaemonSessionSubSessionTaskStatus[] = [
      localTask,
      remoteTask,
    ];
    harness.getTasksMock.mockImplementation(async () => ({
      sessionId: 'parent-1',
      subSessions: currentTasks,
    }));

    const ref: {
      current?: ReturnType<typeof useEnvironmentSubSessions>;
    } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });
    expect(ref.current!.props.subSessions).toHaveLength(2);

    let resolveCancel!: () => void;
    harness.cancelMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );

    let p1!: Promise<void> | void;
    let p2!: Promise<void> | void;
    await act(async () => {
      p1 = ref.current!.props.onCancelSubSession?.(localTask);
      p2 = ref.current!.props.onCancelSubSession?.(localTask);
    });
    expect(ref.current!.props.cancellingSubSessionIds?.has('child-local')).toBe(
      true,
    );
    expect(ref.current!.fleet.cancellingSubSessionIds?.has('child-local')).toBe(
      true,
    );
    const getTasksBeforeResolve = harness.getTasksMock.mock.calls.length;

    currentTasks = [{ ...localTask, status: 'completed' }, remoteTask];
    await act(async () => {
      resolveCancel();
      await Promise.all([p1, p2]);
      await Promise.resolve();
    });
    expect(harness.cancelMock).toHaveBeenCalledTimes(1);
    expect(harness.cancelMock).toHaveBeenCalledWith('child-local', undefined, {
      cancelReason: 'user',
    });
    expect(ref.current!.props.cancellingSubSessionIds?.has('child-local')).toBe(
      false,
    );
    expect(harness.getTasksMock.mock.calls.length).toBeGreaterThan(
      getTasksBeforeResolve,
    );
    expect(ref.current!.props.subSessions[0]?.status).toBe('completed');

    // A rejecting cancel surfaces a toast and clears the in-flight state.
    harness.cancelMock.mockRejectedValueOnce(new Error('already stopped'));
    await act(async () => {
      await ref.current!.props.onCancelSubSession?.(localTask);
    });
    expect(harness.toastMock).toHaveBeenCalledTimes(1);
    expect(harness.toastMock.mock.calls[0]?.[0]).toBe('error');
    expect(harness.toastMock.mock.calls[0]?.[1]).toBe(
      'Failed to stop sub-session.',
    );
    expect(ref.current!.props.cancellingSubSessionIds?.has('child-local')).toBe(
      false,
    );
  });

  it('carries live recovery fields for off-page sessions and fills missing recovery fields on cached pages', async () => {
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [
        { ...localTask, status: 'failed', endTime: 1000 },
        {
          ...localTask,
          id: 'offpage-1',
          sessionId: 'child-offpage',
          status: 'failed',
          endTime: 1000,
        },
      ],
    });
    harness.peekSessionSummary.mockImplementation((sessionId) =>
      sessionId === 'child-local'
        ? {
            sessionId: 'child-local',
            workspaceCwd: '/work/qwen-code',
            updatedAt: '2027-01-02T02:20:00.000Z',
          }
        : undefined,
    );
    harness.getLiveSession.mockImplementation((_cwd, sessionId) =>
      sessionId === 'child-local'
        ? {
            sessionId: 'child-local',
            clientCount: 0,
            hasActivePrompt: false,
            activeWorkState: 'active' as const,
            hasRunningBackgroundTasks: true,
            backgroundTurn: {
              turnId: 't1',
              taskId: 'k1',
              kind: 'monitor' as const,
            },
            isWaitingForPermission: false,
            isWaitingForUserQuestion: false,
            hasTurnError: false,
            updatedAt: '2027-01-02T02:35:00.000Z',
          }
        : {
            sessionId: 'child-offpage',
            clientCount: 1,
            hasActivePrompt: true,
            activeWorkState: 'background' as const,
            hasRunningBackgroundTasks: false,
            isWaitingForPermission: false,
            isWaitingForUserQuestion: false,
            hasTurnError: false,
            updatedAt: '2027-01-02T02:36:00.000Z',
            recencyAt: 'not-a-date',
          },
    );

    const ref: {
      current?: ReturnType<typeof useEnvironmentSubSessions>;
    } = {};
    const Probe = makeProbe(ref);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });

    const summaries = ref.current!.props.subSessionCatalogSummaries;
    expect(
      summaries.get(subSessionSummaryKey('child-local', '/work/qwen-code')),
    ).toMatchObject({
      hasActivePrompt: false,
      hasTurnError: false,
      activeWorkState: 'active',
      hasRunningBackgroundTasks: true,
      backgroundTurn: { turnId: 't1', taskId: 'k1', kind: 'monitor' },
      updatedAt: '2027-01-02T02:35:00.000Z',
    });
    expect(
      summaries.get(subSessionSummaryKey('child-offpage', '/work/qwen-code')),
    ).toMatchObject({
      hasActivePrompt: true,
      hasTurnError: false,
      activeWorkState: 'background',
      hasRunningBackgroundTasks: false,
      updatedAt: '2027-01-02T02:36:00.000Z',
    });
    expect(
      summaries.get(subSessionSummaryKey('child-offpage', '/work/qwen-code'))
        ?.recencyAt,
    ).toBeUndefined();

    const beforeActiveFlip = summaries;
    harness.peekSessionSummary.mockImplementation((sessionId) =>
      sessionId === 'child-local'
        ? {
            sessionId: 'child-local',
            workspaceCwd: '/work/qwen-code',
            hasActivePrompt: true,
            updatedAt: '2027-01-02T02:35:00.000Z',
          }
        : undefined,
    );
    await act(async () => {
      harness.subscriptions[0]!.listener();
    });
    expect(ref.current!.props.subSessionCatalogSummaries).not.toBe(
      beforeActiveFlip,
    );
    expect(
      ref.current!.props.subSessionCatalogSummaries.get(
        subSessionSummaryKey('child-local', '/work/qwen-code'),
      )?.hasActivePrompt,
    ).toBe(true);
  });

  it('keeps newer cached summary timestamps over older live timestamps', async () => {
    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [localTask],
    });
    harness.peekSessionSummary.mockReturnValue({
      sessionId: 'child-local',
      workspaceCwd: '/work/qwen-code',
      updatedAt: '2027-01-02T02:20:00.000Z',
      recencyAt: '2027-01-02T02:20:00.000Z',
    });
    harness.getLiveSession.mockReturnValue({
      sessionId: 'child-local',
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
      updatedAt: '2027-01-02T01:00:00.000Z',
      recencyAt: '2027-01-02T01:00:00.000Z',
    });
    const ref: {
      current?: ReturnType<typeof useEnvironmentSubSessions>;
    } = {};
    const Probe = makeProbe(ref);
    await act(async () => root!.render(<Probe />));
    const summary = ref.current!.props.subSessionCatalogSummaries.get(
      subSessionSummaryKey('child-local', '/work/qwen-code'),
    );
    expect(summary?.updatedAt).toBe('2027-01-02T02:20:00.000Z');
    expect(summary?.recencyAt).toBe('2027-01-02T02:20:00.000Z');
  });
});
