/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { expect, it } from 'vitest';
import { eventResult } from './ChannelEventsPage';

it.each([
  ['failed', undefined, 'failed'],
  ['failed_ambiguous', undefined, 'failed'],
  ['repo_failed', undefined, 'failed'],
  ['cursor_aged_out', undefined, 'failed'],
  ['degraded', 'watch_budget_low', 'failed'],
  ['degraded', 'watch_budget_recovered', 'success'],
  ['degraded', 'watch_reconcile_recovered', 'success'],
  ['skipped', 'github_api_error', 'failed'],
  ['skipped', 'sender_denied', 'filtered'],
  ['skipped', 'sender_pairing_required', 'filtered'],
  ['skipped', 'mention_required', 'filtered'],
  ['suppressed', undefined, 'filtered'],
  ['posting', undefined, 'pending'],
  ['running', undefined, 'pending'],
  ['reply_pending', undefined, 'pending'],
  ['accepted', undefined, 'success'],
  ['posted', undefined, 'success'],
  ['ok', undefined, 'success'],
  ['delivered', undefined, 'success'],
  ['retired', 'dead_letter', 'failed'],
  ['retired', undefined, undefined],
  ['cancelled', undefined, undefined],
  ['future', 'unknown', undefined],
] as const)('classifies %s (%s) as %s', (outcome, reason, expected) => {
  expect(eventResult(outcome, reason)).toBe(expected);
});
