/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openTeamUsage } from './managed-team-usage.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'team-usage-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-31T23:59:59.999Z'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

it('persists monthly totals and separates unknown usage from zero', () => {
  const usage = openTeamUsage(directory);
  usage.setBudget(null, 5);
  usage.setBudget('a', 2);
  usage.record('a', 'ws', 'model', 4);
  usage.record('a', 'ws', 'model', null);
  usage.record('a', 'ws', 'model', 0);
  usage.record('a', 'ws', 'model', 3);
  const december = usage.summary(null);
  expect(december).toEqual({
    month: '2026-12',
    rows: [
      {
        actorId: 'a',
        workspaceId: 'ws',
        modelId: 'model',
        tokens: 7,
        unknown: 1,
        requests: 4,
      },
    ],
    budgets: [
      { actorId: null, tokens: 5 },
      { actorId: 'a', tokens: 2 },
    ],
  });

  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  const reopened = openTeamUsage(directory);
  expect(reopened.summary(null)).toEqual({
    month: '2027-01',
    rows: [],
    budgets: december.budgets,
  });
  reopened.record('a', 'ws', 'model', null);
  expect(reopened.summary('a').rows).toMatchObject([
    { tokens: 0, unknown: 1, requests: 1 },
  ]);
  expect(reopened.summary(null, '2026-12')).toEqual(december);
});

it('groups by all three IDs and exposes only personal rows and budgets', () => {
  const usage = openTeamUsage(directory);
  usage.record('a', 'ws', 'm', 1);
  usage.record('a', 'ws', 'other', 2);
  usage.record('a', 'ws2', 'm', 3);
  usage.record('b', 'ws', 'm', 4);
  usage.setBudget(null, 10);
  usage.setBudget('a', 3);
  usage.setBudget('b', 4);
  usage.setBudget('a', 6);
  const member = usage.summary('a');
  expect(member.rows).toMatchObject([
    { actorId: 'a', workspaceId: 'ws', modelId: 'm', tokens: 1 },
    { actorId: 'a', workspaceId: 'ws', modelId: 'other', tokens: 2 },
    { actorId: 'a', workspaceId: 'ws2', modelId: 'm', tokens: 3 },
  ]);
  expect(member.budgets).toEqual([{ actorId: 'a', tokens: 6 }]);
  expect(usage.summary(null).rows).toHaveLength(4);
  usage.setBudget('a', null);
  usage.setBudget(null, null);
  expect(openTeamUsage(directory).summary(null).budgets).toEqual([
    { actorId: 'b', tokens: 4 },
  ]);
});

it('rejects invalid inputs and overflow without changing stored usage', () => {
  const usage = openTeamUsage(directory);
  const max = Number.MAX_SAFE_INTEGER;
  usage.record('a', 'ws', 'm', max);
  usage.setBudget('a', max);
  const before = usage.summary(null);
  for (const n of [-1, 0.5, NaN, Infinity, max + 1]) {
    expect(() => usage.record('a', 'ws2', 'm', n)).toThrow('invalid_input');
    expect(() => usage.setBudget('a', n)).toThrow('invalid_input');
  }
  expect(() => usage.record('a', 'ws', 'm', 1)).toThrow('invalid_input');
  expect(() => usage.setBudget(null, 0)).toThrow('invalid_input');
  expect(() => usage.record('', 'ws', 'm', 1)).toThrow('invalid_input');
  expect(() => usage.record('a', ' ', 'm', 1)).toThrow('invalid_input');
  expect(() => usage.record('a', 'ws', '', 1)).toThrow('invalid_input');
  expect(() => usage.setBudget('', 1)).toThrow('invalid_input');
  expect(() => usage.summary(' ')).toThrow('invalid_input');
  for (const month of ['', '2026-1', '2026-00', '2026-13', '2026-12-01']) {
    expect(() => usage.summary(null, month)).toThrow('invalid_input');
  }
  expect(usage.summary(null)).toEqual(before);
  expect(openTeamUsage(directory).summary(null)).toEqual(before);
});
