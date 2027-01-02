// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionAgentTaskStatus } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { ServiceAvailabilityContext } from '../../utils/service-availability';

const {
  connection,
  messages,
  workspaceClient,
  workspaceActions,
  sessionArtifactsState,
  registrationActions,
  latestMessageListProps,
} = vi.hoisted(() => ({
  connection: {
    status: 'connected',
    sessionId: 'subagent-session',
    workspaceCwd: '/work/project',
    loadingTranscript: false,
    catchingUp: false,
    capabilities: undefined,
  },
  messages: [
    {
      id: 'tools-1',
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          toolName: 'agent',
          title: 'agent: investigate',
          status: 'completed',
          args: { description: 'Investigate failure' },
        },
      ],
    },
  ] as Message[],
  workspaceClient: {
    sessionStatus: vi.fn().mockResolvedValue({}),
    workspaceByCwd: vi.fn(),
    resolveSubagentSession: vi.fn(),
    cancelSubagentSession: vi.fn(),
  },
  workspaceActions: {
    readFile: vi.fn(),
    stat: vi.fn().mockResolvedValue({ type: 'file' }),
  },
  sessionArtifactsState: {
    artifacts: [] as unknown[],
    hydrated: false,
    refresh: async () => {},
  },
  registrationActions: {
    addArtifact: vi.fn(async () => ({})),
    getTasks: vi.fn(async () => ({
      sessionId: 'subagent-session',
      tasks: [],
    })),
  },
  latestMessageListProps: {
    current: undefined as Record<string, unknown> | undefined,
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  useConnection: () => connection,
  useActions: () => registrationActions,
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
  useWorkspace: () => ({
    client: workspaceClient,
    status: 'connected',
    capabilities: { features: [] },
  }),
  useWorkspaceActions: () => workspaceActions,
}));

vi.mock('../../hooks/useMessages', () => ({
  useMessagesFromBlocks: () => messages,
}));

vi.mock('../../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({
    blocks: [{ id: 'frame-block' }],
  }),
}));

vi.mock('../../hooks/useSessionArtifacts', () => ({
  useSessionArtifacts: () => sessionArtifactsState,
}));

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return { CompactModeContext: createContext(false) };
});

vi.mock('../MessageList', () => ({
  MessageList: (props: Record<string, unknown>) => {
    latestMessageListProps.current = props;
    return <div data-testid="subagent-transcript" />;
  },
}));

const { SubagentDetail } = await import('./SubagentDetail');
const { SubagentDetailHostProvider } = await import('./SubagentOverviewBar');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeRootTool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'agent-1',
    toolName: 'agent',
    title: 'agent: investigate',
    status: 'in_progress',
    startTime: 10_000,
    args: { description: 'Investigate failure' },
    rawOutput: {
      type: 'task_execution',
      executionSummary: {
        inputTokens: 9_100,
        outputTokens: 2_100,
        cachedTokens: 1_200,
        totalTokens: 11_200,
        totalToolCalls: 4,
        totalDurationMs: 12_000,
      },
    },
    ...overrides,
  };
}

function makeAgentTask(
  overrides: Partial<DaemonSessionAgentTaskStatus> = {},
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'task-paused',
    label: 'Explore',
    description: 'Investigate failure',
    status: 'paused',
    startTime: 10_000,
    runtimeMs: 90_000,
    isBackgrounded: false,
    depth: 1,
    parentName: 'Architect',
    stats: {
      totalTokens: 12_400,
      toolUses: 3,
      durationMs: 90_000,
    },
    resumeBlockedReason: 'Approval policy requires manual review',
    toolUseId: 'different-tool-use-id',
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  workspaceClient.resolveSubagentSession.mockReset();
});

