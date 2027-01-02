// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { AutoApprovalSnapshot } from '@qwen-code/sdk-protocol';
import { I18nProvider } from '../../i18n';
import { SubagentDetailsProvider } from '../../subagentDetailsContext';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { MessageItem } from '../MessageItem';
import styles from './tools/ToolChrome.module.css';
import { MonitorDetailsProvider } from '../../monitorDetailsContext';
import { ParallelAgentsGroup } from './tools/ParallelAgentsGroup';
import { ToolGroup, ToolLine } from './ToolGroup';
import {
  AUTO_APPROVAL_REVIEWING_DELAY_MS,
  AutoApprovalBadge,
  AutoApprovalDetails,
  autoApprovalReasonKey,
  autoApprovalResultKey,
  autoApprovalSourceKey,
  autoApprovalStageKey,
  autoApprovalStageStatusKey,
  formatAutoApprovalDuration,
  isAutoApprovalReviewVisible,
} from './AutoApprovalDetails';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  vi.useRealTimers();
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function snapshot(
  overrides: Partial<AutoApprovalSnapshot> = {},
): AutoApprovalSnapshot {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    source: 'classifier',
    result: 'approved',
    stages: [
      {
        stage: 'fast',
        model: 'fast-model',
        status: 'completed',
        startedAt: 1000,
        durationMs: 250,
        inputTokens: 0,
        outputTokens: 12,
        totalTokens: 12,
      },
    ],
    ...overrides,
  };
}

function render(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
  mounted.push({ root, container });
  return container;
}

