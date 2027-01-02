// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { getAgentDescription } from './toolFormatting';
import { SubagentDetailsProvider } from '../../subagentDetailsContext';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import {
  buildWorkflowGraphLayout,
  WORKFLOW_GRAPH_RENDER_LIMITS,
  WorkflowExecutionView,
} from './WorkflowExecutionView';

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function workflowTask(
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: 'wf-1',
    parentSessionId: 'workflow-parent',
    label: 'review-and-fix',
    description: 'Review and fix',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 2_000,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [
      {
        id: 'phase-1',
        index: 0,
        title: 'Inspect',
        startedAt: 1_000,
        endedAt: 1_200,
      },
      { id: 'phase-2', index: 1, title: 'Review', startedAt: 1_200 },
    ],
    dispatches: [
      {
        id: 'dispatch-1',
        phaseVisitId: 'phase-1',
        label: 'Scope mapper',
        prompt: 'Inspect repository boundaries',
        status: 'completed',
        dependsOn: [],
        queuedAt: 1_010,
        startedAt: 1_020,
        endedAt: 1_100,
      },
      {
        id: 'dispatch-2',
        phaseVisitId: 'phase-2',
        label: 'Correctness',
        prompt: 'Review behavior regressions',
        subagentId: 'correctness-agent-1',
        status: 'running',
        dependsOn: ['dispatch-1'],
        queuedAt: 1_210,
        startedAt: 1_220,
      },
      {
        id: 'dispatch-3',
        phaseVisitId: 'phase-2',
        label: 'Architecture',
        prompt: 'Review ownership boundaries',
        status: 'queued',
        dependsOn: ['dispatch-1'],
        queuedAt: 1_210,
      },
    ],
    agentsDispatched: 3,
    agentsCompleted: 1,
    tokensSpent: 1_200,
    tokenBudgetTotal: 8_000,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

describe('WorkflowExecutionView', () => {
  it('shows a saved run as its final graph without replay controls', () => {
    const task = workflowTask({
      isHistorical: true,
      status: 'completed',
      endTime: 3_000,
      agentsCompleted: 3,
      dispatches: workflowTask().dispatches.map((dispatch) => ({
        ...dispatch,
        status: 'completed' as const,
        endedAt: dispatch.endedAt ?? 2_000,
      })),
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[data-run-replay]')).toBeNull();
    expect(container.querySelector('input[type="range"]')).toBeNull();
    expect(container.textContent).not.toContain('Run replay');
    expect(
      container.querySelector('[data-workflow-summary]')?.textContent,
    ).toContain('3/3 agents');
    expect(
      container.querySelector('[data-workflow-edge="dispatch-1:dispatch-2"]'),
    ).not.toBeNull();
  });

  it('adds declared phases the run has not reached as planned lanes', () => {
    const task = workflowTask({
      plannedPhases: [
        { title: 'Inspect' },
        { title: 'Review', detail: 'One reviewer per dimension' },
        { title: 'Fix', detail: 'Apply the confirmed findings' },
        { title: 'Report' },
      ],
    });

    const layout = buildWorkflowGraphLayout(task);

    expect(
      layout.lanes.map((lane) => [lane.title, lane.planned ?? null]),
    ).toEqual([
      ['Inspect', null],
      ['Review', null],
      ['Fix', { detail: 'Apply the confirmed findings' }],
      ['Report', {}],
    ]);
    expect(layout.lanes.map((lane) => lane.index)).toEqual([0, 1, 2, 3]);
    expect(layout.omittedLanes).toBe(0);
  });

  it('drops planned lanes once the run can no longer reach them', () => {
    const plannedPhases = [{ title: 'Fix' }];
    for (const task of [
      workflowTask({ plannedPhases, status: 'completed' }),
      workflowTask({ plannedPhases, status: 'failed' }),
      workflowTask({ plannedPhases, status: 'paused', isHistorical: true }),
    ]) {
      expect(
        buildWorkflowGraphLayout(task).lanes.some((lane) => lane.planned),
      ).toBe(false);
    }
    expect(
      buildWorkflowGraphLayout(
        workflowTask({ plannedPhases, status: 'paused' }),
      ).lanes.some((lane) => lane.planned),
    ).toBe(true);
  });

  it('shows the declared phases before the first agent is dispatched', () => {
    const task = workflowTask({
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      plannedPhases: [
        { title: 'Review', detail: 'One reviewer per dimension' },
        { title: 'Verify' },
      ],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    const lanes = [...container.querySelectorAll('[data-planned="true"]')];
    expect(
      lanes.map((lane) => lane.getAttribute('data-workflow-lane')),
    ).toEqual(['planned:0', 'planned:1']);
    expect(lanes[0]?.textContent).toContain('Review');
    expect(lanes[0]?.textContent).toContain('Not started');
    expect(lanes[0]?.textContent).toContain('One reviewer per dimension');
    expect(
      container.querySelector('[data-workflow-lane="no-phase"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain(
      'Waiting for the first agent dispatch',
    );
  });

  it('builds edges only from recorded dispatch dependencies', () => {
    const task = workflowTask();
    task.dispatches[2]!.dependsOn = ['dispatch-1', 'missing'];

    const layout = buildWorkflowGraphLayout(task);

    expect(layout.lanes.map((lane) => lane.title)).toEqual([
      'Inspect',
      'Review',
    ]);
    expect(layout.edges.map(({ from, to }) => [from, to])).toEqual([
      ['dispatch-1', 'dispatch-2'],
      ['dispatch-1', 'dispatch-3'],
    ]);
  });

  it('keeps a large workflow graph bounded and reports omitted content', () => {
    const phaseVisits = Array.from({ length: 80 }, (_, index) => ({
      id: `large-phase-${index}`,
      index,
      title: `Phase ${index}`,
      startedAt: 1_000 + index,
      endedAt: 2_000 + index,
    }));
    const dispatches = Array.from({ length: 300 }, (_, index) => ({
      id: `large-dispatch-${index}`,
      phaseVisitId: `large-phase-${index % phaseVisits.length}`,
      label: `Agent ${index}`,
      prompt: `Prompt ${index}`,
      status: 'completed' as const,
      dependsOn: Array.from(
        { length: index },
        (_, dependencyIndex) => `large-dispatch-${dependencyIndex}`,
      ),
      queuedAt: 1_000 + index,
      startedAt: 1_100 + index,
      endedAt: 1_200 + index,
    }));
    const task = workflowTask({
      phaseVisits,
      dispatches,
      agentsDispatched: dispatches.length,
      agentsCompleted: dispatches.length,
    });

    const layout = buildWorkflowGraphLayout(task);

    expect(layout.lanes).toHaveLength(WORKFLOW_GRAPH_RENDER_LIMITS.lanes);
    expect(layout.nodes).toHaveLength(WORKFLOW_GRAPH_RENDER_LIMITS.nodes);
    expect(layout.edges).toHaveLength(WORKFLOW_GRAPH_RENDER_LIMITS.edges);
    expect(layout.omittedLanes).toBe(16);
    expect(layout.omittedNodes).toBe(60);
    expect(layout.omittedEdges).toBeGreaterThan(0);
    expect(layout.dispatchCountByLaneId.get('large-phase-0')).toBe(4);
    expect(layout.dispatchStatusById.get('large-dispatch-299')).toBe(
      'completed',
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(container.querySelectorAll('[data-workflow-lane]')).toHaveLength(
      WORKFLOW_GRAPH_RENDER_LIMITS.lanes,
    );
    expect(container.querySelectorAll('[data-workflow-dispatch]')).toHaveLength(
      WORKFLOW_GRAPH_RENDER_LIMITS.nodes,
    );
    expect(container.querySelectorAll('[data-workflow-edge]')).toHaveLength(
      WORKFLOW_GRAPH_RENDER_LIMITS.edges,
    );
    const omission = container.querySelector('[data-workflow-graph-omission]');
    expect(omission?.textContent).toContain('16 phases');
    expect(omission?.textContent).toContain('60 agents');
    expect(omission?.textContent).toContain(
      `${layout.omittedEdges} connections`,
    );
  });

  it('shows the selected dispatch prompt when a node is chosen', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={workflowTask()} />
        </I18nProvider>,
      );
    });

    const architecture = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Architecture'));
    expect(architecture).toBeDefined();
    act(() => architecture!.click());

    expect(container.textContent).toContain('Review ownership boundaries');
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('[data-workflow-edge]')).toHaveLength(2);
    expect(
      container.querySelector('[data-active="true"] strong')?.textContent,
    ).toBe('Review');
    expect(container.querySelector('[data-workflow-prompt]')).not.toBeNull();
  });

  it('resets dispatch selection when a new run reuses dispatch ids', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const firstRun = workflowTask({ id: 'wf-first' });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={firstRun} />
        </I18nProvider>,
      );
    });
    const architecture = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Architecture'));
    act(() => architecture!.click());
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();

    const secondRun = workflowTask({
      id: 'wf-second',
      dispatches: [
        ...workflowTask().dispatches,
        {
          id: 'dispatch-4',
          phaseVisitId: 'phase-2',
          label: 'New failure',
          prompt: 'Inspect the new failure',
          status: 'failed',
          dependsOn: ['dispatch-3'],
          queuedAt: 1_300,
          startedAt: 1_310,
          endedAt: 1_320,
          error: 'new failure',
        },
      ],
      agentsDispatched: 4,
      agentsCompleted: 2,
    });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={secondRun} />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-selected-dispatch="dispatch-4"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Inspect the new failure');
  });

  it('focuses direct graph connections on hover and keyboard focus', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={workflowTask()} />
        </I18nProvider>,
      );
    });

    const correctness = container.querySelector<HTMLButtonElement>(
      '[data-workflow-dispatch="dispatch-2"]',
    )!;
    const architecture = container.querySelector<HTMLButtonElement>(
      '[data-workflow-dispatch="dispatch-3"]',
    )!;
    expect(
      correctness.querySelector('[data-running-ring][aria-hidden="true"]'),
    ).not.toBeNull();
    expect(architecture.querySelector('[data-running-ring]')).toBeNull();
    const correctnessEdge = container.querySelector(
      '[data-workflow-edge="dispatch-1:dispatch-2"]',
    )!;
    const architectureEdge = container.querySelector(
      '[data-workflow-edge="dispatch-1:dispatch-3"]',
    )!;

    act(() => {
      correctness.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(correctness.getAttribute('data-path-emphasis')).toBe('active');
    expect(
      container
        .querySelector('[data-workflow-dispatch="dispatch-1"]')
        ?.getAttribute('data-path-emphasis'),
    ).toBe('related');
    expect(architecture.getAttribute('data-path-emphasis')).toBe('dimmed');
    expect(correctnessEdge.getAttribute('data-path-emphasis')).toBe('related');
    expect(architectureEdge.getAttribute('data-path-emphasis')).toBe('dimmed');

    act(() => {
      correctness.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(correctnessEdge.hasAttribute('data-path-emphasis')).toBe(false);
    expect(architectureEdge.hasAttribute('data-path-emphasis')).toBe(false);

    act(() => {
      architecture.focus();
    });
    expect(architecture.getAttribute('data-path-emphasis')).toBe('active');
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-workflow-prompt]')?.textContent).toBe(
      'Review ownership boundaries',
    );
    expect(correctnessEdge.getAttribute('data-path-emphasis')).toBe('dimmed');
    expect(architectureEdge.getAttribute('data-path-emphasis')).toBe('related');

    act(() => architecture.blur());
    expect(correctnessEdge.hasAttribute('data-path-emphasis')).toBe(false);
    expect(architectureEdge.hasAttribute('data-path-emphasis')).toBe(false);
  });

  it('keeps the user selection when the newest approval settles', () => {
    // Tracking one last-observed id cannot tell "a new approval arrived"
    // from "the newest was settled and an older one is now last": answering
    // the newest of two made the next poll re-select the older one's owner
    // and yank the inspector off the node the user was reading.
    const task = workflowTask();
    task.pendingApprovalCount = 2;
    task.pendingApprovals = [
      {
        approvalId: 'wfap-1',
        subagentId: 'correctness-agent-1',
        name: 'write_file',
        description: 'First',
        at: 1_300,
      },
      {
        approvalId: 'wfap-2',
        subagentId: 'architecture-agent-1',
        name: 'write_file',
        description: 'Second',
        at: 1_400,
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const render = (next: typeof task) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WorkflowExecutionView task={next} />
          </I18nProvider>,
        );
      });

    render(task);

    // The user deliberately inspects a node that owns no approval.
    const manual = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Architecture'));
    expect(manual).toBeDefined();
    act(() => manual!.click());
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();

    // The newest approval is answered; the next poll delivers only the older
    // one. That is not a new approval and must not move the selection.
    const afterSettle = {
      ...task,
      pendingApprovalCount: 1,
      pendingApprovals: [task.pendingApprovals![0]!],
    };
    render(afterSettle);

    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();
  });

  it('locates a pending permission on its dispatch without duplicating approval controls', () => {
    const task = workflowTask();
    task.pendingApprovalCount = 1;
    task.pendingApprovals = [
      {
        approvalId: 'wfap-1',
        subagentId: 'correctness-agent-1',
        name: 'write_file',
        description: 'Update the implementation',
        at: 1_300,
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-workflow-approval="wfap-1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-workflow-approval] [data-running-ring]'),
    ).toBeNull();
    expect(container.textContent).toContain('Approval needed');
    expect(container.textContent).toContain('Update the implementation');
    expect(container.textContent).toContain('Respond in chat');
    expect(container.querySelectorAll('button')).toHaveLength(3);
  });

  it('shows how many dispatches were restored from a retry journal', () => {
    const task = workflowTask({
      sourceRunId: 'wf-1',
      startMode: 'retry',
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          status: 'cached',
        },
        ...workflowTask().dispatches.slice(1),
      ],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Retried from wf-1');
    expect(container.textContent).toContain('1 cached');
  });

  it('expands a source and current run comparison for a full rerun', () => {
    const sourceTask = workflowTask({
      id: 'wf-source',
      status: 'failed',
      runtimeMs: 5_000,
      agentsDispatched: 4,
      agentsCompleted: 3,
      tokensSpent: 4_000,
    });
    const task = workflowTask({
      id: 'wf-current',
      sourceRunId: sourceTask.id,
      startMode: 'rerun',
      runtimeMs: 2_000,
      agentsDispatched: 3,
      agentsCompleted: 1,
      tokensSpent: 1_200,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} sourceTask={sourceTask} />
        </I18nProvider>,
      );
    });

    const compare = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Compare runs');
    expect(compare).toBeDefined();
    expect(compare?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-run-comparison]')).toBeNull();

    act(() => compare!.click());

    const comparison = container.querySelector('[data-run-comparison]');
    expect(compare?.getAttribute('aria-expanded')).toBe('true');
    expect(comparison).not.toBeNull();
    expect(comparison?.textContent).toContain('wf-source');
    expect(comparison?.textContent).toContain('wf-current');
    expect(comparison?.textContent).toContain('3/4');
    expect(comparison?.textContent).toContain('1/3');
    expect(comparison?.textContent).toContain('4.0k');
    expect(comparison?.textContent).toContain('1.2k');
  });

  it('opens saved run history and compares a selected historical run', () => {
    const older = workflowTask({
      id: 'wf-older',
      isHistorical: true,
      status: 'completed',
      startTime: 500,
      runtimeMs: 4_000,
      agentsDispatched: 2,
      agentsCompleted: 2,
      tokensSpent: 700,
    });
    const failed = workflowTask({
      id: 'wf-failed',
      isHistorical: true,
      status: 'failed',
      startTime: 1_000,
      runtimeMs: 5_000,
      agentsDispatched: 4,
      agentsCompleted: 3,
      tokensSpent: 4_000,
    });
    const current = workflowTask({ id: 'wf-current', startTime: 2_000 });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView
            task={current}
            historyTasks={[older, failed]}
          />
        </I18nProvider>,
      );
    });

    const history = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Run history (2)');
    expect(history).toBeDefined();
    act(() => history!.click());

    expect(
      container.querySelector('[data-run-history]')?.textContent,
    ).toContain('wf-failed');
    const failedRun = container.querySelector<HTMLButtonElement>(
      '[data-history-run="wf-failed"]',
    );
    expect(failedRun).not.toBeNull();
    act(() => failedRun!.click());

    const comparison = container.querySelector('[data-run-comparison]');
    expect(comparison?.textContent).toContain('wf-failed');
    expect(comparison?.textContent).toContain('wf-current');
    expect(comparison?.textContent).toContain('3/4');
    expect(comparison?.textContent).toContain('4.0k');

    act(() => failedRun!.click());

    expect(container.querySelector('[data-run-comparison]')).toBeNull();
    expect(failedRun?.getAttribute('aria-pressed')).toBe('false');
  });

  it('filters saved runs and exports only the visible history', async () => {
    const completed = workflowTask({
      id: 'wf-completed',
      isHistorical: true,
      status: 'completed',
      startTime: 2_000,
      endTime: 3_000,
    });
    const failed = workflowTask({
      id: 'wf-failed',
      isHistorical: true,
      status: 'failed',
      startTime: 1_000,
      endTime: 1_500,
      label: 'sensitive workflow label',
      description: 'sensitive workflow description',
      recentLogs: ['sensitive workflow log'],
      error: 'sensitive workflow error',
      pendingApprovalCount: 1,
      pendingApprovals: [
        {
          approvalId: 'wfap-sensitive',
          subagentId: 'sensitive-subagent',
          name: 'sensitive approval name',
          description: 'sensitive approval description',
          at: 1_400,
        },
      ],
      events: [
        {
          id: 'event-1',
          type: 'log',
          at: 1_400,
          message: 'sensitive event log',
        },
      ],
      dispatches: workflowTask().dispatches.map((dispatch) => ({
        ...dispatch,
        label: 'sensitive dispatch label',
        prompt: 'sensitive dispatch prompt',
        subagentId: 'sensitive-subagent',
        error: 'sensitive dispatch error',
      })),
    });
    const createObjectURL = vi.fn(() => 'blob:workflow-history');
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL,
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView
            task={workflowTask({ id: 'wf-current' })}
            historyTasks={[completed, failed]}
          />
        </I18nProvider>,
      );
    });
    const history = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Run history (2)',
    );
    act(() => history?.click());
    const filter = container.querySelector<HTMLSelectElement>(
      '[aria-label="Filter runs"]',
    );
    expect(filter).not.toBeNull();
    act(() => {
      filter!.value = 'failed';
      filter!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(
      container.querySelector('[data-history-run="wf-failed"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-history-run="wf-completed"]'),
    ).toBeNull();
    const exportButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Export visible',
    );
    act(() => exportButton?.click());

    expect(createObjectURL).toHaveBeenCalledOnce();
    const blob = createObjectURL.mock.calls[0]![0] as Blob;
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    const exported = JSON.parse(text) as {
      runs: Array<{
        id: string;
        dispatches: Array<Record<string, unknown>>;
      }>;
    };
    expect(exported.runs.map((run) => run.id)).toEqual(['wf-failed']);
    expect(exported.runs[0]?.dispatches[0]).toEqual({
      id: 'dispatch-1',
      phaseVisitId: 'phase-1',
      status: 'completed',
      dependsOn: [],
      queuedAt: 1_010,
      startedAt: 1_020,
      endedAt: 1_100,
    });
    expect(text).not.toMatch(
      /sensitive workflow|sensitive dispatch|sensitive approval|sensitive-subagent|sensitive event/,
    );

    act(() => {
      filter!.value = 'cancelled';
      filter!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('No saved runs match this filter.');
    expect(exportButton?.disabled).toBe(true);
  });

  it('requires confirmation before deleting an individual saved run', () => {
    const onDeleteHistory = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView
            task={workflowTask({ id: 'wf-current' })}
            historyTasks={[
              workflowTask({
                id: 'wf-abcd',
                isHistorical: true,
                status: 'failed',
              }),
            ]}
            onDeleteHistory={onDeleteHistory}
          />
        </I18nProvider>,
      );
    });
    const history = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Run history (1)',
    );
    act(() => history?.click());
    const remove = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Delete',
    );
    act(() => remove?.click());
    expect(onDeleteHistory).not.toHaveBeenCalled();

    const confirm = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Confirm delete',
    );
    act(() => confirm?.click());

    expect(onDeleteHistory).toHaveBeenCalledWith('wf-abcd');
  });
});

