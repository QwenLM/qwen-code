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

const KEY = 'Notification:notify';

const ALL_BLOCKING_CAPABLE_EVENTS: HookEventName[] = [
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolBatch,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.PreCompact,
  HookEventName.PermissionRequest,
  HookEventName.TodoCreated,
  HookEventName.Stop,
  HookEventName.SubagentStop,
  HookEventName.PostToolUseFailure,
  HookEventName.TodoCompleted,
];

const OBSERVATIONAL_EVENTS: HookEventName[] = [
  HookEventName.Notification,
  HookEventName.SessionStart,
  HookEventName.SessionEnd,
  HookEventName.FileChanged,
];

function commandConfig(
  overrides: Partial<CommandHookConfig> = {},
): CommandHookConfig {
  return {
    type: HookType.Command,
    command: 'definitely-not-a-real-hook-binary-xyz',
    ...overrides,
  };
}

function failure(
  config: HookConfig,
  overrides: Partial<HookExecutionResult> = {},
): HookExecutionResult {
  return {
    hookConfig: config,
    eventName: HookEventName.Notification,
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

  it('mutes immediately on ENOENT or exit 127 for a missing own executable, but waits for threshold when first token resolves', () => {
    for (const shape of [
      failure(commandConfig(), { error: enoentError() }),
      failure(commandConfig(), { exitCode: 127 }),
      failure(commandConfig({ command: '/nonexistent/hook-pr1-missing.sh' }), {
        exitCode: 127,
      }),
    ]) {
      const breaker = new HookCircuitBreaker();
      breaker.recordFailure(KEY, shape.hookConfig, shape);
      expect(breaker.isMuted(KEY)).toBe(true);
      expect(breaker.getMuteState(KEY)?.reason).toBe('missing');
      expect(breaker.getMuteState(KEY)?.message).toContain('Fix the path');
    }

    // When the hook's own first token resolves (e.g. node or bash running a
    // script whose internal command is missing), exit 127 counts toward the
    // ordinary threshold instead of muting on the first failure.
    const resolvable = commandConfig({
      command: `"${process.execPath}" /some/audit.js`,
    });
    const breaker = new HookCircuitBreaker();
    breaker.recordFailure(
      KEY,
      resolvable,
      failure(resolvable, { exitCode: 127 }),
    );
    breaker.recordFailure(
      KEY,
      resolvable,
      failure(resolvable, { exitCode: 127 }),
    );
    expect(breaker.isMuted(KEY, resolvable, HookEventName.Notification)).toBe(
      false,
    );
    breaker.recordFailure(
      KEY,
      resolvable,
      failure(resolvable, { exitCode: 127 }),
    );
    expect(breaker.isMuted(KEY, resolvable, HookEventName.Notification)).toBe(
      true,
    );
    expect(breaker.getMuteState(KEY)?.reason).toBe('consecutiveFailures');
    expect(breaker.getMuteState(KEY)?.message).toContain(
      'a command invoked by the hook was not found',
    );
    expect(breaker.getMuteState(KEY)?.message).not.toContain('Fix the path');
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
    expect(breaker.isEligible(config, HookEventName.Notification)).toBe(false);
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

  it('never auto-mutes synchronous command or HTTP hooks on any of the 12 blocking-capable events, while keeping async and observational hooks eligible', () => {
    const breaker = new HookCircuitBreaker();
    const syncCmd = commandConfig({ name: 'default-policy-guard' });
    const syncHttp: HookConfig = {
      type: HookType.Http,
      url: 'https://guard.example/check',
    };
    for (const eventName of ALL_BLOCKING_CAPABLE_EVENTS) {
      for (const config of [syncCmd, syncHttp]) {
        const key = getCircuitBreakerKey(config, eventName);
        expect(breaker.isEligible(config, eventName)).toBe(false);
        for (let i = 0; i < 3; i++) {
          breaker.recordOutcome(
            key,
            config,
            failure(config, { eventName, outcome: 'timeout' }),
          );
        }
        breaker.recordOutcome(
          key,
          config,
          failure(config, { eventName, error: enoentError() }),
        );
        expect(breaker.isMuted(key, config, eventName)).toBe(false);
        expect(breaker.getMuteState(key, config, eventName)).toBeUndefined();
      }
    }
    expect(breaker.getMutedStates()).toEqual([]);

    // Async command hooks on blocking-capable events cannot block and stay eligible.
    for (const eventName of [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.UserPromptSubmit,
    ]) {
      const asyncCmd = commandConfig({
        name: `async-${eventName}`,
        async: true,
      });
      const asyncKey = getCircuitBreakerKey(asyncCmd, eventName);
      expect(breaker.isEligible(asyncCmd, eventName)).toBe(true);
      for (let i = 0; i < 3; i++) {
        breaker.recordOutcome(
          asyncKey,
          asyncCmd,
          failure(asyncCmd, { eventName, outcome: 'timeout' }),
        );
      }
      expect(breaker.isMuted(asyncKey, asyncCmd, eventName)).toBe(true);
    }

    // Observational events remain eligible for synchronous hooks.
    for (const eventName of OBSERVATIONAL_EVENTS) {
      const obsBreaker = new HookCircuitBreaker();
      const obsKey = getCircuitBreakerKey(syncCmd, eventName);
      expect(obsBreaker.isEligible(syncCmd, eventName)).toBe(true);
      for (let i = 0; i < 3; i++) {
        obsBreaker.recordOutcome(
          obsKey,
          syncCmd,
          failure(syncCmd, { eventName, outcome: 'timeout' }),
        );
      }
      expect(obsBreaker.isMuted(obsKey, syncCmd, eventName)).toBe(true);
    }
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
      expect(breaker.isEligible(config, HookEventName.Notification)).toBe(
        false,
      );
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
    const notifyKey = getCircuitBreakerKey(config, HookEventName.Notification);
    const startKey = getCircuitBreakerKey(config, HookEventName.SessionStart);
    expect(notifyKey).not.toBe(startKey);

    const breaker = new HookCircuitBreaker();
    breaker.recordFailure(
      notifyKey,
      config,
      failure(config, { eventName: HookEventName.Notification, exitCode: 127 }),
    );
    expect(breaker.isMuted(notifyKey, config, HookEventName.Notification)).toBe(
      true,
    );
    expect(breaker.isMuted(startKey, config, HookEventName.SessionStart)).toBe(
      false,
    );

    // Even if a blocking config somehow received a muted key, eligibility wins.
    const blockingConfig = commandConfig({ onFailure: 'block' });
    expect(
      breaker.isMuted(notifyKey, blockingConfig, HookEventName.Notification),
    ).toBe(false);
    expect(
      breaker.getMuteState(
        notifyKey,
        blockingConfig,
        HookEventName.Notification,
      ),
    ).toBeUndefined();
  });

  it('keeps an observational key immune after a deliberate synchronous blocking outcome until reset', () => {
    const breaker = new HookCircuitBreaker();
    const config = commandConfig({ name: 'obs-guard' });
    const key = getCircuitBreakerKey(config, HookEventName.Notification);
    breaker.recordOutcome(
      key,
      config,
      failure(config, {
        eventName: HookEventName.Notification,
        outcome: 'blocking',
        exitCode: 2,
      }),
    );
    for (let i = 0; i < 3; i++) {
      breaker.recordOutcome(
        key,
        config,
        failure(config, { eventName: HookEventName.Notification }),
      );
    }
    expect(breaker.isMuted(key, config, HookEventName.Notification)).toBe(
      false,
    );
    expect(
      breaker.getMuteState(key, config, HookEventName.Notification),
    ).toBeUndefined();
    expect(breaker.getMutedStates()).toEqual([]);

    breaker.reset(key);
    for (let i = 0; i < 3; i++) {
      breaker.recordOutcome(
        key,
        config,
        failure(config, { eventName: HookEventName.Notification }),
      );
    }
    expect(breaker.isMuted(key, config, HookEventName.Notification)).toBe(true);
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
    const key = getCircuitBreakerKey(httpConfig, HookEventName.Notification);
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.Notification,
      success: true,
      outcome: 'non_blocking_error',
      error: new Error('HTTP hook returned 500'),
      duration: 1,
    });
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.Notification,
      success: true,
      outcome: 'timeout',
      error: new Error('HTTP hook timed out'),
      duration: 1,
    });
    expect(breaker.isMuted(key, httpConfig, HookEventName.Notification)).toBe(
      false,
    );
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.Notification,
      success: true,
      outcome: 'cancelled',
      error: new Error('aborted'),
      duration: 1,
    });
    expect(breaker.isMuted(key, httpConfig, HookEventName.Notification)).toBe(
      false,
    );
    breaker.recordOutcome(key, httpConfig, {
      hookConfig: httpConfig,
      eventName: HookEventName.Notification,
      success: true,
      outcome: 'non_blocking_error',
      error: new Error('HTTP hook returned 503'),
      duration: 1,
    });
    expect(breaker.isMuted(key, httpConfig, HookEventName.Notification)).toBe(
      true,
    );
    expect(
      breaker.getMuteState(key, httpConfig, HookEventName.Notification)?.reason,
    ).toBe('consecutiveFailures');
  });
});
