/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isFileSourcedEnvKey,
  isWorkspaceSourcedEnvKey,
} from '@qwen-code/settings/config/environment.js';

export const DELEGATION_ENV =
  'QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED';

export const WORKTREE_DELEGATION_ENV =
  'QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED';

export function isDelegationFileSourced(key: string): boolean {
  return isFileSourcedEnvKey(key) || isWorkspaceSourcedEnvKey(key);
}

// A new daemon drops private provenance markers. Do not let the value alone
// cross either managed handoff and look like an operator's opt-in.
export function scrubFileSourcedDelegation(env: NodeJS.ProcessEnv): void {
  for (const key of [DELEGATION_ENV, WORKTREE_DELEGATION_ENV]) {
    if (!isDelegationFileSourced(key)) continue;
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === key) delete env[name];
    }
  }
}
