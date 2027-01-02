/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { getComposerDraftStorageKey } from './hooks/composer-draft-storage';
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

const panel = () => testState.latestArtifactPanelProps!;
async function openDraft(extraFeatures: string[] = []) {
  mockConnection.capabilities.features = [
    'session_side_task',
    'web_terminal',
    ...extraFeatures,
  ];
  testState.captureArtifactPanelOnly = true;
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-2': {
        open: true,
        activeTabId: 'terminal:b',
        tabs: [
          {
            id: 'terminal:b',
            kind: 'terminal',
            title: 'Terminal',
            workspaceCwd: '/tmp/project',
          },
        ],
      },
      '/tmp/project\0session-1': {
        open: true,
        activeTabId: 'terminal:stored',
        tabs: [
          {
            id: 'terminal:stored',
            kind: 'terminal',
            title: 'Terminal',
            workspaceCwd: '/tmp/project',
          },
        ],
      },
    }),
  );
  const { rerender, unmount } = renderApp({
    rightPanel: { items: ['sideTask', 'terminal'] },
  });
  await flush();
  act(() => {
    panel().onCreateSideTask!();
  });
  await flush();
  const tab = panel().tabs.find((t) => t.kind === 'side_task');
  if (tab?.kind !== 'side_task' || !tab.draft)
    throw Error('missing manual draft');
  return { draft: tab.draft, id: tab.id, title: tab.title, rerender, unmount };
}

it('restores an unsubmitted draft tab and preserves its scoped composer draft after reload', async () => {
  const { id, unmount } = await openDraft();
  const storageKey = 'qwen-code-web-shell-right-panel-state';
  const stored = JSON.parse(localStorage.getItem(storageKey)!) as Record<
    string,
    unknown
  >;
  expect(
    Object.values(stored).some((state) => {
      if (!state || typeof state !== 'object') return false;
      const tabs = (state as { tabs?: unknown }).tabs;
      return (
        Array.isArray(tabs) &&
        tabs.some((tab) => {
          if (!tab || typeof tab !== 'object') return false;
          const item = tab as {
            kind?: unknown;
            id?: unknown;
            sessionId?: unknown;
          };
          return item.kind === 'side_task' && item.id === id && !item.sessionId;
        })
      );
    }),
  ).toBe(true);
  const persistedSideTask = Object.values(stored)
    .flatMap(
      (state) =>
        (state as { tabs?: Array<Record<string, unknown>> }).tabs ?? [],
    )
    .find((tab) => tab['kind'] === 'side_task' && tab['id'] === id);
  expect(persistedSideTask).toEqual(
    expect.objectContaining({ workspaceCwd: '/tmp/project' }),
  );
  const draftKey = getComposerDraftStorageKey(undefined, id)!;
  localStorage.setItem(draftKey, 'unsent after reload');
  unmount();
  const seeded = JSON.parse(localStorage.getItem(storageKey)!) as Record<
    string,
    unknown
  >;
  let seededWorkspace = false;
  for (const state of Object.values(seeded)) {
    if (!state || typeof state !== 'object') continue;
    const tabs = (state as { tabs?: Array<Record<string, unknown>> }).tabs;
    if (!Array.isArray(tabs)) continue;
    for (const tab of tabs) {
      if (
        tab &&
        typeof tab === 'object' &&
        tab['kind'] === 'side_task' &&
        tab['id'] === id
      ) {
        tab['workspaceCwd'] = '/tmp/other-workspace';
        seededWorkspace = true;
      }
    }
  }
  expect(seededWorkspace).toBe(true);
  localStorage.setItem(storageKey, JSON.stringify(seeded));
  testState.captureArtifactPanelOnly = false;
  testState.prompt = '';
  renderApp({ rightPanel: { items: ['sideTask', 'terminal'] } });
  await flush();
  const restored = panel().tabs.find((tab) => tab.id === id);
  expect(restored).toMatchObject({
    id,
    kind: 'side_task',
    parentSessionId: 'session-1',
  });
  if (restored?.kind !== 'side_task') throw Error('missing restored draft');
  expect(restored.workspaceCwd).toBe('/tmp/other-workspace');
  expect(restored.draft?.recovered).toBeUndefined();
  expect(restored.draft?.pending).toBeUndefined();
  expect(
    document.querySelector('[data-testid="side-task-draft"]'),
  ).not.toBeNull();
  expect(testState.latestChatEditorProps?.draftScopeKey).toBe(id);
  expect(localStorage.getItem(draftKey)).toBe('unsent after reload');
  expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
  act(() => panel().onCloseTab(id));
  await flush();
  expect(localStorage.getItem(draftKey)).toBeNull();
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
});

