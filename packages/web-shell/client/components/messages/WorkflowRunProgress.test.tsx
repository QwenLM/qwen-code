/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WorkflowExecutionView } from './WorkflowExecutionView';

const run: DaemonSessionWorkflowTaskStatus = {
  kind: 'workflow',
  id: 'run',
  label: 'Check',
  description: '',
  status: 'completed',
  startTime: 1,
  runtimeMs: 50,
  isBackgrounded: false,
  currentPhase: null,
  phaseVisits: [],
  dispatches: [],
  agentsDispatched: 2,
  agentsCompleted: 2,
  tokensSpent: 321,
  tokenBudgetTotal: null,
  recentLogs: [],
  pendingApprovalCount: 0,
};
const failure = {
  type: 'dispatch-failed',
  id: 'event',
  at: 20,
  dispatchId: 'd1',
  error: 'timeout',
} as const;
const dispatch = {
  id: 'd1',
  label: 'Lint',
  phaseVisitId: null,
  prompt: '',
  queuedAt: 1,
  dependsOn: [],
  status: 'failed',
} as const;
const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));

function render(task: Partial<DaemonSessionWorkflowTaskStatus>) {
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkflowExecutionView task={{ ...run, ...task }} />
      </I18nProvider>,
    ),
  );
  return container.querySelector('[data-workflow-summary]')?.textContent;
}

it.each(['completed', 'running'] as const)(
  'keeps phase-only %s runs distinct from missing graphs',
  (status) => {
    const text = render({
      status,
      isHistorical: status === 'completed',
      agentsDispatched: 0,
      agentsCompleted: 0,
      phaseVisits: [{ id: 'v1', title: 'Inspect', index: 0, startedAt: 1 }],
    });
    expect(text).toContain('Inspect');
    expect(container.textContent).not.toContain('No execution graph was saved');
    expect(container.textContent).toContain(
      status === 'running'
        ? 'Waiting for the first agent dispatch'
        : 'No agent dispatch details available',
    );
  },
);

it('shows visits, agent settlements, budget and approval even before graph data arrives', () => {
  const text = render({
    status: 'paused',
    currentPhase: 'Review',
    phaseVisits: [{ id: 'v1', title: 'Review', index: 0, startedAt: 1 }],
    agentsCompleted: 1,
    tokenBudgetTotal: 8000,
    pendingApprovalCount: 1,
    pendingApprovals: [
      {
        approvalId: 'a',
        subagentId: 's',
        name: 'write_file',
        description: 'Write',
        at: 2,
      },
    ],
  });
  expect(text).toContain('Phase visits: 1');
  expect(text).toContain('Review');
  expect(text).toContain('1/2 agents finished');
  expect(container.textContent).toContain(
    'No agent dispatch details available',
  );
  expect(text).toContain('321 / 8.0k tokens');
  expect(text).toContain('Paused');
  expect(text).toContain('Approval needed');
  expect(text).toContain('write_file');
});

it('does not infer failure or a budget from sparse history, logs or cancelled work', () => {
  const text = render({
    isHistorical: true,
    recentLogs: ['failed', 'null'],
    dispatches: [{ ...dispatch, dependsOn: [], status: 'cancelled' }],
  });
  expect(text).toContain('321 tokens');
  expect(text).not.toMatch(/%|Phase visits/);
  expect(container.querySelector('[data-workflow-failures]')).toBeNull();
});

it('merges dispatch errors by ID and retains failures beyond the visible graph', () => {
  render({
    isHistorical: true,
    dispatches: [{ ...dispatch, dependsOn: [], phaseVisitId: 'missing' }],
    events: [failure],
    workflowCalls: [
      {
        id: 'c',
        workflowName: 'Scan',
        startedAt: 3,
        status: 'failed',
        error: 'offline',
      },
    ],
  });
  const warning = container.querySelector('[data-workflow-failures]');
  expect(warning?.textContent).toContain('Completed with failures');
  expect(warning?.textContent).toContain('Results may be incomplete');
  expect(warning?.querySelectorAll('li')).toHaveLength(2);
  expect(warning?.textContent).toMatch(/Lint.*timeout.*Scan.*offline/);
});

it('distinguishes repeated labels even when errors match', () => {
  render({
    dispatches: ['d1', 'd2'].map((id) => ({
      ...dispatch,
      id,
      dependsOn: [],
      error: 'timeout',
    })),
    workflowCalls: ['c1', 'c2'].map((id) => ({
      id,
      workflowName: 'Scan',
      startedAt: 3,
      status: 'failed',
      error: 'timeout',
    })),
  });
  const items = container.querySelector('details')?.textContent;
  for (const label of ['Lint (d1)', 'Lint (d2)', 'Scan (c1)', 'Scan (c2)']) {
    expect(items).toContain(label);
  }
});

it('uses event-only failure evidence without a graph or a false waiting state', () => {
  render({ events: [failure] });
  expect(container.querySelector('details')?.textContent).toMatch(
    /d1.*timeout/,
  );
  expect(container.textContent).not.toContain('Waiting for the first agent');
});

it('does not relabel a failed run as completed', () => {
  render({ status: 'failed', events: [failure] });
  expect(container.textContent).not.toContain('Completed with failures');
});
