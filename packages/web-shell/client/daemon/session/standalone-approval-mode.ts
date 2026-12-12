/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DAEMON_APPROVAL_MODES,
  type DaemonApprovalMode,
} from '@qwen-code/sdk/daemon';

export function resolveStandaloneApprovalMode(
  value: string | undefined,
): DaemonApprovalMode | undefined {
  if (value === undefined) return undefined;
  if (DAEMON_APPROVAL_MODES.includes(value as DaemonApprovalMode)) {
    return value as DaemonApprovalMode;
  }
  throw new Error(`Unsupported standalone approval mode: ${value}`);
}
