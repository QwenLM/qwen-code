/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedTaskPanel } from './ManagedTaskPanel';
import type { ManagedTask } from './managed-agent-provider';
import { task } from './managed-task.test-fixtures';

const targets = ['app', 'tests'].map((name, index) => ({
  ...task,
  kind: 'session_delegation' as const,
  taskId: `task_123456789abcdef${index}`,
  targetWorkspaceId: `ws-${name}`,
  targetSessionId: `destination-session-${name}`,
  targetTurnId: `destination-turn-${index}`,
}));

afterEach(cleanup);

const summary = {
  sessionId: targets[1].targetSessionId,
  workspace: { workspaceId: 'ws-tests', cwdRelative: 'test-dir' },
  title: 'test',
  createdAt: 1,
  admittedAt: 1,
  updatedAt: 1,
  phase: 'completed' as const,
  runtimeReady: true,
  runtimeState: 'ready' as const,
  capabilities: { canSend: false, canCancel: false },
};

function panel(
  selected?: ManagedTask,
  onOpenTarget = vi.fn(),
  sessions = [summary],
) {
  const select = vi.fn();
  render(
    <I18nProvider language="en">
      <ManagedTaskPanel
        wide
        targetProvider={
          selected ? { listSessions: async () => ({ sessions }) } : undefined
        }
        tasks={{
          page: { data: targets, hasMore: false },
          events: [],
          loading: false,
          moreEvents: false,
          historyGap: false,
          hasPrevious: false,
          refresh: vi.fn(),
          apply: vi.fn(),
          select,
          next: vi.fn(),
          previous: vi.fn(),
          loadMoreEvents: vi.fn(),
          error: undefined,
          selectedId: selected?.taskId,
          task: selected,
        }}
        cancel={{
          states: {},
          pendingTaskIds: [],
          submit: vi.fn(),
          resume: vi.fn(),
        }}
        canCancel={false}
        clientId="client"
        sessionId="s1"
        onClose={vi.fn()}
        restoreFocus={vi.fn()}
        onOpenTarget={onOpenTarget}
      />
    </I18nProvider>,
  );
  return select;
}

it('distinguishes parallel destinations in the buttons and selects by full task ID', () => {
  const select = panel();
  for (const target of targets) {
    const button = screen.getByRole('button', {
      name: new RegExp(target.targetWorkspaceId),
    });
    expect(button.textContent).toContain(target.targetWorkspaceId);
    expect(button.textContent).toContain('Destination Session');
    expect(button.textContent).toContain('Destination Turn');
    for (const id of [
      target.taskId,
      target.targetSessionId,
      target.targetTurnId,
    ]) {
      expect(screen.getByRole('button', { name: new RegExp(id) })).toBe(button);
    }
    fireEvent.click(button);
    expect(select).toHaveBeenLastCalledWith(target.taskId);
  }
});

it.each([
  {
    reason: 'a matching session ID in another Workspace',
    sessions: [
      {
        ...summary,
        workspace: { workspaceId: 'other', cwdRelative: 'private' },
      },
    ],
  },
  { reason: 'an ambiguous destination', sessions: [summary, summary] },
])('rejects $reason', async ({ sessions }) => {
  panel(targets[1], vi.fn(), sessions);
  await screen.findByText('Destination Session summary unavailable');
  expect(screen.queryByText(/private|test-dir/)).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'View delegated Session' }),
  ).toBeNull();
});

it('shows the full target and opens exactly that Session in that Workspace', async () => {
  const target = targets[1];
  const open = vi.fn();
  panel(target, open);
  for (const [name, id] of [
    ['Destination Workspace', target.targetWorkspaceId],
    ['Destination Session', target.targetSessionId],
    ['Destination Turn', target.targetTurnId],
  ]) {
    expect(screen.getByRole('group', { name }).textContent).toContain(id);
  }
  fireEvent.click(
    await screen.findByRole('button', { name: 'View delegated Session' }),
  );
  expect(open).toHaveBeenCalledWith(
    target.targetSessionId,
    target.targetWorkspaceId,
  );
});

it('does not substitute the source Workspace or Session for an incomplete target', async () => {
  panel({ ...targets[0], targetWorkspaceId: undefined });
  await screen.findByText('Destination Session');
  expect(
    screen.queryByRole('group', { name: 'Destination Workspace' }),
  ).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'View delegated Session' }),
  ).toBeNull();
});
