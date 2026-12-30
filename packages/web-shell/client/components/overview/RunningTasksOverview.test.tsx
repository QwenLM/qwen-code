// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { expect, it, vi, onTestFinished } from 'vitest';
import { I18nProvider } from '../../i18n';
import { RunningTasksOverview } from './RunningTasksOverview';
import { loadRunningTasks, readTasks, type TaskClient } from './running-tasks';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type Owner = Awaited<ReturnType<TaskClient['sessionStatus']>>;
type LiveState = Awaited<ReturnType<TaskClient['getSessionsLiveState']>>;
const workspaces: DaemonWorkspaceCapability[] = ['a', 'b'].map((id) => ({
  id,
  cwd: `/${id}`,
  trusted: true,
  primary: id === 'a',
}));
const NO_EXCLUSIONS: ReadonlySet<string> = new Set();
function TaskPanel(
  props: Omit<ComponentProps<typeof RunningTasksOverview>, 'type' | 'setType'>,
) {
  const [type, setType] = useState('');
  return <RunningTasksOverview {...props} type={type} setType={setType} />;
}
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
    isIdle: false,
    startTime: Date.now() - 1000,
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
      hasRunningBackgroundTasks: sessionId === 'b',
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
              { ...tasks[1], id: 'foreground-shell', isBackgrounded: false },
              { ...tasks[0], id: 'idle-teammate', isIdle: true },
              { ...tasks[1], id: 'old', status: 'completed' },
            ],
    })),
    sessionTaskCancel: vi.fn(async () => ({ cancelled: true })),
  };
  return { members, tasks, client: client as unknown as TaskClient };
}
async function mountTasks(
  { client } = fixture(),
  scope: readonly DaemonWorkspaceCapability[] | null = workspaces,
  options: { search?: string; maxBatchWorkspaces?: number } = {},
) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onOpen = vi.fn();
  const canStop = vi.fn(() => true);
  const render = async (
    refreshVersion = 0,
    excluded: ReadonlySet<string> = NO_EXCLUSIONS,
    search = options.search ?? '',
  ) => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <TaskPanel
            client={client}
            workspaces={scope ?? undefined}
            excluded={excluded}
            search={search}
            maxBatchWorkspaces={options.maxBatchWorkspaces}
            refreshVersion={refreshVersion}
            canStop={canStop}
            onOpen={onOpen}
          />
        </I18nProvider>,
      ),
    );
  };
  await render();
  const buttons = () =>
    host.querySelectorAll<HTMLButtonElement>(
      '[data-running-task="shell"] button',
    );
  const click = async (index: number) => {
    await act(async () => buttons()[index]!.click());
  };
  return {
    host,
    client,
    onOpen,
    canStop,
    render,
    buttons,
    click,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it.each(['owner', 'snapshot'])(
  'reports a refresh during stop %s validation',
  async (stage) => {
    const { host, client, click, render, cleanup } = await mountTasks();
    onTestFinished(cleanup);
    const gate = Promise.withResolvers<void>();
    if (stage === 'owner') {
      const owner = await client.sessionStatus('b');
      vi.mocked(client.sessionStatus).mockImplementationOnce(async () => {
        await gate.promise;
        return owner;
      });
    } else {
      const snapshot = await client.sessionWorkflowTasks('b');
      vi.mocked(client.sessionWorkflowTasks).mockImplementationOnce(
        async () => {
          await gate.promise;
          return snapshot;
        },
      );
    }
    await click(1);
    await click(1);
    await render(1);
    await act(async () => gate.resolve());
    expect(client.sessionTaskCancel).not.toHaveBeenCalled();
    expect(host.textContent).toContain('No stop request was sent');
  },
);

it('reports a dispatched cancellation failure even when refreshed in flight', async (ctx) => {
  const { host, client, render, click, cleanup } = await mountTasks();
  ctx.onTestFinished(cleanup);
  const gate = Promise.withResolvers<never>();
  vi.mocked(client.sessionTaskCancel).mockReturnValueOnce(gate.promise);
  await click(1);
  await click(1);
  await render(1);
  expect(client.sessionTaskCancel).toHaveBeenCalledTimes(1);
  await act(async () => gate.reject(new Error('failed')));
  expect(host.textContent).toContain('Failed to cancel task');
});

it('keeps focus on refresh, describes each task and safely dismisses confirmation', async (ctx) => {
  const { host, client, buttons, click, render, cleanup } = await mountTasks();
  ctx.onTestFinished(cleanup);
  const stop = buttons()[1]!;
  stop.focus();
  await render(1);
  expect(document.activeElement).toBe(stop);
  await click(1);
  expect(document.activeElement).toBe(buttons()[2]);
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(document.activeElement).toBe(stop);
  expect(buttons()).toHaveLength(2);
  expect(client.sessionTaskCancel).not.toHaveBeenCalled();
  for (const row of host.querySelectorAll('[data-running-task]'))
    for (const button of row.querySelectorAll('button'))
      expect(
        document.getElementById(button.getAttribute('aria-describedby')!)
          ?.parentElement,
      ).toBe(row);
  expect(host.querySelector('select')?.getAttribute('aria-label')).toBe(
    'Task type',
  );
});

it('distinguishes unavailable owners from cancellation failures', async (ctx) => {
  const { host, client, onOpen, click, cleanup } = await mountTasks();
  ctx.onTestFinished(cleanup);
  const reject = () =>
    vi
      .mocked(client.sessionStatus)
      .mockRejectedValueOnce(new Error('owner changed'));
  reject();
  await click(0);
  expect(onOpen).not.toHaveBeenCalled();
  expect(host.textContent).toContain('session owner');
  reject();
  await click(1);
  await click(1);
  expect(host.textContent).toContain('No stop request was sent');
  expect(client.sessionTaskCancel).not.toHaveBeenCalled();
  for (const code of ['not_running', 'not_found', 'disabled']) {
    vi.mocked(client.sessionTaskCancel).mockRejectedValueOnce(
      Object.assign(new Error(), { code }),
    );
    await click(1);
    await click(1);
    expect(host.textContent).toContain(
      code === 'disabled' ? 'Failed to cancel task' : 'Task already stopped',
    );
  }
});

it.each(['duplicate', 'retyped', 'permissions'])(
  'rejects %s stop before cancellation',
  async (kind) => {
    const { host, client, canStop, click, buttons, cleanup } =
      await mountTasks();
    onTestFinished(cleanup);
    const snap = await client.sessionWorkflowTasks('b');
    const shell = snap.tasks[1]!;
    await click(1);
    expect(buttons()[1]?.textContent).toBe('Confirm stop');
    if (kind === 'duplicate')
      vi.mocked(client.sessionWorkflowTasks).mockResolvedValueOnce({
        ...snap,
        tasks: [shell, shell],
      } as typeof snap);
    if (kind === 'retyped')
      vi.mocked(client.sessionWorkflowTasks).mockResolvedValueOnce({
        ...snap,
        tasks: [{ ...shell, kind: 'monitor' }],
      } as typeof snap);
    if (kind === 'permissions') canStop.mockReturnValue(false);
    await click(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'No stop request was sent',
    );
    expect(client.sessionTaskCancel).not.toHaveBeenCalled();
  },
);

it('does not warn for empty scope or expose a hidden workspace failure', async (ctx) => {
  const empty = await mountTasks(fixture(), []);
  ctx.onTestFinished(empty.cleanup);
  expect(empty.host.querySelector('[role="alert"]')).toBeNull();
  expect(empty.host.querySelector('[role="status"]')?.textContent).toBe(
    'No tasks currently running',
  );
  const data = fixture();
  data.members.pop();
  const { host, render, cleanup } = await mountTasks(data);
  ctx.onTestFinished(cleanup);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('/b');
  expect(host.querySelectorAll('[data-running-task]').length).toBeGreaterThan(
    0,
  );
  await render(0, new Set(['/b']));
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('distinguishes live video from unexplained background activity', async () => {
  const { client } = fixture();
  const load = () =>
    loadRunningTasks(client, [workspaces[1]!], new AbortController().signal);
  const snapshot = { v: 1 as const, sessionId: 'b', tasks: [], now: 1 };
  vi.mocked(client.sessionWorkflowTasks).mockResolvedValue(snapshot);
  expect((await load()).missing).toEqual(['/b']);
  vi.mocked(client.sessionWorkflowTasks).mockResolvedValue({
    ...snapshot,
    videoTasks: [
      {
        taskId: 'v',
        toolCallId: 't',
        sessionId: 'b',
        operation: 'video',
        createdAt: 0,
        phase: 'running',
        active: true,
        canRetry: false,
        outputs: [],
      },
    ],
  });
  expect((await load()).missing).toEqual([]);
});

it.each([
  'standalone',
  'voice',
  'duplicate',
  'workspace',
  'unknown',
  'backgroundTurn',
])('checks %s before trusting session activity', async (kind) => {
  const { members, client } = fixture();
  const a = members[0]!;
  if (kind === 'duplicate') members.push(a);
  if (kind === 'workspace') a.workspaceId = 'b';
  if (kind === 'unknown') a.sessions[0]!.hasActivePrompt = false;
  if (kind === 'standalone' || kind === 'voice' || kind === 'backgroundTurn') {
    const owner = await client.sessionStatus('a');
    Object.assign(
      owner,
      kind === 'backgroundTurn'
        ? { backgroundTurn: { kind: 'agent' } }
        : { sourceType: kind === 'voice' ? 'qwen-live' : 'standalone' },
    );
    vi.mocked(client.sessionStatus).mockResolvedValue(owner);
  }
  const result = await loadRunningTasks(
    client,
    [workspaces[0]!],
    new AbortController().signal,
  );
  expect(result.rows).toEqual([]);
  expect(result.missing).toEqual(
    ['duplicate', 'workspace', 'unknown'].includes(kind) ? ['/a'] : [],
  );
  if (kind !== 'backgroundTurn')
    expect(client.sessionWorkflowTasks).not.toHaveBeenCalled();
});

it('skips out-of-scope standalone and voice activity without flagging missing data', async () => {
  for (const sourceType of ['standalone', 'qwen-live']) {
    const { client } = fixture();
    const originalStatus = vi
      .mocked(client.sessionStatus)
      .getMockImplementation();
    vi.mocked(client.sessionStatus).mockImplementation(async (sessionId) => {
      if (sessionId !== 'a') return originalStatus!(sessionId);
      return {
        sessionId: 'a',
        workspaceCwd: sourceType === 'standalone' ? '' : '/a',
        sourceType,
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
      };
    });
    const result = await loadRunningTasks(
      client,
      workspaces,
      new AbortController().signal,
    );
    expect(result.missing).toEqual([]);
    expect(result.rows.map((row) => row.task.id).sort()).toEqual([
      'agent-1',
      'monitor-1',
      'shell-1',
    ]);
    expect(client.sessionWorkflowTasks).toHaveBeenCalledExactlyOnceWith('b');
  }
});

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
  expect(client.getSessionsLiveState).toHaveBeenCalledExactlyOnceWith(
    { workspaces: ['b'] },
    { signal: controller.signal },
  );
  expect(client.sessionStatus).not.toHaveBeenCalled();
});

it('honors batch limits and keeps batches sequential while detecting duplicate owners', async () => {
  const { members, client } = fixture();
  members[1]!.sessions[0]!.sessionId = 'a';
  const original = vi
    .mocked(client.getSessionsLiveState)
    .getMockImplementation()!;
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  vi.mocked(client.getSessionsLiveState).mockImplementation(async (...args) => {
    calls += 1;
    if (calls === 1) await gate.promise;
    return original(...args);
  });
  const { signal } = new AbortController();
  const pending = loadRunningTasks(client, workspaces, signal, 1);
  await Promise.resolve();
  expect(client.getSessionsLiveState).toHaveBeenCalledTimes(1);
  gate.resolve();
  const result = await pending;
  expect(client.getSessionsLiveState).toHaveBeenCalledTimes(2);
  expect(vi.mocked(client.getSessionsLiveState).mock.calls).toEqual([
    [{ workspaces: ['a'] }, { signal }],
    [{ workspaces: ['b'] }, { signal }],
  ]);
  expect(result.rows).toEqual([]);
  expect(result.missing.sort()).toEqual(['/a', '/b']);
  expect(client.sessionStatus).not.toHaveBeenCalled();
});

it('keeps confirmed rows but marks older snapshots with unknown activity incomplete', async () => {
  const { client, tasks } = fixture();
  Reflect.deleteProperty(tasks[0]!, 'isIdle');
  Reflect.deleteProperty(tasks[1]!, 'isBackgrounded');
  const result = await loadRunningTasks(
    client,
    workspaces,
    new AbortController().signal,
  );
  expect(result.missing).toEqual(['/b']);
  expect(result.rows.map((row) => row.task.kind)).toEqual([
    'scheduled',
    'monitor',
  ]);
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

it('recognizes a starting workflow even before the first task snapshot entry', async () => {
  const { client } = fixture();
  vi.mocked(client.sessionWorkflowTasks).mockResolvedValue({
    v: 1,
    sessionId: 'b',
    now: 0,
    tasks: [],
    startingWorkflowRunIds: ['start'],
  });
  const result = await loadRunningTasks(
    client,
    [workspaces[1]!],
    new AbortController().signal,
  );
  expect(result).toMatchObject({
    rows: [{ task: { kind: 'workflow', id: 'start', status: 'starting' } }],
    missing: [],
  });
});

it('shows starting and pausing workflows once and only offers Stop for a known instance', async () => {
  const { client } = fixture();
  const workflow = {
    kind: 'workflow' as const,
    id: 'pausing-run',
    label: 'Review',
    description: '',
    status: 'pausing' as const,
    isBackgrounded: true,
    startTime: Date.now(),
    runtimeMs: 2000,
    currentPhase: null,
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
  };
  vi.mocked(client.sessionWorkflowTasks).mockResolvedValue({
    sessionId: 'b',
    v: 1,
    now: 2001,
    tasks: [
      workflow,
      { ...workflow, id: 'paused', status: 'paused' },
      { ...workflow, id: 'history', isHistorical: true },
      { ...workflow, id: 'other', parentSessionId: 'a' },
    ],
    startingWorkflowRunIds: ['new-run', 'pausing-run'],
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <TaskPanel
          client={client}
          workspaces={[workspaces[1]!]}
          excluded={new Set()}
          search=""
          refreshVersion={0}
          canStop={() => true}
          onOpen={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  const rows = host.querySelectorAll('[data-running-task="workflow"]');
  expect(rows).toHaveLength(2);
  expect(rows[0]!.textContent).toContain('Starting · —');
  expect(rows[0]!.textContent).toContain('new-run');
  expect(rows[0]!.querySelectorAll('button')).toHaveLength(1);
  expect(rows[1]!.textContent).toContain('Pausing · 2s');
  expect(rows[1]!.textContent).toContain('Stop');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => root.unmount());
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
          <TaskPanel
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
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'No stop request was sent',
  );
  await click(1);
  await click(1);
  expect(client.sessionTaskCancel).toHaveBeenCalledExactlyOnceWith(
    'b',
    'shell-1',
    'shell',
  );
  await click(1);
  tasks[1] = { ...tasks[1]!, isBackgrounded: false };
  await click(1);
  expect(client.sessionTaskCancel).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[data-running-task="shell"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'No stop request was sent',
  );
  await act(async () => root.unmount());
});

it('visually disables row actions while refreshing or stopping', async () => {
  const data = fixture();
  const { host, client, render, click, cleanup } = await mountTasks(data);
  onTestFinished(cleanup);
  const response = await client.getSessionsLiveState({
    workspaces: ['a', 'b'],
  });
  const gate = Promise.withResolvers<LiveState>();
  vi.mocked(client.getSessionsLiveState).mockImplementationOnce(
    () => gate.promise,
  );
  await render(1);
  expect(host.querySelector('select')?.className).toContain('min-h-11');
  expect(host.querySelector('select')?.className).toContain('sm:min-h-10');
  const buttons = host.querySelectorAll<HTMLButtonElement>(
    '[data-running-task="shell"] button',
  );
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.className).toContain('aria-disabled:opacity-50');
    expect(button.className).toContain('min-h-11');
    expect(button.className).toContain('sm:min-h-8');
  }
  await act(async () => gate.resolve(response));
  for (const button of buttons) {
    expect(button.getAttribute('aria-disabled')).toBe('false');
  }
  const cancelGate = Promise.withResolvers<{ cancelled: boolean }>();
  vi.mocked(client.sessionTaskCancel).mockReturnValueOnce(cancelGate.promise);
  await click(1);
  await click(1);
  const rowButtons = () =>
    host.querySelectorAll<HTMLButtonElement>('[data-running-task] button');
  await vi.waitFor(() => {
    const list = [...rowButtons()];
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((b) => b.getAttribute('aria-disabled') === 'true')).toBe(
      true,
    );
  });
  await act(async () => {
    cancelGate.resolve({ cancelled: true });
  });
  await vi.waitFor(() => {
    const list = [...rowButtons()];
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((b) => b.getAttribute('aria-disabled') === 'false')).toBe(
      true,
    );
  });
});

