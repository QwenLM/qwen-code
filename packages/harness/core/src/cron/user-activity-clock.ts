/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A finer-grained presence clock supplied by the host, returning the epoch millisecond of
 * the last real user interaction.
 *
 * Turn submission is too coarse for a threshold of minutes. A `/loop` task firing
 * every five minutes means someone reading its output, typing nothing, looks
 * identical to someone who walked away — the submission clock only moves when they
 * send something. The TUI already keeps exactly the clock this needs, updated on
 * every real keypress in the central input handler with automated terminal
 * responses and passive cursor drift excluded.
 *
 * Injected rather than imported because that clock lives in the CLI package and
 * core cannot depend on it. Same shape as the loading provider the cron scheduler
 * already uses.
 *
 * Stays process-level while the submission clock it overrides does not: a
 * physical keyboard belongs to the process, not to a conversation, so sharing it
 * across sessions is correct here. `CronManager.getUserIdleDurationMs` reads it
 * first and falls back to that session's own submission time.
 *
 * Hosts without a keyboard — headless, SDK, remote worker — register nothing and
 * keep the submission clock, which for them is the only interaction there is.
 */
let userActivityClock: (() => number | undefined) | undefined;

export function registerUserActivityClock(
  clock: (() => number | undefined) | undefined,
): void {
  userActivityClock = clock;
}

/**
 * The host's answer, or undefined when no host registered a clock or the clock
 * has nothing to report.
 */
export function readUserActivityClock(): number | undefined {
  return userActivityClock?.();
}
