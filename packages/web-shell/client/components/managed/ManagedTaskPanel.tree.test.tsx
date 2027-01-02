/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider, type Language } from '../../i18n';
import { ManagedTaskPanel } from './ManagedTaskPanel';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedTask,
} from './managed-agent-provider';
import { task } from './managed-task.test-fixtures';

const languages: Language[] = ['en', 'ja', 'zh-CN', 'zh-TW', 'ru', 'ar'];

const rows: ManagedTask[] = [
  {
    ...task,
    kind: 'session_delegation',
    taskId: 'task_a1',
    targetWorkspaceId: 'ws-a',
    targetSessionId: 'dest',
    targetTurnId: 'turn-1',
    state: 'completed',
  },
  {
    ...task,
    kind: 'session_delegation',
    taskId: 'task_a2',
    targetWorkspaceId: 'ws-a',
    targetSessionId: 'dest',
    targetTurnId: 'turn-2',
    state: 'failed',
  },
];
const summary = (
  branch = 'feat/a',
  state: 'ready' | 'failed' = 'ready',
): ManagedAgentSessionSummary => ({
  sessionId: 'dest',
  title: 'dest',
  workspace: { workspaceId: 'ws-a', cwdRelative: 'pkg/a' },
  worktree: {
    sessionId: 'dest',
    workspaceId: 'ws-a',
    id: 'wt',
    operationId: 'op',
    revision: 1,
    state,
    branch,
    cwdRelative: 'wt/a',
    baseCommit: '0'.repeat(40),
  },
  createdAt: 1,
  admittedAt: 1,
  updatedAt: 1,
  phase: 'completed',
  runtimeReady: true,
  runtimeState: 'ready',
  capabilities: { canSend: false, canCancel: false },
});

