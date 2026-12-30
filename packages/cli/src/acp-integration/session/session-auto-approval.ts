/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  applyAutoModeDecision,
  evaluateAutoMode,
  prepareAutoModeEvaluation,
  type AutoModeDecision,
  type AutoModeOutcome,
} from '@qwen-code/qwen-code-core/permissions/autoMode.js';
import {
  isStalePlanRead,
  type PermissionFlowResult,
} from '@qwen-code/qwen-code-core/core/permissionFlow.js';
import type { AutoApprovalReview } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import type { HookExecutionOwner } from '@qwen-code/qwen-code-core/hooks/hook-execution-context.js';
import type { ToolErrorType } from '@qwen-code/qwen-code-core/tools/tool-error.js';

type CancellationResponse<T> = T | undefined;

export async function classifySessionAutoMode<TResponse>(input: {
  config: Config;
  policyToolName: string;
  params: Record<string, unknown>;
  flow: PermissionFlowResult;
  forceReview?: boolean;
  abortSignal: AbortSignal;
  toolName: string;
  callId: string;
  hookOwner: HookExecutionOwner | undefined;
  isPlanShellCall: boolean;
  createReview: () => AutoApprovalReview;
  wrapAutoReview: <T>(fn: () => Promise<T>) => Promise<T>;
  cancelBeforeExecution: () =>
    | CancellationResponse<TResponse>
    | Promise<CancellationResponse<TResponse>>;
  validatePlanShellContext: () => Promise<CancellationResponse<TResponse>>;
  earlyErrorResponse: (
    error: Error,
    toolName: string,
    details: {
      status: 'error';
      errorType: ToolErrorType;
      executionStatus: 'not_started';
    },
  ) => Promise<TResponse>;
  firePermissionDenied: (
    decision: AutoModeDecision,
    outcome: AutoModeOutcome,
  ) => Promise<AutoModeOutcome>;
}): Promise<
  | { response: TResponse }
  | {
      outcome: ReturnType<typeof applyAutoModeDecision>;
      denialState: ReturnType<Config['getAutoModeDenialState']>;
    }
> {
  const { actionFingerprint, fallback, ...classifierCtx } =
    prepareAutoModeEvaluation(input.config, input.policyToolName, input.params);
  const review = input.createReview();
  try {
    const decision = await input.wrapAutoReview(() =>
      evaluateAutoMode({
        review,
        ctx: input.flow.pmCtx,
        pmForcedAsk: input.flow.pmForcedAsk,
        forceReview: input.forceReview,
        toolParams: input.params,
        ...classifierCtx,
        config: input.config,
        signal: input.abortSignal,
        skipClassifierReason: fallback.fallback ? fallback.reason : undefined,
      }),
    );
    const cancellation = await input.cancelBeforeExecution();
    if (cancellation) return { response: cancellation };

    if (isStalePlanRead(input.config, input.flow)) {
      return {
        response: await input.earlyErrorResponse(
          new Error('Approval mode changed before confirmation. Please retry.'),
          input.toolName,
          {
            status: 'error',
            errorType: 'EXECUTION_DENIED' as ToolErrorType,
            executionStatus: 'not_started',
          },
        ),
      };
    }
    if (input.isPlanShellCall) {
      const invalid = await input.validatePlanShellContext();
      if (invalid) return { response: invalid };
    }

    const denialState = input.config.getAutoModeDenialState();
    const outcome = await input.firePermissionDenied(
      decision,
      applyAutoModeDecision(
        decision,
        input.config,
        denialState,
        actionFingerprint,
      ),
    );
    const hookCancellation = await input.cancelBeforeExecution();
    if (hookCancellation) return { response: hookCancellation };
    review.finish(decision, outcome);
    return { outcome, denialState };
  } finally {
    review.cancel();
  }
}
