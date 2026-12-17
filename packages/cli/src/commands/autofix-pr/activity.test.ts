/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  appendActivity,
  readActivity,
  type WatchActivity,
} from './activity.js';

it('coalesces a report, retaining the last outcome beyond the event window', () => {
  let activity = appendActivity(
    undefined,
    'failed',
    'ciFailed',
    'ciFailed',
    'review',
  );
  expect(activity.events.map((event) => event.kind)).toEqual([
    'failed',
    'ciFailed',
    'review',
  ]);
  const fix = activity.events[0];
  for (let i = 0; i < 12; i++) activity = appendActivity(activity, 'pushed');
  expect(activity.events.map((event) => event.kind)).toEqual(
    Array(12).fill('pushed'),
  );
  expect(readActivity(activity)?.lastFix).toEqual(fix);
});

it('validates canonical timestamps, recovers outcome lastFix, rejects non-outcome lastFix, and keeps lastFix when all events are invalid', () => {
  const validAt = '2026-12-12T01:02:03.000Z';
  const fix = { kind: 'failed' as const, at: validAt };

  expect(
    readActivity({
      events: [
        { kind: 'review', at: '2026-02-30T00:00:00.000Z' },
        { kind: 'review', at: '2026-12-12T01:02:03.00Z' },
        { kind: 'review', at: validAt },
      ],
    }),
  ).toEqual({ events: [{ kind: 'review', at: validAt }] });

  expect(
    readActivity({
      events: [fix, { kind: 'review', at: validAt }],
    }),
  ).toEqual({
    events: [fix, { kind: 'review', at: validAt }],
    lastFix: fix,
  });

  expect(
    readActivity({
      events: [{ kind: 'review', at: validAt }],
      lastFix: { kind: 'review', at: validAt },
    }),
  ).toEqual({ events: [{ kind: 'review', at: validAt }] });
  expect(
    readActivity({
      events: [{ kind: 'review', at: 'short-at' }],
      lastFix: { kind: 'review', at: validAt },
    }),
  ).toBeUndefined();

  const kept = readActivity({
    events: [{ kind: 'review', at: 'short-at' }],
    lastFix: { ...fix, error: 'private' } as WatchActivity['lastFix'],
  });
  expect(kept).toEqual({ events: [], lastFix: fix });
  expect(appendActivity(kept, 'pushed').lastFix).toEqual(fix);
});
