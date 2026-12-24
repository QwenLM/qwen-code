/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  TurnBoundaryCompactionEngine,
  type JournalGrowthSessionLimit,
} from '../replay/compactionEngine.js';
import { EventBus, type BridgeEvent } from '../eventBus.js';
import { writeStderrLine } from '../internal/stderrLine.js';
import type { JournalGrowthPolicy } from '../replay/journalGrowthPolicy.js';

export interface BuildSessionEventBusOptions {
  sessionId: string;
  eventRingSize: number;
  eventRingMaxBytes: number;
  compactedReplayMaxBytes: number;
  maxJournalEvents: number;
  maxJournalBytes: number;
  journalGrowthPolicy?: JournalGrowthPolicy;
  collectSessionLimits: () => JournalGrowthSessionLimit[];
  isSessionAccounted: () => boolean;
  teeServeDebugLine: (message: string) => void;
  onLastSubscriberRemoved?: (bus: EventBus) => void;
  onPublish?: (event: Omit<BridgeEvent, 'id' | 'v'>, bus: EventBus) => void;
  onClose?: (bus: EventBus) => void;
}

export function buildSessionEventBus(
  opts: BuildSessionEventBusOptions,
): EventBus {
  const { sessionId, journalGrowthPolicy } = opts;
  const bus: EventBus = new EventBus(
    opts.eventRingSize,
    undefined,
    new TurnBoundaryCompactionEngine({
      maxReplayBytes: opts.compactedReplayMaxBytes,
      maxJournalEvents: opts.maxJournalEvents,
      maxJournalBytes: opts.maxJournalBytes,
      onReplayWindowEviction: (eviction) => {
        opts.teeServeDebugLine(
          `replay window evicted ${JSON.stringify(eviction)}`,
        );
      },
      ...(journalGrowthPolicy
        ? {
            onJournalGrowth: (current: {
              maxEvents: number;
              maxBytes: number;
            }) => {
              const allSessionLimits = opts.collectSessionLimits();
              if (!opts.isSessionAccounted()) {
                allSessionLimits.push({
                  limitBytes: current.maxBytes,
                  baselineBytes: opts.maxJournalBytes,
                });
              }
              const grant = journalGrowthPolicy.grant({
                currentMaxEvents: current.maxEvents,
                currentMaxBytes: current.maxBytes,
                allSessionLimits,
              });
              if (grant) {
                opts.teeServeDebugLine(
                  `live journal growth session=${JSON.stringify(sessionId)}: ` +
                    `${current.maxBytes} -> ${grant.maxBytes} bytes, ` +
                    `${current.maxEvents} -> ${grant.maxEvents} entries`,
                );
              }
              return grant;
            },
          }
        : {}),
    }),
    {
      maxRingBytes: opts.eventRingMaxBytes,
      onCompactionError: (err) => {
        writeStderrLine(
          `qwen serve: compaction degraded for session=${JSON.stringify(sessionId)}; replay snapshot may lag behind live events: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      },
      ...(opts.onLastSubscriberRemoved
        ? { onLastSubscriberRemoved: () => opts.onLastSubscriberRemoved!(bus) }
        : {}),
      ...(opts.onPublish
        ? { onPublish: (event) => opts.onPublish!(event, bus) }
        : {}),
      ...(opts.onClose ? { onClose: () => opts.onClose!(bus) } : {}),
    },
  );
  return bus;
}
