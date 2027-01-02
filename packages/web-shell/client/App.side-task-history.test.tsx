/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { RESTORED_SIDE_TASK_RETENTION_MS } from './hooks/use-active-side-task-catalog';

const item = (text: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (row) => row.textContent?.includes(text),
  );
const first = { sessionId: 'a', displayName: 'Alpha' };
const second = { sessionId: 'b', displayName: 'Beta' };

async function setup({
  session1Tabs = [],
  archivedSessions = [],
}: {
  session1Tabs?: readonly Record<string, unknown>[];
  archivedSessions?: readonly { sessionId: string; displayName: string }[];
} = {}) {
  mockConnection.capabilities.features = [
    'session_side_task',
    'session_archive',
    'session_archive_idle_guard',
  ];
  const more = vi.fn(async () => ({
    sessions: [second],
    nextCursor: 'opaque',
  }));
  mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
    async (
      _cwd: string,
      options?: {
        pageSize?: number;
        sourceId?: string;
        cursor?: string;
        archiveState?: string;
      },
    ) => {
      if (!options?.sourceId) return { sessions: [] };
      if (options.archiveState === 'archived') {
        return {
          sessions: options.sourceId === 'session-1' ? archivedSessions : [],
        };
      }
      if (options.archiveState !== 'active') return { sessions: [] };
      if (options.sourceId === 'session-2')
        return { sessions: [{ sessionId: 'c', displayName: 'Gamma' }] };
      if (options.cursor === 'opaque') return more();
      return { sessions: [first], nextCursor: 'opaque' };
    },
  );
  const open = { open: true, tabs: [], activeTabId: null };
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-1':
        session1Tabs.length > 0
          ? {
              open: true,
              tabs: session1Tabs,
              activeTabId: session1Tabs[0]!.id,
            }
          : open,
      '/tmp/project\0session-2': open,
    }),
  );
  const { rerender } = renderApp();
  await flush();
  if (session1Tabs.length === 0) {
    const trigger = Array.from(
      document.querySelectorAll(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((row) => row.textContent?.includes('Side task'))!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    await flush();
    expect(item('Alpha')).toBeDefined();
  }
  return { more, rerender };
}

it('deduplicates a session returned again on a continuation page', async () => {
  const { more } = await setup();
  more.mockResolvedValueOnce({ sessions: [first, second] });
  await act(async () => item('Load more')!.click());
  await flush();
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Alpha', 'Beta']);
});

it('appends a continuation page without dropping loaded rows', async () => {
  const { more } = await setup();
  more.mockResolvedValueOnce({ sessions: [second] });
  await act(async () => item('Load more')!.click());
  await flush();
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Alpha', 'Beta']);
});

it('keeps Load more between pages and appends a third page', async () => {
  await setup();
  const list = vi.mocked(mockWorkspace.client.listWorkspaceSessionsPage);
  const original = list.getMockImplementation()!;
  list.mockImplementation(async (cwd, options) => {
    if (
      options?.sourceId === 'session-1' &&
      options.archiveState === 'active'
    ) {
      if (options.cursor === 'opaque')
        return { sessions: [second], nextCursor: 'opaque-2' };
      if (options.cursor === 'opaque-2')
        return { sessions: [{ sessionId: 'd', displayName: 'Delta' }] };
    }
    return original(cwd, options);
  });
  const titles = () =>
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title);
  await act(async () => item('Load more')!.click());
  await flush();
  expect(titles()).toEqual(['Alpha', 'Beta']);
  expect(item('Load more')).toBeDefined();
  await act(async () => item('Load more')!.click());
  await flush();
  expect(titles()).toEqual(['Alpha', 'Beta', 'Delta']);
  expect(item('Load more')).toBeUndefined();
});

it('requests 50-row pages so continuation remains reachable', async () => {
  await setup();
  const call = vi
    .mocked(mockWorkspace.client.listWorkspaceSessionsPage)
    .mock.calls.find(([, options]) => options?.sourceId === 'session-1');
  expect(call?.[1]?.pageSize).toBe(50);
});

it('keeps a restored task beyond the first active page visible', async () => {
  await setup();
  const archivedTask = {
    sessionId: second.sessionId,
    title: second.displayName,
    workspaceCwd: '/tmp/project',
    updatedAt: '2026-01-01T00:00:00.000Z',
    archivable: true,
  };
  const unarchiveSessionsData = vi.fn(async () => ({
    unarchived: [archivedTask.sessionId],
    alreadyActive: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  }));
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    unarchiveSessionsData,
  });
  const props = testState.latestArtifactPanelProps!;
  await act(async () => {
    await props.onUnarchiveSideTasks!([archivedTask]);
    await flush();
  });
  expect(unarchiveSessionsData).toHaveBeenCalledExactlyOnceWith([
    archivedTask.sessionId,
  ]);
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(expect.arrayContaining(['Alpha', 'Beta']));
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.find(
      (row) => row.sessionId === archivedTask.sessionId,
    )?.archivable,
  ).toBe(true);
});

