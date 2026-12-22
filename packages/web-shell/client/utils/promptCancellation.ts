/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Normalize prompt cancellation reasons and select localized stopped copy.
 *
 * Contract:
 * - Only attribute cancellation to the user when the explicit reason is `'user'`.
 * - Show specific timeout messages for approval and question timeouts.
 * - Fall back to neutral "Request stopped" copy whenever the origin is absent
 *   or unrecognized — never infer user cancellation from elapsed duration.
 */
import { formatTurnDuration } from './turnDuration';

const CANONICAL_PROMPT_CANCEL_REASONS = [
  'user',
  'permission_timeout',
  'question_timeout',
] as const;

export type CanonicalPromptCancelReason =
  (typeof CANONICAL_PROMPT_CANCEL_REASONS)[number];

type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function normalizePromptCancelReason(
  reason: unknown,
): CanonicalPromptCancelReason | undefined {
  return CANONICAL_PROMPT_CANCEL_REASONS.find((value) => value === reason);
}

export function formatPromptCancelledText(
  reason: unknown,
  elapsedMs: unknown,
  t: Translator,
): string {
  const canonical = normalizePromptCancelReason(reason);
  const hasDuration =
    typeof elapsedMs === 'number' &&
    Number.isFinite(elapsedMs) &&
    elapsedMs >= 0;
  const vars = hasDuration
    ? { duration: formatTurnDuration(elapsedMs, t) }
    : undefined;

  if (canonical === 'user') {
    return hasDuration ? t('turn.stoppedAfter', vars) : t('turn.stopped');
  }
  if (canonical === 'permission_timeout') {
    return hasDuration
      ? t('turn.stoppedPermissionTimeoutAfter', vars)
      : t('turn.stoppedPermissionTimeout');
  }
  if (canonical === 'question_timeout') {
    return hasDuration
      ? t('turn.stoppedQuestionTimeoutAfter', vars)
      : t('turn.stoppedQuestionTimeout');
  }
  return hasDuration
    ? t('turn.stoppedNeutralAfter', vars)
    : t('turn.stoppedNeutral');
}