it('allows closing a pending draft whose child connection became unavailable', async () => {
  const { draft, id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    true,
  );
  draft.pending = {
    sessionId: 'gone',
    text: 'unsent',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  const scopedArchive = vi.fn().mockResolvedValueOnce({
    archived: ['gone'],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    archiveSessionsData: scopedArchive,
  });
  mockWorkspace.client.workspaceByCwd.mockClear();
  act(() => panel().onCloseTab(id));
  await flush();
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
  expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
    '/tmp/project',
  );
  expect(scopedArchive).toHaveBeenCalledExactlyOnceWith(['gone'], {
    requireIdle: true,
  });
  expect(mockWorkspace.client.archiveSessionsData).not.toHaveBeenCalled();
  await act(async () => {
    await Promise.resolve();
  });
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    false,
  );
});

it('recovers an unavailable child handoff as an editable draft with attachments', async () => {
  const { id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    true,
  );
  const pending = {
    sessionId: 'gone',
    text: '',
    choices: { model: 'model' },
    images: undefined,
    files: [{ name: 'notes.txt', media_type: 'text/plain', text: 'notes' }],
    metadata: { inputAnnotations: [] },
  };
  const scopedArchive = vi.fn().mockResolvedValueOnce({
    archived: [],
    alreadyArchived: ['gone'],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
    archiveSessionsData: scopedArchive,
  });
  mockWorkspace.client.workspaceByCwd.mockClear();
  let recovered = false;
  act(() => {
    recovered = panel().onRecoverSideTaskDraft!(id, pending);
  });
  await flush();
  expect(recovered).toBe(true);
  expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
    '/tmp/project',
  );
  expect(scopedArchive).toHaveBeenCalledExactlyOnceWith(['gone'], {
    requireIdle: true,
  });
  expect(mockWorkspace.client.archiveSessionsData).not.toHaveBeenCalled();
  await act(async () => {
    await Promise.resolve();
  });
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    false,
  );
  const restored = panel().tabs.find((tab) => tab.id === id);
  if (restored?.kind !== 'side_task') throw Error('missing recovered draft');
  expect(restored.sessionId).toBeUndefined();
  expect(restored.draft?.choices).toEqual(pending.choices);
  expect(restored.draft?.recovered).toEqual(pending);
  expect(restored.draft?.pending).toBeUndefined();
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(true);
});

