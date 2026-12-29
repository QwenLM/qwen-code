/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractToolPhaseBreakdown,
  normalizeTranscriptTraceId,
} from '@qwen-code/sdk-protocol';
import type {
  DaemonEvent,
  DaemonTranscriptToolPhaseBreakdown,
} from '@qwen-code/sdk/daemon';
import type {
  TrajectoryEnvironmentStatus,
  TrajectoryTurnPhaseTimings,
} from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value === 0
      ? 0
      : value
    : undefined;
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value === 0
      ? 0
      : value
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
  phaseTimings?: TrajectoryTurnPhaseTimings;
  traceId?: string;
  /** True when `environmentProvisionMs` comes from backend turn-timing diagnostics. */
  serverEnvironment?: boolean;
}

export interface ManagedToolPhasePayload {
  callId: string;
  toolName?: string;
  phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
  traceId?: string;
}

/**
 * Returns only non-negative finite measurements, dropping inverted/malformed
 * values. P0 lifecycle frames require the full environment tuple before keeping
 * `environmentProvisionMs`; P1 backend-measured turn timings may supply
 * `environmentProvisionMs` standalone alongside P1 fields or when marked as
 * server-measured.
 */
export function sanitizePhaseTimings(
  raw: TrajectoryTurnPhaseTimings,
  options?: { allowStandaloneEnvironment?: boolean },
): TrajectoryTurnPhaseTimings | undefined {
  const wallMs = nonNegativeFinite(raw.wallMs);
  const dispatchWaitMs = nonNegativeFinite(raw.dispatchWaitMs);
  const claimWaitMs = nonNegativeSafeInteger(raw.claimWaitMs);
  const harnessQueueWaitMs = nonNegativeSafeInteger(raw.harnessQueueWaitMs);
  const harnessExecutionMs = nonNegativeSafeInteger(raw.harnessExecutionMs);
  const dispatchAttempts = nonNegativeSafeInteger(raw.dispatchAttempts);
  const envDuration = nonNegativeFinite(raw.environmentProvisionMs);
  const envStart = positiveFinite(raw.environmentStartedAt);
  const envStatus = environmentStatusOf(raw.environmentStatus);
  const hasFullEnvironment =
    envDuration !== undefined &&
    envStart !== undefined &&
    envStatus !== undefined;
  const hasP1Fields =
    claimWaitMs !== undefined ||
    harnessQueueWaitMs !== undefined ||
    harnessExecutionMs !== undefined ||
    dispatchAttempts !== undefined;
  const keepStandaloneEnvironment =
    !hasFullEnvironment &&
    envDuration !== undefined &&
    (options?.allowStandaloneEnvironment === true || hasP1Fields);

  if (
    wallMs === undefined &&
    dispatchWaitMs === undefined &&
    !hasFullEnvironment &&
    !keepStandaloneEnvironment &&
    !hasP1Fields
  ) {
    return undefined;
  }
  return {
    ...(wallMs !== undefined ? { wallMs } : {}),
    ...(dispatchWaitMs !== undefined ? { dispatchWaitMs } : {}),
    ...(claimWaitMs !== undefined ? { claimWaitMs } : {}),
    ...(harnessQueueWaitMs !== undefined ? { harnessQueueWaitMs } : {}),
    ...(harnessExecutionMs !== undefined ? { harnessExecutionMs } : {}),
    ...(dispatchAttempts !== undefined ? { dispatchAttempts } : {}),
    ...(hasFullEnvironment
      ? {
          environmentProvisionMs: envDuration,
          environmentStartedAt: envStart,
          environmentStatus: envStatus,
        }
      : keepStandaloneEnvironment
        ? { environmentProvisionMs: envDuration }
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
  const serverEnvironment = raw['serverEnvironment'] === true;
  const phaseTimings = sanitizePhaseTimings(
    {
      wallMs: raw['wallMs'] as number | undefined,
      dispatchWaitMs: raw['dispatchWaitMs'] as number | undefined,
      claimWaitMs: raw['claimWaitMs'] as number | undefined,
      harnessQueueWaitMs: raw['harnessQueueWaitMs'] as number | undefined,
      harnessExecutionMs: raw['harnessExecutionMs'] as number | undefined,
      dispatchAttempts: raw['dispatchAttempts'] as number | undefined,
      environmentProvisionMs: raw['environmentProvisionMs'] as
        | number
        | undefined,
      environmentStartedAt: raw['environmentStartedAt'] as number | undefined,
      environmentStatus: raw['environmentStatus'] as
        | TrajectoryEnvironmentStatus
        | undefined,
    },
    { allowStandaloneEnvironment: serverEnvironment },
  );
  const traceId = Object.hasOwn(raw, 'traceId')
    ? normalizeTranscriptTraceId(raw['traceId'])
    : undefined;
  if (!phaseTimings && traceId === undefined) return undefined;
  const turnId =
    typeof raw['turnId'] === 'string' && raw['turnId'].length > 0
      ? raw['turnId']
      : undefined;
  return {
    ...(turnId !== undefined ? { turnId } : {}),
    ...(phaseTimings !== undefined ? { phaseTimings } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
  };
}

/**
 * Encodes Managed turn phase timings and optional traceId into a Web Shell
 * private empty-text `session_update` frame intercepted before
 * `normalizeDaemonEvent`.
 */
export function createManagedPhaseFrame(
  sessionId: string,
  payload: ManagedPhasePayload,
): DaemonEvent | undefined {
  const phaseTimings = payload.phaseTimings
    ? sanitizePhaseTimings(payload.phaseTimings, {
        allowStandaloneEnvironment: payload.serverEnvironment,
      })
    : undefined;
  const traceId =
    payload.traceId !== undefined
      ? normalizeTranscriptTraceId(payload.traceId)
      : undefined;
  if (!phaseTimings && traceId === undefined) return undefined;
  const standaloneServerEnv =
    payload.serverEnvironment === true &&
    phaseTimings?.environmentProvisionMs !== undefined &&
    phaseTimings.environmentStartedAt === undefined;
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
            ...(standaloneServerEnv ? { serverEnvironment: true } : {}),
            ...(phaseTimings ?? {}),
            ...(traceId !== undefined ? { traceId } : {}),
          },
        },
      },
    },
  };
}

