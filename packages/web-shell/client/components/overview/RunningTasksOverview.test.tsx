// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { RunningTasksOverview } from './RunningTasksOverview';
import { loadRunningTasks, type TaskClient } from './running-tasks';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const workspaces = ['a', 'b'].map((id) => ({
  id,
  cwd: `/${id}`,
  trusted: true,
  primary: id === 'a',
}));
function fixture() {
  const members = workspaces.map(({ id, cwd }) => ({
    workspace: id,
    workspaceId: id,
    cwd,
    sessions: [
      { sessionId: id, hasActivePrompt: true },
      {
        sessionId: 'idle' + id,
        hasActivePrompt: false,
        hasRunningBackgroundTasks: false,
      },
    ],
  }));
  const tasks = ['agent', 'shell', 'monitor'].map((kind) => ({
    kind,
    status: 'running',
    isBackgrounded: true,
    startTime: 1,
    runtimeMs: 6000,
    label: kind,
    id: kind + '-1',
  }));
  const client = {
    getSessionsLiveState: vi.fn(async () => ({ workspaces: members })),
    sessionStatus: vi.fn(async (sessionId: string) => ({
      sessionId,
      workspaceCwd: `/${sessionId}`,
      hasActivePrompt: true,
      ...(sessionId === 'a'
        ? { sourceType: 'default', sourceId: 'scheduled_task_run:daily' }
        : {}),
    })),
    sessionWorkflowTasks: vi.fn(async (sessionId: string) => ({
      sessionId,
      tasks:
        sessionId === 'a'
          ? []
          : [
              ...tasks,
              { ...tasks[0], id: 'front', isBackgrounded: false },
              { ...tasks[1], id: 'old', status: 'completed' },
            ],
    })),
    sessionTaskCancel: vi.fn(async () => ({ cancelled: true })),
  };
  return { members, tasks, client: client as unknown as TaskClient };
}
it('keeps confirmed rows, skips idle sessions, rejects ambiguous or mismatched owners', async () => {
  const { members, client } = fixture();
  const load = () =>
    loadRunningTasks(client, workspaces, new AbortController().signal);
  expect((await load()).rows.map((r) => r.task.id)).toEqual([
    'daily',
    'agent-1',
    'monitor-1',
    'shell-1',
  ]);
  expect(client.sessionStatus).toHaveBeenCalledTimes(2);
  vi.mocked(client.sessionStatus).mockResolvedValueOnce({
    sessionId: 'a',
    workspaceCwd: '/b',
  });
  expect(await load()).toMatchObject({
    missing: ['/a'],
    rows: [{ sessionId: 'b' }, { sessionId: 'b' }, { sessionId: 'b' }],
  });
  members[1]!.sessions[0]!.sessionId = 'a';
  expect((await load()).rows).toEqual([]);
  members.pop();
  expect(await load()).toMatchObject({
    missing: ['/b'],
    rows: [{ sessionId: 'a' }],
  });
});
it('does not read outside the trusted local scope or continue an obsolete snapshot', async () => {
  const { client } = fixture();
  const controller = new AbortController();
  const scope = [{ ...workspaces[0]!, trusted: false }, workspaces[1]!];
  const pending = loadRunningTasks(client, scope, controller.signal);
  controller.abort();
  expect((await pending).rows).toEqual([]);
  expect(client.getSessionsLiveState).toHaveBeenCalledExactlyOnceWith({
    workspaces: ['b'],
  });
  expect(client.sessionStatus).not.toHaveBeenCalled();
});

it('checks task snapshot identity and survives one failed request', async () => {
  const { client } = fixture();
  vi.mocked(client.sessionWorkflowTasks)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ sessionId: 'wrong', v: 1, now: 0, tasks: [] });
  const result = await loadRunningTasks(
    client,
    workspaces,
    new AbortController().signal,
  );
  expect(result.missing.sort()).toEqual(['/a', '/b']);
  expect(result.rows.map((row) => row.task.kind)).toEqual(['scheduled']);
});
it('filters by workspace and type, opens the owner and confirms only the same running instance', async () => {
  const { client, tasks } = fixture();
  const host = document.createElement('div');
  const root = createRoot(host);
  const onOpen = vi.fn();
  const render = async (canStop: boolean) => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <RunningTasksOverview
            client={client}
            workspaces={workspaces}
            excluded={new Set(['/a'])}
            search=""
            refreshVersion={0}
            canStop={() => canStop}
            onOpen={onOpen}
          />
        </I18nProvider>,
      ),
    );
  };
  await render(false);
  expect(host.querySelectorAll('[data-running-task]')).toHaveLength(3);
  expect(host.querySelectorAll('button')).toHaveLength(3);
  await render(true);
  const select = host.querySelector('select')!;
  await act(async () => {
    select.value = 'shell';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(host.querySelectorAll('[data-running-task]')).toHaveLength(1);
  const click = async (index: number) => {
    await act(async () => host.querySelectorAll('button')[index]!.click());
  };
  await click(0);
  expect(onOpen).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: 'b', workspaceCwd: '/b' }),
  );
  await click(1);
  expect(client.sessionTaskCancel).not.toHaveBeenCalled();
  tasks[1] = { ...tasks[1]!, startTime: 2 };
  await click(1);
  expect(client.sessionTaskCancel).not.toHaveBeenCalled();
  await click(1);
  await click(1);
  expect(client.sessionTaskCancel).toHaveBeenCalledExactlyOnceWith(
    'b',
    'shell-1',
    'shell',
  );
  await act(async () => root.unmount());
});
