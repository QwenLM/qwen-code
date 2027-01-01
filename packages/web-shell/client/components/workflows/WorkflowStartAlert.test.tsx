/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WorkflowRunsPage } from './WorkflowRunsPage';

const { actions, connection } = vi.hoisted(() => {
  const connection = {
    sessionId: 'a',
    supportedCommands: {
      workflowToolFeatures: { runSavedArgs: false, runSavedBudget: false },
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
      readSavedWorkflow: vi.fn(async () => ({
        ...connection.supportedCommands.savedWorkflows[0],
        sessionId: connection.sessionId,
        inputs: [{ name: 'dry', type: 'boolean', default: false }],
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
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  connection.supportedCommands.workflowToolFeatures.runSavedArgs = false;
  connection.supportedCommands.workflowToolFeatures.runSavedBudget = false;
});

async function confirmRun() {
  const confirm = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ).find((button) => button.textContent === 'Confirm run')!;
  await act(async () => {
    confirm.focus();
    confirm.click();
  });
}

it.each([true, false])(
  'keeps focus on the selected tab through a delayed launch (success: %s)',
  async (success) => {
    connection.supportedCommands.workflowToolFeatures.runSavedArgs = true;
    const request = Promise.withResolvers<{ started: boolean }>();
    actions.runSavedWorkflow.mockReturnValueOnce(request.promise);
    await show();
    await act(async () => run().click());
    vi.useFakeTimers();
    await confirmRun();
    const selected = () =>
      container.querySelector('[role="tab"][aria-selected="true"]');
    expect(document.activeElement).toBe(selected());
    expect(selected()?.textContent).toContain('Saved');
    await act(async () => {
      if (success) request.resolve({ started: true });
      else request.reject(new DaemonHttpError(504, {}, 'timeout'));
    });
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    expect(selected()?.textContent).toContain(success ? 'Running' : 'Saved');
    expect(document.activeElement).toBe(selected());
  },
);

it('keeps timeout guidance visible when the user changes tabs before the response', async () => {
  const request = Promise.withResolvers<never>();
  actions.runSavedWorkflow.mockReturnValueOnce(request.promise);
  await show();
  await act(async () => run().click());
  const [, running, history] =
    container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  await act(async () => running.focus());
  expect(running.getAttribute('aria-selected')).toBe('true');
  await act(async () =>
    request.reject(new DaemonHttpError(504, {}, 'private')),
  );
  expect(document.activeElement).toBe(running);
  expect(alert()?.getAttribute('data-workflow-start-error')).toBe(
    'startTimeout',
  );
  expect(alert()?.textContent).toMatch(/timed out.*Running.*History/);
  await act(async () => history.focus());
  expect(history.getAttribute('aria-selected')).toBe('true');
  expect(alert()?.textContent).toMatch(/timed out.*Running.*History/);
  expect(actions.runSavedWorkflow).toHaveBeenCalledOnce();
});

it('leaves focus on another control when the launch finishes', async () => {
  const request = Promise.withResolvers<{ started: boolean }>();
  actions.runSavedWorkflow.mockReturnValueOnce(request.promise);
  await show();
  await act(async () => run().click());
  const create = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'New',
  )!;
  await act(async () => create.focus());
  await act(async () => request.resolve({ started: true }));
  expect(document.activeElement).toBe(create);
});

it('passes the budget and typed inputs to the previewed session', async () => {
  connection.supportedCommands.workflowToolFeatures = {
    runSavedArgs: true,
    runSavedBudget: true,
  };
  actions.runSavedWorkflow.mockResolvedValueOnce({ started: true });
  await show();
  await act(async () => run().click());
  const input = document.querySelector<HTMLInputElement>('fieldset input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, '2');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(actions.runSavedWorkflow).not.toHaveBeenCalled();
  await confirmRun();
  expect(actions.runSavedWorkflow).toHaveBeenCalledExactlyOnceWith(
    'audit',
    { dry: false },
    { maxAgents: 2 },
    'a',
  );
});

it('requires confirmation for each parameterized attempt and classifies the rejection', async () => {
  connection.supportedCommands.workflowToolFeatures.runSavedArgs = true;
  await show();
  actions.runSavedWorkflow
    .mockRejectedValueOnce(
      new DaemonHttpError(409, { code: 'session_busy' }, 'secret-input'),
    )
    .mockResolvedValueOnce({ started: true });

  for (const attempt of [1, 2]) {
    await act(async () => run().click());
    expect(actions.runSavedWorkflow).toHaveBeenCalledTimes(attempt - 1);
    await confirmRun();
    expect(actions.runSavedWorkflow).toHaveBeenNthCalledWith(
      attempt,
      'audit',
      { dry: false },
      undefined,
      'a',
    );
    if (attempt === 1) {
      expect(alert()?.textContent).toContain('busy');
      expect(document.body.textContent).not.toContain('secret-input');
      expect(started).not.toHaveBeenCalled();
    }
  }
  expect(actions.runSavedWorkflow).toHaveBeenCalledTimes(2);
  expect(started).toHaveBeenCalledOnce();
  expect(alert()).toBeNull();
});

it.each([
  [400, 'workflow_invalid_params', 'definition and inputs'],
  [409, 'session_busy', 'busy'],
  [503, 'system_overloaded', 'busy'],
  [503, 'acp_child_capacity_exhausted', 'busy'],
  [403, 'forbidden', 'Access denied'],
  [404, 'session_not_found', 'session'],
  [404, 'session_closing', 'session'],
  [504, 'init_timeout', 'timed out'],
  [500, 'workflow_invalid_params', 'could not confirm'],
  [400, 'workflow_unknown', 'could not confirm'],
] as const)(
  'explains %i %s without echoing daemon text',
  async (status, code, hint) => {
    await show();
    for (const body of [
      { code },
      { data: { errorKind: code, httpStatus: status } },
    ]) {
      actions.runSavedWorkflow.mockRejectedValueOnce(
        new DaemonHttpError(
          status,
          { ...body, error: '/private/path' },
          'secret-input',
        ),
      );
      await act(async () => run().click());
      expect(alert()?.textContent).toContain(hint);
      expect(container.textContent).not.toMatch(/private|secret-input/);
      expect(started).not.toHaveBeenCalled();
    }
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

it('ignores a successful start after leaving the workflows page', async () => {
  const request = Promise.withResolvers<{ started: boolean }>();
  actions.runSavedWorkflow.mockReturnValueOnce(request.promise);
  await show();
  await act(async () => run().click());
  expect(actions.runSavedWorkflow).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  actions.getWorkflowTasks.mockClear();
  await act(async () => request.resolve({ started: true }));
  expect(started).not.toHaveBeenCalled();
  expect(actions.getWorkflowTasks).not.toHaveBeenCalled();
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

it('closes an open saved-workflow preview on session change without dispatching or alerting', async () => {
  connection.supportedCommands.workflowToolFeatures.runSavedArgs = true;
  await show('a');
  await act(async () => run().click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  // Commit the session change before passive effects clear `snapshot` so the
  // preview's own session key must unmount the open dialog immediately.
  connection.sessionId = 'b';
  const actGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  actGlobal.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    flushSync(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={vi.fn()}
            onWorkflowRunStarted={started}
          />
        </I18nProvider>,
      );
    });
  } finally {
    actGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  }
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => {});
  expect(actions.runSavedWorkflow).not.toHaveBeenCalled();
  expect(alert()).toBeNull();
});
