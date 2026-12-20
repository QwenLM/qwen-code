/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { createManagedPhaseFrame } from '../../trajectory/managed-phase-meta';
import type {
  TrajectoryEnvironmentStatus,
  TrajectoryTurnPhaseTimings,
} from '../../trajectory/types';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';

export interface PositionedPhaseFrame {
  /**
   * Index in the emitted `events` array after which to insert this frame.
   * `-1` prepends before index 0 for a leading partial turn without an
   * `accepted` block in the current page.
   */
  readonly afterEventIndex: number;
  readonly frames: readonly DaemonEvent[];
}

interface TurnPhaseAccumulator {
  readonly turnId: string;
  acceptedAt?: number;
  agentStartedAt?: number;
  runtimeStartingAt?: number;
  runtimeReadyAt?: number;
  runtimeFailedAt?: number;
  terminalAt?: number;
  acceptedEmittedIndex?: number;
  firstEmittedIndex?: number;
}

function validTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function resolvePhaseTimings(
  acc: TurnPhaseAccumulator,
): TrajectoryTurnPhaseTimings | undefined {
  const wallMs =
    acc.acceptedAt !== undefined &&
    acc.terminalAt !== undefined &&
    acc.terminalAt >= acc.acceptedAt
      ? acc.terminalAt - acc.acceptedAt
      : undefined;
  const dispatchWaitMs =
    acc.acceptedAt !== undefined &&
    acc.agentStartedAt !== undefined &&
    acc.agentStartedAt >= acc.acceptedAt
      ? acc.agentStartedAt - acc.acceptedAt
      : undefined;

  let environmentProvisionMs: number | undefined;
  let environmentStartedAt: number | undefined;
  let environmentStatus: TrajectoryEnvironmentStatus | undefined;
  if (acc.runtimeStartingAt !== undefined) {
    const readyValid =
      acc.runtimeReadyAt !== undefined &&
      acc.runtimeReadyAt >= acc.runtimeStartingAt
        ? acc.runtimeReadyAt
        : undefined;
    const failedValid =
      acc.runtimeFailedAt !== undefined &&
      acc.runtimeFailedAt >= acc.runtimeStartingAt
        ? acc.runtimeFailedAt
        : undefined;
    if (
      readyValid !== undefined &&
      (failedValid === undefined || readyValid >= failedValid)
    ) {
      environmentStartedAt = acc.runtimeStartingAt;
      environmentProvisionMs = readyValid - acc.runtimeStartingAt;
      environmentStatus = 'ready';
    } else if (failedValid !== undefined) {
      environmentStartedAt = acc.runtimeStartingAt;
      environmentProvisionMs = failedValid - acc.runtimeStartingAt;
      environmentStatus = 'failed';
    }
  }

  if (
    wallMs === undefined &&
    dispatchWaitMs === undefined &&
    environmentProvisionMs === undefined
  ) {
    return undefined;
  }

  return {
    ...(wallMs !== undefined ? { wallMs } : {}),
    ...(dispatchWaitMs !== undefined ? { dispatchWaitMs } : {}),
    ...(environmentProvisionMs !== undefined &&
    environmentStartedAt !== undefined &&
    environmentStatus !== undefined
      ? {
          environmentProvisionMs,
          environmentStartedAt,
          environmentStatus,
        }
      : {}),
  };
}

/**
 * Extracts coarse per-turn phase timings from recorded Managed lifecycle
 * events in a single transcript page and anchors each frame to its own turn.
 *
 * Never synthesizes missing timestamps, never emits negative durations on
 * clock skew, and never crosses turnId or page boundaries.
 */
