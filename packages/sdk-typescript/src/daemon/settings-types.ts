/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonSettingDescriptor {
  key: string;
  type: string;
  label: string;
  category: string;
  description?: string;
  requiresRestart: boolean;
  scopePolicy?: 'user-only' | 'tighten-only';
  minimum?: number;
  maximum?: number;
  default: unknown;
  /**
   * The value a host writes when it toggles a boolean that has no stored
   * value and no schema default, mirroring `unsetToggleValue` in the CLI
   * settings dialogs. Absent when the schema does not declare one.
   */
  unsetToggleValue?: boolean;
  options?: ReadonlyArray<{ value: string | number; label: string }>;
  writableScopes?: ReadonlyArray<'workspace' | 'user'>;
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
    /** Operator-scope (System/SystemDefaults/User) effective, excluding workspace. */
    userEffective?: unknown;
  };
}

export type DaemonFastModelIssue =
  | 'malformed_selector'
  | 'no_active_auth'
  | 'model_not_found'
  | 'unsupported_role'
  | 'missing_credential';

export interface DaemonFastModelDiagnostic {
  state: 'ok' | 'unset' | 'invalid';
  /** Matched model id display; omitted for unrecognized selectors. */
  model?: string;
  issue?: DaemonFastModelIssue;
}

export interface DaemonWorkspaceSettingsStatus {
  v: 1;
  warnings?: Array<{
    type: 'corrupted';
    recovered: boolean;
  }>;
  settings: DaemonSettingDescriptor[];
  fastModelDiagnostic?: DaemonFastModelDiagnostic;
}

export interface DaemonWorkspaceSettingWriteOptions {
  clientId?: string;
  mcpServerMutation?: { operation: 'set' | 'remove'; name: string };
}

export interface DaemonSettingUpdateResult {
  key: string;
  scope: 'workspace' | 'user';
  value?: unknown;
  /** True when the setting override was removed from the target scope. */
  unset?: boolean;
  requiresRestart: boolean;
  /** This Generated UI workspace write checked all local workspace runtimes. */
  restartCheckCoversAllWorkspaces?: boolean;
}