function createAvailabilityController(initial: 'available' | 'unavailable') {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    assertAvailable: () => {},
    getGeneration: () => 0,
    reportFailure: () => {},
    set: (next: 'available' | 'unavailable') => {
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

async function renderDetail(options: {
  autoApproval?: ACPToolCall['autoApproval'];
  rootStatus?: ACPToolCall['status'];
  hostSessionId?: string;
  agentTasks?: DaemonSessionAgentTaskStatus[];
  onLocateToolCall?: (toolCallId: string, parentSessionId: string) => void;
  onCancelAgentTask?: (taskId: string) => Promise<void>;
  availability?: ReturnType<typeof createAvailabilityController>;
}) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <ServiceAvailabilityContext.Provider value={options.availability}>
          <SubagentDetailHostProvider
            value={{
              sessionId: options.hostSessionId ?? 'parent-session',
              agentTasks: options.agentTasks ?? [],
              onLocateToolCall: options.onLocateToolCall,
              onCancelAgentTask: options.onCancelAgentTask,
            }}
          >
            <SubagentDetail
              sessionId="parent-session"
              rootToolCallId="agent-1"
              initialRootTool={makeRootTool({
                autoApproval: options.autoApproval,
                ...(options.rootStatus !== undefined
                  ? { status: options.rootStatus }
                  : {}),
              })}
              workspaceCwd="/work/project"
            />
          </SubagentDetailHostProvider>
        </ServiceAvailabilityContext.Provider>
      </I18nProvider>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container!;
}

describe('SubagentDetail overview host integration', () => {
  it('shows the root launch review independently of the child transcript', async () => {
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent.cGFyZW50.task-1',
      taskId: 'task-1',
      status: 'running',
      title: 'Explore',
    });
    const view = await renderDetail({
      autoApproval: {
        id: '00000000-0000-4000-8000-000000000001',
        source: 'fallback',
        result: 'fallback',
        stages: [],
      },
    });
    const details = view.querySelector('details')!;
    const summary = details.querySelector('summary')!;
    expect(summary.textContent).toBe('Auto approval');
    expect(details.open).toBe(false);
    act(() => summary.click());
    expect(details.open).toBe(true);
    expect(
      details.querySelector('[data-testid="auto-approval-details"]')
        ?.textContent,
    ).toContain('Manual fallback');
  });

  it('omits a stale reviewing root approval on a finished subagent detail', async () => {
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent.cGFyZW50.task-1',
      taskId: 'task-1',
      status: 'completed',
      title: 'Explore',
    });
    vi.useFakeTimers();
    vi.setSystemTime(2000);
    try {
      const view = await renderDetail({
        rootStatus: 'completed',
        autoApproval: {
          id: '00000000-0000-4000-8000-000000000002',
          source: 'classifier',
          result: 'reviewing',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'running',
              startedAt: 0,
            },
          ],
        },
      });
      expect(view.querySelector('details')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a reviewing root approval on an active subagent detail after the delay', async () => {
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent.cGFyZW50.task-1',
      taskId: 'task-1',
      status: 'running',
      title: 'Explore',
    });
    vi.useFakeTimers();
    vi.setSystemTime(2000);
    try {
      const view = await renderDetail({
        autoApproval: {
          id: '00000000-0000-4000-8000-000000000003',
          source: 'classifier',
          result: 'reviewing',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'running',
              startedAt: 0,
            },
          ],
        },
      });
      const details = view.querySelector('details')!;
      expect(details).not.toBeNull();
      expect(details.querySelector('summary')?.textContent).toBe(
        'Auto approval',
      );
      expect(
        details.querySelector('[data-testid="auto-approval-details"]')
          ?.textContent,
      ).toContain('Reviewing');
    } finally {
      vi.useRealTimers();
    }
  });

  it('derives paused status and metrics from the host task using resolution.taskId, and hides Locate when the host session differs', async () => {
    const pausedTask = makeAgentTask();
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent.cGFyZW50.task-paused',
      taskId: 'task-paused',
      status: 'running',
      title: 'Explore',
    });
    const onLocate = vi.fn();
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const view = await renderDetail({
      hostSessionId: 'parent-session',
      agentTasks: [pausedTask],
      onLocateToolCall: onLocate,
      onCancelAgentTask: onCancel,
    });

    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]')
        ?.textContent,
    ).toContain('Approval policy requires manual review');
    expect(
      view.querySelector('[data-testid="subagent-abandon-button"]'),
    ).not.toBeNull();
    expect(view.textContent?.toLowerCase()).toContain('paused');
    expect(
      view.querySelector('[data-testid="subagent-metric-tools"]')?.textContent,
    ).toContain('3 tool calls');
    expect(
      view.querySelector('[data-testid="subagent-metric-tokens"]')?.textContent,
    ).toContain('in 9.1k · out 2.1k · cache 1.2k');
    expect(
      view.querySelector('[data-testid="subagent-metric-nesting"]')
        ?.textContent,
    ).toContain('Architect');
    const locateBtn = view.querySelector<HTMLButtonElement>(
      '[data-testid="subagent-locate-in-chat"]',
    )!;
    expect(locateBtn).not.toBeNull();
    act(() => locateBtn.click());
    expect(onLocate).toHaveBeenCalledWith('agent-1', 'parent-session');

    // A host bound to a different session must not advertise a dead Locate action.
    const viewElsewhere = await renderDetail({
      hostSessionId: 'other-session',
      agentTasks: [pausedTask],
      onLocateToolCall: onLocate,
      onCancelAgentTask: onCancel,
    });
    expect(
      viewElsewhere.querySelector('[data-testid="subagent-locate-in-chat"]'),
    ).toBeNull();
    expect(
      viewElsewhere.querySelector('[data-testid="subagent-paused-callout"]'),
    ).toBeNull();
    expect(
      viewElsewhere.querySelector('[data-testid="subagent-abandon-button"]'),
    ).toBeNull();
    expect(
      viewElsewhere.querySelector('[data-testid="subagent-metric-tools"]')
        ?.textContent,
    ).toContain('4 tool calls');
    expect(
      viewElsewhere.querySelector('[data-testid="subagent-metric-tokens"]')
        ?.textContent,
    ).toContain('11.2k');
  });

  it('re-observes the paused task after Abandon and clears the paused callout and button', async () => {
    const pausedTask = makeAgentTask();
    const onCancelAgentTask = vi.fn().mockResolvedValue(undefined);
    workspaceClient.resolveSubagentSession
      .mockResolvedValueOnce({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'running',
        title: 'Explore',
      })
      .mockResolvedValue({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'cancelled',
        title: 'Explore',
      });

    const view = await renderDetail({
      agentTasks: [pausedTask],
      onCancelAgentTask,
    });
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).not.toBeNull();

    await act(async () => {
      view
        .querySelector<HTMLButtonElement>(
          '[data-testid="subagent-abandon-button"]',
        )!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCancelAgentTask).toHaveBeenCalledWith('task-paused');

    await renderDetail({
      agentTasks: [],
      onCancelAgentTask,
    });
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).toBeNull();
    expect(
      view.querySelector('[data-testid="subagent-abandon-button"]'),
    ).toBeNull();
    expect(
      workspaceClient.resolveSubagentSession.mock.calls.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('re-observes resolution when a host task status changes externally', async () => {
    const pausedTask = makeAgentTask();
    workspaceClient.resolveSubagentSession
      .mockResolvedValueOnce({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'paused',
        title: 'Explore',
      })
      .mockResolvedValue({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'running',
        title: 'Explore',
      });

    const view = await renderDetail({ agentTasks: [pausedTask] });
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).not.toBeNull();

    const runningTask = makeAgentTask({
      status: 'running',
      resumeBlockedReason: undefined,
    });
    await renderDetail({ agentTasks: [runningTask] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).toBeNull();
    expect(
      workspaceClient.resolveSubagentSession.mock.calls.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('defers a host-task refresh requested during an availability gap until recovery', async () => {
    const availability = createAvailabilityController('available');
    const pausedTask = makeAgentTask();
    workspaceClient.resolveSubagentSession
      .mockResolvedValueOnce({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'paused',
        title: 'Explore',
      })
      .mockResolvedValue({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'running',
        title: 'Explore',
      });

    const view = await renderDetail({ agentTasks: [pausedTask], availability });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(1);
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).not.toBeNull();

    act(() => availability.set('unavailable'));
    const runningTask = makeAgentTask({
      status: 'running',
      resumeBlockedReason: undefined,
    });
    await renderDetail({ agentTasks: [runningTask], availability });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(1);
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).not.toBeNull();

    await act(async () => {
      availability.set('available');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).toBeNull();
  });

  it('queues a follow-up resolve when host task status changes while a resolve is already in flight', async () => {
    const pausedTask = makeAgentTask();
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    workspaceClient.resolveSubagentSession
      .mockResolvedValueOnce({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'paused',
        title: 'Explore',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const view = await renderDetail({ agentTasks: [pausedTask] });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(1);

    // First transition kicks off an in-flight resolve (call #2).
    const runningTask = makeAgentTask({
      status: 'running',
      resumeBlockedReason: undefined,
    });
    await renderDetail({ agentTasks: [runningTask] });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);

    // A second transition arrives while call #2 is still in flight; it must queue call #3.
    const completedTask = makeAgentTask({
      status: 'completed',
      resumeBlockedReason: undefined,
    });
    await renderDetail({ agentTasks: [completedTask] });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveFirst({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'running',
        title: 'Explore',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveSecond({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'completed',
        title: 'Explore',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      view.querySelector('[data-testid="subagent-paused-callout"]'),
    ).toBeNull();
  });

  it('refreshes resolution immediately when Abandon hits a benign not_running race', async () => {
    const pausedTask = makeAgentTask();
    const onCancelAgentTask = vi
      .fn()
      .mockRejectedValueOnce(new Error('not_running'));
    workspaceClient.resolveSubagentSession
      .mockResolvedValueOnce({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'paused',
        title: 'Explore',
      })
      .mockResolvedValue({
        sessionId: 'subagent.cGFyZW50.task-paused',
        taskId: 'task-paused',
        status: 'cancelled',
        title: 'Explore',
      });

    const view = await renderDetail({
      agentTasks: [pausedTask],
      onCancelAgentTask,
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      view
        .querySelector<HTMLButtonElement>(
          '[data-testid="subagent-abandon-button"]',
        )!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);
    expect(
      view.querySelector('[data-testid="subagent-abandon-error"]'),
    ).toBeNull();
  });
});
