/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { CliArgs } from '../config/config.js';
import { parseApprovalModeValue } from '../config/config.js';

/**
 * Folds a raw `tools.approvalMode` settings value into the mode
 * unrestricted live sessions must converge on. Parseable values are
 * normalized exactly the way boot accepts them (parseApprovalModeValue
 * trims, lowercases, and maps the legacy `auto_edit`/`autoedit` aliases), so
 * reload convergence agrees with the settings file for every boot-accepted
 * spelling. A MISSING or falsy key folds to DEFAULT — the same default
 * loadCliConfig derives for ACP sessions — so a key deletion reaches live
 * sessions on reload instead of pinning a stale privileged mode until daemon
 * restart. AUTO would auto-approve in-workspace writes with no
 * session/request_permission, which is not the ACP boot default. When the
 * process chose its mode explicitly (`--approval-mode` / `--yolo`), a missing
 * key folds back to that argv mode so a temporary file pin cannot outlive
 * the key (R1-3).
 * A PRESENT but unparseable value returns undefined: boot rejects that file
 * outright (loadCliConfig has no catch around parseApprovalModeValue), so
 * folding it to DEFAULT would silently change the approval gate for every
 * live session; the reload loop keeps sessions on their current modes until
 * the file is corrected. Restricted (safe/bare) sessions ignore the file at
 * boot entirely; the reload loop converges them on DEFAULT separately.
 */
export function foldReloadApprovalMode(
  raw: unknown,
  explicitProcessChoice = false,
  processMode?: ApprovalMode,
): ApprovalMode | undefined {
  if (!raw) {
    // A deleted key means the file has no opinion. When argv chose the
    // process mode, restore that mode so a temporary file pin cannot
    // outlive the key (R1-3). Callers must still keep a per-session
    // recorded choice (spawn/attach, session/set_mode) when argv did
    // not choose the process mode; folding those sessions to DEFAULT
    // parks unattended auto children on the next unrelated reload.
    return explicitProcessChoice ? processMode : ApprovalMode.DEFAULT;
  }
  if (typeof raw === 'string') {
    try {
      return parseApprovalModeValue(raw);
    } catch {
      // Present but unparseable: boot would reject the file (see above).
    }
  }
  return undefined;
}

/**
 * Whether the process selected its approval mode explicitly on the command
 * line. Mirrors loadCliConfig's boot precedence (`--approval-mode` before
 * `--yolo`); the parsed args are authoritative, so camelCase spellings and
 * the `-y` alias are covered without re-scanning raw argv (R1-3, R1-5).
 */
export function hasExplicitProcessApprovalMode(argv: CliArgs): boolean {
  return Boolean(argv.approvalMode) || argv.yolo === true;
}

/** The mode argv selected, matching loadCliConfig's boot precedence. */
export function explicitProcessApprovalMode(
  argv: CliArgs,
): ApprovalMode | undefined {
  if (typeof argv.approvalMode === 'string' && argv.approvalMode.length > 0) {
    try {
      return parseApprovalModeValue(argv.approvalMode);
    } catch {
      return undefined;
    }
  }
  if (argv.yolo === true) return ApprovalMode.YOLO;
  return undefined;
}
