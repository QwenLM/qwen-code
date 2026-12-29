/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SERVE_STATUS_EXT_METHODS } from '../methods.js';
import type {
  ServeStatusCell,
  STATUS_SCHEMA_VERSION,
} from './context-status.js';
import type { WorkspaceMcpResult } from './mcp.js';

/** What the daemon asks of the child. */
export interface SkillsRequests {
  /** The skills and MCP servers that one live session has. */
  [SERVE_STATUS_EXT_METHODS.sessionResources]: {
    params: { sessionId: string };
    result: ServeSessionResourcesStatus;
  };
}

/** The skills that a config of the child knows. */
export interface WorkspaceSkillsResult {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  skills: ServeWorkspaceSkillStatus[];
  errors?: ServeStatusCell[];
}

export type ServeSkillLevel = 'project' | 'user' | 'extension' | 'bundled';

export interface ServeWorkspaceSkillStatus extends ServeStatusCell {
  kind: 'skill';
  name: string;
  description: string;
  level: ServeSkillLevel;
  modelInvocable: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
  userInvocable?: false;
  installedPath?: string;
  argumentHint?: string;
  model?: string;
  /** Canonical name of the extension that provides this skill. */
  extensionName?: string;
  /** Localized presentation name; never use as an extension identity. */
  extensionDisplayName?: string;
}

/**
 * Sanitized Skill and MCP snapshots built from one live session's Config.
 * The nested workspace status envelopes are reused intentionally so their
 * loading, error, discovery, and compatibility fields remain identical.
 */
export interface ServeSessionResourcesStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  skills: WorkspaceSkillsResult;
  /**
   * Session-scoped MCP snapshot. Status, discovery, and accounting come from
   * the selected session's manager; workspace-owned pool, budget, and
   * discovery-error enrichments are absent. The name-keyed `hasOAuthTokens`,
   * `requiresAuth`, `authenticationState`, and `authenticationError` fields
   * are always absent; consumers must not treat their absence as a negative
   * authentication state.
   */
  mcp: WorkspaceMcpResult;
}
