// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import { makeSidebarSession } from '../../test/sidebarHarness';
import { deriveLiveMonitorCards } from './live-monitor-model';
import { LiveMonitorGrid } from './LiveMonitorGrid';

const client = { sessionWorkflowTasks: vi.fn(), sessionTaskCancel: vi.fn() };
vi.mock('../../utils/workspace-context', () => ({
  useOptionalWorkspaceRuntime: () => ({ client }),
}));
const workflow = {
  kind: 'workflow',
  id: 'w',
  label: 'Build',
  runtimeMs: 15_000,
  status: 'running',
  isBackgrounded: true,
};
const snapshot = { sessionId: 'mixed', tasks: [workflow] };
const get = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (id: string) => act(async () => get(id)!.click());
const toggle = 'live-monitor-card-tasks-toggle';

function mount() {
  const cards = deriveLiveMonitorCards(
    [
      makeSidebarSession('mixed', {
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
      }),
      makeSidebarSession('other', {
        hasActivePrompt: false,
        activeWorkState: 'active',
        hasRunningBackgroundTasks: true,
      }),
      makeSidebarSession('foreground', { hasActivePrompt: true }),
    ],
    { standaloneLabel: 'Standalone' },
  );
  mountReact(
    <I18nProvider language="en">
      <LiveMonitorGrid
        cards={cards}
        onOpenCard={vi.fn()}
        onStopCard={vi.fn()}
        canControlTasks={() => true}
      />
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanupReact();
  vi.resetAllMocks();
});

it('loads one workflow-only card on demand, confirms, reports a refused stop and refreshes', async () => {
  client.sessionWorkflowTasks.mockResolvedValue(snapshot);
  const stop = Promise.withResolvers<{ cancelled: boolean }>();
  client.sessionTaskCancel
    .mockResolvedValueOnce({ cancelled: false })
    .mockReturnValueOnce(stop.promise);
  mount();
  await click('monitor-view-background');
  expect(get('monitor-view-background')!.textContent).toContain('2');
  expect(get('monitor-summary-background')).toBeNull();
  expect(
    document.querySelectorAll('[data-testid="live-monitor-card-stop"]'),
  ).toHaveLength(1);
  expect(get('live-monitor-card-stop')!.textContent).toBe('Stop turn');
  expect(
    get('live-monitor-card-stop')!.closest('article')?.dataset.sessionId,
  ).toBe('mixed');
  expect(document.querySelector('[data-session-id="foreground"]')).toBeNull();
  expect(client.sessionWorkflowTasks).not.toHaveBeenCalled();
  await click(toggle);
  expect(client.sessionWorkflowTasks).toHaveBeenCalledExactlyOnceWith('mixed');
  expect(get('live-monitor-task-w')!.textContent).toContain('Build');
  expect(get('live-monitor-task-w')!.textContent).toContain('15s');
  await click('live-monitor-task-stop-w');
  await click('live-monitor-task-cancel-stop-w');
  await click('live-monitor-task-stop-w');
  expect(client.sessionTaskCancel).not.toHaveBeenCalled();
  await click('live-monitor-task-confirm-stop-w');
  expect(client.sessionTaskCancel).toHaveBeenCalledExactlyOnceWith(
    'mixed',
    'w',
    'workflow',
  );
  expect(get('live-monitor-card-tasks-error')!.textContent).toContain(
    'Failed to cancel task',
  );
  client.sessionWorkflowTasks.mockResolvedValue({
    sessionId: 'mixed',
    tasks: [],
  });
  await click('live-monitor-task-stop-w');
  await click('live-monitor-task-confirm-stop-w');
  await click(toggle);
  expect(get(toggle)!.getAttribute('aria-expanded')).toBe('true');
  expect(client.sessionWorkflowTasks).toHaveBeenCalledTimes(2);
  await act(async () => stop.resolve({ cancelled: true }));
  expect(client.sessionWorkflowTasks).toHaveBeenCalledTimes(3);
  expect(get('live-monitor-card-tasks-empty')).not.toBeNull();
  expect(get('live-monitor-card-tasks-error')).toBeNull();
});

