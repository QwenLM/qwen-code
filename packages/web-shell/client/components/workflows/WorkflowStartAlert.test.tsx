/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WorkflowRunsPage } from './WorkflowRunsPage';

const { actions, connection } = vi.hoisted(() => {
  const connection = {
    sessionId: 'a',
    supportedCommands: {
      savedWorkflows: [{ name: 'audit', source: 'project' }],
    },
  };
  return {
    connection,
    actions: {
      refreshCommands: vi.fn(async () => {}),
      getWorkflowTasks: vi.fn(async () => ({
        sessionId: connection.sessionId,
        tasks: [],
        now: 1000,
        v: 1,
      })),
      runSavedWorkflow: vi.fn(),
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
  useConnection: () => connection,
}));

const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;
const started = vi.fn();
const alert = () => container.querySelector('[role="alert"]');
const run = () =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Run audit"]')!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.appendChild(container);
  root = createRoot(container);
});

async function show(sessionId = 'a') {
  connection.sessionId = sessionId;
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WorkflowRunsPage
          onCreateViaChat={vi.fn()}
          onWorkflowRunStarted={started}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([
  [400, 'workflow_invalid_params', 'definition and inputs'],
  [409, 'session_busy', 'busy'],
  [503, 'system_overloaded', 'busy'],
  [403, 'forbidden', 'Access denied'],
  [404, 'session_not_found', 'session'],
  [504, 'init_timeout', 'timed out'],
  [500, 'workflow_invalid_params', 'could not confirm'],
  [400, 'workflow_unknown', 'could not confirm'],
] as const)(
  'explains %i %s without echoing daemon text',
  async (status, code, hint) => {
    await show();
    actions.runSavedWorkflow.mockRejectedValueOnce(
      new DaemonHttpError(
        status,
        { code, error: '/private/path' },
        'secret-input',
      ),
    );
    await act(async () => run().click());
    expect(alert()?.textContent).toContain(hint);
    expect(container.textContent).not.toMatch(/private|secret-input/);
    expect(started).not.toHaveBeenCalled();
  },
);

it.each([
  new Error('Run saved workflow timed out after 30000ms'),
  new DOMException('timeout', 'TimeoutError'),
])(
  'directs a timeout to both run lists without resubmitting',
  async (error) => {
    await show();
    actions.runSavedWorkflow.mockRejectedValueOnce(error);
    await act(async () => run().click());
    expect(alert()?.textContent).toMatch(
      /timed out.*Refresh.*Running.*History/,
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(actions.runSavedWorkflow).toHaveBeenCalledOnce();
    expect(started).not.toHaveBeenCalled();
  },
);

it('offers checks for an unconfirmed start and clears on the next attempt', async () => {
  await show();
  actions.runSavedWorkflow.mockResolvedValueOnce({ started: false });
  await act(async () => run().click());
  expect(alert()?.textContent).toContain('workspace trust');
  expect(started).not.toHaveBeenCalled();
  const next = Promise.withResolvers<{ started: boolean }>();
  actions.runSavedWorkflow.mockReturnValueOnce(next.promise);
  act(() => run().click());
  expect(alert()).toBeNull();
  await act(async () => next.resolve({ started: true }));
  expect(started).toHaveBeenCalledOnce();
});

it('drops a late rejection even after returning to the same session', async () => {
  await show();
  const old = Promise.withResolvers<never>();
  actions.runSavedWorkflow.mockReturnValueOnce(old.promise);
  act(() => run().click());
  await show('b');
  await show('a');
  const current = Promise.withResolvers<{ started: boolean }>();
  actions.runSavedWorkflow.mockReturnValueOnce(current.promise);
  act(() => run().click());
  expect(actions.runSavedWorkflow).toHaveBeenCalledTimes(2);
  await act(async () => old.reject(new Error('stale')));
  expect(alert()).toBeNull();
  expect(run().disabled).toBe(true);
  await act(async () => current.resolve({ started: false }));
  expect(alert()).not.toBeNull();
  await show('b');
  expect(alert()).toBeNull();
});
