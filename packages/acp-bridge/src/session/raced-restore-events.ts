/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EventBus } from '../eventBus.js';
import { isRecoveredShellNotice } from './recovered-shell-ack.js';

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
