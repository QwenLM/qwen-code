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

it('qualifies only colliding names in the five visible projects', () => {
  const rows = projectRows([
    'D:\\a\\app',
    'D:\\b\\app',
    '/work/beta',
    '/work/api',
    '/other/api',
    '/hidden/beta',
  ]);

  expect(rows[0]).toMatch(/^\s*a\\app\s+1\s+99/);
  expect(rows[1]).toMatch(/^\s*b\\app\s+1\s+98/);
  expect(rows[2]).toMatch(/^\s*beta\s+1\s+97/);
  expect(rows[3]).toMatch(/^\s*work\/api\s+1\s+96/);
  expect(rows[4]).toMatch(/^\s*other\/api\s+1\s+95/);
});

it('adds only as much ancestry as each project needs, including the drive', () => {
  const rows = projectRows(['C:\\src\\app', 'D:/src\\app', 'D:\\tools\\app']);

  expect(rows[0]).toMatch(/^\s*C:\\src\\app\s/);
  expect(rows[1]).toMatch(/^\s*D:\\src\\app\s/);
  expect(rows[2]).toMatch(/^\s*tools\\app\s/);
});

it('keeps long labels recognizable when the project ranking changes', () => {
  const paths = [
    '/alpha/nested/shared/packages/app',
    '/beta/nested/shared/packages/app',
    'D:/work/team-frontend-001/app',
    'D:/work/team-frontend-002/app',
  ];
  const names = (order: string[]) =>
    projectRows(order).map((row) => row.trim().split(/\s{2,}/)[0]!);
  const labels = names(paths);
  expect(labels[0]).toContain('alpha');
  expect(labels[1]).toContain('beta');
  expect(labels[2]).toContain('001');
  expect(labels[3]).toContain('002');
  expect(names([...paths].reverse()).reverse()).toEqual(labels);
  for (const label of labels) {
    expect(label.length).toBeLessThanOrEqual(18);
    expect(label).toContain('app');
  }
});

it('reserves literal project names when a shortened label still collides', () => {
  const rows = projectRows([
    'D:\\a\\app',
    'D:\\b\\app',
    '/work/a\\app',
    '/work/app#2',
  ]);

  expect(rows[0]).toMatch(/^\s*app#3\s/);
  expect(rows[1]).toMatch(/^\s*b\\app\s/);
  expect(rows[2]).toMatch(/^\s*a\\app\s/);
  expect(rows[3]).toMatch(/^\s*app#2\s/);
});
