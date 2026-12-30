/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { PermissionFlowResult } from '@qwen-code/qwen-code-core/core/permissionFlow.js';
import type { AutoModeDecision } from '@qwen-code/qwen-code-core/permissions/autoMode.js';

const autoModeMocks = vi.hoisted(() => ({
  prepareAutoModeEvaluation: vi.fn(() => ({
    actionFingerprint: 'fingerprint-1',
    fallback: { fallback: false },
    earlierUserIntent: undefined,
  })),
  evaluateAutoMode: vi.fn(async () => ({
    via: 'classifier' as const,
    shouldBlock: false,
    reason: '',
    unavailable: false,
    stage: 'fast' as const,
    durationMs: 1,
  })),
  applyAutoModeDecision: vi.fn(() => ({
    kind: 'approved' as const,
    message: 'approved',
  })),
}));

const permissionFlowMocks = vi.hoisted(() => ({
  isStalePlanRead: vi.fn(() => false),
}));

vi.mock(
  '@qwen-code/qwen-code-core/permissions/autoMode.js',
  () => autoModeMocks,
);
vi.mock(
  '@qwen-code/qwen-code-core/core/permissionFlow.js',
  () => permissionFlowMocks,
);

import { classifySessionAutoMode } from './session-auto-approval.js';

type ResponseShape = { hookContext: string };

function makeInput(options: {
  cancelBeforeExecution: () =>
    | ResponseShape
    | undefined
    | Promise<ResponseShape | undefined>;
}) {
  const review = {
    begin: vi.fn(),
    end: vi.fn(),
    finish: vi.fn(),
    cancel: vi.fn(),
  };
  const firePermissionDenied = vi.fn(
    async (_decision: AutoModeDecision, outcome: unknown) => outcome,
  );
  const input = {
    config: {
      getAutoModeDenialState: vi.fn(() => ({})),
    } as unknown as Config,
    policyToolName: 'run_shell_command',
    params: { command: 'ls' },
    flow: {
      pmForcedAsk: false,
      pmCtx: { toolName: 'run_shell_command', command: 'ls' },
    } as unknown as PermissionFlowResult,
    abortSignal: new AbortController().signal,
    toolName: 'run_shell_command',
    callId: 'call-1',
    hookOwner: undefined,
    isPlanShellCall: false,
    createReview: () => review as never,
    wrapAutoReview: <T>(fn: () => Promise<T>) => fn(),
    cancelBeforeExecution: options.cancelBeforeExecution,
    validatePlanShellContext: vi.fn(async () => undefined),
    earlyErrorResponse: vi.fn(async () => ({ hookContext: 'error' })),
    firePermissionDenied: firePermissionDenied as never,
  };
  return { input, review, firePermissionDenied };
}

describe('classifySessionAutoMode cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('awaits an asynchronous pre-execution cancellation response', async () => {
    const cancellation: ResponseShape = {
      hookContext: 'cancelled-before-execution',
    };
    const cancelBeforeExecution = vi.fn(
      () =>
        new Promise<ResponseShape | undefined>((resolve) => {
          queueMicrotask(() => resolve(cancellation));
        }),
    );
    const { input, review, firePermissionDenied } = makeInput({
      cancelBeforeExecution,
    });

    const result = await classifySessionAutoMode<ResponseShape>(input);

    expect(result).toEqual({ response: cancellation });
    expect(cancelBeforeExecution).toHaveBeenCalledTimes(1);
    expect(firePermissionDenied).not.toHaveBeenCalled();
    expect(review.cancel).toHaveBeenCalledTimes(1);
  });

  it('awaits an asynchronous cancellation response after permission-denied hooks', async () => {
    const hookCancellation: ResponseShape = {
      hookContext: 'cancelled-after-hook',
    };
    let calls = 0;
    const cancelBeforeExecution = vi.fn(() => {
      calls += 1;
      if (calls === 1) return undefined;
      return new Promise<ResponseShape | undefined>((resolve) => {
        queueMicrotask(() => resolve(hookCancellation));
      });
    });
    const { input, review, firePermissionDenied } = makeInput({
      cancelBeforeExecution,
    });

    const result = await classifySessionAutoMode<ResponseShape>(input);

    expect(result).toEqual({ response: hookCancellation });
    expect(cancelBeforeExecution).toHaveBeenCalledTimes(2);
    expect(firePermissionDenied).toHaveBeenCalledTimes(1);
    expect(review.finish).not.toHaveBeenCalled();
    expect(review.cancel).toHaveBeenCalledTimes(1);
  });
});
