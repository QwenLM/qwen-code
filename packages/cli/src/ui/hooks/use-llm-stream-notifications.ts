/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import {
  type BackgroundNotificationKind,
  type DroppedNotificationTally,
  decideNotificationAdmission,
  MAX_BACKGROUND_NOTIFICATION_QUEUE,
} from '@qwen-code/qwen-code-core/agents/background-notification-queue.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import {
  backgroundNoticePolicy,
  interimTurnWaitMs,
} from '@qwen-code/qwen-code-core/agents/background-notice-policy.js';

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
  cancelSignal?: AbortSignal;
  onDelivered?: () => void;
  onDeliveryFailed?: () => void;
  displayed?: boolean;
}

export function pruneCancelledCronNotifications(
  queue: QueuedNotification[],
): boolean {
  let removed = false;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i]!.cancelSignal?.aborted) {
      queue.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

export function isProtectedNotification(item: QueuedNotification): boolean {
  return (
    item.kind === 'agent' || item.kind === 'workflow' || item.kind === 'cron'
  );
}

export function restoreNotifications(
  queue: QueuedNotification[],
  batch: QueuedNotification[],
  dropped: DroppedNotificationTally,
): void {
  queue.unshift(...batch);
  while (queue.length > MAX_BACKGROUND_NOTIFICATION_QUEUE) {
    const admission = decideNotificationAdmission(
      queue,
      { ...queue[0]!, interim: false },
      { isProtected: isProtectedNotification },
    );
    const victimIndex =
      admission.action === 'evict' ? admission.index : queue.length - 1;
    const [victim] = queue.splice(victimIndex, 1);
    if (victim) dropped.record(victim);
  }
}

/** How long the notification batch at the front of `queue` still waits. */
export function interimMonitorWaitMs(
  queue: readonly QueuedNotification[],
  lastInterimMonitorTurnAt: number,
): number {
  const leading = queue[0];
  const interim = leading?.monitor?.status === 'running';
  return leading?.sendMessageType === SendMessageType.Notification &&
    backgroundNoticePolicy('tui', { interim }).gated
    ? interimTurnWaitMs(lastInterimMonitorTurnAt)
    : 0;
}

export function prepareShellNotifications(
  pending: QueuedNotification[],
  waiting: string | undefined,
  preemptedShellWaits: Set<string>,
  awaitedShellResult: { current: QueuedNotification | undefined },
  showNotification: (text: string) => void,
): void {
  if (preemptedShellWaits.size) {
    const reserved = awaitedShellResult.current;
    for (const item of reserved ? [reserved, ...pending] : [...pending]) {
      if (
        item.kind === 'shell' &&
        item.taskId &&
        preemptedShellWaits.delete(item.taskId) &&
        item.taskId !== waiting
      ) {
        if (item === reserved) {
          awaitedShellResult.current = undefined;
        } else {
          pending.splice(pending.indexOf(item), 1);
        }
        showNotification(item.displayText);
      }
    }
  }
  // Give the awaited result first claim on the reserved turn, even
  // when a cron prompt or a throttled monitor pulse arrived earlier.
  if (waiting) {
    const index = pending.findIndex(
      (item) => item.kind === 'shell' && item.taskId === waiting,
    );
    if (index > 0) pending.unshift(...pending.splice(index, 1));
  }
}

export function createVideoNotifier(
  addItem: UseHistoryManagerReturn['addItem'],
  admitNotification: (item: QueuedNotification) => void,
) {
  return (taskId: string, message: string) => {
    addItem({ type: 'notification', text: message }, Date.now());
    admitNotification({
      kind: 'video',
      taskId,
      displayText: message,
      modelText: message,
      sendMessageType: SendMessageType.Notification,
      displayed: true,
    });
  };
}
