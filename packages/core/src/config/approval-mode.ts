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

export interface PermissionRuleSettings {
  allow?: string[];
  ask?: string[];
  deny?: string[];
  /** Tools that run only when allowed outright; no approval mode approves them. */
  allowOnly?: string[];
  /** Settings consumed by the AUTO approval mode classifier. */
  autoMode?: AutoModeSettings;
}

/**
 * Settings for the AUTO approval mode classifier.
 *
 * `hints` and `environment` are natural-language strings injected additively
 * into the classifier's system prompt; they do NOT use rule-matching syntax.
 * Use `permissions.allow / ask / deny` for hard rules.
 */
export interface AutoModeSettings {
  classifier?: {
    /**
     * Optional model override for the fast stage-1 classifier
     * (model ID or `authType:modelId` selector). Falls back to `fastModel`,
     * then the main session model when omitted or blank.
     */
    stage1Model?: string;
    /**
     * Optional model override for the stage-2 review classifier
     * (model ID or `authType:modelId` selector). Falls back to `fastModel`,
     * then the main session model when omitted or blank.
     */
    stage2Model?: string;
    timeouts?: {
      /** Stage-1 fast classifier timeout in milliseconds. */
      stage1Ms?: number;
      /** Stage-2 review classifier timeout in milliseconds. */
      stage2Ms?: number;
    };
    thinking?: {
      /** Whether stage 2 may use provider/API-level thinking. */
      stage2Enabled?: boolean;
    };
  };
  hints?: {
    /** Natural-language descriptions of actions the user wants AUTO mode to allow. */
    allow?: string[];
    /**
     * Natural-language descriptions of destructive / irreversible actions the
     * user wants AUTO mode to soft-block. Soft-block means the classifier
     * blocks the action unless the user's most recent explicit request
     * authorised that exact action and scope.
     */
    softDeny?: string[];
    /**
     * Natural-language descriptions of security-boundary actions the user
     * wants the AUTO classifier to hard-block. Hard-block applies inside the
     * classifier even when an autoMode allow hint or recent user request would
     * normally authorise the action. This does not override
     * `permissions.allow`; use `permissions.deny` for deterministic hard
     * permission rules.
     */
    hardDeny?: string[];
    /**
     * @deprecated Use `softDeny`. Kept as a backward-compatible alias —
     * entries here are merged into the SOFT BLOCK user section.
     */
    deny?: string[];
  };
  /** Environment / context lines injected into the classifier's system prompt. */
  environment?: string[];
  /**
   * When true, ALL shell commands are routed through the auto-mode
   * classifier, including read-only commands that would otherwise be
   * auto-approved. Default false.
   */
  classifyAllShell?: boolean;
  /** AUTO classifier controls for third-party MCP tools. */
  mcp?: {
    /**
     * Forward MCP tool arguments (bounded and truncated) to the AUTO
     * classifier so it can judge what the agent is about to send to the
     * server. Default true. When false the classifier sees only the tool
     * name, which usually results in a conservative block.
     */
    forwardArguments?: boolean;
  };
}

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

/**
 * Thrown by `Config.setApprovalMode` when the requested mode would grant
 * privileged tool autonomy in a folder the user has not marked as trusted.
 *
 * Why: the daemon mutation route at `POST /session/:id/approval-mode` needs
 * to recognize this specific class of rejection and translate it into a
 * structured `errorKind: 'auth_env_error'` rather than a generic 500.
 * Using a named subclass lets the bridge match by `err.name` without
 * depending on the message text (which would drift across i18n).
 */
export class TrustGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrustGateError';
  }
}