it('forgets a restored optimistic row when archive reports it missing', async () => {
  const { rerender } = await setup();
  const archivedTask = {
    sessionId: second.sessionId,
    title: second.displayName,
    workspaceCwd: '/tmp/project',
    updatedAt: '2026-01-01T00:00:00.000Z',
    archivable: true,
  };
  const workspace = mockWorkspace.client.workspaceByCwd('/tmp/project');
  const unarchiveSessionsData = vi.fn(async () => ({
    unarchived: [archivedTask.sessionId],
    alreadyActive: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  }));
  const archiveSessionsData = vi.fn(async () => ({
    archived: [],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [archivedTask.sessionId],
    errors: [],
  }));
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...workspace,
    unarchiveSessionsData,
    archiveSessionsData,
  });
  await act(async () => {
    await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
      archivedTask,
    ]);
    await flush();
  });
  const restored = testState.latestArtifactPanelProps?.sideTasks?.find(
    (row) => row.sessionId === archivedTask.sessionId,
  );
  expect(restored).toBeDefined();
  await act(async () => {
    await testState.latestArtifactPanelProps!.onArchiveSideTasks!([restored!]);
    await flush();
  });
  expect(archiveSessionsData).toHaveBeenCalledWith([archivedTask.sessionId], {
    requireIdle: true,
  });
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).not.toContain('Beta');
});

it('removes a stale archived row when unarchive reports it missing', async () => {
  await setup({ archivedSessions: [second] });
  const archivedTitles = () =>
    testState.latestArtifactPanelProps?.archivedSideTasks?.map(
      (row) => row.title,
    );
  expect(archivedTitles()).toContain('Beta');
  const list = vi.mocked(mockWorkspace.client.listWorkspaceSessionsPage);
  const original = list.getMockImplementation()!;
  list.mockImplementation(async (cwd, options) => {
    if (options?.archiveState === 'archived') return { sessions: [] };
    return original(cwd, options);
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    unarchiveSessionsData: vi.fn(async () => ({
      unarchived: [],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [second.sessionId],
      errors: [],
    })),
  });
  await act(async () => {
    await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
      {
        sessionId: second.sessionId,
        title: second.displayName,
        workspaceCwd: '/tmp/project',
        archivable: true,
      },
    ]);
    await flush();
  });
  expect(archivedTitles()).not.toContain('Beta');
});

it('removes an active optimistic row when unarchive reports it missing', async () => {
  await setup({ archivedSessions: [second] });
  const archivedTask = {
    sessionId: second.sessionId,
    title: second.displayName,
    workspaceCwd: '/tmp/project',
    archivable: true,
  };
  let calls = 0;
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    unarchiveSessionsData: vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? {
            unarchived: [archivedTask.sessionId],
            alreadyActive: [],
            resolvedConflicts: [],
            notFound: [],
            errors: [],
          }
        : {
            unarchived: [],
            alreadyActive: [],
            resolvedConflicts: [],
            notFound: [archivedTask.sessionId],
            errors: [],
          };
    }),
  });
  const titles = () =>
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title);
  await act(async () => {
    await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
      archivedTask,
    ]);
    await flush();
  });
  expect(titles()).toContain('Beta');
  await act(async () => {
    await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
      archivedTask,
    ]);
    await flush();
  });
  expect(titles()).not.toContain('Beta');
});

it('prunes an expired restored row when the refreshed first page fails', async () => {
  const now = vi.spyOn(Date, 'now');
  try {
    await setup();
    const archivedTask = {
      sessionId: second.sessionId,
      title: second.displayName,
      workspaceCwd: '/tmp/project',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivable: true,
    };
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      unarchiveSessionsData: vi.fn(async () => ({
        unarchived: [archivedTask.sessionId],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      })),
    });
    now.mockReturnValue(1_000_000);
    await act(async () => {
      await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
        archivedTask,
      ]);
      await flush();
    });
    expect(
      testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
    ).toContain('Beta');
    const list = vi.mocked(mockWorkspace.client.listWorkspaceSessionsPage);
    const original = list.getMockImplementation()!;
    list.mockImplementation(async (cwd, options) => {
      if (
        options?.archiveState === 'active' &&
        options?.sourceId === 'session-1' &&
        !options.cursor
      ) {
        throw new Error('offline');
      }
      return original(cwd, options);
    });
    now.mockReturnValue(1_000_000 + RESTORED_SIDE_TASK_RETENTION_MS + 1);
    await act(async () => {
      testState.latestArtifactPanelProps!.onSideTaskMenuOpen!();
      await flush();
    });
    expect(
      testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
    ).not.toContain('Beta');
  } finally {
    now.mockRestore();
  }
});

