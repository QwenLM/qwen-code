/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  HookCircuitBreaker,
  DEFAULT_HOOK_FAILURE_THRESHOLD,
  getCircuitBreakerKey,
} from './hook-circuit-breaker.js';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
  type HookConfig,
  type HookExecutionResult,
} from './types.js';

const KEY = 'notify:PreToolUse';

function commandConfig(
  overrides: Partial<CommandHookConfig> = {},
): CommandHookConfig {
  return {
    type: HookType.Command,
    command: 'notify.sh',
    ...overrides,
  };
}

function failure(
  config: HookConfig,
  overrides: Partial<HookExecutionResult> = {},
): HookExecutionResult {
  return {
    hookConfig: config,
    eventName: HookEventName.PreToolUse,
    success: false,
    outcome: 'non_blocking_error',
    duration: 1,
    ...overrides,
  };
}

function enoentError(): Error {
  const error = new Error('spawn notify.sh ENOENT') as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

describe('HookCircuitBreaker', () => {
  it('mutes at the default threshold of 3, not at 2', () => {
    expect(DEFAULT_HOOK_FAILURE_THRESHOLD).toBe(3);
    const breaker = new HookCircuitBreaker();
    const config = commandConfig();
    breaker.recordFailure(KEY, config, failure(config));
    breaker.recordFailure(KEY, config, failure(config));
    expect(breaker.isMuted(KEY)).toBe(false);
    breaker.recordFailure(KEY, config, failure(config));
    expect(breaker.isMuted(KEY)).toBe(true);
    expect(breaker.getMuteState(KEY)?.reason).toBe('consecutiveFailures');
    expect(breaker.getMuteState(KEY)?.failureCount).toBe(3);
  });

  it('honors a custom threshold with a lower-bound negative', () => {
    const breaker = new HookCircuitBreaker(2);
    const config = commandConfig();
    breaker.recordFailure(KEY, config, failure(config));
    expect(breaker.isMuted(KEY)).toBe(false);
    breaker.recordFailure(KEY, config, failure(config));
    expect(breaker.isMuted(KEY)).toBe(true);
  });

  it('mutes immediately on ENOENT and exit 127', () => {
    for (const shape of [
      failure(commandConfig(), { error: enoentError() }),
      failure(commandConfig(), { exitCode: 127 }),
    ]) {
      const breaker = new HookCircuitBreaker();
      breaker.recordFailure(KEY, shape.hookConfig, shape);
      expect(breaker.isMuted(KEY)).toBe(true);
      expect(breaker.getMuteState(KEY)?.reason).toBe('missing');
    }
  });

  it('a success clears the streak but never an active mute', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig();
    breaker.recordFailure(KEY, config, failure(config));
    breaker.recordFailure(KEY, config, failure(config));
    breaker.recordSuccess(KEY);
    breaker.recordFailure(KEY, config, failure(config));
    breaker.recordFailure(KEY, config, failure(config));
    expect(breaker.isMuted(KEY)).toBe(false);
    breaker.recordFailure(KEY, config, failure(config));
    expect(breaker.isMuted(KEY)).toBe(true);
    breaker.recordSuccess(KEY);
    expect(breaker.isMuted(KEY)).toBe(true);
  });

  it('never mutes onFailure:block hooks, even on ENOENT (fail-closed)', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig({ onFailure: 'block' });
    expect(breaker.isEligible(config)).toBe(false);
    for (let i = 0; i < 10; i++) {
      breaker.recordFailure(
        KEY,
        config,
        failure(config, { error: enoentError() }),
      );
    }
    expect(breaker.isMuted(KEY)).toBe(false);
    expect(breaker.getMutedStates()).toEqual([]);
  });

  it('never mutes function or prompt hooks', () => {
    const breaker = new HookCircuitBreaker();
    const fn: HookConfig = {
      type: HookType.Function,
      callback: async () => true,
      errorMessage: 'failed',
    };
    const prompt: HookConfig = { type: HookType.Prompt, prompt: 'check' };
    for (const config of [fn, prompt]) {
      expect(breaker.isEligible(config)).toBe(false);
      for (let i = 0; i < 5; i++) {
        breaker.recordFailure(KEY, config, failure(config));
      }
    }
    expect(breaker.getMutedStates()).toEqual([]);
  });

  it('ignores cancelled and blocking outcomes, and successes', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig();
    for (let i = 0; i < 5; i++) {
      breaker.recordFailure(
        KEY,
        config,
        failure(config, { outcome: 'cancelled' }),
      );
      breaker.recordFailure(
        KEY,
        config,
        failure(config, { outcome: 'blocking' }),
      );
      breaker.recordFailure(KEY, config, {
        ...failure(config),
        success: true,
        outcome: 'success',
      });
    }
    expect(breaker.isMuted(KEY)).toBe(false);
  });

  it('counts timeouts toward the threshold', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig();
    for (let i = 0; i < 3; i++) {
      breaker.recordFailure(
        KEY,
        config,
        failure(config, { outcome: 'timeout' }),
      );
    }
    expect(breaker.isMuted(KEY)).toBe(true);
  });

  it('reset(key) recovers one hook; reset() recovers all', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig();
    breaker.recordFailure('a', config, failure(config, { exitCode: 127 }));
    breaker.recordFailure('b', config, failure(config, { exitCode: 127 }));
    breaker.reset('a');
    expect(breaker.isMuted('a')).toBe(false);
    expect(breaker.isMuted('b')).toBe(true);
    breaker.reset();
    expect(breaker.getMutedStates()).toEqual([]);
    // The streak was cleared too: one failure no longer mutes.
    breaker.recordFailure('b', config, failure(config));
    expect(breaker.isMuted('b')).toBe(false);
  });

  it('exposes mute states with reason and message for diagnostics', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig({ name: 'notify' });
    breaker.recordFailure(KEY, config, failure(config, { exitCode: 127 }));
    const states = breaker.getMutedStates();
    expect(states).toHaveLength(1);
    expect(states[0].key).toBe(KEY);
    expect(states[0].reason).toBe('missing');
    expect(states[0].message).toContain('auto-muted');
    expect(states[0].message).toContain('/hooks');
    expect(states[0].mutedAt).toBeGreaterThan(0);
  });

  it('isolates breaker keys per event and never treats ineligible configs as muted', () => {
    const config = commandConfig();
    const preKey = getCircuitBreakerKey(config, HookEventName.PreToolUse);
    const postKey = getCircuitBreakerKey(config, HookEventName.PostToolUse);
    expect(preKey).not.toBe(postKey);

    const breaker = new HookCircuitBreaker();
    breaker.recordFailure(postKey, config, failure(config, { exitCode: 127 }));
    expect(breaker.isMuted(postKey, config)).toBe(true);
    expect(breaker.isMuted(preKey, config)).toBe(false);

    // Even if a blocking config somehow received a muted key, eligibility wins.
    const blockingConfig = commandConfig({ onFailure: 'block' });
    expect(breaker.isMuted(postKey, blockingConfig)).toBe(false);
    expect(breaker.getMuteState(postKey, blockingConfig)).toBeUndefined();
  });

  it('never mutes a key after a deliberate synchronous blocking outcome', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig({ name: 'default-sync-guard' });
    const key = getCircuitBreakerKey(config, HookEventName.PreToolUse);
    breaker.recordOutcome(
      key,
      config,
      failure(config, { outcome: 'blocking', exitCode: 2 }),
    );
    for (let i = 0; i < 3; i++) {
      breaker.recordOutcome(key, config, failure(config));
    }
    expect(breaker.isMuted(key, config)).toBe(false);
    expect(breaker.getMuteState(key, config)).toBeUndefined();
    expect(breaker.getMutedStates()).toEqual([]);

    breaker.reset(key);
    for (let i = 0; i < 3; i++) {
      breaker.recordOutcome(key, config, failure(config));
    }
    expect(breaker.isMuted(key, config)).toBe(true);
  });

  it('keeps an HTTP hook that denied a call eligible after later failures', () => {
    const breaker = new HookCircuitBreaker();
    const config: HookConfig = { type: HookType.Http, url: 'https://guard' };
    const key = getCircuitBreakerKey(config, HookEventName.PreToolUse);
    breaker.recordOutcome(
      key,
      config,
      failure(config, { outcome: 'blocking' }),
    );
    for (let i = 0; i < 3; i++) {
      breaker.recordOutcome(
        key,
        config,
        failure(config, { success: true, outcome: 'non_blocking_error' }),
      );
    }
    expect(breaker.isMuted(key, config)).toBe(false);
  });

  it('counts exit-2 failures for async hooks while never muting sync exit-2 blocks', () => {
    const breaker = new HookCircuitBreaker();
    const syncConfig = commandConfig({ name: 'sync-guard' });
    const asyncConfig = commandConfig({ name: 'async-syntax', async: true });
    for (let i = 0; i < 3; i++) {
      breaker.recordFailure(
        'sync',
        syncConfig,
        failure(syncConfig, { outcome: 'blocking', exitCode: 2 }),
      );
      breaker.recordFailure(
        'async',
        asyncConfig,
        failure(asyncConfig, { outcome: 'blocking', exitCode: 2 }),
      );
    }
    expect(breaker.isMuted('sync', syncConfig)).toBe(false);
    expect(breaker.isMuted('async', asyncConfig)).toBe(true);
  });

  it('counts HTTP non-blocking errors and timeouts even when result.success is true, and keeps cancellations neutral', () => {
    const breaker = new HookCircuitBreaker();
    const httpConfig: HookConfig = {
      type: HookType.Http,
      url: 'http://127.0.0.1:9/hook',
      name: 'webhook',
    };
    const key = getCircuitBreakerKey(httpConfig, HookEventName.PreToolUse);
    // Two HTTP 500s (`success: true, outcome: 'non_blocking_error'`).
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.PreToolUse,
      success: true,
      outcome: 'non_blocking_error',
      error: new Error('HTTP hook returned 500'),
      duration: 1,
    });
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.PreToolUse,
      success: true,
      outcome: 'timeout',
      error: new Error('HTTP hook timed out'),
      duration: 1,
    });
    expect(breaker.isMuted(key, httpConfig)).toBe(false);
    // Cancelled call (`success: true, outcome: 'cancelled'`) must neither mute
    // nor reset the streak of 2.
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.PreToolUse,
      success: true,
      outcome: 'cancelled',
      error: new Error('aborted'),
      duration: 1,
    });
    expect(breaker.isMuted(key, httpConfig)).toBe(false);
    // 3rd failure tips the breaker because the cancellation did not clear it.
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.PreToolUse,
      success: true,
      outcome: 'non_blocking_error',
      error: new Error('HTTP hook returned 503'),
      duration: 1,
    });
    expect(breaker.isMuted(key, httpConfig)).toBe(true);
    expect(breaker.getMuteState(key, httpConfig)?.reason).toBe(
      'consecutiveFailures',
    );
  });
});