describe('agent launch approval', () => {
  const tool = {
    callId: 'agent-1',
    toolName: 'agent',
    status: 'completed' as const,
    autoApproval: snapshot(),
  };

  it.each(['single', 'parallel', 'group'])(
    'keeps an open %s launch review across readiness',
    (kind) => {
      const row = (ready: boolean) => {
        const launching = {
          ...tool,
          status: 'in_progress' as const,
          subagentSessionReady: ready,
        };
        if (kind === 'group') return <ToolGroup tools={[launching]} />;
        return kind === 'parallel' ? (
          <ParallelAgentsGroup
            agents={[launching, { ...tool, callId: 'second' }]}
          />
        ) : (
          <ToolLine tool={launching} />
        );
      };
      const view = render(row(false));
      if (kind === 'parallel')
        act(() => view.querySelector<HTMLElement>('[aria-expanded]')!.click());
      const summary = view.querySelector('summary')!;
      act(() => summary.click());
      const details = summary.closest('details')!;
      expect(details.textContent?.match(/Auto approval/gi)).toHaveLength(1);
      act(() =>
        mounted
          .at(-1)!
          .root.render(<I18nProvider language="en">{row(true)}</I18nProvider>),
      );
      expect(view.contains(details)).toBe(true);
      expect(details.open).toBe(true);
      expect(details.textContent).toContain('fast-model');
      act(() => summary.click());
      expect(view.querySelector('details[open]')).toBeNull();
    },
  );

  it('updates a collapsed message when only its approval changes', () => {
    const row = (result: AutoApprovalSnapshot['result']) => (
      <MessageItem
        message={{
          id: 'group',
          role: 'tool_group',
          tools: [
            {
              ...tool,
              toolName: 'run_shell_command',
              status: 'in_progress' as const,
              autoApproval: snapshot({ result }),
            },
          ],
        }}
      />
    );
    const view = render(row('reviewing'));
    const badge = () =>
      view.querySelector('[data-testid="auto-approval-status"]');
    expect(badge()?.textContent).toContain('Reviewing');
    act(() =>
      mounted
        .at(-1)!
        .root.render(
          <I18nProvider language="en">{row('approved')}</I18nProvider>,
        ),
    );
    expect(badge()?.textContent).toContain('Approved');
  });

  it.each([
    ['in_progress', false],
    ['pending', true],
  ] as const)(
    'moves the delayed %s review from the group summary to the expanded row (compact %s)',
    (status, compactSummary) => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      const view = render(
        <ToolGroup
          compactSummary={compactSummary}
          tools={[
            { ...tool, toolName: 'read_file' },
            {
              callId: 'shell',
              toolName: 'run_shell_command',
              status,
              args: { command: 'echo private-argument' },
              autoApproval: snapshot({
                id: 'shell-review',
                result: 'reviewing',
                stages: [
                  {
                    stage: 'fast',
                    model: 'fast-model',
                    status: 'running',
                    startedAt: 1000,
                  },
                ],
              }),
            },
          ]}
        />,
      );
      const summary = view.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      )!;
      act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS - 1));
      expect(
        summary.querySelector('[data-testid="auto-approval-status"]'),
      ).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(summary.textContent).toContain('Reviewing · Fast');
      expect(summary.textContent).toContain('Shell');
      expect(summary.textContent).not.toContain('Running');
      expect(summary.textContent).not.toContain('private-argument');
      act(() => summary.click());
      expect(summary.textContent).not.toContain('Reviewing');
      expect(summary.textContent).not.toContain('Running');
      expect(
        view.querySelector('[data-transcript-tool-call-id="shell"]')
          ?.textContent,
      ).toContain('Reviewing · Fast');
    },
  );

  it('keeps the terminal summary badge while the remaining foreground tool runs', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const group = (autoApproval: AutoApprovalSnapshot) => (
      <ToolGroup
        tools={[
          { ...tool, toolName: 'read_file' },
          {
            callId: 'shell',
            toolName: 'run_shell_command',
            status: 'in_progress' as const,
            args: { command: 'echo private-argument' },
            autoApproval,
          },
        ]}
      />
    );
    const view = render(
      group(
        snapshot({
          id: 'shell-review',
          result: 'reviewing',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'running',
              startedAt: 1000,
            },
          ],
        }),
      ),
    );
    const summary = view.querySelector<HTMLButtonElement>(
      'button[aria-expanded="false"]',
    )!;
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    expect(summary.textContent).toContain('Reviewing · Fast');
    act(() =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          {group(
            snapshot({
              id: 'shell-review',
              source: 'policy',
              result: 'approved',
            }),
          )}
        </I18nProvider>,
      ),
    );
    expect(summary.textContent).toContain('Approved · Fast');
  });

  it.each([false, true])(
    'omits the summary badge for a completed reviewing agent (compact: %s)',
    (compactSummary) => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      const view = render(
        <ToolGroup
          compactSummary={compactSummary}
          tools={[
            {
              ...tool,
              callId: 'agent-review-done',
              status: 'completed',
              autoApproval: snapshot({
                id: 'stale-review',
                result: 'reviewing',
                stages: [
                  {
                    stage: 'fast',
                    model: 'fast-model',
                    status: 'running',
                    startedAt: 1000,
                  },
                ],
              }),
            },
            { ...tool, callId: 'agent-plain', autoApproval: undefined },
          ]}
        />,
      );
      act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
      const summary = view.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      )!;
      expect(summary.textContent).toContain(
        compactSummary ? 'Ran 2 agents' : 'Called 2 other tools',
      );
      expect(
        summary.querySelector('[data-testid="auto-approval-status"]'),
      ).toBeNull();
    },
  );

  it('omits the badge for a completed single tool with a stale reviewing snapshot', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const view = render(
      <ToolGroup
        tools={[
          {
            ...tool,
            callId: 'single-done',
            status: 'completed',
            autoApproval: snapshot({
              id: 'stale-single-review',
              result: 'reviewing',
              stages: [
                {
                  stage: 'fast',
                  model: 'fast-model',
                  status: 'running',
                  startedAt: 1000,
                },
              ],
            }),
          },
        ]}
      />,
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    act(() =>
      view
        .querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!
        .click(),
    );
    expect(
      view.querySelector('[data-testid="auto-approval-status"]'),
    ).toBeNull();
    expect(view.textContent).not.toContain('Reviewing');
  });

  it('omits the ToolGroup summary badge for completed or background reviewing calls', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const reviewingSnapshot = (id: string) =>
      snapshot({
        id,
        result: 'reviewing',
        stages: [
          {
            stage: 'fast',
            model: 'fast-model',
            status: 'running',
            startedAt: 1000,
          },
        ],
      });
    const view = render(
      <ToolGroup
        tools={[
          {
            ...tool,
            callId: 'agent-review-done',
            status: 'completed',
            autoApproval: reviewingSnapshot('stale-review'),
          },
          {
            ...tool,
            callId: 'agent-bg',
            status: 'in_progress',
            executionMode: 'background' as const,
            autoApproval: reviewingSnapshot('bg-review'),
          },
        ]}
      />,
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    const summary = view.querySelector<HTMLButtonElement>(
      'button[aria-expanded="false"]',
    )!;
    expect(
      summary.querySelector('[data-testid="auto-approval-status"]'),
    ).toBeNull();
  });

  it('omits the parallel summary badge for completed or background agents', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const view = render(
      <ParallelAgentsGroup
        agents={[
          {
            ...tool,
            callId: 'agent-review-done',
            status: 'completed',
            autoApproval: snapshot({
              id: 'stale-review',
              result: 'reviewing',
              stages: [
                {
                  stage: 'fast',
                  model: 'fast-model',
                  status: 'running',
                  startedAt: 1000,
                },
              ],
            }),
          },
          {
            ...tool,
            callId: 'agent-bg',
            status: 'in_progress',
            executionMode: 'background' as const,
            autoApproval: snapshot({
              id: 'bg-review',
              result: 'reviewing',
              stages: [
                {
                  stage: 'fast',
                  model: 'fast-model',
                  status: 'running',
                  startedAt: 1000,
                },
              ],
            }),
          },
        ]}
      />,
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    const summary = view.querySelector('button')!;
    expect(summary.textContent).toContain('1/2');
    expect(
      summary.querySelector('[data-testid="auto-approval-status"]'),
    ).toBeNull();
  });

  it('keeps a terminal parallel badge for the only foreground active agent', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const active = (autoApproval: AutoApprovalSnapshot, callId: string) => ({
      ...tool,
      callId,
      status: 'in_progress' as const,
      autoApproval,
    });
    const done = {
      ...tool,
      callId: 'agent-done',
      status: 'completed' as const,
      autoApproval: undefined,
    };
    const view = render(
      <ParallelAgentsGroup
        agents={[
          done,
          active(
            snapshot({
              id: 'parallel-review',
              result: 'reviewing',
              stages: [
                {
                  stage: 'fast',
                  model: 'fast-model',
                  status: 'running',
                  startedAt: 1000,
                },
              ],
            }),
            'agent-active',
          ),
        ]}
      />,
    );
    const summary = view.querySelector('button')!;
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    expect(
      summary.querySelector('[data-testid="auto-approval-status"]')
        ?.textContent,
    ).toContain('Reviewing · Fast');
    act(() =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <ParallelAgentsGroup
            agents={[
              done,
              active(
                snapshot({
                  id: 'parallel-review',
                  source: 'policy',
                  result: 'approved',
                }),
                'agent-active',
              ),
            ]}
          />
        </I18nProvider>,
      ),
    );
    expect(
      summary.querySelector('[data-testid="auto-approval-status"]')
        ?.textContent,
    ).toContain('Approved · Fast');

    const twoActive = render(
      <ParallelAgentsGroup
        agents={[
          active(
            snapshot({
              id: 'review-a',
              result: 'reviewing',
              stages: [
                {
                  stage: 'fast',
                  model: 'fast-model',
                  status: 'running',
                  startedAt: 1000,
                },
              ],
            }),
            'agent-a',
          ),
          active(
            snapshot({ id: 'review-b', source: 'policy', result: 'approved' }),
            'agent-b',
          ),
        ]}
      />,
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    expect(
      twoActive.querySelector('[data-testid="auto-approval-status"]'),
    ).toBeNull();
  });

  it('keeps a reviewing parallel subagent badge visible after expanding a compact group', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const view = render(
      <ToolGroup
        compactSummary
        thoughts={[{ id: 'thought-1', content: 'thinking' }]}
        tools={[
          {
            ...tool,
            callId: 'agent-reviewing',
            status: 'in_progress',
            autoApproval: snapshot({
              id: 'parallel-review',
              result: 'reviewing',
              stages: [
                {
                  stage: 'fast',
                  model: 'fast-model',
                  status: 'running',
                  startedAt: 1000,
                },
              ],
            }),
          },
          { ...tool, callId: 'agent-done', autoApproval: undefined },
        ]}
      />,
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    const badge = () =>
      view.querySelector('[data-testid="auto-approval-status"]');
    expect(badge()?.textContent).toContain('Reviewing · Fast');
    act(() =>
      view
        .querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!
        .click(),
    );
    expect(badge()?.textContent).toContain('Reviewing · Fast');
  });

  it('keeps the parallel summary badge for a single foreground reviewing agent only', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const reviewing = (id: string, callId: string, extra = {}) => ({
      ...tool,
      callId,
      status: 'in_progress' as const,
      ...extra,
      autoApproval: snapshot({
        id,
        result: 'reviewing',
        stages: [
          {
            stage: 'fast',
            model: 'fast-model',
            status: 'running',
            startedAt: 1000,
          },
        ],
      }),
    });
    const badge = (container: HTMLElement) =>
      container.querySelector('[data-testid="auto-approval-status"]');

    const multiple = render(
      <ParallelAgentsGroup
        agents={[
          reviewing('review-a', 'agent-a'),
          reviewing('review-b', 'agent-b'),
        ]}
      />,
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    expect(badge(multiple)).toBeNull();

    const background = render(
      <ParallelAgentsGroup
        agents={[
          reviewing('review-bg', 'agent-bg', {
            executionMode: 'background' as const,
          }),
        ]}
      />,
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    expect(badge(background)).toBeNull();
  });

  it('keeps the launch review reachable from a disabled group summary', () => {
    const view = render(
      <ToolGroup
        tools={[{ ...tool, status: 'failed', subagentSessionReady: false }]}
      />,
    );
    expect(view.querySelector('button[aria-disabled="true"]')).not.toBeNull();
    const details = view.querySelector('details');
    expect(details).not.toBeNull();
    act(() => details!.querySelector('summary')!.click());
    expect(details!.open).toBe(true);
    expect(details!.textContent).toContain('fast-model');
  });

  it('keeps parallel launch reviews independent of unavailable child sessions', () => {
    const view = render(
      <ParallelAgentsGroup
        agents={[
          { ...tool, status: 'failed', subagentSessionReady: false },
          { ...tool, callId: 'agent-2', autoApproval: undefined },
        ]}
      />,
    );
    act(() =>
      view.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(),
    );
    expect(view.querySelectorAll('details')).toHaveLength(1);
    const details = view.querySelector('details')!;
    act(() => details.querySelector('summary')!.click());
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('fast-model');
    expect(details.textContent?.match(/Auto approval/g)).toHaveLength(1);
  });

  it('keeps parallel launch reviews available in document mode', () => {
    const view = render(
      <TranscriptRenderModeProvider value="document">
        <ParallelAgentsGroup agents={[tool, { ...tool, callId: 'agent-2' }]} />
      </TranscriptRenderModeProvider>,
    );
    expect(view.querySelectorAll('details > summary')).toHaveLength(2);
  });

  it.each(['group', 'line'])(
    'exposes monitor %s approval independently of the task drawer',
    (surface) => {
      const onOpen = vi.fn(async () => true);
      const monitor = { ...tool, toolName: 'monitor' };
      const view = render(
        <MonitorDetailsProvider onOpen={onOpen}>
          {surface === 'group' ? (
            <ToolGroup tools={[monitor]} />
          ) : (
            <ToolLine tool={monitor} />
          )}
        </MonitorDetailsProvider>,
      );
      act(() => view.querySelector('summary')!.click());
      const details = view.querySelector('details[open]');
      expect(details?.textContent).toContain('Automatic review');
      expect(details?.textContent).toContain('Approved');
      expect(onOpen).not.toHaveBeenCalled();
    },
  );

  it.each(['run_shell_command', 'custom_tool'])(
    'renders the approval in expanded %s details',
    (toolName) => {
      const view = render(<ToolLine tool={{ ...tool, toolName }} />);
      const badge = view.querySelector<HTMLElement>(
        '[data-testid="auto-approval-status"]',
      )!;
      expect(badge.textContent).toContain('Approved');
      expect(view.querySelector('details')).toBeNull();
      act(() => badge.click());
      expect(view.textContent).toContain('Automatic review');
      expect(view.textContent).toContain('250ms');
    },
  );

  it('shows a badge and expands the launch review inline', () => {
    const view = render(<ToolLine tool={tool} />);
    const badge = view.querySelector<HTMLElement>(
      '[data-testid="auto-approval-status"]',
    );
    expect(badge).not.toBeNull();
    expect(view.textContent).not.toContain('fast-model');
    act(() => badge!.click());
    expect(view.textContent).toContain('fast-model');
  });

  it.each([false, true])(
    'keeps blocked launch details accessible without a child session (panel: %s)',
    (panel) => {
      const onOpen = vi.fn();
      const row = (
        <ToolLine
          tool={{
            ...tool,
            status: 'failed',
            subagentSessionReady: false,
            autoApproval: snapshot({
              result: 'blocked',
              reasonCode: 'classifier_blocked',
            }),
          }}
        />
      );
      const view = render(
        panel ? (
          <SubagentDetailsProvider onOpen={onOpen}>
            {row}
          </SubagentDetailsProvider>
        ) : (
          row
        ),
      );
      const details = view.querySelector('details');
      expect(details).not.toBeNull();
      act(() => details!.querySelector('summary')!.click());
      expect(details!.open).toBe(true);
      expect(details!.textContent).toContain('Blocked by review');
      expect(onOpen).not.toHaveBeenCalled();
    },
  );

  it('keeps the launch badge on the panel opener', () => {
    const onOpen = vi.fn();
    const view = render(
      <SubagentDetailsProvider onOpen={onOpen}>
        <ToolLine tool={tool} />
      </SubagentDetailsProvider>,
    );
    const badge = view.querySelector<HTMLElement>(
      'button [data-testid="auto-approval-status"]',
    );
    expect(badge).not.toBeNull();
    act(() => badge!.click());
    expect(onOpen).toHaveBeenCalledWith(tool);
    expect(view.textContent).not.toContain('fast-model');
  });
});

