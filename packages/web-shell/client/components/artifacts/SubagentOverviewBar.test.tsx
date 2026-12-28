// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getByRole } from '@testing-library/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionAgentTaskStatus } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  SubagentOverviewBar,
  findAgentTaskForSubagent,
  locateToolCallInMessages,
  useSubagentDetailHostValue,
} from './SubagentOverviewBar';

function makeRootTool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'agent-call-1',
    toolName: 'agent',
    title: 'Explore codebase',
    status: 'in_progress',
    startTime: 10_000,
    args: { description: 'Explore codebase' },
    rawOutput: {},
    ...overrides,
  };
}

function makeAgentTask(
  overrides: Partial<DaemonSessionAgentTaskStatus> = {},
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'subagent-1',
    label: 'Explore',
    description: 'Explore codebase',
    status: 'running',
    startTime: 10_000,
    runtimeMs: 0,
    isBackgrounded: false,
    depth: 1,
    parentName: 'Architect',
    stats: {
      totalTokens: 12_400,
      toolUses: 7,
      durationMs: 42_000,
    },
    recentActivities: [
      {
        name: 'grep_search',
        description: 'Searching ToolGroup usages',
        at: 20_000,
      },
    ],
    toolUseId: 'agent-call-1',
    ...overrides,
  };
}

