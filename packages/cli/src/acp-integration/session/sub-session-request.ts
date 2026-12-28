/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SubSessionSpawnRequest } from '@qwen-code/qwen-code-core/config/config.js';

/** The `createSubSession` params for a spawn request, without unset options. */
export function subSessionCreateParams(
  req: SubSessionSpawnRequest,
): Record<string, unknown> {
  return {
    prompt: req.prompt,
    ...(req.planApprovalId ? { planApprovalId: req.planApprovalId } : {}),
    completion: req.completion,
    ...(req.isolation ? { isolation: req.isolation } : {}),
    ...(req.baseSessionId ? { baseSessionId: req.baseSessionId } : {}),
    ...(req.baseRef ? { baseRef: req.baseRef } : {}),
    ...(req.dependsOnSessionIds
      ? { dependsOnSessionIds: req.dependsOnSessionIds }
      : {}),
    ...(req.model ? { model: req.model } : {}),
    ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
    ...(req.name ? { name: req.name } : {}),
    ...(req.workspace !== undefined
      ? {
          workspace: req.workspace,
          workspaceGeneration: req.workspaceGeneration,
          ...(req.daemon ? { daemon: req.daemon } : {}),
          ...(req.requiresYolo ? { requiresYolo: true } : {}),
          ...(req.requiresAutoMode ? { requiresAutoMode: true } : {}),
        }
      : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
  };
}
