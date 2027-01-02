/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { INTERRUPTED_WORKFLOW_ERROR } from '@qwen-code/qwen-code-core/agents/workflow-constants.js';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DaemonSessionWorkflowTaskStatus as Run } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WorkflowRunComparison } from './WorkflowRunComparison';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const a: Run = {
  kind: 'workflow',
  id: 'a',
  label: 'Review',
  description: 'Review',
  status: 'completed',
  startTime: 1000,
  endTime: 1200,
  runtimeMs: 200,
  isBackgrounded: false,
  currentPhase: null,
  phaseVisits: [],
  dispatches: [],
  agentsDispatched: 3,
  agentsCompleted: 2,
  tokensSpent: 0,
  tokenBudgetTotal: null,
  recentLogs: [],
  pendingApprovalCount: 0,
};
const b: Run = {
  ...a,
  id: 'b',
  isHistorical: true,
  parentSessionId: 'one',
  status: 'failed',
  endTime: 1100,
  runtimeMs: 100,
  tokensSpent: 42,
  agentsDispatched: 2,
};
function render(...tasks: Run[]) {
  renderSession('one', tasks);
}
function renderSession(sessionId: string, tasks: Run[]) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WorkflowRunComparison
          snapshot={{ v: 1, sessionId, now: 2000, tasks }}
        />
      </I18nProvider>,
    ),
  );
}
function choose(side: string, id: string) {
  const select = host.querySelector<HTMLSelectElement>(
    `[aria-label="Run ${side}"]`,
  )!;
  act(() => {
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
function rows() {
  return Array.from(host.querySelectorAll('tbody tr'), (row) =>
    Array.from(row.children, (cell) => cell.textContent),
  );
}
it('skips the comparison hint when there is no history', () => {
  render();
  expect(host.textContent).toBe('');
});

it('matches retained UUID owners regardless of case, keeping legacy IDs distinct', () => {
  const id = 'a5aa07cb-19b0-4d66-aa05-3153ce68066b';
  renderSession(id, [a, { ...b, parentSessionId: id.toUpperCase() }]);
  expect(host.querySelector('select')).not.toBeNull();
  render(a, { ...b, parentSessionId: 'ONE' });
  expect(host.querySelector('select')).toBeNull();
});

it('only offers distinct terminal runs owned by this session', () => {
  render(
    a,
    { ...b, parentSessionId: undefined },
    { ...b, id: 'foreign', parentSessionId: 'two' },
    { ...a, id: 'paused', status: 'paused' },
  );
  expect(host.querySelector('select')).toBeNull();
  expect(host.textContent).toContain('requires two');
  render(
    a,
    b,
    { ...a, id: 'live', status: 'running' },
    { ...a, id: 'other', parentSessionId: 'two' },
  );
  choose('A', 'a');
  const options = host.querySelector<HTMLSelectElement>(
    '[aria-label="Run B"]',
  )!.options;
  expect(Array.from(options, (o) => [o.value, o.disabled])).toEqual([
    ['', false],
    ['a', true],
    ['b', false],
  ]);
  expect(rows()).toHaveLength(0);
});
it('shows signed differences and only explicit failures, not prompts or cancellations', () => {
  const dispatch = {
    id: 'd',
    phaseVisitId: null,
    label: 'Lint',
    prompt: 'private',
    dependsOn: [],
    queuedAt: 1000,
  };
  render(a, {
    ...b,
    dispatches: [
      { ...dispatch, status: 'failed' },
      { ...dispatch, id: 'e', label: 'Skipped', status: 'cancelled' },
    ],
    workflowCalls: [
      {
        id: 'child',
        workflowName: 'Nested',
        status: 'failed',
        startedAt: 1000,
      },
      {
        id: 'child-cancelled',
        workflowName: 'CancelledCall',
        status: 'cancelled',
        startedAt: 1000,
      },
      {
        id: 'child-running',
        workflowName: 'RunningCall',
        status: 'running',
        startedAt: 1000,
      },
    ],
  });
  choose('A', 'a');
  choose('B', 'b');
  expect(rows()[0].join(' ')).toMatch(/completed.*failed/i);
  expect(rows().slice(1)).toEqual([
    ['Duration (ms)', '200', '100', '-100'],
    ['Output tokens', '0', '42', '+42'],
    ['Agents dispatched', '3', '2', '-1'],
    ['Agents finished', '2', '2', '0'],
  ]);
  expect(host.textContent).toContain('Lint · Nested');
  expect(host.textContent).not.toMatch(
    /Skipped|private|CancelledCall|RunningCall/,
  );
  const numericCells = Array.from(
    host.querySelectorAll('tbody tr')[1].querySelectorAll('td'),
  );
  expect(numericCells.map((cell) => cell.getAttribute('dir'))).toEqual([
    'ltr',
    'ltr',
    'ltr',
  ]);
});
it('offers cancelled runs in the comparison picker', () => {
  render(a, { ...b, id: 'c', status: 'cancelled' });
  expect(host.querySelector('select')).not.toBeNull();
  choose('A', 'a');
  choose('B', 'c');
  expect(rows()[0].join(' ')).toMatch(/completed.*stopped/i);
  expect(rows()).toHaveLength(5);
});

it('updates selected IDs in place and forgets a removed pair even if it returns', () => {
  render(a, b);
  choose('A', 'a');
  choose('B', 'b');
  render({ ...b, tokensSpent: 50 }, a);
  expect(rows()[2]).toEqual(['Output tokens', '0', '50', '+50']);
  render(a, { ...b, id: 'c', status: 'cancelled' });
  expect(rows()).toHaveLength(0);
  render(a, b);
  expect(Array.from(host.querySelectorAll('select'), (s) => s.value)).toEqual([
    '',
    '',
  ]);
});
it('rounds a recovered fractional runtime instead of hiding it', () => {
  render(a, {
    ...b,
    endTime: b.startTime + 299_994.5076,
    runtimeMs: 299_994.5076,
    tokensSpent: 0,
    agentsDispatched: 2,
    agentsCompleted: 1,
    error: INTERRUPTED_WORKFLOW_ERROR,
  });
  choose('A', 'a');
  choose('B', 'b');
  expect(rows().find((row) => row[0] === 'Duration (ms)')).toEqual([
    'Duration (ms)',
    '200',
    '299995',
    '+299795',
  ]);
});

it('rounds fractional runtimes down below half a millisecond and rejects negative or non-finite counters', () => {
  render(a, {
    ...b,
    endTime: b.startTime + 299_994.4,
    runtimeMs: 299_994.4,
    tokensSpent: Infinity,
  });
  choose('A', 'a');
  choose('B', 'b');
  expect(rows().find((row) => row[0] === 'Duration (ms)')).toEqual([
    'Duration (ms)',
    '200',
    '299994',
    '+299794',
  ]);
  expect(rows().find((row) => row[0] === 'Output tokens')).toEqual([
    'Output tokens',
    '0',
    'Unknown',
    'Unknown',
  ]);
  render(a, { ...b, runtimeMs: -1 });
  expect(rows().find((row) => row[0] === 'Duration (ms)')).toEqual([
    'Duration (ms)',
    '200',
    'Unknown',
    'Unknown',
  ]);
});

it('does not turn absent counters or synthetic checkpoint zeros into measurements', () => {
  const old = { ...b, endTime: undefined, runtimeMs: 0, agentsCompleted: NaN };
  Reflect.deleteProperty(old, 'tokensSpent');
  render(a, old);
  choose('A', 'a');
  choose('B', 'b');
  for (const i of [1, 2, 4])
    expect(rows()[i].slice(2)).toEqual(['Unknown', 'Unknown']);
  render(a, {
    ...b,
    tokensSpent: 0,
    endTime: b.startTime + 150,
    runtimeMs: 150,
    agentsDispatched: 2,
    agentsCompleted: 1,
    error: INTERRUPTED_WORKFLOW_ERROR,
  });
  expect(rows().slice(1)).toEqual([
    ['Duration (ms)', '200', '150', '-50'],
    ['Output tokens', '0', 'Unknown', 'Unknown'],
    ['Agents dispatched', '3', '2', '-1'],
    ['Agents finished', '2', '1', '-1'],
  ]);
  render(a, {
    ...b,
    tokensSpent: 0,
    endTime: b.startTime,
    runtimeMs: 0,
    agentsDispatched: 0,
    agentsCompleted: 0,
    error: INTERRUPTED_WORKFLOW_ERROR,
  });
  expect(rows().slice(1)).toEqual([
    ['Duration (ms)', '200', 'Unknown', 'Unknown'],
    ['Output tokens', '0', 'Unknown', 'Unknown'],
    ['Agents dispatched', '3', 'Unknown', 'Unknown'],
    ['Agents finished', '2', 'Unknown', 'Unknown'],
  ]);
});
