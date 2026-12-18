/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MANAGED_COMPONENT_TIMING_GROUP_IDS = [
  'harness',
  'runtime_worker',
  'session_store',
  'client_files',
  'event_dispatch',
] as const;

export type ManagedComponentTimingGroupId =
  (typeof MANAGED_COMPONENT_TIMING_GROUP_IDS)[number];

export type ManagedComponentTimingsAvailability =
  | 'available'
  | 'not_recorded'
  | 'disabled';

export interface ManagedComponentTimingPhase {
  key: string;
  count: number;
  totalMs: number;
  maxMs: number;
}

export interface ManagedComponentTimingGroup {
  id: ManagedComponentTimingGroupId;
  count: number;
  errorCount: number;
  totalMs: number;
  maxMs: number;
  phases: ManagedComponentTimingPhase[];
}

export interface ManagedComponentSlowCall {
  spanName: string;
  groupId: ManagedComponentTimingGroupId;
  route: string | null;
  startedAt: number;
  durationMs: number;
  outcome: string;
  traceId: string | null;
  turnId: string | null;
  phasesMs: Record<string, number>;
}

export interface ManagedComponentTurnTrace {
  turnId: string;
  status: string;
  createdAt: number;
  completedAt: number | null;
  traceId: string | null;
  traceUrl: string | null;
}

export interface ManagedComponentTimingsSnapshot {
  schemaVersion: 1;
  sessionId: string;
  availability: ManagedComponentTimingsAvailability;
  scope: 'process_memory';
  capturedSince: number | null;
  updatedAt: number | null;
  truncated: boolean;
  groups: ManagedComponentTimingGroup[];
  slowCalls: ManagedComponentSlowCall[];
  recentTurns: ManagedComponentTurnTrace[];
}

export interface ManagedComponentTimingsQueryOptions {
  clientId?: string;
  signal?: AbortSignal;
}

export type ManagedComponentTimingsReader = (
  sessionId: string,
  options?: ManagedComponentTimingsQueryOptions,
) => Promise<ManagedComponentTimingsSnapshot>;
