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
import { ToolLine } from './ToolGroup';
import { ParallelAgentsGroup } from './tools/ParallelAgentsGroup';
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

  it.each([false, true])(
    'opens a review while the child is being created (panel: %s)',
    (panel) => {
      const onOpen = vi.fn();
      const row = (
        <ToolLine
          tool={{ ...tool, status: 'in_progress', subagentSessionReady: false }}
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
      act(() => view.querySelector('summary')!.click());
      expect(view.querySelector('details')?.open).toBe(true);
      expect(onOpen).not.toHaveBeenCalled();
    },
  );

  it('opens a blocked parallel launch review outside the disabled panel button', () => {
    const onOpen = vi.fn();
    const view = render(
      <SubagentDetailsProvider onOpen={onOpen}>
        <ParallelAgentsGroup
          agents={[
            tool,
            {
              ...tool,
              callId: 'second',
              status: 'failed',
              subagentSessionReady: false,
              autoApproval: snapshot({
                result: 'blocked',
                reasonCode: 'classifier_blocked',
              }),
            },
          ]}
        />
      </SubagentDetailsProvider>,
    );
    act(() => view.querySelector<HTMLElement>('[aria-expanded]')!.click());
    const row = view.querySelector('[data-transcript-tool-call-id="second"]')!;
    expect(
      row.querySelector(
        'button[aria-disabled="true"] [data-testid="auto-approval-status"]',
      ),
    ).not.toBeNull();
    act(() => row.querySelector('summary')!.click());
    expect(row.querySelector('details')?.open).toBe(true);
    expect(row.querySelector('details')?.textContent).toContain(
      'Blocked by review',
    );
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('shows the ready parallel launch review in the inline panel', () => {
    const view = render(
      <ParallelAgentsGroup agents={[tool, { ...tool, callId: 'second' }]} />,
    );
    act(() => view.querySelector<HTMLElement>('[aria-expanded]')!.click());
    const row = view.querySelector('[data-transcript-tool-call-id="second"]')!;
    expect(row.querySelector('details')).toBeNull();
    act(() => row.querySelector('button')!.click());
    expect(row.textContent).toContain('fast-model');
  });

  it.each([false, true])(
    'keeps an open review across readiness (parallel: %s)',
    (parallel) => {
      const row = (ready: boolean) => {
        const launching = {
          ...tool,
          status: 'in_progress' as const,
          subagentSessionReady: ready,
        };
        return parallel ? (
          <ParallelAgentsGroup
            agents={[{ ...tool, callId: 'first' }, launching]}
          />
        ) : (
          <ToolLine tool={launching} />
        );
      };
      const view = render(row(false));
      if (parallel)
        act(() => view.querySelector<HTMLElement>('[aria-expanded]')!.click());
      const summary = view.querySelector('summary')!;
      act(() => summary.click());
      expect(view.textContent?.match(/Auto approval/gi)).toHaveLength(1);
      act(() =>
        mounted
          .at(-1)!
          .root.render(<I18nProvider language="en">{row(true)}</I18nProvider>),
      );
      expect(view.querySelector('details')?.open).toBe(true);
      expect(view.textContent).toContain('fast-model');
      act(() => summary.click());
      expect(view.querySelector('details')).toBeNull();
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

  it('delays reviewing when the snapshot has no stage timestamp', () => {
    vi.useFakeTimers();
    const review = snapshot({ result: 'reviewing', stages: [] });
    expect(isAutoApprovalReviewVisible(review, Date.now())).toBe(false);
    const container = render(<AutoApprovalBadge snapshot={review} />);
    expect(
      container.querySelector('[data-testid="auto-approval-status"]'),
    ).toBe(null);
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    expect(container.textContent).toContain('Reviewing');
  });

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
              status: 'cancelled',
              startedAt: 1000,
              inputTokens: 0,
            },
          ],
        })}
      />,
    );
    expect(container.textContent).toContain('Cancelled');
    expect(container.textContent).toContain('Manual fallback');
    expect(container.textContent).toContain('Review unavailable');
    expect(container.textContent).toContain('Main model');
    expect(container.textContent).toContain('0 tokens');
    expect(container.textContent).not.toContain('Output tokens');
    expect(container.textContent).not.toContain('Total tokens');
    expect(container.textContent).toContain('0s');
  });

  it('formats a real duration while retaining zero as known', () => {
    expect(formatAutoApprovalDuration(0)).toBe('0s');
    expect(formatAutoApprovalDuration(1250)).toBe('1s');
  });
});
