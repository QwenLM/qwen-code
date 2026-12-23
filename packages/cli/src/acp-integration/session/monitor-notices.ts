/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  backgroundNoticePolicy,
  interimTurnWaitMs,
} from '@qwen-code/qwen-code-core/agents/background-notice-policy.js';
import type {
  MonitorNotificationMeta,
  MonitorTask,
} from '@qwen-code/qwen-code-core/services/monitorRegistry.js';
import { truncateNotificationLabel } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';
import type { BackgroundNotificationQueueItem } from './Session.js';

type MonitorNotice = BackgroundNotificationQueueItem & {
  continuesTodoStopGuardWorkChain: boolean;
};

const isInterim = (
  item: Pick<BackgroundNotificationQueueItem, 'kind' | 'status'>,
) => item.kind === 'monitor' && item.status === 'running';

/**
 * Queues a monitor notice by the ACP row of the shared notice policy: drops
 * the pulses of a running monitor, and keeps one queued MCP Events notice per
 * subscription, updated in place, since each carries only the latest count.
 */
export function queueMonitorNotice(
  queue: BackgroundNotificationQueueItem[],
  entry: MonitorTask | undefined,
  notice: { displayText: string; modelText: string },
  meta: MonitorNotificationMeta,
  continuesTodoStopGuardWorkChain: () => boolean,
  enqueue: (item: MonitorNotice) => void,
): void {
  const policy = backgroundNoticePolicy('acp', {
    interim: meta.status === 'running',
    source: entry?.source,
  });
  if (!policy.deliver) return;
  const label = entry
    ? truncateNotificationLabel(entry.description)
    : undefined;
  const structured = entry
    ? {
        description: label,
        eventCount: meta.eventCount,
        droppedLines: entry.droppedLines || undefined,
      }
    : undefined;
  const queued = policy.coalesce
    ? queue.find((item) => isInterim(item) && item.taskId === meta.monitorId)
    : undefined;
  if (queued) {
    Object.assign(queued, notice, { structured });
    return;
  }
  enqueue({
    ...notice,
    taskId: meta.monitorId,
    sourceTurnId: meta.sourceTurnId,
    status: meta.status,
    kind: 'monitor',
    continuesTodoStopGuardWorkChain: continuesTodoStopGuardWorkChain(),
    toolUseId: meta.toolUseId,
    label,
    todoWorkChainId: meta.todoWorkChainId,
    structured,
  });
}

/**
 * Holds a turn led by an interim notice until the minimum interval since the
 * last such turn has passed, then asks the queue to drain again.
 */
export class InterimNoticeGate {
  private lastTurnAt = 0;
  private timer?: ReturnType<typeof setTimeout>;

  /** True while `item` must wait; schedules `retry` for when it may run. */
  holds(
    item: Pick<BackgroundNotificationQueueItem, 'kind' | 'status'>,
    retry: () => void,
  ): boolean {
    if (!isInterim(item)) return false;
    const waitMs = interimTurnWaitMs(this.lastTurnAt);
    if (waitMs === 0) return false;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      retry();
    }, waitMs);
    this.timer.unref?.();
    return true;
  }

  /** Records that `item` starts a turn now. */
  started(item: Pick<BackgroundNotificationQueueItem, 'kind' | 'status'>) {
    if (isInterim(item)) this.lastTurnAt = Date.now();
  }
}
