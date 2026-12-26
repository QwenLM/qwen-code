/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { expect, it } from 'vitest';
import type { StatsData } from '../utils/statsDataService.js';
import { ActivityTab } from './StatsActivityTab.js';

function projectRows(paths: string[]) {
  const data: StatsData = {
    report: {
      timeRange: 'all',
      periodStart: new Date(0),
      periodEnd: new Date(1),
      sessionCount: paths.length,
      totalDurationMs: 0,
      totalLatencyMs: 0,
      totalRequests: 0,
      models: {},
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, topTools: [] },
      files: { linesAdded: 0, linesRemoved: 0 },
      skills: { totalCalls: 0, topSkills: [] },
      projects: paths.map((path, index) => ({
        path,
        sessionCount: 1,
        totalDurationMs: 0,
        totalTokens: 99 - index,
      })),
    },
    heatmap: {},
    currentStreak: 0,
    longestStreak: 0,
    tokensPerDay: [],
    delta: null,
    efficiency: { cacheHitRate: 0, toolSuccessRate: 0, avgLatencyMs: null },
    toolLeaderboard: [],
  };

  const frame = stripVTControlCharacters(
    renderToString(
      <ActivityTab
        data={data}
        bodyWidth={94}
        chartMonthOffset={0}
        range="all"
      />,
      { columns: 100 },
    ),
  );

  return frame.trimEnd().split('\n').slice(-Math.min(paths.length, 5));
}

it('takes project names before truncating the top five Activity rows', () => {
  const rows = projectRows([
    'D:\\workspaces\\shared-parent\\beta',
    'D:\\workspaces\\shared-parent\\alpha',
    'D:/workspaces/shared-parent\\mixed',
    '/workspaces/shared-parent/linux-demo',
    'D:\\workspaces\\abcdefghijklmnopqrst',
    '/workspaces/sixth',
  ]);

  expect(rows[0]).toMatch(/^\s*beta\s+1\s+99/);
  expect(rows[1]).toMatch(/^\s*alpha\s+1\s+98/);
  expect(rows[2]).toMatch(/^\s*mixed\s+1\s+97/);
  expect(rows[3]).toMatch(/^\s*linux-demo\s+1\s+96/);
  expect(rows[4]).toMatch(/^\s*abcdefghijklmnopqr\s+1\s+95/);
});

it('preserves roots and literal backslashes in POSIX project names', () => {
  const rows = projectRows(['/', 'D:\\', '/work/one\\two']);
  expect(rows[0]).toMatch(/^\s*\/\s+1/);
  expect(rows[1]).toMatch(/^\s*D:\\\s+1/);
  expect(rows[2]).toMatch(/^\s*one\\two\s+1/);
});
