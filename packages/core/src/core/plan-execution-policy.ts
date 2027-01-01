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

/** Recovery counters belong to the session, including Auto reviews in Plan. */
export function usesAutoExecutionPolicy(config: Config): boolean {
  const mode = config.getApprovalMode();
  return (
    mode === ApprovalMode.AUTO ||
    (mode === ApprovalMode.PLAN &&
      getPlanExecutionPolicy(config) === ApprovalMode.AUTO)
  );
}

export function canUsePlanFullAccess(
  config: Config,
  toolName: string,
): boolean {
  return canUsePlanDefaultGrant(config, toolName, ApprovalMode.YOLO);
}

export function canUseAutoReads(config: Config, toolName: string): boolean {
  return (
    config.getApprovalMode?.() === ApprovalMode.AUTO ||
    canUsePlanDefaultGrant(config, toolName, ApprovalMode.AUTO)
  );
}

/** A selected policy never overrides host restrictions or explicit rules. */
export function canUsePlanDefaultGrant(
  config: Config,
  toolName: string,
  policy: ApprovalMode.AUTO | ApprovalMode.YOLO,
): boolean {
  return (
    config.getApprovalMode?.() === ApprovalMode.PLAN &&
    getPlanExecutionPolicy(config) === policy &&
    !config.permissionsAllowOnly?.includes(toolName) &&
    !config.getFileSystemService?.()?.textFileIo
  );
}
