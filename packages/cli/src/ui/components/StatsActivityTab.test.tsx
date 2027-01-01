/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { expect, it } from 'vitest';
import type { StatsData } from '../utils/statsDataService.js';
import { clipToWidth, getCachedStringWidth } from '../utils/textUtils.js';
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

  const lines = frame.trimEnd().split('\n');
  const header = lines.findLastIndex((line) =>
    /Project\s+Sessions\s+Tokens/.test(line),
  );
  const rows = lines.slice(header + 1);
  expect(rows).toHaveLength(Math.min(paths.length, 5));
  return rows;
}

function projectNames(paths: string[]) {
  return projectRows(paths).map((row) => {
    // Read the full 22-column cell, including padding, so overflow stays visible.
    const name = clipToWidth(row, 22).trim();
    expect(getCachedStringWidth(name)).toBeLessThanOrEqual(18);
    return name;
  });
}

it('preserves consecutive spaces inside a full-width project label', () => {
  expect(projectNames(['/work/项目  data science'])).toEqual([
    '项目  data science',
  ]);
});

it('shows an ellipsis for names and parent directories sanitized to empty text', () => {
  expect(projectNames(['/work/\u202e', '/\u2066/app', '/other/app'])).toEqual([
    '…',
    '…/app',
    'other/app',
  ]);
});

it('reserves two columns for the number when long labels still collide', () => {
  const labels = projectNames([
    '/common-prefix-one-same-tail/项目abcdefghijklmnop',
    '/common-prefix-two-same-tail/项目abcdefghijklmnop',
  ]);
  expect(labels[1]).toBe('项目abcdefghijkl#2');
  expect(getCachedStringWidth(labels[1]!)).toBe(18);
});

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
  const labels = projectNames(paths);
  expect(labels[0]).toContain('alpha');
  expect(labels[1]).toContain('beta');
  expect(labels[2]).toContain('001');
  expect(labels[3]).toContain('002');
  expect(projectNames([...paths].reverse()).reverse()).toEqual(labels);
  for (const label of labels) {
    expect(label).toContain('app');
  }
});

it('uses the drive before numbering a label that collides with a literal name', () => {
  const rows = projectRows([
    'D:\\a\\app',
    'D:\\b\\app',
    '/work/a\\app',
    '/work/app#2',
  ]);

  expect(rows[0]).toMatch(/^\s*D:\\a\\app\s/);
  expect(rows[1]).toMatch(/^\s*b\\app\s/);
  expect(rows[2]).toMatch(/^\s*a\\app\s/);
  expect(rows[3]).toMatch(/^\s*app#2\s/);
});

it('compares and displays single-line names and ancestors', () => {
  expect(
    projectNames([
      '/work/ap\u202ep',
      '/other/app',
      '/one/te\u2066am\nspace/ui',
      '/two/team space/ui',
      '/work/one\r\ntw\u0007o',
    ]),
  ).toEqual([
    'work/app',
    'other/app',
    'one/team space/ui',
    'two/team space/ui',
    'one two',
  ]);
});

it('keeps distinctive leaf endings without inventing a parent at the POSIX root', () => {
  const labels = projectNames([
    '/work/project-alpha-2026-01',
    '/work/project-alpha-2026-02',
    '/workspace-long-name-A',
    '/workspace-long-name-B',
  ]);
  expect(labels[0]).toMatch(/-01$/);
  expect(labels[1]).toMatch(/-02$/);
  expect(labels[2]).toMatch(/-A$/);
  expect(labels[3]).toMatch(/-B$/);
  for (const label of labels) {
    expect(label).not.toContain('/');
  }
});

it('keeps whole graphemes and fits wide labels into 18 terminal columns', () => {
  const labels = projectNames([
    '/long-shared-prefix-e\u0301abc/app',
    '/long-shared-prefix-👩‍💻abc/app',
    '/团队管理项目工作区甲',
    '/团队管理项目工作区乙',
  ]);
  expect(labels[0]).toContain('e\u0301abc/app');
  expect(labels[1]).toContain('👩‍💻abc/app');
  expect(labels[2]).toMatch(/甲$/);
  expect(labels[3]).toMatch(/乙$/);

  const nested = projectNames([
    '/共享的超长工作目录甲/项目',
    '/共享的超长工作目录乙/项目',
  ]);
  expect(nested[0]).toContain('甲/项目');
  expect(nested[1]).toContain('乙/项目');
});

it('marks skipped directories even when the ancestor leaves zero or one column', () => {
  const labels = projectNames([
    '/abcdefghijklmn/sub/app',
    '/abcdefghijklm/sub/app',
  ]);
  for (const label of labels) {
    expect(label).toContain('/…/app');
  }
});

it('resolves repeated collisions independently of rank and reserves literal names', () => {
  const paths = [
    '/common-prefix-one-same-tail/app',
    '/common-prefix-two-same-tail/app',
    '/work/app#2',
  ];
  const labels = projectNames(paths);
  expect(new Set(labels).size).toBe(3);
  expect(labels[2]).toBe('app#2');
  expect(labels).toContain('app#3');
  expect(projectNames([...paths].reverse()).reverse()).toEqual(labels);
});
