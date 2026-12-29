/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared predicates for asks that modes must not approve automatically.
 *
 * Mode semantics live in one place — the session permission manager's mode
 * definitions. These predicates distinguish interaction and managed-policy
 * requirements from PreToolUse approval. A PreToolUse ask survives Auto/Yolo
 * approval, while a PermissionRequest hook may still explicitly answer it;
 * it is intentionally separate from isUnskippable.
 */

import { isManagedAsk, type ToolPermissionResult } from './rule-precedence.js';

/** Shown when a mode that never prompts has to refuse instead. */
export const DONT_ASK_REJECT_MESSAGE =
  'This action needs approval, and the "Don\'t ask" permission mode does not prompt. Switch modes to approve it.';

/**
 * Whether the tool or a managed rule requires a person to answer.
 * The check states this in its attribution; mode changes cannot supply an answer.
 */
export function isUnskippable(
  ask: Extract<ToolPermissionResult, { kind: 'ask' }>,
): boolean {
  return ask.reason.attribution.type === 'interaction' || isManagedAsk(ask);
}

export function isPreToolUseHookAsk(
  ask: Extract<ToolPermissionResult, { kind: 'ask' }>,
): boolean {
  const attribution = ask.reason.attribution;
  return (
    ask.extra?.preToolUseHookAsk === true ||
    (attribution.type === 'hook' && attribution.hookName === 'PreToolUse')
  );
}