describe('AutoApprovalDetails', () => {
  it('maps result, source, reason, stage and stage status to stable translation keys', () => {
    expect(autoApprovalResultKey('fallback')).toBe(
      'autoApproval.result.fallback',
    );
    expect(autoApprovalSourceKey('fast-path:non-shell')).toBe(
      'autoApproval.source.fast-path:non-shell',
    );
    expect(autoApprovalReasonKey('classifier_unavailable')).toBe(
      'autoApproval.reason.classifier_unavailable',
    );
    expect(autoApprovalStageKey('thinking')).toBe(
      'autoApproval.stage.thinking',
    );
    expect(autoApprovalStageStatusKey('cancelled')).toBe(
      'autoApproval.stageStatus.cancelled',
    );
  });

  it('delays reviewing and then shows the current stage without flicker', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1200);
    const review = snapshot({
      result: 'reviewing',
      stages: [
        {
          stage: 'thinking',
          model: 'thinking-model',
          status: 'running',
          startedAt: 1000,
        },
      ],
    });
    expect(isAutoApprovalReviewVisible(review, 1200)).toBe(false);
    const container = render(<AutoApprovalBadge snapshot={review} />);
    expect(
      container.querySelector('[data-testid="auto-approval-status"]'),
    ).toBe(null);
    act(() =>
      vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS - 200 - 1),
    );
    expect(
      container.querySelector('[data-testid="auto-approval-status"]'),
    ).toBe(null);
    act(() => vi.advanceTimersByTime(1));
    expect(container.textContent).toContain('Reviewing');
    expect(container.textContent).toContain('Thinking');
  });

  it.each(['missing', 'future'])(
    'bounds reviewing delay for a %s timestamp',
    (time) => {
      vi.useFakeTimers();
      const review = snapshot({
        result: 'reviewing',
        stages:
          time === 'missing'
            ? []
            : [
                {
                  ...snapshot().stages[0],
                  status: 'running',
                  startedAt: Date.now() + 600_000,
                },
              ],
      });
      expect(isAutoApprovalReviewVisible(review, Date.now())).toBe(false);
      const container = render(<AutoApprovalBadge snapshot={review} />);
      expect(
        container.querySelector('[data-testid="auto-approval-status"]'),
      ).toBe(null);
      act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS - 1));
      expect(container.textContent).not.toContain('Reviewing');
      act(() => vi.advanceTimersByTime(1));
      expect(container.textContent).toContain('Reviewing');
    },
  );

  it('keeps reviewing visible when a later stage starts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1600);
    const review = snapshot({
      result: 'reviewing',
      stages: [
        {
          stage: 'fast',
          model: 'fast-model',
          status: 'completed',
          startedAt: 1000,
          durationMs: 250,
        },
        {
          stage: 'thinking',
          model: 'thinking-model',
          status: 'running',
          startedAt: 1500,
        },
      ],
    });
    const container = render(<AutoApprovalBadge snapshot={review} />);
    expect(container.textContent).toContain('Reviewing');
    expect(container.textContent).toContain('Thinking');
  });

  it('renders terminal details, source, reason, explicit zero tokens, and omits unknown tokens', () => {
    const container = render(
      <AutoApprovalDetails
        snapshot={snapshot({
          source: 'fallback',
          result: 'cancelled',
          reasonCode: 'classifier_unavailable',
          durationMs: 0,
          stages: [
            {
              stage: 'main',
              model: 'main-model',
              status: 'completed',
              startedAt: 1000,
              inputTokens: 0,
            },
          ],
        })}
      />,
    );
    expect(
      container.querySelector(`.${styles.autoApprovalResult}`)?.textContent,
    ).toBe('Cancelled');
    expect(container.textContent).toContain('Auto approval');
    expect(container.textContent).toContain('Manual fallback');
    expect(container.textContent).toContain('Review unavailable');
    expect(container.textContent).toContain('Main model');
    expect(container.textContent).toContain('Input tokens0');
    expect(container.textContent).not.toContain('0 tokens');
    expect(container.textContent).not.toContain('Output tokens');
    expect(container.textContent).not.toContain('Total tokens');
    expect(container.textContent).toContain('0s');
  });

  it('uses the selected locale for counts without repeating an English unit', () => {
    const review = snapshot();
    review.stages[0].inputTokens = 12345;
    const view = render(
      <I18nProvider language="ru">
        <AutoApprovalDetails snapshot={review} />
      </I18nProvider>,
    );
    const label = [...view.querySelectorAll('span')].find(
      (span) => span.textContent === 'Входные токены',
    );
    expect(label?.nextElementSibling?.textContent).toBe('12\u00a0345');
  });

  it('shows the shell fast path without a classifier stage', () => {
    const container = render(
      <AutoApprovalDetails
        snapshot={snapshot({ source: 'fast-path:shell', stages: [] })}
      />,
    );
    expect(container.textContent).toContain('Shell fast path');
  });

  it('formats a real duration while retaining zero as known', () => {
    expect(formatAutoApprovalDuration(0)).toBe('0s');
    expect(formatAutoApprovalDuration(250)).toBe('250ms');
    expect(formatAutoApprovalDuration(1250)).toBe('1.3s');
  });
});
