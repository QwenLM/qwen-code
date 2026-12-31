/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isSafeModeEnv } from '@qwen-code/qwen-code-core/utils/safe-mode.js';
import { loadSettings } from '../config/settings.js';
import { resolveUnattendedAcpChildApprovalMode } from '../runtime/unattended-acp-child-approval-mode.js';

const debugLogger = createDebugLogger('UNATTENDED_APPROVAL_MODE');

/**
 * Workspace-derived approval mode for an unattended ACP child spawned by
 * the daemon (scheduled-task mint, keepalive bind, HTTP manual run).
 *
 * Reads the merged workspace settings the same way status/settings readers
 * do. Does not invent a separate default: ACP children boot DEFAULT when
 * `tools.approvalMode` is unset; this then applies the unattended policy
 * (honor pins / restricted DEFAULT / elevate implicit DEFAULT → AUTO).
 *
 * Note: bare mode (`QWEN_CODE_SIMPLE`) is intentionally NOT consulted —
 * that env key is scrubbed from ACP children, so a daemon running bare
 * would otherwise dispatch DEFAULT to a child that is not bare (R3-9).
 * Safe mode is inherited by children and stays restricted.
 */
export function resolveUnattendedAcpChildApprovalModeForWorkspace(
  workspaceCwd: string,
): ApprovalMode {
  let settingsApprovalMode: string | undefined;
  try {
    // `preserveInvalidWorkspaceSettings` keeps this read side-effect free.
    // Without it the loader's recovery path copies a malformed workspace file
    // aside and truncates the original to `{}`: a keepalive tick or a fire
    // would rewrite the operator's settings as a side effect of deciding a
    // mode, and the read would then "succeed" with no pin — so the fail-closed
    // branch below never runs and the resolver elevates to AUTO (R1-4).
    const loaded = loadSettings(workspaceCwd, {
      skipLoadEnvironment: true,
      preserveInvalidWorkspaceSettings: true,
    });
    const value = loaded.merged.tools?.approvalMode;
    if (value !== undefined && value !== null) {
      settingsApprovalMode = typeof value === 'string' ? value : String(value);
    }
  } catch (error) {
    // Settings-read failure: fail closed (no elevation). Treat as a present
    // but unreadable pin so the shared resolver returns DEFAULT rather than
    // silently escalating to AUTO (R3-7).
    const reason = error instanceof Error ? error.message : String(error);
    debugLogger.warn(
      `failed to read workspace settings for ${workspaceCwd}: ${reason}`,
    );
    return ApprovalMode.DEFAULT;
  }

  // `--safe-mode` is resolved from argv at boot and does not set the env
  // var, so the daemon must honor the flag as well (R2-2).
  const restricted = isSafeModeEnv() || process.argv.includes('--safe-mode');
  // No `effectiveMode` derivation here: the shared resolver returns early for
  // a restricted session and again for any present pin, so this call site can
  // only ever reach its "nothing pinned" branch with DEFAULT (R1-11).
  return resolveUnattendedAcpChildApprovalMode(
    ApprovalMode.DEFAULT,
    settingsApprovalMode,
    restricted,
  );
}
