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
import { ParallelAgentsGroup } from './tools/ParallelAgentsGroup';
import { ToolLine } from './ToolGroup';
import { AUTO_APPROVAL_REVIEWING_DELAY_MS } from './AutoApprovalDetails';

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

describe('Auto approval rendering updates', () => {
  const tool = {
    callId: 'agent-1',
    toolName: 'agent',
    status: 'completed' as const,
    autoApproval: snapshot(),
  };

  it('re-renders a mounted ToolLine when only its approval snapshot changes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(2000);
    const reviewing = snapshot({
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
    const first = {
      ...tool,
      callId: 'line-1',
      toolName: 'run_shell_command',
      status: 'in_progress' as const,
      autoApproval: reviewing,
    };
    const view = render(<ToolLine tool={first} />);
    const badge = () =>
      view.querySelector('[data-testid="auto-approval-status"]');
    expect(badge()?.textContent).toContain('Reviewing');
    act(() =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <ToolLine
            tool={{
              ...first,
              autoApproval: snapshot({
                id: reviewing.id,
                source: 'policy',
                result: 'approved',
              }),
            }}
          />
        </I18nProvider>,
      ),
    );
    expect(badge()?.textContent).toContain('Approved');
  });

  it('re-renders a mounted agent row when only a sub-tool approval changes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(2000);
    const reviewing = snapshot({
      id: '00000000-0000-4000-8000-000000000021',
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
    const sub = {
      callId: 'sub-1',
      toolName: 'run_shell_command',
      status: 'in_progress' as const,
      autoApproval: reviewing,
    };
    const parent = {
      callId: 'agent-sub',
      toolName: 'agent',
      status: 'in_progress' as const,
      args: { description: 'agent' },
      subTools: [sub],
    };
    const view = render(<ToolLine tool={parent} forceExpanded />);
    const badge = () =>
      view.querySelector('[data-testid="auto-approval-status"]');
    expect(badge()?.textContent).toContain('Reviewing');
    act(() =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <ToolLine
            tool={{
              ...parent,
              subTools: [
                {
                  ...sub,
                  autoApproval: snapshot({
                    id: reviewing.id,
                    source: 'policy',
                    result: 'approved',
                  }),
                },
              ],
            }}
            forceExpanded
          />
        </I18nProvider>,
      ),
    );
    expect(badge()?.textContent).toContain('Approved');
  });

  it('omits the parallel row details for a completed agent with a stale reviewing snapshot', () => {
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
              id: 'stale-row-review',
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
    act(() =>
      view.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(),
    );
    act(() => vi.advanceTimersByTime(AUTO_APPROVAL_REVIEWING_DELAY_MS));
    expect(
      view.querySelector('[data-testid="auto-approval-details"]'),
    ).toBeNull();
  });
});
