/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  applyTrajectorySummarySupplement,
  summarizeTrajectory,
} from './summarizeTrajectory';
import type { Trajectory, TrajectoryRow } from './types';

const T = 1_700_000_000_000;

function request(
  key: string,
  depth: number,
  startedAt: number | undefined,
  durationMs: number,
  status: 'ok' | 'error' = 'ok',
): TrajectoryRow {
  return {
    kind: 'request',
    key,
    turnIndex: 1,
    depth,
    status,
    timing: { durationMs, ...(startedAt === undefined ? {} : { startedAt }) },
  };
}

function tool(
  key: string,
  startedAt: number | undefined,
  durationMs: number | undefined,
  blockStatus: 'success' | 'error' | 'cancelled' = 'success',
  toolStatus?: 'success' | 'error' | 'cancelled',
): TrajectoryRow {
  return {
    kind: 'tool',
    key,
    turnIndex: 1,
    depth: 0,
    block: { kind: 'tool', status: blockStatus } as Extract<
      TrajectoryRow,
      { kind: 'tool' }
    >['block'],
    ...(durationMs === undefined
      ? {}
      : {
          timing: {
            durationMs,
            ...(startedAt === undefined ? {} : { startedAt }),
          },
        }),
    ...(toolStatus === undefined ? {} : { toolStatus }),
  };
}

function trajectory(rows: TrajectoryRow[]): Trajectory {
  return {
    rows,
    turns: [
      {
        index: 1,
        rowKeys: rows.map((row) => row.key),
        requestCount: 0,
        toolCount: 0,
        requestMs: 0,
        partial: true,
      },
    ],
    rowIndexByKey: new Map(rows.map((row, index) => [row.key, index])),
  };
}