it('refreshes the retention window when the same task is restored again', async () => {
  const now = vi.spyOn(Date, 'now');
  try {
    const { rerender } = await setup();
    const archivedTask = {
      sessionId: second.sessionId,
      title: second.displayName,
      workspaceCwd: '/tmp/project',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivable: true,
    };
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      unarchiveSessionsData: vi.fn(async () => ({
        unarchived: [archivedTask.sessionId],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      })),
    });
    now.mockReturnValue(1_000_000);
    await act(async () => {
      await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
        archivedTask,
      ]);
      await flush();
    });
    now.mockReturnValue(1_000_000 + RESTORED_SIDE_TASK_RETENTION_MS - 1_000);
    await act(async () => {
      await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
        archivedTask,
      ]);
      await flush();
    });
    now.mockReturnValue(1_000_000 + RESTORED_SIDE_TASK_RETENTION_MS + 1_000);
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    expect(
      testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
    ).toEqual(expect.arrayContaining(['Alpha', 'Beta']));
  } finally {
    now.mockRestore();
  }
});

it('drops a restored optimistic row after the retention bound', async () => {
  const now = vi.spyOn(Date, 'now');
  try {
    const { rerender } = await setup();
    const archivedTask = {
      sessionId: second.sessionId,
      title: second.displayName,
      workspaceCwd: '/tmp/project',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivable: true,
    };
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      unarchiveSessionsData: vi.fn(async () => ({
        unarchived: [archivedTask.sessionId],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      })),
    });
    now.mockReturnValue(1_000_000);
    await act(async () => {
      await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
        archivedTask,
      ]);
      await flush();
    });
    expect(
      testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
    ).toContain('Beta');
    now.mockReturnValue(1_000_000 + RESTORED_SIDE_TASK_RETENTION_MS + 1);
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    expect(
      testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
    ).not.toContain('Beta');
  } finally {
    now.mockRestore();
  }
});

it('keeps a task restored while another parent is active when returning', async () => {
  const { rerender } = await setup();
  const archivedTask = {
    sessionId: second.sessionId,
    title: second.displayName,
    workspaceCwd: '/tmp/project',
    updatedAt: '2026-01-01T00:00:00.000Z',
    archivable: true,
  };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const unarchiveSessionsData = vi.fn(async () => {
    await pending;
    return {
      unarchived: [archivedTask.sessionId],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    };
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    unarchiveSessionsData,
  });
  const restore = testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
    archivedTask,
  ]);
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  await act(async () => {
    release();
    await restore;
    await flush();
  });
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Gamma']);
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(expect.arrayContaining(['Alpha', 'Beta']));
});

it('places a restored task at its authoritative continuation position', async () => {
  const { more } = await setup();
  const archivedTask = {
    sessionId: second.sessionId,
    title: second.displayName,
    workspaceCwd: '/tmp/project',
    updatedAt: '2026-01-01T00:00:00.000Z',
    archivable: true,
  };
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    unarchiveSessionsData: vi.fn(async () => ({
      unarchived: [archivedTask.sessionId],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    })),
  });
  await act(async () => {
    await testState.latestArtifactPanelProps!.onUnarchiveSideTasks!([
      archivedTask,
    ]);
    await flush();
  });
  more.mockResolvedValueOnce({
    sessions: [
      { sessionId: 'x', displayName: 'X' },
      second,
      { sessionId: 'y', displayName: 'Y' },
    ],
  });
  await act(async () => item('Load more')!.click());
  await flush();
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Alpha', 'X', 'Beta', 'Y']);
});

it('retains results on failure, retries the same page once and stops a repeated cursor', async () => {
  const { more } = await setup();
  more.mockRejectedValueOnce(new Error('offline'));
  const load = item('Load more')!;
  await act(async () => {
    load.click();
    load.click();
  });
  expect(more).toHaveBeenCalledOnce();
  expect(item('Alpha')).toBeDefined();
  await act(async () => item('Try again')!.click());
  expect(more).toHaveBeenCalledTimes(2);
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Alpha', 'Beta']);
  expect(item('Load more')).toBeUndefined();
});