it('routes recovery archival to the tab workspace instead of the connection workspace', async () => {
  const { draft, id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  const tab = panel().tabs.find((item) => item.id === id);
  if (tab?.kind !== 'side_task') throw Error('missing side-task tab');
  tab.workspaceCwd = '/tmp/other-workspace';
  draft.pending = {
    sessionId: 'gone',
    text: 'recover in another workspace',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  const scopedArchive = vi.fn().mockResolvedValueOnce({
    archived: [],
    alreadyArchived: ['gone'],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...mockWorkspace.client.workspaceByCwd('/tmp/other-workspace'),
    archiveSessionsData: scopedArchive,
  });
  mockWorkspace.client.workspaceByCwd.mockClear();
  let recovered = false;
  act(() => {
    recovered = panel().onRecoverSideTaskDraft!(id, draft.pending!);
  });
  await flush();
  expect(recovered).toBe(true);
  expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
    '/tmp/other-workspace',
  );
  expect(scopedArchive).toHaveBeenCalledExactlyOnceWith(['gone'], {
    requireIdle: true,
  });
  expect(mockWorkspace.client.archiveSessionsData).not.toHaveBeenCalled();
});

it('keeps the catalog entry when per-session archiving fails', async () => {
  const { draft, id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  draft.pending = {
    sessionId: 'gone',
    text: 'still active',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  mockWorkspace.client.archiveSessionsData.mockResolvedValueOnce({
    archived: [],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [{ sessionId: 'gone', error: 'busy' }],
  });
  act(() => panel().onCloseTab(id));
  await flush();
  await act(async () => {
    await Promise.resolve();
  });
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
  expect(mockWorkspace.client.archiveSessionsData).toHaveBeenCalledWith(
    ['gone'],
    { requireIdle: true },
  );
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    true,
  );
});

it('still closes when per-session archiving rejects', async () => {
  const { draft, id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  draft.pending = {
    sessionId: 'gone',
    text: 'offline child',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  mockWorkspace.client.archiveSessionsData.mockRejectedValueOnce(
    new Error('offline'),
  );
  act(() => panel().onCloseTab(id));
  await flush();
  await act(async () => {
    await Promise.resolve();
  });
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
  expect(mockWorkspace.client.archiveSessionsData).toHaveBeenCalledWith(
    ['gone'],
    { requireIdle: true },
  );
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    true,
  );
});

it('still closes when per-session archiving throws synchronously', async () => {
  const { draft, id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  draft.pending = {
    sessionId: 'gone',
    text: 'sync throw',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  mockWorkspace.client.archiveSessionsData.mockImplementationOnce(() => {
    throw new Error('sync');
  });
  act(() => panel().onCloseTab(id));
  await flush();
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
  expect(mockWorkspace.client.archiveSessionsData).toHaveBeenCalledWith(
    ['gone'],
    { requireIdle: true },
  );
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    true,
  );
});

it('archives an abandoned child once when archiving it from the panel', async () => {
  const { draft, id } = await openDraft([
    'session_archive',
    'session_archive_idle_guard',
  ]);
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  draft.pending = {
    sessionId: 'gone',
    text: 'panel archive',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  mockWorkspace.client.archiveSessionsData.mockResolvedValueOnce({
    archived: ['gone'],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  await act(async () => {
    await panel().onArchiveSideTasks!([
      {
        sessionId: 'gone',
        title: 'gone',
        workspaceCwd: '/tmp/project',
        archivable: true,
      },
    ]);
  });
  await flush();
  await act(async () => {
    await Promise.resolve();
  });
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
  expect(mockWorkspace.client.archiveSessionsData).toHaveBeenCalledOnce();
  expect(mockWorkspace.client.archiveSessionsData).toHaveBeenCalledWith(
    ['gone'],
    { requireIdle: true },
  );
});

it.each([
  [undefined, '/tmp/project'],
  ['/tmp/other', '/tmp/other'],
] as const)(
  'routes closing tab archive from %s to the tab or connection workspace',
  async (tabCwd, expectedCwd) => {
    const { draft, id } = await openDraft();
    act(() => panel().onSideTaskCreated!(id, 'gone'));
    await flush();
    const tab = panel().tabs.find((item) => item.id === id);
    if (tab?.kind !== 'side_task') throw Error('missing side-task tab');
    tab.workspaceCwd = tabCwd;
    draft.pending = {
      sessionId: 'gone',
      text: 'missing tab cwd',
      choices: {},
      images: undefined,
      files: undefined,
      metadata: undefined,
    };
    draft.childUnavailable = true;
    const scopedArchive = vi.fn().mockResolvedValueOnce({
      archived: ['gone'],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd(expectedCwd),
      archiveSessionsData: scopedArchive,
    });
    mockWorkspace.client.workspaceByCwd.mockClear();
    act(() => panel().onCloseTab(id));
    await flush();
    expect(panel().tabs.some((item) => item.id === id)).toBe(false);
    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      expectedCwd,
    );
    expect(scopedArchive).toHaveBeenCalledExactlyOnceWith(['gone'], {
      requireIdle: true,
    });
    expect(mockWorkspace.client.archiveSessionsData).not.toHaveBeenCalled();
  },
);

it('does not fall back to the primary runtime when the workspace runtime is missing', async () => {
  const { draft, id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  draft.pending = {
    sessionId: 'gone',
    text: 'missing runtime',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  mockWorkspace.client.workspaceByCwd.mockReturnValueOnce(undefined as never);
  act(() => panel().onCloseTab(id));
  await flush();
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
  expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
    '/tmp/project',
  );
  expect(mockWorkspace.client.archiveSessionsData).not.toHaveBeenCalled();
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    true,
  );
});

it('refreshes the archived catalog after archiving an abandoned child', async () => {
  let archived = false;
  const listPage = vi.fn(
    async (_cwd: string, options?: { archiveState?: string }) => ({
      sessions:
        archived && options?.archiveState === 'archived'
          ? [
              {
                sessionId: 'gone',
                displayName: 'Abandoned side task',
                workspaceCwd: '/tmp/project',
                isArchived: true,
              },
            ]
          : [],
    }),
  );
  mockWorkspace.client.listWorkspaceSessionsPage = listPage;
  const { draft, id } = await openDraft(['session_archive']);
  const archivedLoads = () =>
    listPage.mock.calls.filter(
      ([, options]) => options?.archiveState === 'archived',
    ).length;
  expect(archivedLoads()).toBeGreaterThan(0);
  expect(panel().archivedSideTasks).toEqual([]);
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  draft.pending = {
    sessionId: 'gone',
    text: 'recover me',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  archived = true;
  mockWorkspace.client.archiveSessionsData.mockResolvedValueOnce({
    archived: ['gone'],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  let recovered = false;
  act(() => {
    recovered = panel().onRecoverSideTaskDraft!(id, draft.pending!);
  });
  await flush();
  await act(async () => {
    await Promise.resolve();
  });
  await flush();
  expect(recovered).toBe(true);
  expect(archivedLoads()).toBeGreaterThan(1);
  expect(panel().archivedSideTasks).toEqual([
    expect.objectContaining({ sessionId: 'gone' }),
  ]);
});

it('ignores an active listing that resolves after the child is archived', async () => {
  const deferred = Promise.withResolvers<{ sessions: unknown[] }>();
  let activeCalls = 0;
  const listPage = vi.fn(
    async (_cwd: string, options?: { archiveState?: string }) => {
      if (options?.archiveState !== 'active') return { sessions: [] };
      activeCalls += 1;
      return activeCalls === 1 ? deferred.promise : { sessions: [] };
    },
  );
  const { draft, id } = await openDraft(['session_archive']);
  act(() => panel().onSideTaskCreated!(id, 'gone'));
  await flush();
  mockWorkspace.client.listWorkspaceSessionsPage = listPage;
  act(() => panel().onSideTaskMenuOpen?.());
  await flush();
  expect(activeCalls).toBe(1);
  draft.pending = {
    sessionId: 'gone',
    text: 'stale active listing',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  draft.childUnavailable = true;
  mockWorkspace.client.archiveSessionsData.mockResolvedValueOnce({
    archived: ['gone'],
    alreadyArchived: [],
    resolvedConflicts: [],
    notFound: [],
    errors: [],
  });
  act(() => panel().onCloseTab(id));
  await flush();
  expect(activeCalls).toBeGreaterThanOrEqual(2);
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    false,
  );
  deferred.resolve({
    sessions: [
      {
        sessionId: 'gone',
        displayName: 'gone',
        workspaceCwd: '/tmp/project',
      },
    ],
  });
  await act(async () => {
    await Promise.resolve();
  });
  await flush();
  expect(panel().sideTasks?.some((item) => item.sessionId === 'gone')).toBe(
    false,
  );
});

it('refuses recovery when the same parent already has a sessionless draft', async () => {
  const { draft, id } = await openDraft();
  act(() => panel().onSideTaskCreated!(id, 'child-a'));
  await flush();
  draft.pending = {
    sessionId: 'child-a',
    text: 'failed handoff',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  act(() => panel().onCreateSideTask!());
  await flush();
  expect(panel().tabs.filter((tab) => tab.kind === 'side_task')).toHaveLength(
    2,
  );
  let recovered = true;
  act(() => {
    recovered = panel().onRecoverSideTaskDraft!(id, draft.pending!);
  });
  expect(recovered).toBe(false);
  expect(panel().tabs.find((tab) => tab.id === id)?.sessionId).toBe('child-a');
});

it('does not persist sessionless prompted side-task tabs', async () => {
  mockConnection.capabilities.features = ['session_side_task'];
  testState.captureArtifactPanelOnly = true;
  const { container } = renderApp({
    rightPanel: { items: ['sideTask', 'terminal'] },
  });
  await flush();
  testState.prompt = '/btw side explain this';
  await clickSubmit(container);
  await flush();
  const stored = JSON.parse(
    localStorage.getItem('qwen-code-web-shell-right-panel-state') ?? '{}',
  );
  const prompted = panel().tabs.find((tab) => tab.kind === 'side_task');
  expect(prompted).toMatchObject({
    kind: 'side_task',
    parentSessionId: 'session-1',
  });
  expect(prompted?.sessionId).toBeUndefined();
  expect(
    prompted?.kind === 'side_task' ? prompted.initialPrompt : undefined,
  ).toContain('explain this');
  expect(JSON.stringify(stored)).not.toContain('"kind":"side_task"');
  act(() => panel().onSideTaskCreated!(prompted!.id, 'child-a'));
  await flush();
  const storedBound = JSON.parse(
    localStorage.getItem('qwen-code-web-shell-right-panel-state') ?? '{}',
  );
  const persistedTabs = Object.values(storedBound).flatMap(
    (state) => (state as { tabs?: unknown[] }).tabs ?? [],
  );
  expect(persistedTabs).toContainEqual(
    expect.objectContaining({
      kind: 'side_task',
      id: prompted!.id,
      sessionId: 'child-a',
    }),
  );
  expect(JSON.stringify(storedBound)).not.toContain('explain this');
  expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
});

it('discards only an unsubmitted draft on close', async () => {
  const { draft, id } = await openDraft();
  draft.discard = vi.fn();
  act(() => panel().onCloseTab(id));
  await flush();
  expect(draft.discard).toHaveBeenCalledOnce();
  expect(panel().tabs.some((tab) => tab.id === id)).toBe(false);
  expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
});

async function start() {
  const { draft, id, title, rerender } = await openDraft();
  const created = panel().onSideTaskCreated!;
  const allocation = deferred<{ sessionId: string; clientId: string }>();
  mockWorkspace.client.createSideTaskSession.mockReturnValueOnce(
    allocation.promise,
  );
  const pending = {
    sessionId: 'child',
    text: 'question',
    files: [{ media_type: 'text/plain', name: 'a.txt', text: 'notes' }],
    images: undefined,
    metadata: undefined,
    choices: { model: 'model', mode: 'auto', workflow: true, plan: true },
  };
  draft.creating = panel().onCreateSideTaskSession!(
    id,
    'session-1',
    title,
  ).then(({ sessionId }) => {
    draft.creating = undefined;
    draft.pending = pending;
    created(id, sessionId);
  });
  const finish = async () => {
    await act(async () => {
      allocation.resolve({ sessionId: 'child', clientId: 'client' });
      await draft.creating;
    });
    await flush();
    expect(draft.pending).toEqual(pending);
  };
  const switchTo = async (sessionId: string) => {
    mockConnection.loadingTranscript = true;
    mockConnection.sessionId = sessionId;
    testState.ownerVersion++;
    rerender();
    await flush();
    mockConnection.loadingTranscript = false;
    rerender();
    await flush();
  };
  const current = () => panel().tabs.find((t) => t.id === id);
  return { id, draft, pending, current, finish, switchTo };
}

it('retains manual pending data when allocation finishes on B and A is restored', async () => {
  const { current, finish, switchTo, pending } = await start();
  await switchTo('session-2');
  await finish();
  act(() => panel().onCreateSideTask!());
  await flush();
  expect(current()).toBeUndefined();
  expect(panel().tabs).toContainEqual(
    expect.objectContaining({
      kind: 'side_task',
      parentSessionId: 'session-2',
      draft: {},
    }),
  );
  expect(
    localStorage.getItem('qwen-code-web-shell-right-panel-state'),
  ).not.toContain('question');
  await switchTo('session-1');
  expect(current()).toMatchObject({
    sessionId: 'child',
    parentSessionId: 'session-1',
    draft: { pending },
  });
  expect(mockWorkspace.client.createSideTaskSession).toHaveBeenCalledOnce();
});

it('retains a bound restore payload across parent switches', async () => {
  const { current, finish, switchTo, pending, draft } = await start();
  await finish();
  draft.pending = undefined;
  draft.restore = pending;
  await switchTo('session-2');
  await switchTo('session-1');
  expect(current()).toMatchObject({
    sessionId: 'child',
    parentSessionId: 'session-1',
    draft: { restore: pending },
  });
});

it.each(['allocating', 'waiting'])(
  'retains manual tab on close while %s',
  async (phase) => {
    const { id, draft, current, finish } = await start();
    if (phase === 'waiting') await finish();
    expect(current()).toMatchObject({ draft });
    const before = panel();
    expect(before.tabs.some((t) => t.id === 'terminal:stored')).toBe(true);
    act(() => before.onCloseTab(id));
    await flush();
    expect(panel().tabs.map((t) => t.id)).toContain(id);
    expect(current()).toMatchObject({ id, draft });
    if (phase === 'allocating') await finish();
    expect(current()).toMatchObject({ sessionId: 'child', draft });
    draft.pending = undefined;
    act(() => panel().onCloseTab(id));
    await flush();
    expect(current()).toBeUndefined();
  },
);
