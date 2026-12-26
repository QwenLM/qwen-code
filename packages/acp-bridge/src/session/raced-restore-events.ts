/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeEvent, EventBus } from '../eventBus.js';

function isRecoveredShellNotice(event: Omit<BridgeEvent, 'id' | 'v'>): boolean {
  const data = event.data as
    | {
        update?: {
          _meta?: {
            source?: unknown;
            backgroundTask?: { displayOnly?: unknown };
          };
        };
      }
    | undefined;
  const meta = data?.update?._meta;
  return (
    meta?.source === 'background_task_completed' &&
    meta.backgroundTask?.displayOnly === true
  );
}

export function transferRacedEvents(
  source: EventBus,
  entry: { events: EventBus },
  action: 'load' | 'resume',
  historyReplay: 'stream' | 'response',
): void {
  const transferAll = action === 'resume' || historyReplay === 'response';
  for (const event of source.retainedEventsForReseed()) {
    if (transferAll || isRecoveredShellNotice(event)) {
      entry.events.publish(event);
    }
  }
}
