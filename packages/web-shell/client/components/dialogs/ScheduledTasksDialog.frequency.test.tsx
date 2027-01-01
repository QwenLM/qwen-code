// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { useSessionScheduledTasks } from '../../hooks/useSessionScheduledTasks';
import { I18nProvider, getTranslator } from '../../i18n';
import { ScheduledTasksDialog } from './ScheduledTasksDialog';

const actions = vi.hoisted(() => ({
  listScheduledTasks: vi.fn(),
  runScheduledTask: vi.fn(),
  assertScheduledTaskOwnerSelection: vi.fn(),
  getTasks: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: null }),
  useWorkspaceActions: () => actions,
  useActions: () => actions,
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
}));
vi.mock('../../daemon/availability-context', () => ({
  useDaemonAvailability: () => 'available',
  useDaemonAvailabilityController: () => undefined,
}));

const task: DaemonScheduledTask = {
  id: 'digest',
  name: 'Digest',
  prompt: 'Summarize',
  sessionId: 'session',
  sessionMode: 'persistent',
  cron: '*/5 * * * *',
  recurring: true,
  enabled: true,
  createdAt: 1,
  lastFiredAt: null,
  nextRunAt: null,
  runs: [],
};
const onRunPrompt = vi.fn();
const onError = vi.fn();
const onTaskMutated = vi.fn();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function open(
  overrides: Partial<DaemonScheduledTask> = {},
  gateAvailable = true,
) {
  actions.listScheduledTasks.mockResolvedValue([{ ...task, ...overrides }]);
  render(
    <I18nProvider language="en">
      <ScheduledTasksDialog
        {...{ onRunPrompt, onError, onTaskMutated, gateAvailable }}
      />
    </I18nProvider>,
  );
  await screen.findByText('Digest');
}

function openEditMenu() {
  fireEvent.keyDown(screen.getByRole('button', { name: 'More task actions' }), {
    key: 'Enter',
  });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
}

it('shows the browser-local instant alongside the countdown without hover', async () => {
  const nextRunAt = Date.now() + 3.5 * 3_600_000;
  await open({ nextRunAt });
  const text = screen.getByTestId('scheduled-task-next-run').textContent;
  expect(text).toContain(new Date(nextRunAt).toLocaleString());
  expect(text).toContain('browser local time');
  expect(text).toContain('3h');
});

it('counts only structured high-frequency schedules and explains Gate', async () => {
  await open();
  openEditMenu();
  expect(
    screen.getByText(/288 scheduled triggers per day/).textContent,
  ).toContain('Gate');
  const frequency = screen.getByLabelText('Frequency');
  fireEvent.change(frequency, { target: { value: 'hourly' } });
  expect(screen.getByText(/24 scheduled triggers per day/)).toBeTruthy();
  for (const value of ['custom', 'daily']) {
    fireEvent.change(frequency, { target: { value } });
    expect(screen.queryByText(/scheduled triggers per day/)).toBeNull();
  }
});

it('omits the Gate tip without capability', async () => {
  await open({}, false);
  openEditMenu();
  expect(
    screen.getByText(/288 scheduled triggers per day/).textContent,
  ).not.toContain('Gate');
});

it('never projects daily repeats for a one-shot', async () => {
  await open({ recurring: false });
  openEditMenu();
  expect(screen.getByText('*/5 * * * *')).toBeTruthy();
  expect(
    screen.getAllByText('Runs once at the next match (Every 5 minutes)'),
  ).toHaveLength(2);
  fireEvent.change(screen.getByLabelText('Frequency'), {
    target: { value: 'hourly' },
  });
  expect(screen.getAllByText(/^Runs once at the next match/)).toHaveLength(2);
  expect(screen.queryByText(/scheduled triggers per day/)).toBeNull();
});

it.each(['persistent', 'per_run'])(
  'confirms the refreshed %s one-shot before consumption',
  async (sessionMode) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await open();
    actions.listScheduledTasks.mockResolvedValue([
      { ...task, name: 'Updated', recurring: false, sessionMode },
    ]);
    const run = screen.getByRole('button', { name: 'Run now' });
    fireEvent.click(run);
    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith(
        expect.stringMatching(/Updated.*will not run at its scheduled time/),
      ),
    );
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(onTaskMutated).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    fireEvent.click(run);
    await waitFor(() => expect(onTaskMutated).toHaveBeenCalledOnce());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
    expect(onRunPrompt).toHaveBeenCalledTimes(
      sessionMode === 'persistent' ? 1 : 0,
    );
  },
);

it('releases the session run lock after cancellation and skips confirmation for refreshed repeats', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  actions.listScheduledTasks.mockResolvedValue([task]);
  const { result } = renderHook(() =>
    useSessionScheduledTasks({
      sessionId: 'session',
      workspaceId: undefined,
      connected: true,
      durableEnabled: true,
      activityKey: 'cron-create:completed',
      onRunPrompt,
      onError,
      translate: getTranslator('en'),
    }),
  );
  await waitFor(() => expect(result.current.tasks).toHaveLength(1));
  const entry = result.current.tasks[0];
  if (entry.scope !== 'durable') throw new Error('Expected durable task');
  actions.listScheduledTasks.mockResolvedValueOnce([
    { ...task, recurring: false },
  ]);
  await act(() => result.current.runDurableTask(entry));
  expect(confirm).toHaveBeenCalledOnce();
  expect(result.current.manualRunActive).toBe(false);
  expect(actions.runScheduledTask).not.toHaveBeenCalled();
  expect(onRunPrompt).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  await act(() => result.current.runDurableTask(entry));
  expect(confirm).toHaveBeenCalledOnce();
  expect(actions.runScheduledTask).toHaveBeenCalledOnce();
  expect(onRunPrompt).toHaveBeenCalledOnce();
});

it('skips confirmation when a stale one-shot refreshes to a recurring task', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  actions.listScheduledTasks.mockResolvedValue([task]);
  const { result } = renderHook(() =>
    useSessionScheduledTasks({
      sessionId: 'session',
      workspaceId: undefined,
      connected: true,
      durableEnabled: true,
      activityKey: 'cron-create:completed',
      onRunPrompt,
      onError,
      translate: getTranslator('en'),
    }),
  );
  await waitFor(() => expect(result.current.tasks).toHaveLength(1));
  const entry = result.current.tasks[0];
  if (entry.scope !== 'durable') throw new Error('Expected durable task');
  await act(() =>
    result.current.runDurableTask({
      ...entry,
      task: { ...entry.task, recurring: false },
    }),
  );
  expect(confirm).not.toHaveBeenCalled();
  expect(actions.runScheduledTask).toHaveBeenCalledOnce();
  expect(onRunPrompt).toHaveBeenCalledOnce();
});
