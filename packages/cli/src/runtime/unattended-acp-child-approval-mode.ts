/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { parseApprovalModeValue } from '../config/approval-mode-value.js';

export type ResolveUnattendedAcpChildApprovalModeOptions = {
  /**
   * True when an operator chose the live mode — a process-level
   * `qwen --acp --approval-mode` / `--yolo` choice, or a `session/set_mode` /
   * session-approval ext write — as opposed to the implicit ACP ask-permissions
   * birth default. Only the implicit birth default is elevated to AUTO; an
   * explicit `tools.approvalMode` pin still wins over the flag on this shared
   * resolver path (R1-10). `qwen serve` exposes no `--approval-mode` flag;
   * configure its workspaces through `tools.approvalMode`.
   *
   * The caller must read `Config.isApprovalModeExplicitlyChosen()`, which is
   * recorded where the choice is made. Deriving it from
   * `getApprovalModeRevision() > 0` is wrong in both directions: the counter
   * only moves on a real transition, so an explicit same-mode choice leaves no
   * trace, while a reload convergence bumps it for a value nobody chose (R1-5).
   */
  explicitlyChosen?: boolean;
};

/**
 * Approval mode for an unattended ACP child (scheduled-task fire, keepalive
 * mint, daemon HTTP run, model-facing `create_sub_session`) that has nobody
 * attached to answer `session/request_permission`.
 *
 * Restricted (safe/bare) sessions stay on DEFAULT. An explicit
 * `tools.approvalMode` pin is honored **by its own value** (not the live
 * session mode — a controller `set_mode` must not override an on-disk pin).
 * Only the implicit ACP ask-permissions boot default — DEFAULT with no
 * settings pin and no explicit operator choice — is elevated to AUTO so the
 * child does not park forever on its first write.
 */
export function resolveUnattendedAcpChildApprovalMode(
  effectiveMode: ApprovalMode,
  settingsApprovalMode: string | undefined,
  restricted: boolean,
  options?: ResolveUnattendedAcpChildApprovalModeOptions,
): ApprovalMode {
  if (restricted) return ApprovalMode.DEFAULT;

  if (typeof settingsApprovalMode === 'string' && settingsApprovalMode.trim()) {
    // Honor the pin's value, not the live session mode (R2-2).
    const pinned = tryParseApprovalModePin(settingsApprovalMode);
    // Present but unparseable: fail closed to DEFAULT (do not elevate).
    return pinned ?? ApprovalMode.DEFAULT;
  }

  if (effectiveMode === ApprovalMode.DEFAULT) {
    // Explicit argv / set_mode DEFAULT must not be escalated (R3-4).
    if (options?.explicitlyChosen) return ApprovalMode.DEFAULT;
    return ApprovalMode.AUTO;
  }
  return effectiveMode;
}

/**
 * Lenient twin of `parseApprovalModeValue`: it accepts exactly the spellings
 * boot accepts, but returns undefined instead of throwing so unattended
 * dispatch can fail closed on an unknown pin.
 *
 * Delegates rather than copying the normalization table: a second copy drifts
 * the moment boot gains an alias, and the drift is invisible until a fire
 * parks on its first write (R1-12). The throw must not escape — it would
 * abort unattended dispatch entirely.
 */
export function tryParseApprovalModePin(
  value: string,
): ApprovalMode | undefined {
  try {
    return parseApprovalModeValue(value);
  } catch {
    return undefined;
  }
}