describe('summarizeTrajectory', () => {
  it('counts projected rows and measures parallel spans and idle gaps', () => {
    const summary = summarizeTrajectory(
      trajectory([
        request('A', 0, T, 1000),
        request('S', 1, T + 200, 600),
        tool('X', T + 800, 600),
        tool('Y', T + 1000, 600, 'error'),
        request('B', 0, T + 4000, 500, 'error'),
        tool('Z', undefined, 300),
        tool('W', undefined, undefined, 'cancelled'),
      ]),
    );
    expect(summary.longest.map((call) => call.key)).toEqual([
      'A',
      'S',
      'X',
      'Y',
      'B',
    ]);
    expect(summary.longest.map((call) => call.value)).toEqual([
      1000, 600, 600, 600, 500,
    ]);
    expect(summary).toMatchObject({
      mostTokens: [],
      requestActiveMs: 1500,
      toolActiveMs: 800,
      turnCount: 1,
      requestCount: 3,
      toolCount: 4,
      requestFailures: 1,
      toolFailures: 1,
      mainRequestMs: 1500,
      elapsedMs: 4500,
      activeMs: 2100,
      plottedCount: 5,
      missingStartCount: 1,
      missingTimingCount: 1,
    });
  });

  it('ranks reported main usage only and never adds cached input twice', () => {
    const rows = [
      request('A', 0, T, 1),
      request('B', 0, T, 1),
      request('S', 1, T, 1),
    ];
    for (const row of rows) {
      if (row.kind === 'request')
        row.usage =
          row.key === 'A'
            ? { inputTokens: 10, outputTokens: 2, cachedTokens: 9 }
            : { inputTokens: 9, outputTokens: 5 };
    }
    const summary = summarizeTrajectory(trajectory(rows));
    expect(summary.tokens).toEqual({
      input: 19,
      output: 7,
      cached: 9,
      reports: 2,
      inputReports: 2,
      outputReports: 2,
      complete: 2,
    });
    expect(summary.mostTokens.map(({ key, value }) => [key, value])).toEqual([
      ['B', 14],
      ['A', 12],
    ]);
    expect(rows.map((row) => row.key)).toEqual(['A', 'B', 'S']);
    expect(
      summarizeTrajectory(trajectory(rows.slice(1))).tokens?.cached,
    ).toBeUndefined();
  });

  it('ranks only fully reported rounds and totals each side over its reporters', () => {
    const rows = [
      request('halfOutput', 0, T, 1),
      request('halfInput', 0, T, 1),
      request('none', 0, T, 1),
      request('whole', 0, T, 1),
      request('zero', 0, T, 1),
    ];
    for (const row of rows) {
      if (row.kind !== 'request') continue;
      row.usage = { inputTokens: 1000, outputTokens: 4 };
      if (row.key === 'halfOutput') row.missingUsage = 'output';
      if (row.key === 'halfInput') row.missingUsage = 'input';
      if (row.key === 'none') row.missingUsage = 'both';
      if (row.key === 'zero') row.usage = { inputTokens: 0, outputTokens: 0 };
    }
    const summary = summarizeTrajectory(trajectory(rows));
    // The half-reported rounds carry a zero that was never measured, so they
    // cannot be compared with a whole round; the measured zero still can.
    expect(summary.mostTokens.map(({ key, value }) => [key, value])).toEqual([
      ['whole', 1004],
      ['zero', 0],
    ]);
    expect(summary.tokens).toEqual({
      input: 2000,
      output: 8,
      reports: 5,
      inputReports: 3,
      outputReports: 3,
      complete: 2,
    });
  });

  it('keeps missing starts distinct from missing durations', () => {
    const summary = summarizeTrajectory(
      trajectory([
        request('A', 0, undefined, 250),
        tool('B', undefined, 100),
        tool('C', undefined, undefined),
      ]),
    );
    expect(summary.mainRequestMs).toBe(250);
    expect(summary.elapsedMs).toBeUndefined();
    expect(summary.activeMs).toBeUndefined();
    expect(summary.missingStartCount).toBe(2);
    expect(summary.missingTimingCount).toBe(1);
  });

  it('distinguishes measured zero and absent main requests', () => {
    expect(
      summarizeTrajectory(trajectory([request('A', 0, T, 0)])),
    ).toMatchObject({
      mainRequestMs: 0,
      elapsedMs: 0,
      activeMs: 0,
    });
    const subagent = summarizeTrajectory(trajectory([request('S', 1, T, 300)]));
    expect(subagent.mainRequestMs).toBeUndefined();
    expect(subagent.requestCount).toBe(1);
    expect(subagent.activeMs).toBe(300);
  });

  it('uses tool status in preference to the block status', () => {
    const summary = summarizeTrajectory(
      trajectory([
        tool('A', T, 10, 'error', 'success'),
        tool('B', T, 10, 'success', 'error'),
      ]),
    );
    expect(summary.toolFailures).toBe(1);
  });

  it('combines truncated main request supplement with projected subagent requests', () => {
    const base = summarizeTrajectory(
      trajectory([
        request('M1', 0, T, 200, 'ok'),
        request('M2', 0, T + 300, 300, 'error'),
        request('S1', 1, T + 400, 120, 'ok'),
        request('S2', 1, T + 600, 150, 'error'),
        request('S3', 1, T + 800, 180, 'ok'),
      ]),
    );
    expect(base.requestCount).toBe(5);
    expect(base.subagentRequestCount).toBe(3);
    expect(base.subagentRequestFailures).toBe(1);

    // Main-only supplement (4 total main requests > 2 retained main rows, even though 4 < 5 total).
    const supplemented = applyTrajectorySummarySupplement(
      base,
      {
        requestCount: 4,
        requestFailures: 2,
        mainRequestMs: 1400,
      },
      true,
    );
    expect(supplemented.requestCount).toBe(7);
    expect(supplemented.requestFailures).toBe(3);
    expect(supplemented.mainRequestMs).toBe(1400);

    // When main rows are not truncated (supplement.requestCount === 2), keep base counts intact.
    const unchanged = applyTrajectorySummarySupplement(
      base,
      {
        requestCount: 2,
        requestFailures: 1,
        mainRequestMs: 500,
      },
      true,
    );
    expect(unchanged.requestCount).toBe(5);
    expect(unchanged.requestFailures).toBe(2);
    expect(unchanged.mainRequestMs).toBe(500);
  });
});