export function planManagedPhaseInsertions(
  sessionId: string,
  transcriptEvents: readonly ManagedAgentSessionEvent[],
  emittedIndexByTranscriptIndex: ReadonlyMap<number, number>,
): PositionedPhaseFrame[] {
  if (transcriptEvents.length === 0) return [];

  const byTurn = new Map<string, TurnPhaseAccumulator>();
  let firstAcceptedEmittedIndex: number | undefined;

  for (let i = 0; i < transcriptEvents.length; i += 1) {
    const ev = transcriptEvents[i]!;
    const turnId = typeof ev.turnId === 'string' ? ev.turnId.trim() : '';
    if (!turnId) continue;

    let acc = byTurn.get(turnId);
    if (!acc) {
      acc = { turnId };
      byTurn.set(turnId, acc);
    }

    const emittedIndex = emittedIndexByTranscriptIndex.get(i);
    if (emittedIndex !== undefined) {
      if (
        acc.firstEmittedIndex === undefined ||
        emittedIndex < acc.firstEmittedIndex
      ) {
        acc.firstEmittedIndex = emittedIndex;
      }
      if (ev.type === 'accepted') {
        if (acc.acceptedEmittedIndex === undefined) {
          acc.acceptedEmittedIndex = emittedIndex;
        }
        if (
          firstAcceptedEmittedIndex === undefined ||
          emittedIndex < firstAcceptedEmittedIndex
        ) {
          firstAcceptedEmittedIndex = emittedIndex;
        }
      }
    }

    const ts = validTimestamp(ev.at);
    if (ts === undefined) continue;

    switch (ev.type) {
      case 'accepted':
        acc.acceptedAt =
          acc.acceptedAt === undefined ? ts : Math.min(acc.acceptedAt, ts);
        break;
      case 'agent_started':
        acc.agentStartedAt =
          acc.agentStartedAt === undefined
            ? ts
            : Math.min(acc.agentStartedAt, ts);
        break;
      case 'runtime_starting':
        acc.runtimeStartingAt =
          acc.runtimeStartingAt === undefined
            ? ts
            : Math.max(acc.runtimeStartingAt, ts);
        break;
      case 'runtime_ready':
        acc.runtimeReadyAt =
          acc.runtimeReadyAt === undefined
            ? ts
            : Math.max(acc.runtimeReadyAt, ts);
        break;
      case 'runtime_failed':
        acc.runtimeFailedAt =
          acc.runtimeFailedAt === undefined
            ? ts
            : Math.max(acc.runtimeFailedAt, ts);
        break;
      case 'completed':
      case 'failed':
      case 'cancelled':
        acc.terminalAt =
          acc.terminalAt === undefined ? ts : Math.max(acc.terminalAt, ts);
        break;
      default:
        break;
    }
  }

  let leadingPartialTurnId: string | undefined;
  let leadingPartialEmittedIndex: number | undefined;
  for (const acc of byTurn.values()) {
    if (
      acc.acceptedEmittedIndex !== undefined ||
      acc.firstEmittedIndex === undefined
    ) {
      continue;
    }
    if (
      firstAcceptedEmittedIndex !== undefined &&
      acc.firstEmittedIndex >= firstAcceptedEmittedIndex
    ) {
      continue;
    }
    if (
      leadingPartialEmittedIndex === undefined ||
      acc.firstEmittedIndex < leadingPartialEmittedIndex
    ) {
      leadingPartialEmittedIndex = acc.firstEmittedIndex;
      leadingPartialTurnId = acc.turnId;
    }
  }

  const insertions: PositionedPhaseFrame[] = [];
  for (const acc of byTurn.values()) {
    if (acc.firstEmittedIndex === undefined) continue;
    let afterEventIndex: number | undefined;
    if (acc.acceptedEmittedIndex !== undefined) {
      afterEventIndex = acc.acceptedEmittedIndex;
    } else if (acc.turnId === leadingPartialTurnId) {
      afterEventIndex = -1;
    }
    if (afterEventIndex === undefined) continue;

    const phaseTimings = resolvePhaseTimings(acc);
    if (!phaseTimings) continue;

    const frame = createManagedPhaseFrame(sessionId, {
      turnId: acc.turnId,
      phaseTimings,
    });
    if (!frame) continue;
    insertions.push({ afterEventIndex, frames: [frame] });
  }

  return insertions;
}
