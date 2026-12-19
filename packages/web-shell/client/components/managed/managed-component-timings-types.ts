/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { components } from './generated/managed-agent-api';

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
  components['schemas']['WebShellSessionComponentTimings']['availability'];

export type ManagedComponentTimingPhase =
  components['schemas']['WebShellComponentTimingPhase'];

export type ManagedComponentTimingGroup =
  components['schemas']['WebShellComponentTimingGroup'];

export type ManagedComponentSlowCall =
  components['schemas']['WebShellComponentTimingSlowCall'];

export type ManagedComponentTurnTrace =
  components['schemas']['WebShellComponentTimingTurn'];

export type ManagedComponentTimingsSnapshot =
  components['schemas']['WebShellSessionComponentTimings'];

export interface ManagedComponentTimingsQueryOptions {
  clientId?: string;
  signal?: AbortSignal;
}

export type ManagedComponentTimingsReader = (
  sessionId: string,
  options?: ManagedComponentTimingsQueryOptions,
) => Promise<ManagedComponentTimingsSnapshot>;
