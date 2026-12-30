/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CreateSessionRequest } from '@qwen-code/sdk/daemon';

export type DetachedCreateSessionOverrides = Pick<
  CreateSessionRequest,
  | 'modelServiceId'
  | 'approvalMode'
  | 'planMode'
  | 'sourceType'
  | 'displayName'
  | 'titleSource'
  | 'worktree'
  | 'branch'
  | 'startupConfig'
  | 'persistReasoningPreference'
>;

export type StandaloneCreateSessionOverrides = Pick<
  DetachedCreateSessionOverrides,
  'modelServiceId' | 'approvalMode' | 'startupConfig'
>;

export function buildCreateSessionOverrides(
  options?: DetachedCreateSessionOverrides,
): DetachedCreateSessionOverrides {
  return {
    ...(options?.modelServiceId !== undefined
      ? { modelServiceId: options.modelServiceId }
      : {}),
    ...(options?.approvalMode !== undefined
      ? { approvalMode: options.approvalMode }
      : {}),
    ...(options?.planMode !== undefined ? { planMode: options.planMode } : {}),
    ...(options?.sourceType !== undefined
      ? { sourceType: options.sourceType }
      : {}),
    ...(options?.displayName !== undefined
      ? { displayName: options.displayName }
      : {}),
    ...(options?.titleSource !== undefined
      ? { titleSource: options.titleSource }
      : {}),
    ...(options?.worktree !== undefined ? { worktree: options.worktree } : {}),
    ...(options?.branch !== undefined ? { branch: options.branch } : {}),
    ...(options?.startupConfig ? { startupConfig: options.startupConfig } : {}),
    ...(options?.persistReasoningPreference === true
      ? { persistReasoningPreference: true }
      : {}),
  };
}

// `POST /standalone/sessions` validates an exact body, so this must drop keys at
// runtime rather than rely on the narrower parameter type: callers pass the full
// create-options object, which also carries workspace-only keys such as
// `sourceType`, `worktree`, `branch`, and `planMode`. Forwarding those would make
// the endpoint reject the request as containing unknown fields.
export function buildStandaloneCreateOverrides(
  options?: StandaloneCreateSessionOverrides,
): StandaloneCreateSessionOverrides {
  return {
    ...(options?.modelServiceId !== undefined
      ? { modelServiceId: options.modelServiceId }
      : {}),
    ...(options?.approvalMode !== undefined
      ? { approvalMode: options.approvalMode }
      : {}),
    ...(options?.startupConfig ? { startupConfig: options.startupConfig } : {}),
  };
}

export function buildDetachedSessionCreateRequest(
  baseRequest: Partial<CreateSessionRequest> | undefined,
  workspaceCwd: string | undefined,
  overrides?: DetachedCreateSessionOverrides,
): CreateSessionRequest {
  return {
    ...baseRequest,
    sessionScope: 'thread',
    workspaceCwd,
    ...buildCreateSessionOverrides(overrides),
  };
}
