/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  formatSubscriptionQuotaDisplay,
  readSubscriptionQuotaDisplay,
} from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import type { BridgeClientSessionEntry } from './bridgeClient.js';

export const GOAL_QUOTA_ERROR_CODE = 'goal_subscription_quota';

/** A preempted Goal still owes a terminal, but the new turn owns the summary and replay. */
export function publishGoalQuotaError(
  entry: BridgeClientSessionEntry,
  promptId: string,
  rawQuota: unknown,
  retiringGoal: boolean,
): boolean {
  const subscriptionQuota = readSubscriptionQuotaDisplay(rawQuota);
  const message = formatSubscriptionQuotaDisplay(subscriptionQuota);
  if (!subscriptionQuota || !message) return false;

  const error = { message, code: GOAL_QUOTA_ERROR_CODE };
  if (!retiringGoal) {
    entry.turnError = error;
    // Only goal/resume can restart an automatic turn.
    entry.retryAllowed = false;
  }
  const published = entry.events.publish({
    type: 'turn_error',
    promptId,
    data: { sessionId: entry.sessionId, promptId, ...error, subscriptionQuota },
  });
  if (!retiringGoal) entry.turnErrorEvent = published;
  return true;
}
