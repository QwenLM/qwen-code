/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutoModeFallbackConfirmation } from '../tools/tools.js';

export const AUTO_MODE_MESSAGES = {
  external_read:
    'Reads outside the workspace require manual approval in AUTO mode.',
  external_write:
    'Writes outside the workspace require manual approval in AUTO mode.',
  external_directory:
    'Commands outside the workspace require manual approval in AUTO mode.',
  safety_check: 'Rewriting a commit requires manual approval in AUTO mode.',
  classifier_blocked_retry:
    'Auto mode previously blocked this exact action. Review it manually.',
  consecutive_block:
    'Auto mode reached its consecutive denial limit on this action{{detail}}. Review it manually.',
  total_denial:
    'Auto mode reached its session denial limit{{detail}}. Review it manually.',
  consecutive_unavailable:
    'Auto mode could not classify consecutive actions. Review this action manually.',
  classifier_unavailable:
    "Auto Mode couldn't classify this action{{detail}}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.",
  plan_classifier_unavailable:
    "Auto Mode couldn't classify this action{{detail}}. Review it manually.",
} satisfies Record<
  AutoModeFallbackConfirmation['reason'] | 'plan_classifier_unavailable',
  string
>;

export function offersSwitchToDefault(
  fallback?: AutoModeFallbackConfirmation,
): boolean {
  return (
    !fallback?.inPlan &&
    (fallback?.reason === 'classifier_unavailable' ||
      fallback?.reason === 'consecutive_unavailable')
  );
}

/** Keep the recovery reason intact while localizing the Plan-specific prompt. */
export function autoModeMessageKey(
  reason: AutoModeFallbackConfirmation['reason'],
  inPlan?: boolean,
) {
  return inPlan && reason === 'classifier_unavailable'
    ? 'plan_classifier_unavailable'
    : reason;
}

export function formatAutoModeMessage(
  reason: AutoModeFallbackConfirmation['reason'],
  detail?: string,
  inPlan?: boolean,
): string {
  return AUTO_MODE_MESSAGES[autoModeMessageKey(reason, inPlan)].replace(
    '{{detail}}',
    () => (detail ? ` (${detail})` : ''),
  );
}