describe('workflow agent details', () => {
  function mount(task = workflowTask(), documentMode = false) {
    const onOpen = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const render = (next: DaemonSessionWorkflowTaskStatus) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <TranscriptRenderModeProvider
              value={documentMode ? 'document' : 'interactive'}
            >
              <SubagentDetailsProvider onOpen={onOpen}>
                <WorkflowExecutionView task={next} />
              </SubagentDetailsProvider>
            </TranscriptRenderModeProvider>
          </I18nProvider>,
        );
      });
    render(task);
    const node = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-workflow-dispatch="${id}"]`,
      )!;
    return { onOpen, render, node };
  }

  it('preserves colon-space labels in the Agent panel description', () => {
    const task = workflowTask();
    task.dispatches[1].label = 'Review: check regressions';
    const { onOpen, node } = mount(task);
    act(() => node('dispatch-2').click());
    expect(getAgentDescription(onOpen.mock.calls[0][0])).toBe(
      'Review: check regressions',
    );
  });

  it('opens the exact agent on activation, not initial selection, focus or polling', () => {
    const { onOpen, render, node } = mount();
    act(() => node('dispatch-2').focus());
    render(workflowTask({ runtimeMs: 3_000 }));
    expect(onOpen).not.toHaveBeenCalled();
    act(() => node('dispatch-2').click());
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'correctness-agent-1',
        toolName: 'agent',
        title: 'Agent: Correctness',
        status: 'in_progress',
        args: {
          description: 'Correctness',
          prompt: 'Review behavior regressions',
        },
      }),
      'workflow-parent',
    );
  });

  it.each(['completed', 'failed', 'cancelled'] as const)(
    'opens %s executions using their own persisted agent identity',
    (status) => {
      const task = workflowTask();
      task.dispatches[1] = { ...task.dispatches[1]!, status, endedAt: 2_000 };
      const { onOpen, node } = mount(task);
      act(() => node('dispatch-2').click());
      expect(onOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          callId: 'correctness-agent-1',
          status: status === 'completed' ? 'completed' : 'failed',
          endTime: 2_000,
          rawOutput: { type: 'task_execution', workflowRunId: 'wf-1', status },
        }),
        'workflow-parent',
      );
    },
  );

  it('keeps missing, queued and cached dispatches as summary-only selections', () => {
    const task = workflowTask();
    task.dispatches[1] = { ...task.dispatches[1]!, status: 'cached' };
    task.dispatches[2] = { ...task.dispatches[2]!, subagentId: 'not-started' };
    const { onOpen, node } = mount(task);
    for (const dispatch of task.dispatches) {
      act(() => node(dispatch.id).click());
      expect(node(dispatch.id).getAttribute('aria-pressed')).toBe('true');
    }
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('uses the new agent identity after a run changes without opening automatically', () => {
    const { onOpen, render, node } = mount();
    const task = workflowTask({ id: 'rerun' });
    task.dispatches[1] = { ...task.dispatches[1]!, subagentId: 'rerun-agent' };
    render(task);
    expect(onOpen).not.toHaveBeenCalled();
    act(() => node('dispatch-2').click());
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'rerun-agent' }),
      'workflow-parent',
    );
  });

  it('opens historical executions with their original parent session', () => {
    const { onOpen, node } = mount(
      workflowTask({ isHistorical: true, parentSessionId: 'original-chat-a' }),
    );
    act(() => node('dispatch-2').click());
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'correctness-agent-1' }),
      'original-chat-a',
    );
  });

  it('does not guess the owner of legacy historical executions', () => {
    const { onOpen, node } = mount(
      workflowTask({ isHistorical: true, parentSessionId: undefined }),
    );
    act(() => node('dispatch-2').click());
    expect(onOpen).not.toHaveBeenCalled();
    expect(node('dispatch-2').getAttribute('aria-pressed')).toBe('true');
  });

  it('applies the running ring class hook in document mode', () => {
    const { node } = mount(workflowTask(), true);
    const ring = node('dispatch-2').querySelector('[data-running-ring]');
    expect(ring).not.toBeNull();
    expect(ring?.getAttribute('aria-hidden')).toBe('true');
    expect(ring?.getAttribute('class')).toContain('runningRing');
  });

  it('does not open agent tabs from document exports', () => {
    const { onOpen, node } = mount(workflowTask(), true);
    act(() => node('dispatch-2').click());
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('renders the token metric unit cleanly in zh-CN without duplicating "数" after the numeral', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <WorkflowExecutionView
            task={workflowTask({
              tokensSpent: 1_200,
              tokenBudgetTotal: undefined,
            })}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('1.2k Token');
    expect(container.textContent).not.toContain('Token 数');
  });
});
