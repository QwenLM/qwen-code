/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider, type Language } from '../../i18n';
import { ManagedTaskPanel } from './ManagedTaskPanel';
import type {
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
  listSessions: () => Promise<{ sessions: ManagedAgentSessionSummary[] }>,
  {
    language = 'en' as Language,
    sessionId = 's1',
    catalogRevision = 0,
    onOpenTarget = vi.fn(),
  } = {},
) {
  return (
    <I18nProvider language={language}>
      <ManagedTaskPanel
        wide
        targetProvider={{ listSessions }}
        catalogRevision={catalogRevision}
        tasks={{
          page: { data: rows, hasMore: false },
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

afterEach(cleanup);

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
