/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import {
  HookType,
  type HookConfig,
  type HookExecutionResult,
} from './types.js';

const debugLogger = createDebugLogger('HOOK_CIRCUIT_BREAKER');

/** Consecutive non-blocking failures before a hook is auto-muted. */
export const DEFAULT_HOOK_FAILURE_THRESHOLD = 3;

export type HookMuteReason = 'missing' | 'consecutiveFailures';

export interface HookMuteState {
  /** In-session execution identity of the muted hook (getHookKey). */
  key: string;
  reason: HookMuteReason;
  message: string;
  mutedAt: number;
  failureCount: number;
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
 * reload and to manually re-enabling a hook.
 */
export class HookCircuitBreaker {
  private readonly muted = new Map<string, HookMuteState>();
  private readonly consecutiveFailures = new Map<string, number>();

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

  isMuted(key: string): boolean {
    return this.muted.has(key);
  }

  getMuteState(key: string): HookMuteState | undefined {
    return this.muted.get(key);
  }

  getMutedStates(): HookMuteState[] {
    return [...this.muted.values()];
  }

  /** A success clears the consecutive-failure streak, never an active mute. */
  recordSuccess(key: string): void {
    this.consecutiveFailures.delete(key);
  }

  recordFailure(
    key: string,
    config: HookConfig,
    result: HookExecutionResult,
  ): void {
    if (result.success || !this.isEligible(config) || this.muted.has(key)) {
      return;
    }
    // Cancellations are user intent and blocking outcomes are deliberate
    // decisions, not operational failures.
    if (result.outcome === 'cancelled' || result.outcome === 'blocking') {
      return;
    }

    const missing = isDeterministicMissing(result);
    const failureCount = (this.consecutiveFailures.get(key) ?? 0) + 1;
    this.consecutiveFailures.set(key, failureCount);
    if (!missing && failureCount < this.failureThreshold) return;

    const reason: HookMuteReason = missing ? 'missing' : 'consecutiveFailures';
    const lastError = result.error?.message ?? `exit code ${result.exitCode}`;
    const message = missing
      ? `Hook auto-muted for this session: command or script not found ` +
        `(ENOENT / exit 127). Fix the path, then reload hooks or re-enable ` +
        `the hook to retry. Last error: ${lastError}`
      : `Hook auto-muted for this session after ${failureCount} consecutive ` +
        `failures. Reload hooks or re-enable the hook to retry. ` +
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
      return;
    }
    this.muted.delete(key);
    this.consecutiveFailures.delete(key);
  }
}

/** ENOENT spawn errors and shell exit 127 both mean "not found", deterministically. */
function isDeterministicMissing(result: HookExecutionResult): boolean {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || result.exitCode === 127;
}