describe('SubagentOverviewBar', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function mount(ui: React.ReactElement, language: WebShellLanguage = 'en') {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(<I18nProvider language={language}>{ui}</I18nProvider>);
    });
  }

  it('renders live elapsed timer, tool count, token breakdown, nesting, [blocking], activity hint, and locate button', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000 + 65_000);
    const onLocate = vi.fn();

    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool()}
        agentTask={makeAgentTask()}
        effectiveStatus="running"
        resolutionMetrics={{
          inputTokens: 9_100,
          outputTokens: 2_100,
          cachedTokens: 1_200,
        }}
        onLocateInTranscript={onLocate}
      />,
    );

    expect(
      container!.querySelector('[data-testid="subagent-blocking-badge"]')
        ?.textContent,
    ).toBe('[blocking]');
    expect(
      getByRole(container!, 'img', { name: 'Blocking the active turn' })
        .textContent,
    ).toBe('[blocking]');
    expect(
      container!.querySelector('[data-testid="subagent-metric-duration"]')
        ?.textContent,
    ).toBe('1m 5s');
    expect(
      container!.querySelector('[data-testid="subagent-metric-tools"]')
        ?.textContent,
    ).toBe('7 tool calls');
    expect(
      container!.querySelector('[data-testid="subagent-metric-tokens"]')
        ?.textContent,
    ).toContain('in 9.1k · out 2.1k · cache 1.2k');
    expect(
      container!.querySelector('[data-testid="subagent-metric-nesting"]')
        ?.textContent,
    ).toContain('Architect');
    expect(
      container!.querySelector('[data-testid="subagent-activity-hint"]')
        ?.textContent,
    ).toContain('grep_search: Searching ToolGroup usages');

    // Timer advances live while running.
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(
      container!.querySelector('[data-testid="subagent-metric-duration"]')
        ?.textContent,
    ).toBe('1m 10s');

    const locateBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="subagent-locate-in-chat"]',
    )!;
    act(() => locateBtn.click());
    expect(onLocate).toHaveBeenCalledOnce();
  });

  it('renders paused resumeBlockedReason callout, invokes Abandon, and reports abandon failures', async () => {
    const onAbandon = vi.fn().mockRejectedValueOnce(new Error('network down'));
    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool({ status: 'completed' })}
        agentTask={makeAgentTask({
          status: 'paused',
          runtimeMs: 90_000,
          resumeBlockedReason: 'Approval policy requires manual review',
        })}
        effectiveStatus="paused"
        onAbandon={onAbandon}
      />,
      'zh-CN',
    );

    const callout = container!.querySelector(
      '[data-testid="subagent-paused-callout"]',
    );
    expect(callout?.textContent).toContain(
      'Approval policy requires manual review',
    );
    expect(
      container!.querySelector('[data-testid="subagent-blocking-badge"]')
        ?.textContent,
    ).toBe('[阻塞中]');

    const abandonBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="subagent-abandon-button"]',
    )!;
    await act(async () => {
      abandonBtn.click();
      await Promise.resolve();
    });
    expect(onAbandon).toHaveBeenCalledOnce();
    expect(
      container!.querySelector('[data-testid="subagent-abandon-error"]')
        ?.textContent,
    ).toBe('network down');
  });

  it('derives token total and parts from executionSummary without double-counting cached tokens', () => {
    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool({
          status: 'completed',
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
        })}
        effectiveStatus="completed"
      />,
    );

    expect(
      container!.querySelector('[data-testid="subagent-metric-tokens"]')
        ?.textContent,
    ).toContain('11.2k tokens (in 9.1k · out 2.1k · cache 1.2k)');
    expect(
      container!.querySelector('[data-testid="subagent-metric-tools"]')
        ?.textContent,
    ).toBe('4 tool calls');
    expect(
      container!.querySelector('[data-testid="subagent-metric-duration"]')
        ?.textContent,
    ).toBe('12s');
  });

  it('derives token total from executionSummary parts without cached tokens when totalTokens is omitted', () => {
    const rootTool = makeRootTool({
      status: 'completed',
      rawOutput: {
        type: 'task_execution',
        executionSummary: {
          inputTokens: 9_100,
          outputTokens: 2_100,
          cachedTokens: 1_200,
          totalToolCalls: 4,
          totalDurationMs: 12_000,
        },
      },
    });
    mount(
      <SubagentOverviewBar rootTool={rootTool} effectiveStatus="completed" />,
    );
    expect(
      container!.querySelector('[data-testid="subagent-metric-tokens"]')
        ?.textContent,
    ).toContain('11.2k tokens (in 9.1k · out 2.1k · cache 1.2k)');
  });

  it('propagates the daemon refusal reason and refreshes on benign not_running from useSubagentDetailHostValue', async () => {
    const cancelTask = vi
      .fn()
      .mockResolvedValue({ cancelled: false, reason: 'not_running' });
    const setTasksRefresh = vi.fn();
    let host: ReturnType<typeof useSubagentDetailHostValue> | undefined;
    function Probe() {
      host = useSubagentDetailHostValue(
        [],
        'parent-session',
        () => [],
        { current: null },
        { request: () => {}, cancel: () => {} },
        { cancelTask },
        setTasksRefresh,
      );
      return null;
    }
    mount(<Probe />);
    await expect(host!.onCancelAgentTask!('task-1')).rejects.toThrow(
      'not_running',
    );
    expect(cancelTask).toHaveBeenCalledWith('task-1', 'agent');
    expect(setTasksRefresh).toHaveBeenCalledOnce();
  });

  it('ignores a stale abandon rejection after switching to another subagent task', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    const onAbandonFirst = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    const taskA = makeAgentTask({ id: 'task-a', status: 'paused' });
    const taskB = makeAgentTask({ id: 'task-b', status: 'paused' });
    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool({ callId: 'call-a' })}
        agentTask={taskA}
        effectiveStatus="paused"
        onAbandon={onAbandonFirst}
      />,
    );
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="subagent-abandon-button"]',
        )!
        .click();
    });
    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool({ callId: 'call-b' })}
        agentTask={taskB}
        effectiveStatus="paused"
        onAbandon={vi.fn()}
      />,
    );
    await act(async () => {
      rejectFirst(new Error('stale failure'));
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="subagent-abandon-error"]'),
    ).toBeNull();
  });

  it('matches agent tasks by toolUseId, direct task id, or subagent task id and locates tool calls in transcript messages', () => {
    const task = makeAgentTask({ id: 'task-9', toolUseId: 'call-9' });
    const noToolUseTask = makeAgentTask({
      id: 'task-no-call',
      toolUseId: undefined,
    });
    expect(findAgentTaskForSubagent([task], 'call-9')).toEqual(task);
    expect(findAgentTaskForSubagent([noToolUseTask], 'task-no-call')).toEqual(
      noToolUseTask,
    );
    expect(findAgentTaskForSubagent([task], 'other-call', 'task-9')).toEqual(
      task,
    );

    const messages: Message[] = [
      {
        id: 'msg-group-1',
        role: 'tool_group',
        tools: [makeRootTool({ callId: 'call-9' })],
      },
    ];
    const scrollToMessage = vi.fn().mockReturnValue(true);
    const request = vi.fn();
    const cancel = vi.fn();

    expect(
      locateToolCallInMessages(messages, 'call-9', scrollToMessage, {
        request,
        cancel,
      }),
    ).toBe(true);
    expect(request).toHaveBeenCalledWith('call-9');
    expect(scrollToMessage).toHaveBeenCalledWith('msg-group-1', 'call-9');
    expect(cancel).not.toHaveBeenCalled();

    // If scroll fails, cancel the reveal request.
    scrollToMessage.mockReturnValue(false);
    expect(
      locateToolCallInMessages(messages, 'call-9', scrollToMessage, {
        request,
        cancel,
      }),
    ).toBe(false);
    expect(cancel).toHaveBeenCalledWith('call-9');
  });

  it('escapes control and bidi characters in activity, nesting, paused reason, and abandon errors', async () => {
    const hostile = 'Inspect \x1b[31m \u202efile';
    const escaped = 'Inspect \\u001b[31m \\u202efile';

    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool()}
        agentTask={makeAgentTask({
          parentName: hostile,
          recentActivities: [
            { name: 'tool', description: hostile, at: 20_000 },
          ],
        })}
        effectiveStatus="running"
      />,
    );
    const hint = container!.querySelector(
      '[data-testid="subagent-activity-hint"]',
    );
    expect(hint?.textContent).toContain(`tool: ${escaped}`);
    expect(hint?.getAttribute('title')).toContain(`tool: ${escaped}`);
    expect(
      container!.querySelector('[data-testid="subagent-metric-nesting"]')
        ?.textContent,
    ).toContain(escaped);
    expect(container!.innerHTML).not.toContain('\x1b');
    expect(container!.innerHTML).not.toContain('\u202e');

    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool({ status: 'completed' })}
        agentTask={makeAgentTask({
          status: 'paused',
          resumeBlockedReason: hostile,
        })}
        effectiveStatus="paused"
        onAbandon={vi.fn().mockRejectedValueOnce(new Error(hostile))}
      />,
    );
    const callout = container!.querySelector(
      '[data-testid="subagent-paused-callout"]',
    );
    expect(callout?.textContent).toContain(escaped);
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="subagent-abandon-button"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="subagent-abandon-error"]')
        ?.textContent,
    ).toContain(escaped);
    expect(container!.innerHTML).not.toContain('\x1b');
    expect(container!.innerHTML).not.toContain('\u202e');
  });

  it('does not mark a background subagent without a host task as blocking', () => {
    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool({ rawOutput: { status: 'background' } })}
        effectiveStatus="running"
      />,
    );
    expect(
      container!.querySelector('[data-testid="subagent-blocking-badge"]'),
    ).toBeNull();
  });

  it('suppresses benign terminal abandon races and localizes known refusals', async () => {
    const onAbandon = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('not_running'), { code: 'not_running' }),
      )
      .mockRejectedValueOnce(new Error('not_found'))
      .mockRejectedValueOnce(
        Object.assign(new Error('disabled'), { code: 'disabled' }),
      );
    mount(
      <SubagentOverviewBar
        rootTool={makeRootTool({ status: 'completed' })}
        agentTask={makeAgentTask({ status: 'paused' })}
        effectiveStatus="paused"
        onAbandon={onAbandon}
      />,
    );
    const button = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-testid="subagent-abandon-button"]',
      )!;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await act(async () => {
        button().click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        container!.querySelector('[data-testid="subagent-abandon-error"]'),
      ).toBeNull();
      expect(button().disabled).toBe(false);
    }
    await act(async () => {
      button().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="subagent-abandon-error"]')
        ?.textContent,
    ).toBe('Could not abandon paused agent.');
  });
});
