/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One settings row as the daemon serves it. Extracted from `types.ts` so that
 * file stays under its production size ratchet; `types.ts` re-exports it, so
 * the `@qwen-code/sdk/daemon` surface is unchanged.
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
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
  };
}
