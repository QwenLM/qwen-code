// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

const { mockActions, mockWorkspace, mockWorkspaceActions } = vi.hoisted(() => ({
  mockActions: {
    cancelTask: vi.fn(),
    getTasks: vi.fn(),
    getTaskRuntime: vi.fn(),
  },
  mockWorkspaceActions: {
    readFileBytes: vi.fn(),
    readWorkspaceFile: vi.fn(),
    stat: vi.fn(),
    listDirectory: vi.fn(),
    listScheduledTasks: vi.fn(),
    updateScheduledTask: vi.fn(),
    deleteScheduledTask: vi.fn(),
  },
  mockWorkspace: {
    capabilities: {
      features: [] as string[],
      workspaceCwd: '/primary',
      workspaces: [
        {
          id: 'primary-id',
          cwd: '/primary',
          primary: true,
          trusted: true,
        },
      ],
    },
    client: {
      workspaceByCwd: vi.fn(),
      readSessionArtifactContent: vi.fn(),
      cancel: vi.fn(),
    },
  },
}));

vi.mock(
  '@qwen-code/web-shell/daemon-react-sdk',
  async (importOriginal: () => Promise<Record<string, unknown>>) => ({
    ...(await importOriginal()),
    useActions: () => mockActions,
    useWorkspace: () => mockWorkspace,
    useConnection: () => ({
      sessionId: 'active-session',
      clientId: 'active-viewer',
    }),
    useWorkspaceActions: () => mockWorkspaceActions,
  }),
);

vi.mock('../../config/daemon-target', () => ({
  useDaemonTargetOptional: () => undefined,
}));

vi.mock('./SessionPanel', () => ({
  SessionPanel: ({ tabId }: { tabId: string }) => (
    <div data-testid="session-panel">Transcript for {tabId}</div>
  ),
}));

vi.mock('./SideTaskPanel', () => ({
  SideTaskPanel: () => <div data-testid="side-task-panel" />,
}));

const { ArtifactPanel } = await import('./ArtifactPanel');
type ArtifactPanelTab = Parameters<typeof ArtifactPanel>[0]['tabs'][number];
type ArtifactPanelProps = Parameters<typeof ArtifactPanel>[0];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function subSessionTask(
  sessionId: string,
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id: `task:${sessionId}`,
    sessionId,
    workspaceCwd: `/workspaces/${sessionId}`,
    label: `Child ${sessionId}`,
    status: 'running',
    startTime: 1,
    runtimeMs: 10,
    byPerson: false,
    waitingForInput: false,
    ...overrides,
  };
}

function sessionTab(sessionId: string): ArtifactPanelTab {
  return {
    id: `session:${sessionId}`,
    kind: 'session',
    title: `Child ${sessionId}`,
    sessionId,
    workspaceCwd: `/workspaces/${sessionId}`,
  };
}

function subSessionPanel(
  tasks: readonly DaemonSessionSubSessionTaskStatus[],
  {
    activeSessionId = 'child-1',
    tabs,
    activeTabId,
    onCloseTab = vi.fn(),
    onError,
  }: {
    activeSessionId?: string;
    tabs?: readonly ArtifactPanelTab[];
    activeTabId?: string;
    onCloseTab?: ArtifactPanelProps['onCloseTab'];
    onError?: ArtifactPanelProps['onError'];
  } = {},
) {
  const sessionIds = [
    ...new Set([activeSessionId, ...tasks.map((task) => task.sessionId)]),
  ];
  return (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={tabs ?? sessionIds.map(sessionTab)}
        activeTabId={activeTabId ?? `session:${activeSessionId}`}
        subSessionTasks={tasks}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={() => {}}
        onCloseTab={onCloseTab}
        onOpenFilePreview={() => {}}
        onError={onError}
        onClose={() => {}}
      />
    </I18nProvider>
  );
}

function mountPanel() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  return { root, container };
}

function stopButton(container: HTMLElement) {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Stop',
  );
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.restoreAllMocks();
  mockWorkspace.client.cancel.mockReset();
});

