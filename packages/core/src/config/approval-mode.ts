/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from './config.js';

export enum ApprovalMode {
  PLAN = 'plan',
  DEFAULT = 'default',
  AUTO_EDIT = 'auto-edit',
  AUTO = 'auto',
  YOLO = 'yolo',
}

export type ApprovalModeValue = `${ApprovalMode}`;

export const APPROVAL_MODES = Object.values(ApprovalMode);

/**
 * Information about an approval mode including display name and description.
 */
export interface ApprovalModeInfo {
  id: ApprovalMode;
  name: string;
  description: string;
}

/**
 * Detailed information about each approval mode.
 * Used for UI display and protocol responses.
 */
export const APPROVAL_MODE_INFO: Record<ApprovalMode, ApprovalModeInfo> = {
  [ApprovalMode.PLAN]: {
    id: ApprovalMode.PLAN,
    name: 'Plan',
    description: 'Analyze only, do not modify files or execute commands',
  },
  [ApprovalMode.DEFAULT]: {
    id: ApprovalMode.DEFAULT,
    name: 'Default',
    description: 'Require approval for file edits or shell commands',
  },
  [ApprovalMode.AUTO_EDIT]: {
    id: ApprovalMode.AUTO_EDIT,
    name: 'Auto Edit',
    description: 'Automatically approve file edits',
  },
  [ApprovalMode.AUTO]: {
    id: ApprovalMode.AUTO,
    name: 'Auto',
    description: 'LLM classifier auto-approves safe actions, blocks risky ones',
  },
  [ApprovalMode.YOLO]: {
    id: ApprovalMode.YOLO,
    name: 'YOLO',
    description: 'Automatically approve all tools',
  },
};

/**
 * A subagent of an untrusted folder, or of a session-agents session (which
 * always asks, see `Config.markSessionAgentSession`), gets no privileged mode.
 */
export function getTrustedDerivedApprovalMode(
  base: Config,
  requestedMode: ApprovalMode,
): ApprovalMode {
  if (
    (!base.isTrustedFolder() || base.isSessionAgentSession?.() === true) &&
    requestedMode !== ApprovalMode.DEFAULT &&
    requestedMode !== ApprovalMode.PLAN
  ) {
    return ApprovalMode.DEFAULT;
  }
  return requestedMode;
}