function show(
  listSessions: ManagedAgentProvider['listSessions'],
  {
    language = 'en' as Language,
    sessionId = 's1',
    catalogRevision = 0,
    targetProvider = { listSessions },
    data = rows,
    onOpenTarget = vi.fn(),
  } = {},
) {
  return (
    <I18nProvider language={language}>
      <ManagedTaskPanel
        wide
        targetProvider={targetProvider}
        catalogRevision={catalogRevision}
        tasks={{
          page: { data, hasMore: false },
          events: [],
          loading: false,
          moreEvents: false,
          historyGap: false,
          hasPrevious: false,
          refresh: vi.fn(),
          apply: vi.fn(),
          select: vi.fn(),
          next: vi.fn(),
          previous: vi.fn(),
          loadMoreEvents: vi.fn(),
          error: undefined,
          selectedId: undefined,
          task: undefined,
        }}
        cancel={{
          states: {},
          pendingTaskIds: [],
          submit: vi.fn(),
          resume: vi.fn(),
        }}
        canCancel={false}
        clientId="client"
        sessionId={sessionId}
        onClose={vi.fn()}
        restoreFocus={vi.fn()}
        onOpenTarget={onOpenTarget}
      />
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const page = (offset: number) =>
  Array.from({ length: 50 }, (_, i) => ({
    ...summary(),
    sessionId: `other-${offset + i}`,
  }));

function catalogWithTarget(position: number) {
  return vi.fn(async ({ cursor }: { cursor?: string }) => {
    const offset = Number(cursor ?? 0);
    const sessions = page(offset);
    const index = position - 1 - offset;
    if (index >= 0 && index < sessions.length) sessions[index] = summary();
    return { sessions, nextCursor: String(offset + 50) };
  });
}

it.each([50, 51, 101, 150])(
  'locates row %i once for both turns and stops there',
  async (position) => {
    const list = catalogWithTarget(position);
    const onOpenTarget = vi.fn();
    render(show(list, { onOpenTarget }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'View delegated Session' }),
    );
    expect(onOpenTarget).toHaveBeenCalledWith('dest', 'ws-a');
    expect(list.mock.calls.map(([request]) => request.cursor)).toEqual(
      [undefined, '50', '100'].slice(0, Math.ceil(position / 50)),
    );
    for (const [request] of list.mock.calls) {
      expect(request).toMatchObject({
        clientId: 'client',
        archiveState: 'unarchived',
        limit: 50,
      });
    }
  },
);

it('never requests page four or opens row 151', async () => {
  const list = catalogWithTarget(151);
  const onOpenTarget = vi.fn();
  render(show(list, { onOpenTarget }));
  await screen.findByText('Destination Session summary unavailable');
  expect(list.mock.calls.map(([request]) => request.cursor)).toEqual([
    undefined,
    '50',
    '100',
  ]);
  expect(
    screen.queryByRole('button', { name: 'View delegated Session' }),
  ).toBeNull();
  expect(screen.queryByText(/wt\/a|pkg\/a|feat\/a/)).toBeNull();
  expect(onOpenTarget).not.toHaveBeenCalled();
});

it.each([
  { sessions: [summary()], nextCursor: 'again' },
  { sessions: [summary(), page(0)[0]] },
  { sessions: [{ ...summary(), lifecycleStatus: 'archived' }] },
  { sessions: [{ ...summary(), lifecycleStatus: 'deleted' }] },
])('rejects drift or inactive targets %#', async (second) => {
  const list = vi
    .fn()
    .mockResolvedValueOnce({ sessions: page(0), nextCursor: 'again' })
    .mockResolvedValue(second);
  render(show(list));
  await screen.findByText('Destination Session summary unavailable');
  expect(list).toHaveBeenCalledTimes(2);
  expect(
    screen.queryByText(/wt\/a|pkg\/a|feat\/a|View delegated Session/),
  ).toBeNull();
});

it('discards an empty continuation even with a fresh cursor', async () => {
  const list = vi
    .fn()
    .mockResolvedValueOnce({ sessions: page(0), nextCursor: 'p2' })
    .mockResolvedValueOnce({ sessions: [], nextCursor: 'p3' })
    .mockResolvedValue({ sessions: [summary()] });
  render(show(list));
  await screen.findByText('Destination Session summary unavailable');
  expect(list).toHaveBeenCalledTimes(2);
  expect(
    screen.queryByRole('button', { name: 'View delegated Session' }),
  ).toBeNull();
});

it('discards the first match if a shared continuation loses access', async () => {
  const list = vi
    .fn()
    .mockResolvedValueOnce({ sessions: [summary()], nextCursor: 'more' })
    .mockRejectedValue(new Error('revoked'));
  const data = [rows[0], { ...rows[1], targetSessionId: 'another' }];
  render(show(list, { data }));
  expect(
    await screen.findAllByText('Destination Session summary unavailable'),
  ).toHaveLength(2);
  expect(list).toHaveBeenCalledTimes(2);
  expect(
    screen.queryByText(/wt\/a|pkg\/a|feat\/a|View delegated Session/),
  ).toBeNull();
});

it.each([false, true])(
  'restores the same destination after revalidation unless focus moved (%s)',
  async (moveFocus) => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const sessions = [summary(), { ...summary(), sessionId: 'second' }];
    const pending = Promise.withResolvers<{ sessions: typeof sessions }>();
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions })
      .mockReturnValueOnce(pending.promise);
    const data = [rows[0], { ...rows[1], targetSessionId: 'second' }];
    render(show(list, { data }));
    const name = 'View delegated Session';
    const buttons = await screen.findAllByRole('button', { name });
    buttons[1].focus();
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.queryByRole('button', { name })).toBeNull();
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    const close = screen.getByRole('button', { name: 'Close tasks' });
    if (moveFocus) close.focus();
    await act(async () => pending.resolve({ sessions }));
    const restored = screen.getAllByRole('button', { name });
    expect(document.activeElement).toBe(moveFocus ? close : restored[1]);
  },
);

