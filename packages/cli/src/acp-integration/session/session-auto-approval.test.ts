/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { AutoApprovalReview } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import { createDenialState } from '@qwen-code/qwen-code-core/permissions/denialTracking.js';
import { ToolErrorType } from '@qwen-code/qwen-code-core/utils/tool-error-type.js';
import { classifySessionAutoMode } from './session-auto-approval.js';

it('reports an execution denial when the plan revision changes during review', async () => {
  let revision = 1;
  const toolName = 'read_file';
  const result = await classifySessionAutoMode({
    config: {
      getCwd: () => '/workspace',
      getApprovalModeRevision: () => revision,
      getAutoModeDenialState: createDenialState,
    } as Config,
    policyToolName: toolName,
    params: {},
    flow: {
      planAutoReview: { revision, readOnlyMcp: false },
      pmCtx: { toolName },
      pmForcedAsk: true,
      defaultPermission: 'ask',
      finalPermission: 'ask',
      requiresUserInteraction: false,
    },
    abortSignal: new AbortController().signal,
    toolName,
    callId: 'stale-read',
    hookOwner: undefined,
    isPlanShellCall: false,
    createReview: () => new AutoApprovalReview(() => {}),
    wrapAutoReview: async (run) => {
      const decision = await run();
      revision++;
      return decision;
    },
    cancelBeforeExecution: () => undefined,
    validatePlanShellContext: vi.fn(),
    earlyErrorResponse: async (_error, _name, details) => details,
    firePermissionDenied: vi.fn(),
  });
  expect(result).toEqual({
    response: {
      status: 'error',
      executionStatus: 'not_started',
      errorType: ToolErrorType.EXECUTION_DENIED,
    },
  });
});
