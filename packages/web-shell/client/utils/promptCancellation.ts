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

export type CanonicalPromptCancelReason =
  | 'user'
  | 'permission_timeout'
  | 'question_timeout';

type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function normalizePromptCancelReason(
  reason: unknown,
): CanonicalPromptCancelReason | undefined {
  if (typeof reason !== 'string') return undefined;
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return undefined;
  switch (normalized) {
    case 'user':
    case 'user_cancelled':
    case 'manual':
      return 'user';
    case 'permission_timeout':
    case 'approval_timeout':
      return 'permission_timeout';
    case 'question_timeout':
    case 'user_question_timeout':
    case 'answer_timeout':
      return 'question_timeout';
    default:
      return undefined;
  }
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
