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

export function isDelegationFileSourced(): boolean {
  return (
    isFileSourcedEnvKey(DELEGATION_ENV) ||
    isWorkspaceSourcedEnvKey(DELEGATION_ENV)
  );
}

// A new daemon drops private provenance markers. Do not let the value alone
// cross either managed handoff and look like an operator's opt-in.
export function scrubFileSourcedDelegation(env: NodeJS.ProcessEnv): void {
  if (!isDelegationFileSourced()) return;
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === DELEGATION_ENV) delete env[name];
  }
}
