/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  deferred,
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

const panel = () => testState.latestArtifactPanelProps!;
async function openDraft() {
  mockConnection.capabilities.features = ['session_side_task', 'web_terminal'];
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
  const { rerender } = renderApp({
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
  return { draft: tab.draft, id: tab.id, title: tab.title, rerender };
}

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
