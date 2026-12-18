/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { UsageTimeline } from '../artifacts/UsageTimeline';
import type { SessionUsagePanelSnapshot } from '../artifacts/tokenUsageTotals';
import {
  mergeManagedTimelineIntoPanelSnapshot,
  projectManagedTurnTimeline,
} from './managed-usage-timeline';
import type { ManagedTurnTimelineSnapshot } from './managed-usage-timeline-types';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function basePanelSnapshot(): SessionUsagePanelSnapshot {
  return {
    sessionId: 'sess-1',
    promptCount: 1,
    models: {
      'qwen3-coder-plus': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 2_000 },
        tokens: {
          prompt: 100,
          candidates: 50,
          total: 150,
          cached: 20,
          thoughts: 0,
        },
      },
    },
  };
}

describe('projectManagedTurnTimeline', () => {
  it('projects valid intervals in ascending order, applies caller labels, and summarizes platform waits honestly', () => {
    const snapshot: ManagedTurnTimelineSnapshot = {
      schemaVersion: 1,
      sessionId: 'sess-1',
      availability: 'partial',
      coverageReasons: [
        'tool_timestamps_unavailable',
        'tool_timestamps_unavailable',
      ],
      truncated: true,
      spans: [
        {
          id: 'model:2',
          kind: 'model',
          category: 'model_compression',
          turnId: 'turn_1',
          startMs: 18_000,
          endMs: 19_000,
          inferred: false,
        },
        {
          id: 'wait:setup:turn_1',
          kind: 'wait',
          category: 'setup_or_queue',
          turnId: 'turn_1',
          startMs: 10_000,
          endMs: 10_500,
          inferred: true,
        },
        {
          id: 'wait:approval:act-1',
          kind: 'wait',
          category: 'approval_wait',
          label: 'run_shell_command',
          turnId: 'turn_1',
          startMs: 13_000,
          endMs: 14_500,
          inferred: false,
        },
        {
          id: 'model:1',
          kind: 'model',
          category: 'model_call',
          label: 'qwen3-coder-plus',
          turnId: 'turn_1',
          startMs: 10_500,
          endMs: 12_500,
          inferred: false,
        },
        {
          id: 'agent:task_1',
          kind: 'agent',
          category: 'child_agent',
          agentId: 'task_1',
          turnId: 'turn_1',
          startMs: 15_000,
          endMs: 17_000,
          inferred: false,
        },
      ],
      turns: [
        {
          turnId: 'turn_2',
          status: 'RUNNING',
          createdAt: 21_000,
          completedAt: null,
          wallMs: null,
          setupWaitMs: null,
          approvalWaitMs: null,
          workMs: null,
        },
        {
          turnId: 'turn_1',
          status: 'COMPLETED',
          createdAt: 10_000,
          completedAt: 20_000,
          wallMs: 10_000,
          setupWaitMs: 500,
          approvalWaitMs: 1_500,
          workMs: 5_000,
        },
      ],
    };

    const projection = projectManagedTurnTimeline(snapshot, {
      setupOrQueue: 'Preparation wait',
      approvalWait: 'Approval wait',
      modelCompression: 'Context compression',
      childAgent: 'Sub-agent',
    });

    expect(projection.executionSpansTruncated).toBe(true);
    expect(projection.executionSpans).toEqual([
      {
        id: 'wait:setup:turn_1',
        kind: 'wait',
        label: 'Preparation wait',
        turnId: 'turn_1',
        startMs: 10_000,
        endMs: 10_500,
      },
      {
        id: 'model:1',
        kind: 'model',
        label: 'qwen3-coder-plus',
        turnId: 'turn_1',
        startMs: 10_500,
        endMs: 12_500,
      },
      {
        id: 'wait:approval:act-1',
        kind: 'wait',
        label: 'Approval wait · run_shell_command',
        turnId: 'turn_1',
        startMs: 13_000,
        endMs: 14_500,
      },
      {
        id: 'agent:task_1',
        kind: 'agent',
        label: 'Sub-agent',
        agentId: 'task_1',
        turnId: 'turn_1',
        startMs: 15_000,
        endMs: 17_000,
      },
      {
        id: 'model:2',
        kind: 'model',
        label: 'Context compression',
        turnId: 'turn_1',
        startMs: 18_000,
        endMs: 19_000,
      },
    ]);

    expect(projection.platformWaitSummary).toEqual({
      availability: 'partial',
      coverageReasons: ['tool_timestamps_unavailable'],
      truncated: true,
      turnCount: 2,
      completedTurnCount: 1,
      totalWallMs: 10_000,
      totalSetupWaitMs: 500,
      totalApprovalWaitMs: 1_500,
      totalWorkMs: 5_000,
      latestTurn: {
        turnId: 'turn_2',
        status: 'RUNNING',
        createdAt: 21_000,
        completedAt: null,
        wallMs: null,
        setupWaitMs: null,
        approvalWaitMs: null,
        workMs: null,
      },
      turns: [
        {
          turnId: 'turn_1',
          status: 'COMPLETED',
          createdAt: 10_000,
          completedAt: 20_000,
          wallMs: 10_000,
          setupWaitMs: 500,
          approvalWaitMs: 1_500,
          workMs: 5_000,
        },
        {
          turnId: 'turn_2',
          status: 'RUNNING',
          createdAt: 21_000,
          completedAt: null,
          wallMs: null,
          setupWaitMs: null,
          approvalWaitMs: null,
          workMs: null,
        },
      ],
    });
  });

  it('deduplicates IDs and drops inverted, out-of-range, invalid-kind, or control-character spans', () => {
    const dirtySnapshot = {
      schemaVersion: 1 as const,
      sessionId: 'sess-1',
      availability: 'partial' as const,
      coverageReasons: [],
      truncated: false,
      spans: [
        {
          id: 'dup',
          kind: 'model' as const,
          label: 'first',
          startMs: 1_000,
          endMs: 2_000,
        },
        {
          id: 'dup',
          kind: 'model' as const,
          label: 'second-ignored',
          startMs: 1_000,
          endMs: 3_000,
        },
        {
          id: 'inverted',
          kind: 'model' as const,
          startMs: 5_000,
          endMs: 4_000,
        },
        {
          id: 'zero-width',
          kind: 'wait' as const,
          startMs: 5_000,
          endMs: 5_000,
        },
        {
          id: 'negative',
          kind: 'tool' as const,
          startMs: -1,
          endMs: 100,
        },
        {
          id: 'overflow',
          kind: 'model' as const,
          startMs: 1_000,
          endMs: 9e15,
        },
        {
          id: 'bad-kind',
          kind: 'rpc' as 'model',
          startMs: 1_000,
          endMs: 2_000,
        },
        {
          id: 'ctrl-label',
          kind: 'tool' as const,
          label: 'bad\u0007label',
          startMs: 3_000,
          endMs: 4_000,
        },
      ],
      turns: [
        {
          turnId: 'turn_unknown',
          status: 'RUNNING',
          createdAt: 1_000,
          completedAt: 500, // inverted completedAt -> normalized to null
          wallMs: -10, // negative -> normalized to null
          setupWaitMs: null,
          approvalWaitMs: null,
          workMs: null,
        },
      ],
    };

    const projection = projectManagedTurnTimeline(dirtySnapshot);
    expect(projection.executionSpans).toEqual([
      {
        id: 'dup',
        kind: 'model',
        label: 'first',
        startMs: 1_000,
        endMs: 2_000,
      },
      { id: 'ctrl-label', kind: 'tool', startMs: 3_000, endMs: 4_000 },
    ]);
    expect(projection.platformWaitSummary.totalWallMs).toBeNull();
    expect(projection.platformWaitSummary.totalSetupWaitMs).toBeNull();
    expect(projection.platformWaitSummary.totalApprovalWaitMs).toBeNull();
    expect(projection.platformWaitSummary.totalWorkMs).toBeNull();
    expect(projection.platformWaitSummary.turns[0].completedAt).toBeNull();
  });

  it('merges projected spans into a matching SessionUsagePanelSnapshot and rejects mismatched sessionId', () => {
    const base = basePanelSnapshot();
    const matching: ManagedTurnTimelineSnapshot = {
      schemaVersion: 1,
      sessionId: 'sess-1',
      availability: 'available',
      coverageReasons: [],
      truncated: true,
      spans: [
        {
          id: 'wait:setup:turn_1',
          kind: 'wait',
          category: 'setup_or_queue',
          turnId: 'turn_1',
          startMs: 100,
          endMs: 250,
          inferred: true,
        },
        {
          id: 'model:1',
          kind: 'model',
          category: 'model_call',
          label: 'qwen3-coder-plus',
          turnId: 'turn_1',
          startMs: 250,
          endMs: 900,
          inferred: false,
        },
      ],
      turns: [],
    };

    const merged = mergeManagedTimelineIntoPanelSnapshot(base, matching, {
      setupOrQueue: 'Preparation wait',
    });
    expect(merged.executionSpans).toHaveLength(2);
    expect(merged.executionSpansTruncated).toBe(true);

    const refreshed = mergeManagedTimelineIntoPanelSnapshot(merged, {
      ...matching,
      truncated: false,
    });
    expect(refreshed.executionSpansTruncated).toBe(false);

    const mismatched = mergeManagedTimelineIntoPanelSnapshot(base, {
      ...matching,
      sessionId: 'sess-other',
    });
    expect(mismatched).toBe(base);
  });

  it('preserves distinct span IDs longer than 128 characters without truncating them into collisions', () => {
    const sharedPrefix = `wait:approval:${'a'.repeat(120)}`;
    const projection = projectManagedTurnTimeline({
      schemaVersion: 1,
      sessionId: 'sess-1',
      availability: 'available',
      coverageReasons: [],
      truncated: false,
      spans: [
        {
          id: `${sharedPrefix}-1`,
          kind: 'wait',
          startMs: 1_000,
          endMs: 1_500,
        },
        {
          id: `${sharedPrefix}-2`,
          kind: 'wait',
          startMs: 2_000,
          endMs: 2_500,
        },
      ],
      turns: [],
    });

    expect(projection.executionSpans).toHaveLength(2);
    expect(projection.executionSpans[0].id).toBe(`${sharedPrefix}-1`);
    expect(projection.executionSpans[1].id).toBe(`${sharedPrefix}-2`);
  });

  it('renders cleanly through UsageTimeline with matching elapsed, work, wait, and truncation notice', ({
    onTestFinished,
  }) => {
    const snapshot: ManagedTurnTimelineSnapshot = {
      schemaVersion: 1,
      sessionId: 'sess-1',
      availability: 'partial',
      coverageReasons: ['model_samples_truncated'],
      truncated: true,
      spans: [
        {
          id: 'wait:setup:turn_1',
          kind: 'wait',
          category: 'setup_or_queue',
          turnId: 'turn_1',
          startMs: 1_000,
          endMs: 1_200,
          inferred: true,
        },
        {
          id: 'model:1',
          kind: 'model',
          category: 'model_call',
          label: 'qwen3-coder-plus',
          turnId: 'turn_1',
          startMs: 1_200,
          endMs: 1_700,
          inferred: false,
        },
        {
          id: 'wait:approval:act_1',
          kind: 'wait',
          category: 'approval_wait',
          label: 'run_shell_command',
          turnId: 'turn_1',
          startMs: 1_700,
          endMs: 2_000,
          inferred: false,
        },
      ],
      turns: [],
    };

    const panelSnapshot = mergeManagedTimelineIntoPanelSnapshot(
      basePanelSnapshot(),
      snapshot,
      {
        setupOrQueue: 'Preparation wait',
        approvalWait: 'Approval wait',
      },
    );

    const container = document.createElement('div');
    const root = createRoot(container);
    onTestFinished(() => act(() => root.unmount()));

    act(() => {
      root.render(
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(UsageTimeline, {
            status: panelSnapshot,
            fallback: 'empty',
          }),
        ),
      );
    });

    expect(container.textContent).toContain('Execution timeline');
    expect(container.textContent).toContain(
      'The timeline shows only recent execution intervals.',
    );
    expect(container.textContent).toContain('Elapsed: 1,000 ms');
    expect(container.textContent).toContain('Cumulative work: 500 ms');
    expect(container.textContent).toContain('Wait: 500 ms');
    expect(container.textContent).toContain('Preparation wait');
    expect(container.textContent).toContain(
      'Approval wait · run_shell_command',
    );
    expect(container.textContent).toContain('qwen3-coder-plus');
  });
});