it('restores trigger focus when refresh clears an armed stop and falls back when its row disappears', async () => {
  const data = fixture();
  const { host, buttons, click, render, cleanup } = await mountTasks(data);
  onTestFinished(cleanup);
  const stop = buttons()[1]!;
  await click(1);
  expect(document.activeElement).toBe(buttons()[2]);
  expect(buttons()[2]!.className).toContain('min-h-11');
  expect(buttons()[2]!.className).toContain('sm:min-h-8');
  await render(1);
  expect(document.activeElement).toBe(stop);
  expect(buttons()).toHaveLength(2);
  const escape = new KeyboardEvent('keydown', {
    key: 'Escape',
    cancelable: true,
    bubbles: true,
  });
  document.activeElement!.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(false);
  await vi.waitFor(() =>
    expect(buttons()[0]?.getAttribute('aria-disabled')).toBe('false'),
  );
  data.tasks.splice(1, 1);
  await click(1);
  await render(2);
  await vi.waitFor(() =>
    expect(host.querySelector('[data-running-task="shell"]')).toBeNull(),
  );
  expect(document.activeElement).toBe(host.querySelector('select'));
});

it('abandons an open silently when refreshed in flight', async () => {
  const { host, client, onOpen, click, render, cleanup } = await mountTasks();
  onTestFinished(cleanup);
  const gate = Promise.withResolvers<Owner>();
  const owner = await client.sessionStatus('b');
  vi.mocked(client.sessionStatus).mockImplementationOnce(
    async () => await gate.promise,
  );
  await click(0);
  await render(1);
  await act(async () => gate.resolve(owner));
  expect(onOpen).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each(['workspace', 'session', 'standalone', 'voice'])(
  'rejects open after %s ownership change',
  async (kind) => {
    const { host, client, onOpen, click, cleanup } = await mountTasks();
    onTestFinished(cleanup);
    const owner = await client.sessionStatus('b');
    const changed =
      kind === 'workspace'
        ? { ...owner, workspaceCwd: '/a' }
        : kind === 'session'
          ? { ...owner, sessionId: 'other' }
          : {
              ...owner,
              sourceType: kind === 'voice' ? 'qwen-live' : 'standalone',
            };
    vi.mocked(client.sessionStatus).mockResolvedValueOnce(changed as Owner);
    await click(0);
    expect(onOpen).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Cannot open session',
    );
  },
);

it('rechecks owner before stop', async () => {
  const { host, client, click, cleanup } = await mountTasks();
  onTestFinished(cleanup);
  const owner = await client.sessionStatus('b');
  await click(1);
  vi.mocked(client.sessionStatus).mockResolvedValueOnce({
    ...owner,
    workspaceCwd: '/a',
  } as Owner);
  await click(1);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'No stop request was sent',
  );
  expect(client.sessionTaskCancel).not.toHaveBeenCalled();
});

