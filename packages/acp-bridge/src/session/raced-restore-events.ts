/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EventBus } from '../eventBus.js';
import { isRecoveredShellNotice } from './recovered-shell-ack.js';

export function entryBus(
  sessionId: string,
  pending: Map<string, EventBus>,
  create: (sessionId: string) => EventBus,
): EventBus {
  const pendingEvents = pending.get(sessionId);
  if (!pendingEvents) return create(sessionId);
  const events = create(sessionId);
  pendingEvents.adoptRetainedEventsInto(events);
  pending.set(sessionId, events);
  return events;
}

export function transferRacedEvents(
  source: EventBus,
  entry: { events: EventBus },
  action: 'load' | 'resume',
  historyReplay: 'stream' | 'response',
): void {
  if (source === entry.events || source.isAdoptedForRestore) return;
  const transferAll = action === 'resume' || historyReplay === 'response';
  for (const event of source.retainedEventsForReseed()) {
    if (transferAll || isRecoveredShellNotice(event)) {
      entry.events.publish(event);
    }
  }
}
