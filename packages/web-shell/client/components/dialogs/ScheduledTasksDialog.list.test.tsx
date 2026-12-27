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
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ScheduledTasksDialog } from './ScheduledTasksDialog';

const actions = vi.hoisted(() => ({
  listScheduledTasks: vi.fn(),
  updateScheduledTask: vi.fn(),
  deleteScheduledTask: vi.fn(),
  runScheduledTask: vi.fn(),
  assertScheduledTaskOwnerSelection: vi.fn(),
  listSessionGroups: vi.fn(),
  loadProviders: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: null }),
  useWorkspaceActions: () => actions,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const WORKSPACES = [
  {
    id: 'ws-main',
    cwd: '/repo/main',
    displayName: 'Core',
    primary: true,
    trusted: true,
  },
  {
    id: 'ws-pay',
    cwd: '/repo/payments',
    displayName: 'Payments',
    primary: false,
    trusted: true,
  },
];

function task(overrides: Partial<DaemonScheduledTask>): DaemonScheduledTask {
  return {
    id: 'shared-id',
    name: 'Audit',
    prompt: 'Check status',
    cron: '0 9 * * *',
    recurring: true,
    enabled: true,
    createdAt: 1000,
    lastFiredAt: null,
    nextRunAt: null,
    sessionId: 'sess-main',
    runs: [],
    ...overrides,
  };
}

it('keeps same-id cross-workspace actions scoped after filtering and restores focus on keyboard clear', async () => {
  const mainTask = task({
    name: 'Core nightly',
    sessionId: 'sess-main',
    createdAt: 1000,
  });
  const payTask = task({
    name: 'Payments nightly',
    sessionId: 'sess-pay',
    createdAt: 2000,
    runs: [{ at: 1_700_000_200_000, sessionDispatchFailed: true }],
  });
  actions.listScheduledTasks.mockImplementation(async (wsId?: string) =>
    wsId === undefined ? [mainTask] : wsId === 'ws-pay' ? [payTask] : [],
  );
  actions.updateScheduledTask.mockResolvedValue({
    ...payTask,
    enabled: false,
  });
  actions.deleteScheduledTask.mockResolvedValue(undefined);
  vi.spyOn(window, 'confirm').mockReturnValue(true);

  render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          workspaces={WORKSPACES}
          onRunPrompt={vi.fn()}
          onCreateViaChat={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );

  await screen.findByText('Payments nightly');
  expect(screen.getByText('Core nightly')).toBeTruthy();

  const order = () =>
    screen
      .getByText('Core nightly')
      .compareDocumentPosition(screen.getByText('Payments nightly')) &
    Node.DOCUMENT_POSITION_FOLLOWING
      ? 'core-first'
      : 'payments-first';
  expect(order()).toBe('payments-first');
  const sort = screen.getByLabelText('Sort by');
  fireEvent.change(sort, { target: { value: 'name' } });
  expect(order()).toBe('core-first');

  const search = screen.getByRole('searchbox', {
    name: /Name, prompt, workspace or #PR/i,
  });
  fireEvent.change(search, { target: { value: 'Payments' } });

  expect(screen.queryByText('Core nightly')).toBeNull();
  expect(screen.getByText('Payments nightly')).toBeTruthy();

  fireEvent.click(screen.getByRole('switch'));
  await waitFor(() =>
    expect(actions.updateScheduledTask).toHaveBeenCalledWith(
      'shared-id',
      { enabled: false },
      'ws-pay',
      'sess-pay',
    ),
  );

  fireEvent.keyDown(screen.getByRole('button', { name: 'More task actions' }), {
    key: 'Enter',
  });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  await waitFor(() =>
    expect(actions.deleteScheduledTask).toHaveBeenCalledWith(
      'shared-id',
      'ws-pay',
      'sess-pay',
    ),
  );

  fireEvent.change(search, { target: { value: 'no-such-task' } });
  expect(screen.getByRole('status').textContent).toContain('No matching tasks');
  const clear = screen.getByRole('button', { name: 'Clear filters' });
  clear.focus();
  fireEvent.click(clear);
  expect(document.activeElement).toBe(search);
  expect((sort as HTMLSelectElement).value).toBe('name');
  expect(order()).toBe('core-first');
  expect(screen.getByText('Core nightly')).toBeTruthy();
});

it('restores focus to More or to search when an edit removes the matching card', async () => {
  actions.listScheduledTasks.mockResolvedValue([task({ name: 'Focus task' })]);
  actions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: ['blue'],
  });
  actions.loadProviders.mockResolvedValue({ providers: [] });

  render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          onRunPrompt={vi.fn()}
          onCreateViaChat={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );

  await screen.findByText('Focus task');
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'Focus' } });
  const more = screen.getByRole('button', { name: 'More task actions' });
  fireEvent.keyDown(more, { key: 'Enter' });
  const editItem = screen.getByRole('menuitem', { name: 'Edit' });
  expect(editItem.querySelector('svg')).not.toBeNull();
  expect(
    screen.getByRole('menuitem', { name: 'Delete' }).querySelector('svg'),
  ).not.toBeNull();
  fireEvent.click(editItem);
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(document.activeElement).toBe(more));

  fireEvent.keyDown(more, { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
  fireEvent.change(await screen.findByDisplayValue('Focus task'), {
    target: { value: 'Renamed' },
  });
  actions.listScheduledTasks.mockResolvedValueOnce([task({ name: 'Renamed' })]);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('No matching tasks');
  expect(document.activeElement).toBe(search);
});

