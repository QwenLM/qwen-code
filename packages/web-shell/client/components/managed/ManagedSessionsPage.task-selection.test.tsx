/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';
import { task } from './managed-task.test-fixtures';

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const source = makeManagedSessionSummary('s1', {
  workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
});
const row = {
  ...task,
  kind: 'session_delegation' as const,
  targetWorkspaceId: 'ws-a',
  targetSessionId: 'dest',
  targetTurnId: 'turn-1',
};
const panel = () =>
  within(document.querySelector<HTMLElement>('[data-managed-task-panel]')!);
const back = () => panel().queryByRole('button', { name: 'Back to tasks' });

async function selectTask(cursors: string[] = []) {
  stubMatchMedia(true);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 1280, 800),
  );
  const tasks = {
    list: vi.fn().mockResolvedValue({ data: [row], hasMore: false }),
    get: vi.fn().mockResolvedValue(row),
    listEvents: vi.fn().mockResolvedValue({
      data: [],
      hasMore: false,
      nextCursor: 'event-1',
    }),
  };
  const provider = {
    storageKey: 'task-selection',
    canCancel: false,
    tasks,
    listSessions: vi.fn().mockResolvedValue({ sessions: [source] }),
    getSession: vi.fn().mockResolvedValue(source),
    getTranscript: vi
      .fn()
      .mockResolvedValue(makeManagedSessionTranscript('s1')),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  const mount = (hostSessionOnly = false) =>
    render(
      <I18nProvider language="en">
        <ManagedSessionsPage
          sessionId="s1"
          hostSessionOnly={hostSessionOnly}
          managedAgentProvider={provider}
          onSelectSession={vi.fn()}
        />
      </I18nProvider>,
    );
  const view = mount();
  await act(async () => {});
  const refresh = screen.getByRole('button', { name: 'Refresh' });
  for (const nextCursor of cursors) {
    tasks.list.mockResolvedValueOnce({
      data: [],
      hasMore: true,
      nextCursor,
    });
  }
  await act(async () =>
    view.container
      .querySelector<HTMLButtonElement>('[data-web-shell-environment-toggle]')!
      .click(),
  );
  for (let i = 0; i < cursors.length; i++) {
    await act(async () =>
      panel().getByRole('button', { name: 'Next page' }).click(),
    );
  }
  await act(async () =>
    panel()
      .getByRole('button', { name: /turn-1/ })
      .click(),
  );
  expect(back()).toBeTruthy();
  expect(tasks.listEvents).toHaveBeenCalledTimes(1);
  return { provider, tasks, refresh, mount, view };
}

it('pauses during a Session refresh and resumes the same detail at its event checkpoint', async () => {
  const { provider, tasks, refresh } = await selectTask();
  const next = Promise.withResolvers<typeof source>();
  provider.getSession.mockReturnValue(next.promise);
  await act(async () => refresh.click());
  expect(back()).toBeNull();
  expect(panel().queryByText('turn-1')).toBeNull();
  expect(tasks.list).toHaveBeenCalledTimes(2);
  expect(tasks.get).toHaveBeenCalledTimes(1);
  await act(async () => next.resolve(source));
  expect(back()).toBeTruthy();
  expect(tasks.get).toHaveBeenCalledTimes(2);
  expect(tasks.listEvents).toHaveBeenLastCalledWith(
    's1',
    task.taskId,
    expect.objectContaining({ after: 'event-1' }),
  );
});

it.each([
  { workspace: { workspaceId: 'ws-2', cwdRelative: '.' } },
  { capabilities: { ...source.capabilities, tasks: false } },
])('discards the selection after a scope change (%j)', async (change) => {
  const { provider, tasks, refresh } = await selectTask();
  provider.getSession.mockResolvedValue({ ...source, ...change });
  await act(async () => refresh.click());
  expect(back()).toBeNull();
  provider.getSession.mockResolvedValue(source);
  await act(async () => refresh.click());
  expect(back()).toBeNull();
  expect(tasks.get).toHaveBeenCalledTimes(1);
});

it('revalidates the saved page before reading detail and restarts events after a remount', async () => {
  const { tasks, view, mount } = await selectTask(['middle', 'older']);
  view.unmount();
  const page = Promise.withResolvers<{
    data: (typeof row)[];
    hasMore: boolean;
  }>();
  tasks.list.mockReturnValueOnce(page.promise);
  await act(async () => {
    mount();
  });
  expect(tasks.list).toHaveBeenLastCalledWith(
    's1',
    expect.objectContaining({ cursor: 'older' }),
  );
  expect(tasks.get).toHaveBeenCalledTimes(1);
  await act(async () => page.resolve({ data: [row], hasMore: false }));
  expect(back()).toBeTruthy();
  expect(tasks.get).toHaveBeenCalledTimes(2);
  expect(tasks.listEvents).toHaveBeenLastCalledWith(
    's1',
    task.taskId,
    expect.objectContaining({ after: undefined }),
  );
  await act(async () => back()!.click());
  await act(async () =>
    panel().getByRole('button', { name: 'Previous page' }).click(),
  );
  expect(tasks.list).toHaveBeenLastCalledWith(
    's1',
    expect.objectContaining({ cursor: 'middle' }),
  );
});

it('forgets a missing task without probing its detail or events', async () => {
  const { tasks, view, mount } = await selectTask();
  view.unmount();
  tasks.list.mockResolvedValue({ data: [], hasMore: false });
  await act(async () => {
    mount();
  });
  expect(back()).toBeNull();
  expect(tasks.list).toHaveBeenCalledTimes(3);
  expect(tasks.get).toHaveBeenCalledTimes(1);
  expect(tasks.listEvents).toHaveBeenCalledTimes(1);
  cleanup();
  await act(async () => {
    mount();
  });
  expect(document.querySelector('[data-managed-task-panel]')).toBeNull();
  expect(tasks.list).toHaveBeenCalledTimes(3);
});

it('does not restore a saved task for the same Session ID in another Workspace', async () => {
  const { provider, tasks, view, mount } = await selectTask();
  view.unmount();
  provider.getSession.mockResolvedValue({
    ...source,
    workspace: { workspaceId: 'ws-2', cwdRelative: '.' },
  });
  await act(async () => {
    mount();
  });
  expect(document.querySelector('[data-managed-task-panel]')).toBeNull();
  expect(tasks.list).toHaveBeenCalledTimes(2);
  expect(tasks.get).toHaveBeenCalledTimes(1);
});

it('keeps host-only task reads separate and never queries the Session catalog', async () => {
  const { provider, tasks, view, mount } = await selectTask();
  view.unmount();
  provider.listSessions.mockClear();
  const host = mount(true);
  await act(async () => {});
  expect(document.querySelector('[data-managed-task-panel]')).toBeNull();
  await act(async () =>
    host.container
      .querySelector<HTMLButtonElement>('[data-web-shell-environment-toggle]')!
      .click(),
  );
  expect(panel().getByRole('button', { name: /turn-1/ })).toBeTruthy();
  expect(tasks.get).toHaveBeenCalledTimes(1);
  expect(provider.listSessions).not.toHaveBeenCalled();
});
