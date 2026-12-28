/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';

export function getPlanExecutionPolicy(config: Config): ApprovalMode {
  return (
    config.getPlanExecutionMode?.() ??
    config.getPrePlanMode?.() ??
    ApprovalMode.DEFAULT
  );
}

/** Only for calls eligible for a default grant before explicit rules run. */
export function canUsePlanFullAccess(
  config: Config,
  toolName: string,
): boolean {
  return (
    config.getApprovalMode?.() === ApprovalMode.PLAN &&
    getPlanExecutionPolicy(config) === ApprovalMode.YOLO &&
    !config.permissionsAllowOnly?.includes(toolName) &&
    !config.getFileSystemService?.()?.textFileIo
  );
}