it.each(['archive', 'restore'])(
  'keeps the current parent loaded rows when a late %s settles',
  async (action) => {
    const { rerender } = await setup();
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mutation = vi.fn(async () => {
      await pending;
      return {
        archived: ['c'],
        unarchived: ['c'],
        alreadyArchived: [],
        alreadyActive: [],
        notFound: [],
        errors: [],
      };
    });
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      archiveSessionsData: mutation,
      unarchiveSessionsData: mutation,
    });
    const props = testState.latestArtifactPanelProps!;
    const mutate =
      action === 'archive'
        ? props.onArchiveSideTasks
        : props.onUnarchiveSideTasks;
    const done = mutate!(props.sideTasks!);
    expect(mutation).toHaveBeenCalledOnce();
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    await act(async () =>
      testState.latestArtifactPanelProps!.sideTaskMore!.load(),
    );
    const titles = () =>
      testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title);
    expect(titles()).toEqual(['Alpha', 'Beta']);
    await act(async () => {
      release();
      await done;
    });
    await flush();
    expect(titles()).toEqual(['Alpha', 'Beta']);
  },
);

it('removes a visible row when a late archive response returns its id', async () => {
  const { rerender } = await setup();
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const archiveSessionsData = vi.fn(async () => {
    await pending;
    return {
      archived: [first.sessionId],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    };
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    archiveSessionsData,
  });
  const props = testState.latestArtifactPanelProps!;
  const done = props.onArchiveSideTasks!(props.sideTasks!);
  expect(archiveSessionsData).toHaveBeenCalledOnce();
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  await act(async () =>
    testState.latestArtifactPanelProps!.sideTaskMore!.load(),
  );
  const titles = () =>
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title);
  expect(titles()).toEqual(['Alpha', 'Beta']);
  await act(async () => {
    release();
    await done;
  });
  await flush();
  expect(titles()).toEqual(['Beta']);
});

it('cleans an archived side-task tab after switching parents mid-request', async () => {
  const childId = first.sessionId;
  const tab = {
    id: 'side-task:alpha',
    kind: 'side_task',
    title: 'Alpha',
    sessionId: childId,
    parentSessionId: 'session-1',
    workspaceCwd: '/tmp/project',
  };
  const detailsKey = 'qwen-code-web-shell-details-children';
  window.localStorage.setItem(
    detailsKey,
    JSON.stringify({ 'session-1': { 'question-1': childId } }),
  );
  const { rerender } = await setup({ session1Tabs: [tab] });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const archiveSessionsData = vi.fn(async () => {
    await pending;
    return {
      archived: [childId],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    };
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    archiveSessionsData,
  });
  const props = testState.latestArtifactPanelProps!;
  const done = props.onArchiveSideTasks!(props.sideTasks!);
  expect(archiveSessionsData).toHaveBeenCalledOnce();
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  await act(async () => {
    release();
    await done;
  });
  await flush();
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs).toEqual([]);
  const saved = JSON.parse(
    window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
      '{}',
  );
  expect(saved['/tmp/project\0session-1']?.tabs).toEqual([]);
  const details = JSON.parse(window.localStorage.getItem(detailsKey) ?? '{}');
  expect(details['session-1']).toBeUndefined();
});

it('drops a stale continuation cursor when the refreshed first page fails', async () => {
  await setup();
  let failFirstPage = false;
  const list = vi.mocked(mockWorkspace.client.listWorkspaceSessionsPage);
  const original = list.getMockImplementation()!;
  list.mockImplementation(async (cwd, options) => {
    if (
      failFirstPage &&
      options?.archiveState === 'active' &&
      options?.sourceId === 'session-1' &&
      !options.cursor
    ) {
      throw new Error('offline');
    }
    return original(cwd, options);
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    archiveSessionsData: vi.fn(async () => ({
      archived: [first.sessionId],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    })),
  });
  failFirstPage = true;
  const props = testState.latestArtifactPanelProps!;
  await act(async () => {
    await props.onArchiveSideTasks!(props.sideTasks!);
    await flush();
  });
  expect(testState.latestArtifactPanelProps?.sideTaskMore).toBeUndefined();
  expect(
    list.mock.calls.filter(
      ([, options]) => options?.sourceId === 'session-1' && options.cursor,
    ),
  ).toEqual([]);
});

it('discards a late page after switching parents', async () => {
  const { more, rerender } = await setup();
  let release!: () => void;
  more.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { sessions: [second], nextCursor: 'stale' };
  });
  await act(async () => item('Load more')!.click());
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  release();
  await flush();
  expect(
    testState.latestArtifactPanelProps?.sideTasks?.map((row) => row.title),
  ).toEqual(['Gamma']);
});