it('rejects a task snapshot addressed to another session', async () => {
  const { client } = fixture();
  vi.mocked(client.sessionWorkflowTasks).mockResolvedValueOnce({
    sessionId: 'a',
    v: 1,
    now: 0,
    tasks: [],
  });
  await expect(readTasks(client, 'b')).rejects.toThrow('Task owner changed');
});

it('keeps successful batches when another batch fails', async () => {
  const { client } = fixture();
  const response = await client.getSessionsLiveState({
    workspaces: ['a', 'b'],
  });
  vi.mocked(client.getSessionsLiveState).mockReset();
  vi.mocked(client.getSessionsLiveState)
    .mockRejectedValueOnce(new Error('batch failed'))
    .mockResolvedValueOnce(response);
  const result = await loadRunningTasks(
    client,
    workspaces,
    new AbortController().signal,
    1,
  );
  expect(result.missing).toEqual(['/a']);
  expect(result.rows.map((row) => row.task.id)).toEqual([
    'agent-1',
    'monitor-1',
    'shell-1',
  ]);
});

it('keeps healthy rows when a live-state batch has a workspace error member', async () => {
  const { client } = fixture();
  vi.mocked(client.getSessionsLiveState).mockResolvedValueOnce({
    workspaces: [
      {
        workspace: 'a',
        error: { code: 'unavailable', message: 'down', status: 503 },
      },
      {
        workspace: 'b',
        workspaceId: 'b',
        cwd: '/b',
        sessions: [
          {
            sessionId: 'b',
            hasActivePrompt: true,
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    ],
  } as unknown as LiveState);
  const result = await loadRunningTasks(
    client,
    workspaces,
    new AbortController().signal,
  );
  expect(result.missing).toEqual(['/a']);
  expect(result.rows.map((row) => row.task.id)).toEqual([
    'agent-1',
    'monitor-1',
    'shell-1',
  ]);
});

it('excludes live, ssh and untrusted workspaces from batch queries', async () => {
  const { client } = fixture();
  const scope: DaemonWorkspaceCapability[] = [
    { ...workspaces[0]!, kind: 'live' },
    { ...workspaces[1]!, ssh: { host: 'remote', directory: '/b' } },
    { ...workspaces[0]!, trusted: false },
    { ...workspaces[1]!, id: 'local', cwd: '/local' },
  ];
  await loadRunningTasks(client, scope, new AbortController().signal);
  expect(
    vi
      .mocked(client.getSessionsLiveState)
      .mock.calls.map((call) => call[0].workspaces),
  ).toEqual([['local']]);
});

it('bounds concurrent session status and task snapshot reads to four workers', async () => {
  const { client } = fixture();
  const base = await client.sessionStatus('b');
  vi.mocked(client.sessionStatus).mockClear();
  const sessions = Array.from({ length: 10 }, (_, index) => ({
    sessionId: `s${index}`,
    hasActivePrompt: true,
    hasRunningBackgroundTasks: false,
  }));
  vi.mocked(client.getSessionsLiveState).mockResolvedValue({
    workspaces: [{ workspace: 'a', workspaceId: 'a', cwd: '/a', sessions }],
  } as unknown as LiveState);
  let active = 0;
  let peak = 0;
  vi.mocked(client.sessionStatus).mockImplementation(async (sessionId) => {
    active += 1;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active -= 1;
    return {
      ...base,
      sessionId,
      workspaceCwd: '/a',
      hasActivePrompt: true,
      hasRunningBackgroundTasks: false,
    };
  });
  const task = {
    kind: 'shell' as const,
    id: 'shell-1',
    status: 'running' as const,
    isBackgrounded: true,
    startTime: 1,
    runtimeMs: 1000,
  };
  let snapshotActive = 0;
  let snapshotPeak = 0;
  vi.mocked(client.sessionWorkflowTasks).mockImplementation(
    async (sessionId) => {
      snapshotActive += 1;
      snapshotPeak = Math.max(snapshotPeak, snapshotActive);
      await new Promise((resolve) => setTimeout(resolve, 0));
      snapshotActive -= 1;
      return { sessionId, v: 1 as const, now: 1, tasks: [task] };
    },
  );
  const result = await loadRunningTasks(
    client,
    [workspaces[0]!],
    new AbortController().signal,
  );
  expect(peak).toBe(4);
  expect(snapshotPeak).toBe(4);
  expect(client.sessionStatus).toHaveBeenCalledTimes(10);
  expect(client.sessionWorkflowTasks).toHaveBeenCalledTimes(10);
  expect(result.rows).toHaveLength(10);
  expect(result.missing).toEqual([]);
});

it('renders task-bound scheduled sessions with active prompts', async () => {
  const { client } = fixture();
  vi.mocked(client.getSessionsLiveState).mockResolvedValue({
    workspaces: [
      {
        workspace: 'a',
        workspaceId: 'a',
        cwd: '/a',
        sessions: [
          {
            sessionId: 'sched',
            hasActivePrompt: true,
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    ],
  } as unknown as LiveState);
  vi.mocked(client.sessionStatus).mockResolvedValue({
    sessionId: 'sched',
    workspaceCwd: '/a',
    hasActivePrompt: true,
    sourceType: 'scheduled_task',
    sourceId: 'nightly',
  } as Owner);
  vi.mocked(client.sessionWorkflowTasks).mockResolvedValue({
    sessionId: 'sched',
    v: 1,
    now: 1,
    tasks: [],
  });
  const result = await loadRunningTasks(
    client,
    [workspaces[0]!],
    new AbortController().signal,
  );
  expect(result.missing).toEqual([]);
  expect(result.rows).toMatchObject([
    { task: { kind: 'scheduled', id: 'nightly', status: 'running' } },
  ]);
  vi.mocked(client.sessionStatus).mockResolvedValue({
    sessionId: 'sched',
    workspaceCwd: '/a',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: true,
    sourceType: 'scheduled_task',
    sourceId: 'nightly',
  } as Owner);
  vi.mocked(client.sessionWorkflowTasks).mockResolvedValue({
    sessionId: 'sched',
    v: 1,
    now: 1,
    tasks: [
      {
        kind: 'shell',
        id: 'shell-1',
        status: 'running',
        isBackgrounded: true,
        startTime: 1,
        runtimeMs: 1000,
      },
    ],
  });
  const inactive = await loadRunningTasks(
    client,
    [workspaces[0]!],
    new AbortController().signal,
  );
  expect(inactive.missing).toEqual([]);
  expect(inactive.rows.map((row) => row.task.kind)).toEqual(['shell']);
});

it('uses activeWorkState evidence and leaves idle sessions quiet', async () => {
  const data = fixture();
  const { client } = data;
  const response = (sessions: unknown[]) =>
    ({
      workspaces: [{ workspace: 'a', workspaceId: 'a', cwd: '/a', sessions }],
    }) as unknown as LiveState;
  vi.mocked(client.sessionStatus).mockImplementation(
    async (sessionId) =>
      ({
        sessionId,
        workspaceCwd: '/a',
        hasActivePrompt: sessionId === 'active',
        hasRunningBackgroundTasks: false,
      }) as Owner,
  );
  vi.mocked(client.sessionWorkflowTasks).mockImplementation(
    async (sessionId) => ({
      sessionId,
      v: 1 as const,
      now: 1,
      tasks: sessionId === 'active' ? [data.tasks[1]!] : [],
    }),
  );
  vi.mocked(client.getSessionsLiveState).mockResolvedValueOnce(
    response([
      {
        sessionId: 'active',
        hasActivePrompt: false,
        hasRunningBackgroundTasks: false,
        activeWorkState: 'active',
      },
      {
        sessionId: 'unknown',
        hasActivePrompt: false,
        activeWorkState: 'unknown',
      },
    ]),
  );
  const result = await loadRunningTasks(
    client,
    [workspaces[0]!],
    new AbortController().signal,
  );
  expect(result.rows.map((row) => row.task.id)).toEqual(['shell-1']);
  expect(result.missing).toEqual(['/a']);
  vi.mocked(client.getSessionsLiveState).mockResolvedValueOnce(
    response([
      { sessionId: 'parked', hasActivePrompt: false, activeWorkState: 'idle' },
    ]),
  );
  vi.mocked(client.sessionStatus).mockClear();
  expect(
    await loadRunningTasks(
      client,
      [workspaces[0]!],
      new AbortController().signal,
    ),
  ).toEqual({ rows: [], missing: [] });
  expect(client.sessionStatus).not.toHaveBeenCalled();
});

it('explains when the daemon lacks scoped live-state support', async () => {
  const { host, cleanup } = await mountTasks(fixture(), null);
  onTestFinished(cleanup);
  expect(host.querySelector('[role="status"]')?.textContent).toBe(
    'Running tasks are unavailable on this daemon.',
  );
});

it('forwards search and batch size, keeps scheduled rows searchable and labels no results', async () => {
  const searched = await mountTasks(fixture(), workspaces, {
    search: 'nomatch',
    maxBatchWorkspaces: 1,
  });
  onTestFinished(searched.cleanup);
  expect(
    vi
      .mocked(searched.client.getSessionsLiveState)
      .mock.calls.map((call) => call[0].workspaces),
  ).toEqual([['a'], ['b']]);
  expect(searched.host.querySelector('[role="status"]')?.textContent).toBe(
    'No results',
  );
  const shell = await mountTasks(fixture(), workspaces, { search: 'shell' });
  onTestFinished(shell.cleanup);
  expect(shell.host.querySelectorAll('[data-running-task]')).toHaveLength(1);
  expect(
    shell.host.querySelector('[data-running-task]')?.textContent,
  ).toContain('shell-1');
  const daily = await mountTasks(fixture(), workspaces, { search: 'daily' });
  onTestFinished(daily.cleanup);
  expect(daily.host.querySelectorAll('[data-running-task]')).toHaveLength(1);
  expect(
    daily.host.querySelector('[data-running-task="scheduled"]'),
  ).not.toBeNull();
});

it('matches label, workspace, display name and session id in search', async () => {
  const data = fixture();
  const ws: DaemonWorkspaceCapability = {
    id: 'gamma',
    cwd: '/gamma-root',
    trusted: true,
    primary: false,
  };
  vi.mocked(data.client.getSessionsLiveState).mockResolvedValue({
    workspaces: [
      {
        workspace: 'gamma',
        workspaceId: 'gamma',
        cwd: '/gamma-root',
        sessions: [
          {
            sessionId: 'session-zeta',
            hasActivePrompt: true,
            hasRunningBackgroundTasks: false,
          },
        ],
      },
    ],
  } as unknown as LiveState);
  vi.mocked(data.client.sessionStatus).mockResolvedValue({
    sessionId: 'session-zeta',
    workspaceCwd: '/gamma-root',
    displayName: 'Alpha Name',
    hasActivePrompt: true,
    hasRunningBackgroundTasks: false,
  } as Owner);
  vi.mocked(data.client.sessionWorkflowTasks).mockResolvedValue({
    sessionId: 'session-zeta',
    v: 1,
    now: 1,
    tasks: [{ ...data.tasks[1]!, id: 'workflow-99', label: 'Check output' }],
  });
  const { host, render, cleanup } = await mountTasks(data, [ws]);
  onTestFinished(cleanup);
  for (const query of [
    'check output',
    '/gamma-root',
    'alpha name',
    'session-zeta',
  ]) {
    await render(0, new Set(), query);
    expect(host.querySelectorAll('[data-running-task]')).toHaveLength(1);
  }
  await render(0, new Set(), 'not-found');
  expect(host.querySelector('[role="status"]')?.textContent).toBe('No results');
  expect(host.querySelectorAll('[data-running-task]')).toHaveLength(0);
});

it('ticks running task duration without a reload', async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  vi.setSystemTime(10_000);
  const data = fixture();
  data.tasks[1]!.startTime = 9_000;
  data.tasks[1]!.runtimeMs = 1_000;
  const { host, cleanup } = await mountTasks(data);
  onTestFinished(cleanup);
  const row = () => host.querySelector('[data-running-task="shell"]');
  expect(row()?.textContent).toContain('1s');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(row()?.textContent).toContain('3s');
});
