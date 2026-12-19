/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import type {
  TrajectoryEnvironmentStatus,
  TrajectoryTurnPhaseTimings,
} from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function environmentStatusOf(
  value: unknown,
): TrajectoryEnvironmentStatus | undefined {
  return value === 'ready' || value === 'failed' ? value : undefined;
}

export interface ManagedPhasePayload {
  turnId?: string;
  phaseTimings: TrajectoryTurnPhaseTimings;
}

/**
 * Returns only non-negative finite measurements, dropping inverted/malformed
 * values and requiring the full environment tuple before keeping any
 * environment field.
 */
export function sanitizePhaseTimings(
  raw: TrajectoryTurnPhaseTimings,
): TrajectoryTurnPhaseTimings | undefined {
  const wallMs = nonNegativeFinite(raw.wallMs);
  const dispatchWaitMs = nonNegativeFinite(raw.dispatchWaitMs);
  const envDuration = nonNegativeFinite(raw.environmentProvisionMs);
  const envStart = positiveFinite(raw.environmentStartedAt);
  const envStatus = environmentStatusOf(raw.environmentStatus);
  const hasEnvironment =
    envDuration !== undefined &&
    envStart !== undefined &&
    envStatus !== undefined;

  if (wallMs === undefined && dispatchWaitMs === undefined && !hasEnvironment) {
    return undefined;
  }
  return {
    ...(wallMs !== undefined ? { wallMs } : {}),
    ...(dispatchWaitMs !== undefined ? { dispatchWaitMs } : {}),
    ...(hasEnvironment
      ? {
          environmentProvisionMs: envDuration,
          environmentStartedAt: envStart,
          environmentStatus: envStatus,
        }
      : {}),
  };
}

export function hasManagedPhaseMeta(update: Record<string, unknown>): boolean {
  const meta = update['_meta'];
  return isRecord(meta) && Object.hasOwn(meta, 'managedPhase');
}

export function extractManagedPhase(
  update: Record<string, unknown>,
): ManagedPhasePayload | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const raw = isRecord(meta?.['managedPhase'])
    ? meta['managedPhase']
    : undefined;
  if (!raw || raw['v'] !== 1) return undefined;
  const phaseTimings = sanitizePhaseTimings({
    wallMs: raw['wallMs'] as number | undefined,
    dispatchWaitMs: raw['dispatchWaitMs'] as number | undefined,
    environmentProvisionMs: raw['environmentProvisionMs'] as number | undefined,
    environmentStartedAt: raw['environmentStartedAt'] as number | undefined,
    environmentStatus: raw['environmentStatus'] as
      | TrajectoryEnvironmentStatus
      | undefined,
  });
  if (!phaseTimings) return undefined;
  const turnId =
    typeof raw['turnId'] === 'string' && raw['turnId'].length > 0
      ? raw['turnId']
      : undefined;
  return {
    ...(turnId !== undefined ? { turnId } : {}),
    phaseTimings,
  };
}

/**
 * Encodes coarse Managed turn phase timings into a Web Shell private
 * empty-text `session_update` frame intercepted before `normalizeDaemonEvent`.
 */
export function createManagedPhaseFrame(
  sessionId: string,
  payload: ManagedPhasePayload,
): DaemonEvent | undefined {
  const phaseTimings = sanitizePhaseTimings(payload.phaseTimings);
  if (!phaseTimings) return undefined;
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          managedPhase: {
            v: 1,
            ...(payload.turnId ? { turnId: payload.turnId } : {}),
            ...phaseTimings,
          },
        },
      },
    },
  };
}
