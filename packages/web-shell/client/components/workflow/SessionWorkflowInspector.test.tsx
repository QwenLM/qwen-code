// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionArtifact,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { adaptGoalStages } from './goal-stages-adapter';
import { SessionWorkflowInspector } from './SessionWorkflowInspector';

describe('SessionWorkflowInspector', () => {
  it('keeps routine workflow inspection in a list and escalates the DAG explicitly', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectedTodoIdChange = vi.fn();
    const onExpandGraph = vi.fn();
    const onOpenSubagent = vi.fn();
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['prepare'],
      },
    ];
    const shippingAgent: ACPToolCall = {
      callId: 'ship-agent',
      toolName: 'Agent',
      title: 'Shipping Agent',
      status: 'in_progress',
      parentToolCallId: 'ship-step',
    };
    const tools: ACPToolCall[] = [
      {
        callId: 'ship-step',
        toolName: 'workflow_step',
        status: 'in_progress',
        args: { todo_id: 'ship' },
        subTools: [shippingAgent],
      },
    ];
    const tasks = [
      {
        kind: 'agent' as const,
        id: 'ship-task',
        label: 'Shipping Agent',
        description: 'Publishing the result',
        status: 'running' as const,
        startTime: 1,
        runtimeMs: 5_000,
        isBackgrounded: true,
        toolUseId: 'ship-agent',
        stats: { toolUses: 4, totalTokens: 1_200, durationMs: 5_000 },
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={tools}
            tasks={tasks}
            artifacts={[]}
            onSelectedTodoIdChange={onSelectedTodoIdChange}
            onExpandGraph={onExpandGraph}
            onOpenSubagent={onOpenSubagent}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[data-plan-node-id]')).toBeNull();
    expect(container.textContent).toContain('Ship result');
    expect(container.textContent).toContain('Prepare inputs');
    expect(container.textContent).toContain('Shipping Agent');
    expect(container.textContent).toContain('4 tool calls');
    expect(container.textContent).toContain('1,200 tokens');
    expect(onSelectedTodoIdChange).toHaveBeenCalledWith('ship');
    const stepList = container.querySelector(
      '[data-testid="workflow-step-list"]',
    );
    const stepDetail = container.querySelector(
      '[data-testid="workflow-step-detail"]',
    );
    expect(
      stepList?.compareDocumentPosition(stepDetail as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const expand = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Expand dependency graph'),
    );
    act(() => expand?.click());
    expect(onExpandGraph).toHaveBeenCalledOnce();

    const agent = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Shipping Agent'),
    );
    act(() => agent?.click());
    expect(onOpenSubagent).toHaveBeenCalledWith(shippingAgent);

    act(() => root.unmount());
    container.remove();
  });

  it('gates both linked-agent and activity detail buttons until ready', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenSubagent = vi.fn();
    const render = (subagentSessionReady: boolean) => {
      const agent: ACPToolCall = {
        callId: 'ship-agent',
        toolName: 'Agent',
        title: 'Shipping Agent',
        status: 'in_progress',
        args: { todo_id: 'ship' },
        subagentSessionReady,
      };
      act(() =>
        root.render(
          <I18nProvider language="zh-CN">
            <SessionWorkflowInspector
              todos={[{ id: 'ship', content: 'Ship', status: 'in_progress' }]}
              tools={[agent]}
              tasks={[
                {
                  kind: 'agent',
                  id: 'ship-task',
                  label: 'Shipping Agent',
                  description: 'Ship',
                  status: 'running',
                  startTime: 1,
                  runtimeMs: 1000,
                  isBackgrounded: false,
                  toolUseId: 'ship-agent',
                },
              ]}
              artifacts={[]}
              onSelectedTodoIdChange={vi.fn()}
              onExpandGraph={vi.fn()}
              onOpenSubagent={onOpenSubagent}
            />
          </I18nProvider>,
        ),
      );
    };
    try {
      render(false);
      const buttons = [
        ...container.querySelectorAll<HTMLButtonElement>(
          'button[title="创建中"]',
        ),
      ];
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        button.focus();
        expect(document.activeElement).toBe(button);
        act(() => button.click());
      }
      expect(onOpenSubagent).not.toHaveBeenCalled();
      render(true);
      for (const button of buttons) {
        expect(button.hasAttribute('aria-disabled')).toBe(false);
        expect(button.title).not.toBe('创建中');
        act(() => button.click());
      }
      expect(onOpenSubagent).toHaveBeenCalledTimes(2);
      expect(onOpenSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          callId: 'ship-agent',
          subagentSessionReady: true,
        }),
      );
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  // R11-2: same input as the overview strip's transcript-only case — one
  // in_progress Agent tool call, no live daemon tasks. The strip reports
  // "Active agents: 1" via the executionStatus fallback; the summary here
  // must not contradict it with a live-only count of 0.
  it('counts transcript-only agents the same as the overview strip', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'build', content: 'Build', status: 'in_progress' },
    ];
    const tools: ACPToolCall[] = [
      {
        callId: 'build-agent',
        toolName: 'Agent',
        title: 'Build Agent',
        status: 'in_progress',
        args: { todo_id: 'build' },
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={tools}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('1 active Agent');

    act(() => root.unmount());
    container.remove();
  });

  it('selects the referenced step from a dependency, by number and title', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectedTodoIdChange = vi.fn();
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['prepare'],
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="ship"
            onSelectedTodoIdChange={onSelectedTodoIdChange}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const upstream = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-dependency-prepare"]',
    );
    // The reference reads as the step it points at — the step number the list
    // and graph both show, plus its title — not the bare `prepare` id.
    expect(upstream).toBeTruthy();
    expect(upstream?.textContent).toContain('1');
    expect(upstream?.textContent).toContain('Prepare inputs');
    // The host keyboard handlers isolate plan controls through this marker
    // (TasksStatusMessage/ToolApproval early-return on it), so these
    // controls must carry it like the graph's own buttons do.
    expect(upstream?.hasAttribute('data-plan-interactive')).toBe(true);

    onSelectedTodoIdChange.mockClear();
    act(() => upstream?.click());
    expect(onSelectedTodoIdChange).toHaveBeenCalledWith('prepare');

    // Downstream too: the two directions render through the same helper but
    // read from different sources (`blockedBy` vs the projection's
    // `dependentsByTodo`), so covering one does not cover the other.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="prepare"
            onSelectedTodoIdChange={onSelectedTodoIdChange}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const downstream = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-dependency-ship"]',
    );
    expect(downstream?.textContent).toContain('2');
    expect(downstream?.textContent).toContain('Ship result');
    expect(downstream?.hasAttribute('data-plan-interactive')).toBe(true);
    onSelectedTodoIdChange.mockClear();
    act(() => downstream?.click());
    expect(onSelectedTodoIdChange).toHaveBeenCalledWith('ship');

    act(() => root.unmount());
    container.remove();
  });

  it('dedups a repeated dependency id in the upstream list', () => {
    // blockedBy is model-authored and can repeat an id; without the dedup
    // the list rendered two links sharing one key.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['prepare', 'prepare'],
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="ship"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelectorAll('[data-testid="workflow-dependency-prepare"]'),
    ).toHaveLength(1);

    act(() => root.unmount());
    container.remove();
  });

  it('drops a self-reference from the upstream list', () => {
    // The projection's dependentsByTodo builder skips self-blocks
    // (session-workflow-model.ts), and the DAG draws no edge for them; the
    // inspector's upstream filter must apply the same rule, or a todo
    // naming itself in blockedBy renders a chip that only re-selects the
    // already-selected step.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['ship', 'prepare'],
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="ship"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-dependency-ship"]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-testid="workflow-dependency-prepare"]'),
    ).toHaveLength(1);

    act(() => root.unmount());
    container.remove();
  });

  it('keeps every activity row reachable past the preview cap', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'build', content: 'Build', status: 'in_progress' },
    ];
    const tools: ACPToolCall[] = Array.from({ length: 8 }, (_, index) => ({
      callId: `agent-${index}`,
      toolName: 'Agent',
      title: `Agent ${index}`,
      status: 'completed' as const,
      args: { todo_id: 'build' },
    }));
    const tasks = tools.map((tool, index) => ({
      kind: 'agent' as const,
      id: `task-${index}`,
      label: `Agent ${index}`,
      description: `Ran step ${index}`,
      status: 'completed' as const,
      startTime: 1_000 + index,
      endTime: 2_000 + index,
      runtimeMs: 1_000,
      isBackgrounded: true,
      toolUseId: tool.callId,
    }));

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={tools}
            tasks={tasks}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const activityList = () =>
      Array.from(container.querySelectorAll('button')).filter((button) =>
        /^\d{1,2}:\d{2}/.test(button.textContent?.trim() ?? ''),
      );
    const beforeExpand = activityList().length;
    const showAll = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-activity-show-all"]',
    );
    // The count beside the list reports the true total, so the cap has to be
    // an invitation rather than a silent truncation.
    expect(beforeExpand).toBe(6);
    expect(showAll?.textContent).toContain('8');
    // Same host-keyboard isolation as the dependency links above.
    expect(showAll?.hasAttribute('data-plan-interactive')).toBe(true);

    act(() => showAll?.click());
    expect(activityList().length).toBe(8);
    expect(
      container.querySelector('[data-testid="workflow-activity-show-all"]'),
    ).toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  it('shows a workspace deliverable by filename and keeps a link title', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={[
              {
                id: 'prepare',
                content: 'Prepare inputs',
                status: 'completed',
              },
            ]}
            tools={[]}
            tasks={[]}
            artifacts={
              [
                {
                  id: 'pptx',
                  kind: 'document',
                  status: 'available',
                  title: 'artifact_test 节点创建报告 PPT',
                  workspacePath: 'artifact_test_节点创建报告.pptx',
                },
                {
                  id: 'link',
                  kind: 'link',
                  status: 'available',
                  title: 'Table details',
                },
              ] as DaemonSessionArtifact[]
            }
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('artifact_test_节点创建报告.pptx');
    expect(container.textContent).not.toContain(
      'artifact_test 节点创建报告 PPT',
    );
    expect(container.textContent).toContain('Table details');

    act(() => root.unmount());
    container.remove();
  });

  it('renders Goal controls, pendingAction confirm, stage summary, and stage deliverables when goalContext is present', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onPause = vi.fn();
    const onConfirmContinue = vi.fn();
    const onOpenArtifact = vi.fn();
    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Investigate failure',
        description: 'Collect logs and isolate root cause',
        status: 'completed',
        blocks: ['2'],
        blockedBy: [],
        summary: 'Root cause isolated to retry backoff overflow.',
        artifactIds: ['art-rca'],
      },
      {
        id: '2',
        subject: 'Apply production patch',
        description: 'Patch retry backoff and roll out',
        status: 'in_progress',
        blocks: [],
        blockedBy: ['1'],
        artifactIds: ['art-diff'],
        pendingAction: 'Approve rollout to production cluster',
      },
    ]);
    const goalSnapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'Stabilize payment retries',
        status: 'active',
        evidenceCursor: { recordId: null },
        turnCount: 2,
        activeTimeMs: 30_000,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
    };
    const artifacts = [
      {
        id: 'art-rca',
        kind: 'document',
        status: 'available',
        title: 'Root Cause Analysis',
        workspacePath: 'rca.md',
      },
      {
        id: 'art-diff',
        kind: 'document',
        status: 'available',
        title: 'Rollout Plan',
        workspacePath: 'rollout-plan.md',
      },
    ] as DaemonSessionArtifact[];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: goalSnapshot,
              onPause,
              onResume: vi.fn(),
              onConfirmContinue,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-goal-status"]')
        ?.textContent,
    ).toBe('In progress');
    expect(container.textContent).toContain('Stabilize payment retries');

    const pauseBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-pause"]',
    );
    expect(pauseBtn).toBeTruthy();
    act(() => pauseBtn?.click());
    expect(onPause).toHaveBeenCalledOnce();

    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-confirm-continue-2"]',
    );
    expect(confirmBtn).toBeTruthy();
    expect(container.textContent).toContain(
      'Approve rollout to production cluster',
    );
    act(() => confirmBtn?.click());
    expect(onConfirmContinue).toHaveBeenCalledWith(
      '2',
      'Approve rollout to production cluster',
    );

    // Stage 2 has no summary yet, so it falls back to description and lists its stage-scoped deliverable.
    expect(
      container.querySelector('[data-testid="workflow-stage-summary"]')
        ?.textContent,
    ).toContain('Patch retry backoff and roll out');
    const stageDeliverables = container.querySelector(
      '[data-testid="workflow-stage-deliverables"]',
    );
    expect(stageDeliverables?.textContent).toContain('rollout-plan.md');
    expect(stageDeliverables?.textContent).not.toContain('rca.md');

    const stageArtifactBtn = stageDeliverables?.querySelector('button');
    act(() => stageArtifactBtn?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('art-diff');

    // Selecting stage 1 shows its summary and its own deliverable.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={artifacts}
            selectedTodoId="1"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: goalSnapshot,
              onPause,
              onResume: vi.fn(),
              onConfirmContinue,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="workflow-stage-summary"]')
        ?.textContent,
    ).toContain('Root cause isolated to retry backoff overflow.');
    expect(
      container.querySelector('[data-testid="workflow-stage-deliverables"]')
        ?.textContent,
    ).toContain('rca.md');

    act(() => root.unmount());
    container.remove();
  });

  it('replaces zero-value agent noise with a clean completion summary when all Goal stages finish', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Research',
        description: 'Done',
        status: 'completed',
        blocks: [],
        blockedBy: [],
        summary: 'Research finished',
      },
      {
        id: '2',
        subject: 'Deliver report',
        description: 'Done',
        status: 'completed',
        blocks: [],
        blockedBy: ['1'],
        summary: 'Report published',
        artifactIds: ['art-1'],
      },
    ]);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={[
              {
                id: 'art-1',
                kind: 'document',
                status: 'available',
                title: 'Final Report',
                workspacePath: 'report.md',
              } as DaemonSessionArtifact,
            ]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 2,
                  objective: 'Publish quarterly report',
                  status: 'complete',
                  evidenceCursor: { recordId: null },
                  turnCount: 4,
                  activeTimeMs: 90_000,
                  createdAt: 1_000,
                  updatedAt: 5_000,
                },
              },
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-goal-completed-summary"]')
        ?.textContent,
    ).toContain('2 stages completed · 1 deliverable');
    expect(container.textContent).not.toContain('0 active Agents');
    expect(container.textContent).not.toContain('0 need attention');

    act(() => root.unmount());
    container.remove();
  });

  it('renders Goal objective and resume control when no stages exist yet', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onResume = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={[]}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-2',
                  revision: 1,
                  objective: 'Migrate legacy jobs',
                  status: 'paused',
                  evidenceCursor: { recordId: null },
                  turnCount: 1,
                  activeTimeMs: 5_000,
                  createdAt: 1_000,
                  updatedAt: 2_000,
                },
              },
              onResume,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-inspector-goal-empty"]'),
    ).toBeTruthy();
    expect(container.textContent).toContain('Migrate legacy jobs');
    expect(
      container.querySelector('[data-testid="workflow-goal-status"]')
        ?.textContent,
    ).toBe('Paused');
    const resumeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-resume"]',
    );
    expect(resumeBtn).toBeTruthy();
    act(() => resumeBtn?.click());
    expect(onResume).toHaveBeenCalledOnce();

    act(() => root.unmount());
    container.remove();
  });

  it('shows Needs attention instead of Completed when a completed stage still carries pendingAction on an incomplete Goal', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onConfirmContinue = vi.fn();
    const onOpenArtifact = vi.fn();
    const adapted = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Analyze codebase',
          description: 'Produce overview',
          status: 'completed',
          blocks: ['2'],
          blockedBy: [],
          summary: 'Overview written.',
          artifactIds: ['7a4a3d7638d25c93', 'overview.md'],
        },
        {
          id: '2',
          subject: 'Draft migration plan',
          description: 'Wait for review',
          status: 'completed',
          blocks: [],
          blockedBy: [],
          summary: 'Plan ready for review.',
          artifactIds: ['plan.md'],
          pendingAction: 'Review plan.md and confirm to continue',
        },
      ],
      { goalStatus: 'blocked' },
    );
    const artifacts = [
      {
        id: '7a4a3d7638d25c93',
        kind: 'document',
        status: 'available',
        title: 'Overview',
        workspacePath: 'overview.md',
      },
      {
        id: 'art-plan',
        kind: 'document',
        status: 'available',
        title: 'Migration Plan',
        workspacePath: 'plan.md',
      },
    ] as DaemonSessionArtifact[];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-blocked',
                  revision: 2,
                  objective: 'Ship migration safely',
                  status: 'blocked',
                  evidenceCursor: { recordId: null },
                  turnCount: 3,
                  activeTimeMs: 12_000,
                  createdAt: 1_000,
                  updatedAt: 2_000,
                },
              },
              onConfirmContinue,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    // Must not render the green completion-only summary while attention is pending.
    expect(
      container.querySelector(
        '[data-testid="workflow-goal-completed-summary"]',
      ),
    ).toBeNull();
    expect(container.textContent).toContain('Needs attention');
    expect(container.textContent).toContain(
      'Review plan.md and confirm to continue',
    );

    // Quick deliverable chip inside Attention opens the filename-matched artifact.
    const attentionChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-attention-deliverables-2"] button',
    );
    expect(attentionChip?.textContent).toContain('plan.md');
    act(() => attentionChip?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('art-plan');

    // Confirm & Continue works on completed stage with pendingAction.
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-confirm-continue-2"]',
    );
    expect(confirmBtn).toBeTruthy();
    act(() => confirmBtn?.click());
    expect(onConfirmContinue).toHaveBeenCalledWith(
      '2',
      'Review plan.md and confirm to continue',
    );

    // Bidirectional synthesis connected stage 2's upstream dependency to stage 1.
    expect(
      container.querySelector('[data-testid="workflow-dependency-1"]'),
    ).toBeTruthy();

    act(() => root.unmount());
    container.remove();
  });

  it('supports AGY-style Overview/Log/Graph/Members tabs, clamped objective toggle, log filtering, and timeline scrubbing', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenArtifact = vi.fn();
    const onOpenSubagent = vi.fn();
    const stages = [
      {
        id: '1',
        subject: 'Audit repository',
        description: 'Inspect layout',
        status: 'completed' as const,
        blocks: ['2'],
        blockedBy: [],
        summary: 'Audit complete',
        artifactIds: ['overview.md'],
      },
      {
        id: '2',
        subject: 'Ship migration',
        description: 'Implement updates across services',
        status: 'in_progress' as const,
        blocks: [],
        blockedBy: ['1'],
      },
    ];
    const adapted = adaptGoalStages(stages, { goalStatus: 'active' });
    const workerAgent: ACPToolCall = {
      callId: 'agent-run-1',
      toolName: 'Agent',
      title: 'Migration Worker',
      status: 'in_progress',
      args: { todo_id: '2', subagent_type: 'worker' },
    };
    const tasks = [
      {
        kind: 'agent' as const,
        id: 'task-worker-1',
        label: 'Migration Worker',
        description: 'Patching endpoints',
        status: 'running' as const,
        startTime: 1_000,
        runtimeMs: 4_000,
        isBackgrounded: true,
        toolUseId: 'agent-run-1',
      },
    ];
    const artifacts = [
      {
        id: 'art-overview',
        kind: 'document',
        status: 'available',
        title: '目录概览 overview.md',
        updatedAt: '2026-12-23T06:00:00.000Z',
      },
    ] as DaemonSessionArtifact[];
    const longObjective =
      'Audit the full service repository, prepare an architecture overview, coordinate staged rollout across all microservices, and verify post-deploy SLO health.';

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[workerAgent]}
            tasks={tasks}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={onOpenSubagent}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-tabs',
                  revision: 1,
                  objective: longObjective,
                  status: 'active',
                  evidenceCursor: { recordId: null },
                  turnCount: 2,
                  activeTimeMs: 10_000,
                  createdAt: 1_000,
                  updatedAt: 2_000,
                },
              },
              stageDetails: adapted.stageDetails,
              stages,
              messages: [],
            }}
          />
        </I18nProvider>,
      );
    });

    // Overview tab: clamped objective toggle + Running spotlight card.
    expect(
      container.querySelector('[data-testid="workflow-panel-overview"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="workflow-spotlight-running"]'),
    ).toBeTruthy();
    const objectiveToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-objective-toggle"]',
    );
    expect(objectiveToggle?.textContent).toBe('Show full');
    act(() => objectiveToggle?.click());
    expect(objectiveToggle?.textContent).toBe('Collapse');

    // Log tab: chronological entries + search filter + clickable artifact jump.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="workflow-tab-log"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-panel-log"]'),
    ).toBeTruthy();
    expect(container.textContent).toContain('Audit repository');
    expect(container.textContent).toContain('overview.md');

    const artifactLogBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid^="workflow-log-entry-"]',
      ),
    ).find((button) => button.textContent?.includes('overview.md'));
    act(() => artifactLogBtn?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('art-overview');

    // Graph tab: timeline scrubber rewinds to frame 1 and jumps back to Live.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="workflow-tab-graph"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-panel-graph"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="workflow-timeline-readout"]')
        ?.textContent,
    ).toContain('Live');
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-timeline-first"]',
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-timeline-readout"]')
        ?.textContent,
    ).toContain('1 /');
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-timeline-live"]',
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-timeline-readout"]')
        ?.textContent,
    ).toContain('Live');

    // Members tab: grouped WORKING list opens linked subagent.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-tab-members"]',
        )
        ?.click();
    });
    const workingGroup = container.querySelector(
      '[data-testid="workflow-members-working"]',
    );
    expect(workingGroup?.textContent).toContain('Migration Worker');
    act(() => workingGroup?.querySelector('button')?.click());
    expect(onOpenSubagent).toHaveBeenCalledWith(workerAgent);

    act(() => root.unmount());
    container.remove();
  });

  it('shows running status, hides Continue execution, and suppresses blocked banner when turn is running or acknowledged', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const adapted = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Analyze repository',
          description: 'Done',
          status: 'completed',
          blocks: [],
          blockedBy: [],
        },
      ],
      { goalStatus: 'blocked' },
    );
    const blockedSnapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-blocked',
        revision: 2,
        objective: 'Ship migration',
        status: 'blocked',
        lastReason: 'Need approval before rollout',
        evidenceCursor: { recordId: null },
        turnCount: 2,
        activeTimeMs: 10_000,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
    };

    // Active turn overrides stale Paused/Blocked header and suppresses blocked banner + Resume button.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: blockedSnapshot,
              isTurnRunning: true,
              onResume: vi.fn(),
              onConfirmContinue: vi.fn(),
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    const statusBadge = container.querySelector(
      '[data-testid="workflow-goal-status"]',
    );
    expect(statusBadge?.textContent).toBe('In progress');
    expect(statusBadge?.getAttribute('data-status')).toBe('running');
    expect(
      container.querySelector('[data-testid="workflow-goal-resume"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-spotlight-attention"]'),
    ).toBeNull();

    // Acknowledged blocked banner remains suppressed when turn settles.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: blockedSnapshot,
              isTurnRunning: false,
              blockedBannerAcknowledged: true,
              onResume: vi.fn(),
              onConfirmContinue: vi.fn(),
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="workflow-goal-attention"]'),
    ).toBeNull();

    act(() => root.unmount());
    container.remove();
  });
});
