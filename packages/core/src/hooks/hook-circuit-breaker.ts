/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  getHookKey,
  HookType,
  type HookConfig,
  type HookEventName,
  type HookExecutionResult,
} from './types.js';

const debugLogger = createDebugLogger('HOOK_CIRCUIT_BREAKER');

/** Consecutive non-blocking failures before a hook is auto-muted. */
export const DEFAULT_HOOK_FAILURE_THRESHOLD = 3;

export type HookMuteReason = 'missing' | 'consecutiveFailures';

export interface HookMuteState {
  /** In-session circuit-breaker key of the muted hook. */
  key: string;
  reason: HookMuteReason;
  message: string;
  mutedAt: number;
  failureCount: number;
}

/**
 * In-session identity used by {@link HookCircuitBreaker}. Prefixes the
 * event name ahead of {@link getHookKey} so the same command configured on
 * two different events (for example a failing non-blocking PostToolUse hook
 * and a PreToolUse safety hook) never shares mute state across events.
 */
export function getCircuitBreakerKey(
  config: HookConfig,
  eventName: HookEventName,
): string {
  return `${eventName}:${getHookKey(config, eventName)}`;
}

/**
 * Session-scoped circuit breaker for non-blocking command/http hooks.
 * A hook that keeps failing operationally (missing executable, repeated
 * errors) is muted for the rest of the session so it stops consuming
 * execution slots and flooding the model context with failure notices.
 *
 * Fail-closed guard: a hook with `onFailure: 'block'` is NEVER auto-muted —
 * blocking hooks are safety decisions and must keep running (and keep
 * blocking) no matter how often they fail. Function and prompt hooks are
 * likewise ineligible.
 *
 * Muting survives successes and resets only on `reset()` — wired to hook
 * reload (`/hooks`) and to programmatic re-enable (`HookSystem.setHookEnabled`).
 */
export class HookCircuitBreaker {
  private readonly muted = new Map<string, HookMuteState>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly blockingKeys = new Set<string>();

  constructor(
    private readonly failureThreshold: number = DEFAULT_HOOK_FAILURE_THRESHOLD,
  ) {}

  /** Only non-blocking command/http hooks may ever be auto-muted. */
  isEligible(config: HookConfig): boolean {
    if (config.type !== HookType.Command && config.type !== HookType.Http) {
      return false;
    }
    return config.onFailure !== 'block';
  }

  /**
   * Whether `key` is auto-muted. Passing `config` re-checks eligibility as
   * defense in depth so an ineligible hook (for example `onFailure: 'block'`)
   * can never be skipped even if another hook shared its key.
   */
  isMuted(key: string, config?: HookConfig): boolean {
    if (this.blockingKeys.has(key)) return false;
    if (config !== undefined && !this.isEligible(config)) return false;
    return this.muted.has(key);
  }

  getMuteState(key: string, config?: HookConfig): HookMuteState | undefined {
    if (this.blockingKeys.has(key)) return undefined;
    if (config !== undefined && !this.isEligible(config)) return undefined;
    return this.muted.get(key);
  }

  getMutedStates(): HookMuteState[] {
    return [...this.muted.values()];
  }

  /** A success clears the consecutive-failure streak, never an active mute. */
  recordSuccess(key: string): void {
    this.consecutiveFailures.delete(key);
  }

  /**
   * Classify a finished hook execution and update the breaker. Unlike a raw
   * `result.success` check, this handles HTTP hooks whose operational errors
   * (5xx, timeout, connection refusal) report `success: true` with
   * `outcome: 'non_blocking_error' | 'timeout'`, and keeps cancellations
   * neutral so a cancelled call neither trips nor resets the streak.
   */
  recordOutcome(
    key: string,
    config: HookConfig,
    result: HookExecutionResult,
  ): void {
    if (result.outcome === 'cancelled') return;
    if (
      result.outcome === 'blocking' &&
      !(config.type === HookType.Command && config.async === true)
    ) {
      this.blockingKeys.add(key);
      this.recordSuccess(key);
      return;
    }
    if (isOperationalFailure(config, result)) {
      this.recordFailure(key, config, result);
      return;
    }
    if (result.success) {
      this.recordSuccess(key);
    }
  }

  recordFailure(
    key: string,
    config: HookConfig,
    result: HookExecutionResult,
  ): void {
    if (
      !isOperationalFailure(config, result) ||
      !this.isEligible(config) ||
      this.blockingKeys.has(key) ||
      this.muted.has(key)
    ) {
      return;
    }

    const missing = isDeterministicMissing(result);
    const failureCount = (this.consecutiveFailures.get(key) ?? 0) + 1;
    this.consecutiveFailures.set(key, failureCount);
    if (!missing && failureCount < this.failureThreshold) return;

    const reason: HookMuteReason = missing ? 'missing' : 'consecutiveFailures';
    const stderrFirstLine = result.stderr
      ?.split('\n')
      .map((line) => stripAnsiAndControl(line).trim())
      .find((line) => line !== '');
    const rawError =
      result.error?.message ??
      (stderrFirstLine
        ? `exit code ${result.exitCode}: ${stderrFirstLine}`
        : `exit code ${result.exitCode}`);
    const lastError = stripAnsiAndControl(rawError)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    const message = missing
      ? `Hook auto-muted for this session: command or script not found ` +
        `(ENOENT / exit 127). Fix the path, then reload hooks (for example ` +
        `via /hooks) to retry. Last error: ${lastError}`
      : `Hook auto-muted for this session after ${failureCount} consecutive ` +
        `failures. Reload hooks (for example via /hooks) to retry. ` +
        `Last error: ${lastError}`;
    this.muted.set(key, {
      key,
      reason,
      message,
      mutedAt: Date.now(),
      failureCount,
    });
    debugLogger.warn(
      `Hook ${config.name || key} auto-muted (${reason}): ${message}`,
    );
  }

  /** Reset one hook (manual recovery) or the whole breaker (reload). */
  reset(key?: string): void {
    if (key === undefined) {
      this.muted.clear();
      this.consecutiveFailures.clear();
      this.blockingKeys.clear();
      return;
    }
    this.muted.delete(key);
    this.consecutiveFailures.delete(key);
    this.blockingKeys.delete(key);
  }
}

/**
 * Whether a hook result represents an operational failure for breaker
 * accounting. Cancellations are user intent; a synchronous blocking outcome
 * (exit 2 or HTTP deny) is a deliberate decision. HTTP hooks report 5xx,
 * timeouts, and transport failures with `success: true` plus a failing
 * `outcome`, so `outcome` is inspected before `result.success`.
 */
function isOperationalFailure(
  config: HookConfig,
  result: HookExecutionResult,
): boolean {
  if (result.outcome === 'cancelled') return false;
  if (result.outcome === 'blocking') {
    return config.type === HookType.Command && config.async === true;
  }
  if (result.outcome === 'non_blocking_error' || result.outcome === 'timeout') {
    return true;
  }
  return !result.success;
}

/** ENOENT spawn errors and shell exit 127 both mean "not found", deterministically. */
function isDeterministicMissing(result: HookExecutionResult): boolean {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || result.exitCode === 127;
}