it('renders legacy tasks without run history defensively', async () => {
  actions.listScheduledTasks.mockResolvedValue([
    {
      ...task({ name: 'Legacy task', lastFiredAt: 120_000 }),
      runs: undefined,
    } as unknown as DaemonScheduledTask,
  ]);

  render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          onRunPrompt={vi.fn()}
          onCreateViaChat={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );

  await screen.findByText('Legacy task');
  expect(screen.getByText('Triggered')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Run history/ })).toBeNull();
});

it('does not prompt or run a persistent one-shot after unmounting during refresh', async () => {
  const oneShot = task({ name: 'Once', recurring: false });
  const pending = Promise.withResolvers<DaemonScheduledTask[]>();
  actions.listScheduledTasks
    .mockResolvedValueOnce([oneShot])
    .mockReturnValueOnce(pending.promise);
  actions.assertScheduledTaskOwnerSelection.mockResolvedValue(undefined);
  actions.runScheduledTask.mockResolvedValue(oneShot);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const onRunPrompt = vi.fn();

  const { unmount } = render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          onRunPrompt={onRunPrompt}
          onCreateViaChat={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );

  await screen.findByText('Once');
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  await waitFor(() =>
    expect(actions.listScheduledTasks).toHaveBeenCalledTimes(2),
  );
  unmount();
  await act(async () => pending.resolve([oneShot]));

  expect(confirm).not.toHaveBeenCalled();
  expect(actions.runScheduledTask).not.toHaveBeenCalled();
  expect(onRunPrompt).not.toHaveBeenCalled();
});

it('does not resume a persistent one-shot prompt after unmounting during dispatch', async () => {
  const oneShot = task({ name: 'Once in flight', recurring: false });
  const dispatch = Promise.withResolvers<DaemonScheduledTask>();
  actions.listScheduledTasks.mockResolvedValue([oneShot]);
  actions.assertScheduledTaskOwnerSelection.mockResolvedValue(undefined);
  actions.runScheduledTask.mockReturnValueOnce(dispatch.promise);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const onRunPrompt = vi.fn();
  const onTaskMutated = vi.fn();
  const onError = vi.fn();

  const { unmount } = render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          onRunPrompt={onRunPrompt}
          onCreateViaChat={vi.fn()}
          onTaskMutated={onTaskMutated}
          onError={onError}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );

  await screen.findByText('Once in flight');
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(actions.runScheduledTask).toHaveBeenCalledOnce());
  unmount();
  await act(async () => dispatch.resolve(oneShot));

  expect(onTaskMutated).toHaveBeenCalledExactlyOnceWith({
    workspaceId: undefined,
    sessionId: oneShot.sessionId,
  });
  expect(actions.listScheduledTasks).toHaveBeenCalledTimes(2);
  expect(onRunPrompt).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(
    expect.any(Error),
    expect.stringContaining('could not be delivered'),
  );
});

it('aligns attention filtering, card status, and sorted run diagnostics for out-of-order runs', async () => {
  const broken = task({
    id: 'broken',
    name: 'Broken runner',
    sessionId: 'sess-broken',
    nextRunAt: Date.now() + 2 * 3_600_000,
    runs: [
      { at: 1_700_000_100_000, kind: 'scheduled' },
      { at: 1_700_000_300_000, sessionDispatchFailed: true },
      { at: 1_700_000_200_000, kind: 'manual' },
    ],
  });
  const healthy = task({
    id: 'healthy',
    name: 'Healthy runner',
    sessionId: 'sess-ok',
    runs: [
      { at: 1_700_000_300_000, kind: 'scheduled' },
      { at: 1_700_000_100_000, sessionDispatchFailed: true },
    ],
  });
  actions.listScheduledTasks.mockResolvedValue([broken, healthy]);

  render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          onRunPrompt={vi.fn()}
          onCreateViaChat={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );

  await screen.findByText('Broken runner');
  fireEvent.click(screen.getByRole('button', { name: /Needs attention 1/i }));
  expect(screen.queryByText('Healthy runner')).toBeNull();
  expect(screen.getByText('Broken runner')).toBeTruthy();
  expect(screen.getByText('Dispatch failed · no session')).toBeTruthy();
  expect(screen.getByTestId('scheduled-task-next-run').textContent).toContain(
    'browser local time',
  );

  fireEvent.click(screen.getByRole('button', { name: 'Run history (3)' }));
  const items = within(screen.getByRole('list')).getAllByRole('listitem');
  expect(items[0]?.textContent).toContain('New session failed, not dispatched');
  expect(items[1]?.textContent).toContain('Manual');
  expect(items[2]?.textContent).toContain('Scheduled');
});
