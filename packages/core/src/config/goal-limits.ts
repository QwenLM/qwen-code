/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GOAL_DEFAULT_TOKEN_BUDGET } from '../goals/goal-protocol.js';

/**
 * Resolves the operator's Goal token budget setting to the grant the Goal
 * runtime arms on each new Goal.
 *
 * A positive integer is the grant. `0` opts out -- the runtime treats a
 * non-finite grant as "arm nothing", and a Goal with no `tokenBudget` field
 * runs unbounded, so the opt-out never has to persist `Infinity`. `-1` is an
 * alias for `0`, matching the sibling budget settings where `-1` means
 * unlimited. Anything else (absent, other negative, fractional, NaN,
 * non-number) is the default; the caller decides whether that deserves a
 * warning via `isValidGoalTokenBudget`.
 */
export function normalizeGoalTokenBudget(value: unknown): number {
  if (value === 0 || value === -1) return Number.POSITIVE_INFINITY;
  return isValidGoalTokenBudget(value) ? value : GOAL_DEFAULT_TOKEN_BUDGET;
}

/**
 * Largest accepted `model.goalTokenBudget`: 10x the built-in default.
 *
 * The bound is a typo guard, not a policy on long runs. The population for
 * this setting is exactly "people typing zeros into a safety bound", and a
 * silent extra zero disarms the runaway-spend guard the setting exists for;
 * an operator who genuinely wants more autonomy than 300M tokens per window
 * has the explicit opt-out (`0`/`-1`) instead. Values above the cap fall
 * back to the default and land in the debug log like every other invalid
 * value.
 */
export const GOAL_TOKEN_BUDGET_CAP = 10 * GOAL_DEFAULT_TOKEN_BUDGET;

/**
 * True for the values `normalizeGoalTokenBudget` honours (`-1` as the
 * opt-out alias for `0`, positives up to `GOAL_TOKEN_BUDGET_CAP`); false for
 * the values that fall back to the default.
 */
export function isValidGoalTokenBudget(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value === -1 || (value >= 0 && value <= GOAL_TOKEN_BUDGET_CAP))
  );
}

/**
 * Largest accepted `model.goalMaxTurns`.
 *
 * A typo guard on the same reasoning as `GOAL_TOKEN_BUDGET_CAP`, sized well
 * above any cadence a user would ask for by hand: a Goal that genuinely
 * wants more turns than this wants no turn ceiling, which is the default.
 */
export const GOAL_MAX_TURNS_CAP = 10_000;

/**
 * Largest accepted `model.goalMaxActiveMinutes`: one week of active time.
 *
 * Active time accrues while the Goal stays active in a running process, so a
 * week of it is already far past any single authorization a user would grant
 * deliberately.
 */
export const GOAL_MAX_ACTIVE_MINUTES_CAP = 7 * 24 * 60;

/**
 * True for the values `normalizeGoalMaxTurns` honours: `0` and its alias `-1`
 * for no ceiling, or a positive integer up to `GOAL_MAX_TURNS_CAP`.
 */
export function isValidGoalMaxTurns(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value === -1 || (value >= 0 && value <= GOAL_MAX_TURNS_CAP))
  );
}

/**
 * Resolves the operator's Goal turn budget to the grant the runtime arms.
 *
 * Unlike the token budget, the default is no ceiling: a turn budget is a
 * cadence a user asks for, not a runaway-spend guard every Goal needs, so an
 * absent or invalid setting arms nothing rather than falling back to a
 * number nobody chose. Direct Config embedders may use `0` or `-1` as an
 * opt-out; the CLI rejects `0` as a likely typo before this layer. The runtime
 * spells "arm nothing" as a non-finite grant.
 */
export function normalizeGoalMaxTurns(value: unknown): number {
  if (!isValidGoalMaxTurns(value) || value === -1 || value === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return value;
}

/**
 * True for the values `normalizeGoalMaxActiveMinutes` honours: `0` and its
 * alias `-1` for no ceiling, or a positive integer up to
 * `GOAL_MAX_ACTIVE_MINUTES_CAP`.
 */
export function isValidGoalMaxActiveMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value === -1 || (value >= 0 && value <= GOAL_MAX_ACTIVE_MINUTES_CAP))
  );
}

/**
 * Resolves the host's Goal active-time budget to the grant the runtime arms,
 * in milliseconds. Defaults to no ceiling, exactly like
 * `normalizeGoalMaxTurns`.
 */
export function normalizeGoalMaxActiveMinutes(value: unknown): number {
  if (!isValidGoalMaxActiveMinutes(value) || value === -1 || value === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return value * 60_000;
}
