/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { logHookCall } from '../telemetry/loggers.js';
import { HookRunner } from './hookRunner.js';
import { HookEventHandler } from './hookEventHandler.js';
import type {
  HookPlanner,
  HookAggregator,
  SessionHooksManager,
} from './index.js';
import { HookEventName, HookType, type HookExecutionResult } from './types.js';

vi.mock('../telemetry/loggers.js', () => ({ logHookCall: vi.fn() }));

const http = { type: HookType.Http, url: 'https://example.com' } as const;
const command = { type: HookType.Command, command: 'check' } as const;
const prompt = { type: HookType.Prompt, prompt: 'check' } as const;
const callback = {
  type: HookType.Function,
  callback: async () => true,
  errorMessage: 'failed',
} as const;

const eventName = HookEventName.UserPromptSubmit;

async function captureEvent(
  fields: Omit<HookExecutionResult, 'eventName' | 'duration'>,
) {
  vi.mocked(logHookCall).mockClear();
  const { hookConfig, success } = fields;
  const result = { ...fields, eventName, duration: 0 };
  const handler = new HookEventHandler(
    {
      getSessionId: () => 'session',
      getSessionSourceType: () => undefined,
      getSessionSourceId: () => undefined,
      getTranscriptPath: () => '/test/transcript',
      getWorkingDir: () => '/test',
      getApprovalMode: () => 'default',
    } as unknown as Config,
    {
      createExecutionPlan: () => ({
        hookConfigs: [hookConfig],
        eventName,
        sequential: false,
      }),
    } as unknown as HookPlanner,
    { executeHooksParallel: async () => [result] } as unknown as HookRunner,
    {
      aggregateResults: () => ({
        success,
        errors: [],
        allOutputs: [],
        totalDuration: 0,
      }),
    } as unknown as HookAggregator,
    {
      getMatchingHooks: () => [],
      getHooksForEvent: () => [],
    } as unknown as SessionHooksManager,
  );
  await handler.fireUserPromptSubmitEvent('test');
  expect(logHookCall).toHaveBeenCalledOnce();
  return vi.mocked(logHookCall).mock.calls[0][1];
}

describe('HookEventHandler usage telemetry', () => {
  it.each([
    ['status', http, true, 'non_blocking_error', 'http_status', 'error'],
    ['timeout', http, true, 'timeout', undefined, 'timeout'],
    ['cancel', http, true, 'cancelled', undefined, 'cancelled'],
    ['URL', http, false, 'non_blocking_error', 'url_validation', 'error'],
    [
      'DNS',
      http,
      false,
      'non_blocking_error',
      'resolved_host_blocked',
      'error',
    ],
    ['deny', http, true, 'blocking', undefined, 'blocked'],
    [
      'escalated',
      { ...http, onFailure: 'block' },
      false,
      'blocking',
      'timeout',
      'blocked',
    ],
    ['prompt', prompt, false, 'non_blocking_error', 'model_error', 'error'],
    [
      'callback',
      callback,
      false,
      'non_blocking_error',
      'callback_error',
      'error',
    ],
    ['once', { ...http, once: true }, true, 'success', undefined, 'success'],
    ['legacy', prompt, false, undefined, undefined, 'error'],
  ] as const)(
    'forwards %s without filling in error_type',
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
    ['exit 0', { success: true, outcome: 'success', exitCode: 0 }],
    ['exit 1', { success: false, outcome: 'non_blocking_error', exitCode: 1 }],
    ['exit 2', { success: false, outcome: 'blocking', exitCode: 2 }],
    ['async launch', { success: true, outcome: 'success', isAsync: true }],
    ['muted', { success: true, outcome: 'success' }],
    ['legacy', { success: false }],
    [
      'typed cancellation',
      { success: false, outcome: 'cancelled', errorType: 'cancelled' },
    ],
  ] as const)('omits command attribution for %s', async (_, fields) => {
    const event = await captureEvent({
      hookConfig: 'isAsync' in fields ? { ...command, async: true } : command,
      ...fields,
    });
    expect(event).toMatchObject({
      hook_type: 'command',
      success: fields.success,
      exit_code: 'exitCode' in fields ? fields.exitCode : undefined,
      outcome: undefined,
      error_type: undefined,
    });
  });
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

  it('omits errorType when a command is already cancelled', async () => {
    const result = await new HookRunner().executeHook(
      command,
      eventName,
      input,
      AbortSignal.abort(),
    );
    expect(result).toMatchObject({ success: false, outcome: 'cancelled' });
    expect(result).not.toHaveProperty('errorType');
  });

  it('omits errorType when async command dispatch throws', async () => {
    const runner = new HookRunner();
    const error = new Error('registry unavailable');
    vi.spyOn(runner.getAsyncRegistry(), 'canAcceptMore').mockImplementationOnce(
      () => {
        throw error;
      },
    );
    const result = await runner.executeHook(
      { ...command, async: true },
      eventName,
      input,
    );
    expect(result).toMatchObject({
      success: false,
      outcome: 'non_blocking_error',
      error,
    });
    expect(result).not.toHaveProperty('errorType');
  });
});
