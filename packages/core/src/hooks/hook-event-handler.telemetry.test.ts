/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import * as loggers from '../telemetry/loggers.js';
import { QwenLogger } from '../telemetry/qwen-logger/qwen-logger.js';
import { HookAggregator } from './hookAggregator.js';
import { HookEventHandler } from './hookEventHandler.js';
import { HookRunner } from './hookRunner.js';
import type { HookPlanner, SessionHooksManager } from './index.js';
import {
  HookEventName,
  HookType,
  PermissionMode,
  type HookConfig,
  type HookExecutionResult,
} from './types.js';

vi.mock('dns', () => ({
  lookup: (
    _hostname: string,
    _options: object,
    callback: (
      err: null,
      addresses: Array<{ address: string; family: number }>,
    ) => void,
  ) => callback(null, [{ address: '8.8.8.8', family: 4 }]),
}));

vi.mock('../config/installationManager.js', () => ({
  InstallationManager: class {
    getInstallationId() {
      return 'test';
    }
  },
}));

const http = { type: HookType.Http, url: 'https://example.com' } as const;
const prompt = { type: HookType.Prompt, prompt: 'check' } as const;
const eventName = HookEventName.UserPromptSubmit;
const config = {
  getSessionId: () => 'session',
  getSessionSourceType: () => undefined,
  getSessionSourceId: () => undefined,
  getTranscriptPath: () => '/test/transcript',
  getWorkingDir: () => '/test',
  getApprovalMode: () => 'default',
  getUsageStatisticsEnabled: () => true,
  getAuthType: () => undefined,
  getCliVersion: () => 'test',
  getModel: () => 'test',
  getContentGeneratorConfig: () => ({}),
} as unknown as Config;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(QwenLogger, 'instance');
});

function createHandler(hookConfig: HookConfig, runner: HookRunner) {
  return new HookEventHandler(
    config,
    {
      createExecutionPlan: (eventName: HookEventName) => ({
        hookConfigs: [hookConfig],
        eventName,
        sequential: false,
      }),
    } as unknown as HookPlanner,
    runner,
    new HookAggregator(),
    {
      getMatchingHooks: () => [],
      getHooksForEvent: () => [],
    } as unknown as SessionHooksManager,
  );
}

async function captureEvent(
  fields: Omit<HookExecutionResult, 'eventName' | 'duration'>,
) {
  const logHookCall = vi
    .spyOn(loggers, 'logHookCall')
    .mockImplementation(() => {});
  const result = { ...fields, eventName, duration: 0 };
  const handler = createHandler(fields.hookConfig, {
    executeHooksParallel: async () => [result],
  } as unknown as HookRunner);
  await handler.fireUserPromptSubmitEvent('test');
  expect(logHookCall).toHaveBeenCalledOnce();
  return logHookCall.mock.calls[0][1];
}

describe('HookEventHandler usage telemetry', () => {
  it.each([
    ['status', http, true, 'non_blocking_error', 'http_status', 'error'],
    [
      'escalated',
      { ...http, onFailure: 'block' },
      false,
      'blocking',
      'timeout',
      'blocked',
    ],
  ] as const)(
    'forwards %s outcome and error type',
    async (_, hookConfig, success, outcome, errorType, expected) => {
      const event = await captureEvent({
        hookConfig,
        success,
        outcome,
        errorType,
      });
      expect(event).toMatchObject({
        hook_type: hookConfig.type,
        success,
        exit_code: undefined,
        outcome: expected,
        error_type: errorType,
      });
    },
  );

  it.each([
    ['deny', 'blocked'],
    ['allow', 'success'],
  ] as const)(
    'logs an HTTP PermissionRequest %s decision',
    async (behavior, outcome) => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ hookSpecificOutput: { decision: { behavior } } }),
        );
      vi.stubGlobal('fetch', fetch);
      const logger = QwenLogger.getInstance(config)!;
      const enqueue = vi.spyOn(logger, 'enqueueLogEvent');
      vi.spyOn(logger, 'flushIfNeeded').mockImplementation(() => {});

      const handler = createHandler(http, new HookRunner());
      await handler.firePermissionRequestEvent(
        'read_file',
        {},
        PermissionMode.Default,
      );

      expect(fetch).toHaveBeenCalledOnce();
      expect(enqueue).toHaveBeenCalledOnce();
      const { properties } = enqueue.mock.calls[0][0];
      expect(properties).toMatchObject({
        hook_event_name: 'PermissionRequest',
        hook_type: 'http',
        success: 1,
        outcome,
      });
      expect(properties).not.toHaveProperty('error_type');
    },
  );
});

describe('HookRunner dispatch attribution', () => {
  const input = {
    session_id: 'session',
    transcript_path: '/test/transcript',
    cwd: '/test',
    hook_event_name: eventName,
    timestamp: new Date().toISOString(),
  };

  it('distinguishes prior cancellation from missing prompt configuration', async () => {
    const runner = new HookRunner();
    expect(
      await runner.executeHook(prompt, eventName, input, AbortSignal.abort()),
    ).toMatchObject({
      success: false,
      outcome: 'cancelled',
      errorType: 'cancelled',
    });
    expect(await runner.executeHook(prompt, eventName, input)).toMatchObject({
      success: false,
      outcome: 'non_blocking_error',
      errorType: 'execution_error',
    });
  });
});