it('invalidates on hide and checks access again on foreground', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const list = vi
    .fn()
    .mockResolvedValueOnce({ sessions: [summary()] })
    .mockRejectedValueOnce(new Error('revoked'))
    .mockResolvedValue({ sessions: [summary()] });
  render(show(list));
  const name = 'View delegated Session';
  (await screen.findByRole('button', { name })).focus();
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.queryByText(/feat\/a|View delegated Session/)).toBeNull();
  expect(list).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Destination Session summary unavailable');
  expect(list).toHaveBeenCalledTimes(2);
  expect(
    screen.queryByText(/wt\/a|pkg\/a|feat\/a|View delegated Session/),
  ).toBeNull();
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  const button = await screen.findByRole('button', { name });
  expect(document.activeElement).not.toBe(button);
});

it('abandons a late continuation across a source switch', async () => {
  const late = Promise.withResolvers<{
    sessions: ManagedAgentSessionSummary[];
    nextCursor: string;
  }>();
  const list = vi
    .fn()
    .mockResolvedValueOnce({ sessions: page(0), nextCursor: 'more' })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValue({ sessions: [] });
  const targetProvider = { listSessions: list };
  const view = render(show(list, { targetProvider }));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  view.rerender(show(list, { sessionId: 's2', targetProvider }));
  await screen.findByText('Destination Session summary unavailable');
  expect(list.mock.calls[1][0].signal.aborted).toBe(true);
  await act(async () =>
    late.resolve({ sessions: [summary()], nextCursor: 'late' }),
  );
  expect(list).toHaveBeenCalledTimes(3);
  expect(screen.queryByText(/feat\/a|View delegated Session/)).toBeNull();
});

it.each([{ sessionId: 'other' }, { workspaceId: 'other' }])(
  'ignores a ready worktree with a mismatched owner (%j)',
  async (mismatch) => {
    const session = summary();
    session.worktree = { ...session.worktree!, ...mismatch };
    render(show(async () => ({ sessions: [session] })));
    expect(await screen.findByText(/pkg\/a/)).toBeTruthy();
    expect(screen.queryByText(/feat\/a|wt\/a/)).toBeNull();
  },
);

it('groups turns under one session, hides non-ready branch and never fabricates delivery', async () => {
  render(show(async () => ({ sessions: [summary('feat/hidden', 'failed')] })));
  expect(screen.getAllByRole('heading', { name: /dest/ })).toHaveLength(1);
  expect(await screen.findByText(/pkg\/a/)).toBeTruthy();
  expect(screen.queryByText(/feat\/hidden/)).toBeNull();
  expect(screen.getByText('Completed')).toBeTruthy();
  expect(screen.getByText('Failed')).toBeTruthy();
  expect(
    screen.getAllByText('Delivery unknown (no Turn evidence)'),
  ).toHaveLength(2);
});

it('drops late snapshots across refresh and session switches, and covers all six locales', async () => {
  const first = Promise.withResolvers<{
    sessions: ManagedAgentSessionSummary[];
  }>();
  const list = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ sessions: [] });
  const view = render(show(list, { catalogRevision: 1 }));
  view.rerender(show(list, { sessionId: 's2', catalogRevision: 2 }));
  await screen.findByText('Destination Session summary unavailable');
  first.resolve({ sessions: [summary('stale/branch')] });
  await Promise.resolve();
  expect(screen.queryByText(/stale\/branch/)).toBeNull();
  const onOpenTarget = vi.fn();
  for (const language of languages) {
    cleanup();
    render(
      show(async () => ({ sessions: [summary()] }), { language, onOpenTarget }),
    );
    expect(await screen.findByText(/feat\/a/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('managed.tasks.');
  }
  fireEvent.click(
    screen.getByRole('button', { name: /عرض|View|查看|檢視|Открыть|表示/ }),
  );
  expect(onOpenTarget).toHaveBeenCalledWith('dest', 'ws-a');
});
