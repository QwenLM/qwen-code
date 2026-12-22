/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import type { BackgroundNotificationKind } from '@qwen-code/qwen-code-core/agents/background-notification-queue.js';
/**
 * One entry in the unified notification queue. `kind`, `taskId` and `interim`
 * feed the shared admission rule and name what was lost when overflow discards
 * an entry; `monitor` stays separate because the drain also uses it to prune
 * pulses from monitors that were cancelled while queued.
 */
export interface QueuedNotification {
  displayText: string;
  modelText: string;
  sendMessageType: SendMessageType;
  kind: BackgroundNotificationKind;
  taskId?: string;
  interim?: boolean;
  monitor?: { id: string; status: string };
  todoWorkChainId?: string;
  onDelivered?: () => void;
  onDeliveryFailed?: () => void;
  displayed?: boolean;
}

export function isProtectedNotification(item: QueuedNotification): boolean {
  return (
    item.kind === 'agent' || item.kind === 'workflow' || item.kind === 'cron'
  );
}