it('stops a pausing workflow but not a paused one', async () => {
  client.sessionWorkflowTasks.mockResolvedValue({
    sessionId: 'mixed',
    tasks: [
      { ...workflow, status: 'pausing' },
      { ...workflow, id: 'paused', status: 'paused' },
    ],
  });
  client.sessionTaskCancel.mockResolvedValue({ cancelled: true });
  mount();
  await click(toggle);
  expect(get('live-monitor-task-paused')).toBeNull();
  await click('live-monitor-task-stop-w');
  await click('live-monitor-task-confirm-stop-w');
  expect(client.sessionTaskCancel).toHaveBeenCalledExactlyOnceWith(
    'mixed',
    'w',
    'workflow',
  );
});

it('lists starting background workflows and stops by run id', async () => {
  client.sessionWorkflowTasks.mockResolvedValue({
    sessionId: 'mixed',
    tasks: [],
    startingWorkflowRunIds: ['wf-start'],
  });
  client.sessionTaskCancel.mockResolvedValue({ cancelled: true });
  mount();
  await click(toggle);
  expect(get('live-monitor-card-tasks-empty')).toBeNull();
  expect(get('live-monitor-task-wf-start')?.textContent).toContain('Starting');
  await click('live-monitor-task-stop-wf-start');
  await click('live-monitor-task-confirm-stop-wf-start');
  expect(client.sessionTaskCancel).toHaveBeenCalledExactlyOnceWith(
    'mixed',
    'wf-start',
    'workflow',
  );
});

it('shows active video tasks read-only instead of an empty state', async () => {
  client.sessionWorkflowTasks.mockResolvedValue({
    sessionId: 'mixed',
    tasks: [],
    videoTasks: [
      {
        taskId: 'video-1',
        toolCallId: 'call-1',
        sessionId: 'mixed',
        operation: 'generate',
        createdAt: 1,
        phase: 'running',
        active: true,
        canRetry: false,
        outputs: [],
      },
      {
        taskId: 'video-other',
        toolCallId: 'call-2',
        sessionId: 'other',
        operation: 'generate',
        createdAt: 1,
        phase: 'running',
        active: true,
        canRetry: false,
        outputs: [],
      },
    ],
  });
  mount();
  await click(toggle);
  expect(get('live-monitor-card-tasks-empty')).toBeNull();
  expect(get('live-monitor-video-video-1')?.textContent).toContain('Video');
  expect(get('live-monitor-video-video-1')?.textContent).toContain('generate');
  expect(get('live-monitor-video-video-1')?.textContent).toContain('Running');
  expect(get('live-monitor-video-video-1')?.querySelector('button')).toBeNull();
  expect(get('live-monitor-video-video-other')).toBeNull();
});

it('retries a failed read and never offers a stop on another session’s snapshot', async () => {
  client.sessionWorkflowTasks
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...snapshot, sessionId: 'other' })
    .mockResolvedValueOnce(snapshot);
  mount();
  await click(toggle);
  expect(get('live-monitor-card-tasks-load-error')).not.toBeNull();
  await click('live-monitor-card-tasks-refresh');
  expect(get('live-monitor-task-stop-w')).toBeNull();
  await click('live-monitor-card-tasks-refresh');
  expect(get('live-monitor-task-stop-w')).not.toBeNull();
});

it('ignores a late response after reopening and lists only running background work', async () => {
  const stale = Promise.withResolvers<typeof snapshot>();
  client.sessionWorkflowTasks
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue({
      sessionId: 'mixed',
      tasks: [
        { ...workflow, isBackgrounded: false },
        { ...workflow, id: 'history', isHistorical: true },
        { ...workflow, id: 'done', status: 'completed' },
        { ...workflow, kind: 'agent', id: 'blocking', isBackgrounded: false },
        { ...workflow, kind: 'agent', id: 'agent', isIdle: true },
        { kind: 'monitor', id: 'watch', command: 'watch', status: 'running' },
        { kind: 'shell', id: 'shell', command: 'build', status: 'running' },
      ],
    });
  mount();
  await click(toggle);
  await click(toggle);
  await click(toggle);
  await act(async () => stale.resolve(snapshot));
  const rows = get('live-monitor-card-tasks-list')!.querySelectorAll('li');
  expect(Array.from(rows, (row) => row.dataset.testid)).toEqual([
    'live-monitor-task-agent',
    'live-monitor-task-watch',
    'live-monitor-task-shell',
  ]);
});
