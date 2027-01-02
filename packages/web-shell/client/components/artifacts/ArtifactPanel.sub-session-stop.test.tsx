/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
  options: {
    activeSessionId?: string;
    tabs?: readonly ArtifactPanelTab[];
    activeTabId?: string;
    onCloseTab?: ArtifactPanelProps['onCloseTab'];
    onCancelSubSession?: ArtifactPanelProps['onCancelSubSession'];
    cancellingSubSessionIds?: ArtifactPanelProps['cancellingSubSessionIds'];
  } = {},
) {
  const {
    activeSessionId = 'child-1',
    tabs,
    activeTabId,
    onCloseTab = vi.fn(),
    cancellingSubSessionIds,
  } = options;
  const onCancelSubSession =
    'onCancelSubSession' in options ? options.onCancelSubSession : vi.fn();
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
        onCancelSubSession={onCancelSubSession}
        cancellingSubSessionIds={cancellingSubSessionIds}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={() => {}}
        onCloseTab={onCloseTab}
        onOpenFilePreview={() => {}}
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

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.restoreAllMocks();
});

describe('ArtifactPanel sub-session tab', () => {
  it('cancels only the active child via the shared handler and keeps its transcript open', () => {
    const onCancelSubSession = vi.fn();
    const onCloseTab = vi.fn();
    const child1 = subSessionTask('child-1');
    const child2 = subSessionTask('child-2');
    const { root, container } = mountPanel();

    act(() => {
      root.render(
        subSessionPanel([child1, child2], { onCancelSubSession, onCloseTab }),
      );
    });
    const stop = stopButton(container);
    expect(stop).toBeDefined();
    act(() => {
      stop?.click();
    });

    expect(onCancelSubSession).toHaveBeenCalledTimes(1);
    expect(onCancelSubSession).toHaveBeenCalledWith(child1);
    expect(onCloseTab).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="session-panel"]')?.textContent,
    ).toContain('session:child-1');

    act(() => {
      root.render(
        subSessionPanel(
          [subSessionTask('child-1', { status: 'cancelled' }), child2],
          { onCancelSubSession },
        ),
      );
    });
    expect(stopButton(container)).toBeUndefined();
    expect(
      container.querySelector('[data-testid="session-panel"]')?.textContent,
    ).toContain('session:child-1');
  });

  it('offers Stop while waiting for input and reflects shared pending state', () => {
    const onCancelSubSession = vi.fn();
    const task = subSessionTask('child-1', { waitingForInput: true });
    const { root, container } = mountPanel();

    act(() => {
      root.render(
        subSessionPanel([task], {
          onCancelSubSession,
          cancellingSubSessionIds: new Set(['child-1']),
        }),
      );
    });
    const stop = stopButton(container);
    expect(stop).toBeDefined();
    expect(stop?.disabled).toBe(true);
    act(() => stop?.click());
    expect(onCancelSubSession).not.toHaveBeenCalled();

    act(() => {
      root.render(
        subSessionPanel([task], {
          onCancelSubSession,
          cancellingSubSessionIds: new Set(),
        }),
      );
    });
    expect(stopButton(container)?.disabled).toBe(false);
    act(() => stopButton(container)?.click());
    expect(onCancelSubSession).toHaveBeenCalledTimes(1);
    expect(onCancelSubSession).toHaveBeenCalledWith(task);
  });

  it('isolates pending state per child across tab switches', () => {
    const onCancelSubSession = vi.fn();
    const tasks = [subSessionTask('child-1'), subSessionTask('child-2')];
    const { root, container } = mountPanel();

    act(() => {
      root.render(
        subSessionPanel(tasks, {
          activeSessionId: 'child-1',
          onCancelSubSession,
          cancellingSubSessionIds: new Set(['child-1']),
        }),
      );
    });
    expect(stopButton(container)?.disabled).toBe(true);

    act(() => {
      root.render(
        subSessionPanel(tasks, {
          activeSessionId: 'child-2',
          onCancelSubSession,
          cancellingSubSessionIds: new Set(['child-1']),
        }),
      );
    });
    expect(stopButton(container)?.disabled).toBe(false);
    act(() => stopButton(container)?.click());
    expect(onCancelSubSession).toHaveBeenCalledTimes(1);
    expect(onCancelSubSession).toHaveBeenCalledWith(tasks[1]);
  });

  it('does not offer Stop for settled, interrupted, unknown, or uncancelable tasks', () => {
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

    act(() => {
      root.render(
        subSessionPanel([subSessionTask('child-1')], {
          onCancelSubSession: undefined,
        }),
      );
    });
    expect(stopButton(container)).toBeUndefined();
  });

  it('does not offer Stop for a remote tab', () => {
    const onCancelSubSession = vi.fn();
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
          onCancelSubSession,
        }),
      );
    });
    expect(stopButton(container)).toBeUndefined();
    expect(onCancelSubSession).not.toHaveBeenCalled();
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

  it('keeps Stop when a child has a settled task and a running follow-up', () => {
    const onCancelSubSession = vi.fn();
    const { root, container } = mountPanel();
    const settled = subSessionTask('child-1', {
      id: 'task:child-1-old',
      status: 'completed',
    });
    const running = subSessionTask('child-1', {
      id: 'task:child-1-new',
      status: 'running',
    });

    act(() => {
      root.render(subSessionPanel([settled, running], { onCancelSubSession }));
    });
    const stop = stopButton(container);
    expect(stop).toBeDefined();

    act(() => {
      stop?.click();
    });
    expect(onCancelSubSession).toHaveBeenCalledWith(running);
  });
});
