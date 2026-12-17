/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Config } from './config.js';

const configSnapshotIdByConfig = new WeakMap<Config, string>();

export interface EffectiveConfigSnapshotReportParams
  extends Record<string, unknown> {
  snapshot_reason: 'startup' | 'config_changed' | 'settings_reload';
  customized_key_count: number;
  user_override_count: number;
  workspace_override_count: number;
  workspace_local_override_count: number;
  flag_override_count: number;
  cli_flag_override_count: number;
  flag_settings_override_count: number;
  environment_override_count: number;
  user_overridden_keys: string[];
  workspace_overridden_keys: string[];
  workspace_local_overridden_keys: string[];
  flag_overridden_keys: string[];
  cli_flag_overridden_keys: string[];
  flag_settings_overridden_keys: string[];
  environment_overridden_keys: string[];
  settings_snapshot_json: Record<
    string,
    {
      effective: boolean | number | string;
      default: boolean | number | string;
      user_overridden: boolean;
    }
  >;
  model_selection_mode: 'auto' | 'fixed' | 'unknown';
  model: string;
  model_source: string;
  reasoning_effort: string;
  thinking_enabled: boolean;
  context_window_bucket: string;
  permission_mode: string;
  language_bucket: string;
  theme_bucket: string;
  output_format: string;
  configured_mcp_server_count: number;
  mcp_lazy_load_enabled: boolean;
  /** off, on or only: the CodeMode exposure arm. */
  code_mode_exposure?: string;
  skills_enabled: boolean;
  disabled_skill_count: number;
  plugin_override_count: number;
  disabled_extension_count: number;
  agent_override_count: number;
  notifications_enabled: boolean;
  plugin_auto_update_enabled: boolean;
  hooks_enabled: boolean;
  hook_notifications_enabled: boolean;
  /* Columns carried over from the retired cli_config event. */
  embedding_model?: string;
  core_tools_enabled?: string;
  api_key_enabled?: boolean;
  vertex_ai_enabled?: boolean;
  debug_mode?: boolean;
  file_filtering_respect_git_ignore?: boolean;
  worktree_active?: boolean;
  mcp_servers_count?: number;
  mcp_tools_count?: number;
  extensions_count?: number;
}

export function buildEffectiveConfigSnapshotAttributes(
  params: EffectiveConfigSnapshotReportParams,
): Record<string, unknown> & { config_snapshot_id: string } {
  const configSnapshotId = randomUUID();
  const fingerprintInput = Object.fromEntries(
    Object.entries(params)
      .filter(([key]) => key !== 'snapshot_reason')
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  const configFingerprint = createHash('sha256')
    .update(JSON.stringify(fingerprintInput))
    .digest('hex');
  return {
    config_snapshot_id: configSnapshotId,
    config_fingerprint: configFingerprint,
    ...params,
  };
}

export function associateConfigSnapshot(
  config: Config,
  snapshotId: string,
): void {
  configSnapshotIdByConfig.set(config, snapshotId);
}

export function getCurrentConfigSnapshotId(config: Config): string | undefined {
  return configSnapshotIdByConfig.get(config);
}
