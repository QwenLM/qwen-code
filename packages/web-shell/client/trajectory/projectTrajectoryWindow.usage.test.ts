/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { buildTrajectory } from './buildTrajectory';
import { projectTrajectoryWindow } from './projectTrajectoryWindow';
import { summarizeTrajectory } from './summarizeTrajectory';
import { analyzeTrajectory } from './trajectory-analysis';
import type { TrajectoryRequestRow } from './types';

function update(data: Record<string, unknown>): DaemonEvent {
  return { v: 1, type: 'session_update', data } as unknown as DaemonEvent;
}

/** A request frame followed by the usage frame replay emits for that round. */
function round(
  usage: Record<string, unknown>,
  usageMissing?: readonly string[],
): DaemonEvent[] {
  return [
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 1000,
          startedAt: 1_000,
          ttftMs: 100,
          status: 'ok',
          model: 'm',
        },
        'qwen.session.recordId': 'timing-1',
      },
    }),
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        usage,
        ...(usageMissing ? { usageMissing } : {}),
        'qwen.session.recordId': 'usage-1',
      },
    }),
  ];
}

function project(events: DaemonEvent[]) {
  const trajectory = buildTrajectory(projectTrajectoryWindow(events));
  const row = trajectory.rows.find(
    (entry): entry is TrajectoryRequestRow => entry.kind === 'request',
  )!;
  return { trajectory, row };
}

describe('usage reporting marks', () => {
  it('reads the replay marker rather than the zero-filled number', () => {
    // Replay sends 0 for a side the model never reported.
    const { row, trajectory } = project(
      round({ inputTokens: 1000, outputTokens: 0 }, ['output']),
    );
    expect(row.missingUsage).toBe('output');
    expect(row.usage?.outputTokens).toBe(0);
    const [point] = analyzeTrajectory([row]).tokens;
    expect(point?.value).toBeUndefined();
    expect(analyzeTrajectory([row]).context[0]?.value).toBe(1000);
    const summary = summarizeTrajectory(trajectory);
    expect(summary.tokens).toMatchObject({ reports: 1, complete: 0 });
    expect(summary.mostTokens).toEqual([]);
  });

  it('keeps a measured zero as a measurement', () => {
    const { row, trajectory } = project(
      round({ inputTokens: 1000, outputTokens: 0 }),
    );
    expect(row.missingUsage).toBeUndefined();
    expect(analyzeTrajectory([row]).tokens[0]?.value).toBe(1000);
    expect(summarizeTrajectory(trajectory).mostTokens).toHaveLength(1);
  });

  it('marks both sides when neither was reported', () => {
    const { row } = project(
      round({ inputTokens: 0, outputTokens: 0 }, ['input', 'output']),
    );
    expect(row.missingUsage).toBe('both');
    const analysis = analyzeTrajectory([row]);
    expect(analysis.tokens[0]?.value).toBeUndefined();
    expect(analysis.context[0]?.value).toBeUndefined();
  });

  it('lets the marker win over a contradicting number', () => {
    // The marker is the producer's statement about what it measured; a
    // zero-filled or stale number must not resurrect the missing side.
    const { row, trajectory } = project(
      round({ inputTokens: 5, outputTokens: 7 }, ['input']),
    );
    expect(row.missingUsage).toBe('input');
    const summary = summarizeTrajectory(trajectory);
    expect(summary.tokens).toMatchObject({
      input: 0,
      output: 7,
      inputReports: 0,
      outputReports: 1,
      complete: 0,
    });
    expect(summary.mostTokens).toEqual([]);
  });

  it('still treats a non-finite raw side as unreported without a marker', () => {
    const { row } = project(round({ inputTokens: 1000, outputTokens: null }));
    expect(row.missingUsage).toBe('output');
  });
});