describe('ArtifactPanel sub-session tab', () => {
  it('cancels only the active child and keeps its transcript open', async () => {
    mockWorkspace.client.cancel.mockResolvedValue(undefined);
    const onCloseTab = vi.fn();
    const { root, container } = mountPanel();

    act(() => {
      root.render(
        subSessionPanel(
          [subSessionTask('child-1'), subSessionTask('child-2')],
          { onCloseTab },
        ),
      );
    });
    const stop = stopButton(container);
    expect(stop).toBeDefined();
    await act(async () => {
      stop?.click();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.cancel).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.client.cancel).toHaveBeenCalledWith(
      'child-1',
      undefined,
      { cancelReason: 'user' },
    );
    expect(onCloseTab).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="session-panel"]')?.textContent,
    ).toContain('session:child-1');

    act(() => {
      root.render(
        subSessionPanel([
          subSessionTask('child-1', { status: 'cancelled' }),
          subSessionTask('child-2'),
        ]),
      );
    });
    expect(stopButton(container)).toBeUndefined();
    expect(
      container.querySelector('[data-testid="session-panel"]')?.textContent,
    ).toContain('session:child-1');
  });

  it('offers Stop while waiting for input and deduplicates an in-flight cancel', async () => {
    const pending = deferred();
    mockWorkspace.client.cancel.mockReturnValue(pending.promise);
    const { root, container } = mountPanel();

    act(() => {
      root.render(
        subSessionPanel([subSessionTask('child-1', { waitingForInput: true })]),
      );
    });
    const stop = stopButton(container);
    expect(stop).toBeDefined();
    act(() => stop?.click());
    expect(stop?.disabled).toBe(true);
    act(() => stop?.click());
    expect(mockWorkspace.client.cancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve();
      await pending.promise;
      await Promise.resolve();
    });
    expect(stop?.disabled).toBe(false);
  });

  it('keeps in-flight cancels independent per child across tab switches', async () => {
    const first = deferred();
    const second = deferred();
    mockWorkspace.client.cancel.mockImplementation((sessionId: string) =>
      sessionId === 'child-1' ? first.promise : second.promise,
    );
    const { root, container } = mountPanel();
    const tasks = [subSessionTask('child-1'), subSessionTask('child-2')];

    act(() => {
      root.render(subSessionPanel(tasks, { activeSessionId: 'child-1' }));
    });
    act(() => stopButton(container)?.click());
    expect(stopButton(container)?.disabled).toBe(true);

    act(() => {
      root.render(subSessionPanel(tasks, { activeSessionId: 'child-2' }));
    });
    act(() => stopButton(container)?.click());
    expect(mockWorkspace.client.cancel).toHaveBeenNthCalledWith(
      1,
      'child-1',
      undefined,
      { cancelReason: 'user' },
    );
    expect(mockWorkspace.client.cancel).toHaveBeenNthCalledWith(
      2,
      'child-2',
      undefined,
      { cancelReason: 'user' },
    );
    expect(stopButton(container)?.disabled).toBe(true);

    act(() => {
      root.render(subSessionPanel(tasks, { activeSessionId: 'child-1' }));
    });
    expect(stopButton(container)?.disabled).toBe(true);
    expect(mockWorkspace.client.cancel).toHaveBeenCalledTimes(2);

    await act(async () => {
      first.resolve();
      await first.promise;
      await Promise.resolve();
    });
    act(() => {
      root.render(subSessionPanel(tasks, { activeSessionId: 'child-2' }));
    });
    expect(stopButton(container)?.disabled).toBe(true);

    await act(async () => {
      second.resolve();
      await second.promise;
      await Promise.resolve();
    });
    expect(stopButton(container)?.disabled).toBe(false);
  });

  it('keeps the active child pending when the other child settles first', async () => {
    const first = deferred();
    const second = deferred();
    mockWorkspace.client.cancel.mockImplementation((sessionId: string) =>
      sessionId === 'child-1' ? first.promise : second.promise,
    );
    const { root, container } = mountPanel();
    const tasks = [subSessionTask('child-1'), subSessionTask('child-2')];

    act(() => {
      root.render(subSessionPanel(tasks, { activeSessionId: 'child-1' }));
    });
    act(() => stopButton(container)?.click());
    act(() => {
      root.render(subSessionPanel(tasks, { activeSessionId: 'child-2' }));
    });
    act(() => stopButton(container)?.click());
    act(() => {
      root.render(subSessionPanel(tasks, { activeSessionId: 'child-1' }));
    });
    expect(stopButton(container)?.disabled).toBe(true);

    await act(async () => {
      second.resolve();
      await second.promise;
      await Promise.resolve();
    });
    expect(stopButton(container)?.disabled).toBe(true);

    await act(async () => {
      first.resolve();
      await first.promise;
      await Promise.resolve();
    });
    expect(stopButton(container)?.disabled).toBe(false);
  });

  it('does not offer Stop for settled, interrupted, or unknown tasks', () => {
    const { root, container } = mountPanel();

    for (const status of [
      'completed',
      'failed',
      'cancelled',
      'interrupted',
    ] as const) {
      act(() => {
        root.render(subSessionPanel([subSessionTask('child-1', { status })]));
      });
      expect(stopButton(container)).toBeUndefined();
    }
    act(() => {
      root.render(subSessionPanel([subSessionTask('child-2')]));
    });
    expect(stopButton(container)).toBeUndefined();
  });

  it('does not offer Stop for a remote tab', () => {
    const { root, container } = mountPanel();
    const remoteTab: ArtifactPanelTab = {
      ...sessionTab('child-1'),
      remote: {
        daemonLink: 'devbox',
        origin: 'http://devbox.local',
      },
    };

    act(() => {
      root.render(
        subSessionPanel([subSessionTask('child-1')], {
          tabs: [remoteTab],
          activeTabId: remoteTab.id,
        }),
      );
    });
    expect(stopButton(container)).toBeUndefined();
    expect(mockWorkspace.client.cancel).not.toHaveBeenCalled();
  });

  it('does not offer Stop for a task running on a linked daemon', () => {
    const { root, container } = mountPanel();

    act(() => {
      root.render(
        subSessionPanel([subSessionTask('child-1', { daemonLink: 'devbox' })]),
      );
    });
    expect(stopButton(container)).toBeUndefined();
  });

  it('does not offer Stop on a non-session tab carrying the same session id', () => {
    const { root, container } = mountPanel();
    const sideTaskTab: ArtifactPanelTab = {
      id: 'side_task:side-1',
      kind: 'side_task',
      title: 'Side task',
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
    };

    act(() => {
      root.render(
        subSessionPanel([subSessionTask('child-1')], {
          tabs: [sideTaskTab],
          activeTabId: sideTaskTab.id,
        }),
      );
    });
    expect(stopButton(container)).toBeUndefined();
  });

  it('reports a cancel failure without closing the transcript and allows retry', async () => {
    const failure = new Error('synthetic cancel failure');
    const onError = vi.fn();
    const onCloseTab = vi.fn();
    mockWorkspace.client.cancel
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(undefined);
    const { root, container } = mountPanel();

    act(() => {
      root.render(
        subSessionPanel([subSessionTask('child-1')], { onError, onCloseTab }),
      );
    });
    const stop = stopButton(container);
    await act(async () => {
      stop?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(failure, 'Failed to cancel task');
    expect(onCloseTab).not.toHaveBeenCalled();
    expect(stop?.disabled).toBe(false);
    expect(
      container.querySelector('[data-testid="session-panel"]')?.textContent,
    ).toContain('session:child-1');

    await act(async () => {
      stop?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspace.client.cancel).toHaveBeenCalledTimes(2);
    expect(onCloseTab).not.toHaveBeenCalled();
  });

  it('keeps Stop when a child has a settled task and a running follow-up', async () => {
    const { root, container } = mountPanel();
    const tasks = [
      subSessionTask('child-1', {
        id: 'task:child-1-old',
        status: 'completed',
      }),
      subSessionTask('child-1', {
        id: 'task:child-1-new',
        status: 'running',
      }),
    ];

    act(() => {
      root.render(subSessionPanel(tasks));
    });
    const stop = stopButton(container);
    expect(stop).toBeDefined();

    await act(async () => {
      stop?.click();
      await Promise.resolve();
    });
    expect(mockWorkspace.client.cancel).toHaveBeenCalledWith(
      'child-1',
      undefined,
      { cancelReason: 'user' },
    );
  });
});
