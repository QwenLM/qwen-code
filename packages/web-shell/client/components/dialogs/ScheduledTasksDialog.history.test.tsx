// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ScheduledTasksDialog } from './ScheduledTasksDialog';
import styles from './ScheduledTasksDialog.module.css';

const actions = vi.hoisted(() => ({ listScheduledTasks: vi.fn() }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: null }),
  useWorkspaceActions: () => actions,
}));

afterEach(cleanup);

async function expand(overrides: Partial<DaemonScheduledTask>) {
  const task: DaemonScheduledTask = {
    id: 'daily',
    name: 'Daily',
    cron: '0 9 * * *',
    prompt: 'Check',
    enabled: true,
    recurring: true,
    createdAt: 1,
    lastFiredAt: null,
    nextRunAt: null,
    sessionId: 'owner',
    runs: [],
    ...overrides,
  };
  actions.listScheduledTasks.mockResolvedValue([task]);
  const open = vi.fn();
  render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          lockedWorkspace={{
            id: 'other',
            cwd: '/other',
            primary: false,
            trusted: true,
            kind: 'ordinary',
          }}
          onRunPrompt={vi.fn()}
          onCreateViaChat={vi.fn()}
          onError={vi.fn()}
          onOpenSession={open}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );
  fireEvent.click(
    await screen.findByRole('button', {
      name: `Run history (${task.runs.length})`,
    }),
  );
  return { open, rows: screen.getAllByRole('listitem') };
}

it('keeps fixed-session navigation alongside sorted trigger facts, never synthesizing quiet checks', async () => {
  const { open, rows } = await expand({
    gate: 'check',
    gateStatus: {
      lastAt: 5000,
      lastOutcome: 'quiet',
      quietSinceDelivery: 3,
      consecutiveFailures: 0,
    },
    runs: [
      { at: 3000, kind: 'manual', gate: 'delivered' },
      { at: 1000, kind: 'catch-up', withheld: true },
      { at: 4000, gate: 'blocked' },
    ],
  });
  expect(rows).toHaveLength(3);
  expect(rows[0].textContent).toContain(new Date(4000).toLocaleString());
  expect(rows[0].textContent).toMatch(/Scheduled.*gate blocked.*permissions/);
  expect(rows[1].textContent).toContain('Manual');
  expect(rows[2].textContent).toMatch(/Catch-up.*Skipped.*preconditions/);
  for (const row of rows)
    expect(row.textContent).not.toMatch(/quiet|completed|webhook/i);
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('View conversation (3)'));
  expect(open).toHaveBeenCalledWith('owner', '/other');
});

it('distinguishes failure from fallback even alongside a gate notice and routes by actual destination', async () => {
  const { open, rows } = await expand({
    sessionMode: 'per_run',
    runs: [
      { at: 1000, sessionId: 'child' },
      { at: 2000, sessionDispatchFailed: true, sessionId: 'owner' },
      { at: 3000, sessionDispatchFailed: true, gate: 'failed' },
    ],
  });
  expect(rows[0].textContent).toMatch(
    /gate failed.*command.*not dispatched.*model/,
  );
  expect(within(rows[0]).queryByRole('button')).toBeNull();
  expect(rows[1].textContent).toContain('Fell back to the task session');
  const runButtons = rows
    .slice(1)
    .map((row) => within(row).getByRole('button'));
  expect(runButtons[0].getAttribute('aria-label')).toContain(
    new Date(2000).toLocaleString(),
  );
  expect(runButtons[1].getAttribute('aria-label')).toContain(
    new Date(1000).toLocaleString(),
  );
  const describedBy = runButtons[0].getAttribute('aria-describedby');
  const description = describedBy ? document.getElementById(describedBy) : null;
  expect(description?.classList.contains(styles.runDescription)).toBe(true);
  expect(description?.querySelectorAll('span')).toHaveLength(2);
  expect(description?.textContent).toContain('Fell back to the task session');
  fireEvent.click(runButtons[0]);
  fireEvent.click(runButtons[1]);
  expect(open.mock.calls).toEqual([
    ['owner', '/other'],
    ['child', '/other'],
  ]);
});

it('does not invent session links for unbound records with identical timestamps', async () => {
  const { rows } = await expand({
    sessionId: null,
    runs: [
      { at: 1000, runId: 'a' },
      { at: 1000, runId: 'b', kind: 'manual' },
    ],
  });
  expect(rows).toHaveLength(2);
  expect(screen.queryByText('Open this run session')).toBeNull();
  expect(screen.queryByText(/View conversation/)).toBeNull();
});

it('distinguishes same-timestamp session links by accessible name', async () => {
  const { rows } = await expand({
    sessionMode: 'per_run',
    runs: [
      { at: 1000, runId: 'a', sessionId: 'child-a' },
      { at: 1000, runId: 'b', sessionId: 'child-b' },
    ],
  });
  const buttons = rows.map((row) => within(row).getByRole('button'));
  expect(buttons).toHaveLength(2);
  expect(buttons[0].getAttribute('aria-label')).not.toBe(
    buttons[1].getAttribute('aria-label'),
  );
  for (const button of buttons) {
    expect(button.getAttribute('aria-label')).toContain(
      new Date(1000).toLocaleString(),
    );
  }
});
