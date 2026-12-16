/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildWorkspaceRelaunchProvenance } from '@qwen-code/settings/config/environment.js';

/**
 * Carries a workspace's MCP env provenance on the env handed to the channel
 * factory. The daemon snapshots the child env before it can record provenance
 * into process.env, and the child never relaunches, so the workspace marks must
 * ride the child env. Only this workspace's keys are carried so a second
 * workspace's child does not inherit the first workspace's marks.
 */
export function applyWorkspaceMcpProvenance(
  effectiveEnv: NodeJS.ProcessEnv,
  workspaceOverlayKeys: readonly string[],
  workspaceSettingsEnv: Record<string, string> | undefined,
  trusted: boolean,
): void {
  const workspaceMarks = new Set<string>(workspaceOverlayKeys);
  if (trusted && workspaceSettingsEnv) {
    for (const [key, value] of Object.entries(workspaceSettingsEnv)) {
      // Only a declared value that actually won is workspace-owned; an
      // operator shell export the no-override rule kept stays expandable.
      if (effectiveEnv[key] === value) {
        workspaceMarks.add(key);
      }
    }
  }
  Object.assign(effectiveEnv, buildWorkspaceRelaunchProvenance(workspaceMarks));
}
