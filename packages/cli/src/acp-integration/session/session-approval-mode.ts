/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { readSettingsSnapshot } from '../../config/settings.js';
import { resolveUnattendedAcpChildApprovalMode } from '../../runtime/unattended-acp-child-approval-mode.js';

/**
 * The `tools.approvalMode` pin as the workspace file holds it *now*.
 *
 * `Session.getSettings()` returns the `LoadedSettings` snapshot the session
 * was constructed with, and `workspaceReload` never refreshes it — the reload
 * converges each live session's *mode* while its own settings object keeps
 * returning the value it booted with. Reading the pin fresh at dispatch time
 * matches the daemon-route resolver so a session created under `yolo` stops
 * sending `yolo` once the workspace file is locked down to `default` (R1-2).
 *
 * Fails closed: an unreadable file reports `unreadable`, which the caller
 * turns into DEFAULT rather than an elevation (R3-7).
 */
export function readWorkspaceApprovalModePin(targetDir: string): {
  pin?: string;
  unreadable: boolean;
} {
  try {
    // Snapshot reads write nothing, so a background dispatch cannot repair a
    // malformed file into "no pin" or stamp `$version` onto the operator's
    // settings (R1-4, R2-30).
    const loaded = readSettingsSnapshot(targetDir, {
      environment: process.env,
      workspaceTrusted: true,
      tolerateUnsupportedVersion: true,
    });
    const value = loaded.merged.tools?.approvalMode;
    if (value === undefined || value === null) return { unreadable: false };
    // A non-string pin (e.g. `["yolo"]`) must fail closed: String() would
    // coerce a one-element array into a valid mode and elevate.
    if (typeof value !== 'string') return { unreadable: true };
    return { pin: value, unreadable: false };
  } catch {
    return { unreadable: true };
  }
}

/**
 * Approval mode for an unattended child a session dispatches (a cron fire or a
 * model-facing `create_sub_session`), which has nobody attached to answer
 * `session/request_permission`.
 */
export function resolveSessionUnattendedChildApprovalMode(
  config: Config,
): ApprovalMode {
  const { pin, unreadable } = readWorkspaceApprovalModePin(
    config.getTargetDir(),
  );
  if (unreadable) return ApprovalMode.DEFAULT;
  return resolveUnattendedAcpChildApprovalMode(
    config.getApprovalMode(),
    pin,
    config.isSafeMode?.() === true || config.getBareMode?.() === true,
    {
      // Recorded where the choice is made (argv at boot, `session/set_mode`
      // and the session-approval ext write at runtime) — never derived from
      // `getApprovalModeRevision()`, which the reload path also moves (R1-5).
      explicitlyChosen: config.isApprovalModeExplicitlyChosen?.() === true,
    },
  );
}