export function hasManagedToolPhaseMeta(
  update: Record<string, unknown>,
): boolean {
  const meta = update['_meta'];
  return isRecord(meta) && Object.hasOwn(meta, 'managedToolPhase');
}

export function extractManagedToolPhase(
  update: Record<string, unknown>,
): ManagedToolPhasePayload | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const raw = isRecord(meta?.['managedToolPhase'])
    ? meta['managedToolPhase']
    : undefined;
  if (!raw || raw['v'] !== 1) return undefined;
  const callId =
    typeof raw['callId'] === 'string' && raw['callId'].length > 0
      ? raw['callId']
      : undefined;
  if (!callId) return undefined;
  const phaseBreakdown = Object.hasOwn(raw, 'phaseBreakdown')
    ? extractToolPhaseBreakdown(raw['phaseBreakdown'])
    : undefined;
  const traceId = Object.hasOwn(raw, 'traceId')
    ? normalizeTranscriptTraceId(raw['traceId'])
    : undefined;
  if (phaseBreakdown === undefined && traceId === undefined) return undefined;
  const toolName =
    typeof raw['toolName'] === 'string' && raw['toolName'].length > 0
      ? raw['toolName']
      : undefined;
  return {
    callId,
    ...(toolName !== undefined ? { toolName } : {}),
    ...(phaseBreakdown !== undefined ? { phaseBreakdown } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
  };
}

export function createManagedToolPhaseFrame(
  sessionId: string,
  payload: ManagedToolPhasePayload,
): DaemonEvent | undefined {
  if (!payload.callId) return undefined;
  const phaseBreakdown =
    payload.phaseBreakdown !== undefined
      ? extractToolPhaseBreakdown(payload.phaseBreakdown)
      : undefined;
  const traceId =
    payload.traceId !== undefined
      ? normalizeTranscriptTraceId(payload.traceId)
      : undefined;
  if (phaseBreakdown === undefined && traceId === undefined) return undefined;
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          managedToolPhase: {
            v: 1,
            callId: payload.callId,
            ...(payload.toolName ? { toolName: payload.toolName } : {}),
            ...(phaseBreakdown !== undefined ? { phaseBreakdown } : {}),
            ...(traceId !== undefined ? { traceId } : {}),
          },
        },
      },
    },
  };
}
