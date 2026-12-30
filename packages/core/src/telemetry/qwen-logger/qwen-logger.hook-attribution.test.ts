/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { HookCallEvent } from '../types.js';
import { QwenLogger } from './qwen-logger.js';

vi.mock('../../config/installationManager.js', () => ({
  InstallationManager: class {
    getInstallationId() {
      return 'test';
    }
  },
}));

function log(event: HookCallEvent) {
  const logger = QwenLogger.getInstance({
    getUsageStatisticsEnabled: () => true,
    getSessionId: () => 'test',
    getAuthType: () => undefined,
    getCliVersion: () => 'test',
    getModel: () => 'test',
    getContentGeneratorConfig: () => ({}),
  } as Config)!;
  const enqueue = vi.spyOn(logger, 'enqueueLogEvent');
  vi.spyOn(logger, 'flushIfNeeded').mockImplementation(() => {});
  try {
    logger.logHookCallEvent(event);
    expect(enqueue).toHaveBeenCalledOnce();
    return enqueue.mock.calls[0][0];
  } finally {
    vi.restoreAllMocks();
    Reflect.deleteProperty(QwenLogger, 'instance');
  }
}

describe('hook usage attribution', () => {
  it.each([
    ['http', true, 'error', 'http_status', 'http_status'],
    ['http', true, 'error', undefined, 'unknown'],
    ['http', true, 'timeout', undefined, 'timeout'],
    ['http', true, 'cancelled', undefined, 'cancelled'],
    ['http', false, 'blocked', 'transport_error', 'transport_error'],
    ['http', false, 'blocked', undefined, undefined],
    ['prompt', false, 'error', 'model_error', 'model_error'],
    ['function', false, 'error', 'callback_error', 'callback_error'],
    ['function', true, 'success', undefined, undefined],
    ['http', false, undefined, undefined, 'unknown'],
    ['http', true, undefined, undefined, undefined],
  ] as const)(
    'logs %s success=%s outcome=%s type=%s',
    (hookType, success, outcome, errorType, expected) => {
      const event = new HookCallEvent(
        'PreToolUse',
        hookType,
        '/bin/check --token=secret',
        {},
        35,
        success,
      );
      event.outcome = outcome;
      event.error_type = errorType;
      expect(log(event).properties).toStrictEqual({
        hook_event_name: 'PreToolUse',
        hook_type: hookType,
        hook_name: 'check',
        duration_ms: 35,
        success: success ? 1 : 0,
        exit_code: undefined,
        ...(outcome ? { outcome } : {}),
        ...(expected ? { error_type: expected } : {}),
      });
    },
  );

  const secret = 'https://private.example/?token=sensitive';

  it.each([
    [true, 0, 'success', undefined],
    [false, 1, 'error', 'execution_error'],
    [false, 2, 'blocked', 'timeout'],
    [true, undefined, 'success', undefined],
    [false, undefined, undefined, undefined],
    [false, undefined, secret, secret],
  ] as const)(
    'keeps only original command properties for success=%s exit=%s outcome=%s',
    (success, exitCode, outcome, errorType) => {
      const event = new HookCallEvent(
        'PreToolUse',
        'command',
        `/bin/check --token=${secret}`,
        { secret },
        35,
        success,
        { secret },
        exitCode,
        secret,
        secret,
        secret,
      );
      Object.assign(event, { outcome, error_type: errorType });
      const rum = log(event);
      expect(rum.properties).toStrictEqual({
        hook_event_name: 'PreToolUse',
        hook_type: 'command',
        hook_name: 'check',
        duration_ms: 35,
        success: success ? 1 : 0,
        exit_code: exitCode,
      });
      expect(JSON.stringify(rum)).not.toContain(secret);
    },
  );

  it('drops free text even from untyped attribution fields', () => {
    const event = new HookCallEvent(
      'PreToolUse',
      'http',
      'check',
      { secret },
      15,
      true,
      { secret },
      undefined,
      secret,
      secret,
      secret,
    );
    Object.assign(event, { outcome: secret, error_type: secret });
    const rum = log(event);
    expect(rum.properties).toStrictEqual({
      hook_event_name: 'PreToolUse',
      hook_type: 'http',
      hook_name: 'check',
      duration_ms: 15,
      success: 1,
      exit_code: undefined,
      error_type: 'unknown',
    });
    expect(JSON.stringify(rum)).not.toContain(secret);
  });
});
