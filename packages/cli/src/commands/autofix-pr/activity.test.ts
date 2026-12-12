/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { appendActivity, readActivity } from './activity.js';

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
