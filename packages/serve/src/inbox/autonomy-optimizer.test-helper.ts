/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  InboxAutonomyCandidate,
  InboxAutonomyOptimizerInput,
  InboxAutonomySample,
} from './autonomy-optimizer.js';

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
export const BASE_TIME = 1_760_000_000_000;
export const WINDOW = {
  startAt: BASE_TIME - 30 * DAY_MS,
  endAt: BASE_TIME,
} as const;

export function verifiedSample(
  index: number,
  overrides: Partial<InboxAutonomySample> = {},
): InboxAutonomySample {
  return {
    id: `sample-${index}`,
    routineId: 'pr-maintenance',
    recordedAt: BASE_TIME - index * HOUR_MS,
    outcome: 'success',
    verification: 'verified',
    verifiedHead: 'sha-current',
    currentHead: 'sha-current',
    feedback: 'agree',
    attempts: 1,
    duplicateDispatches: 0,
    cost: 0.1,
    rolledBack: false,
    ...overrides,
  };
}

export function verifiedSamples(
  count: number,
  overrides: Partial<InboxAutonomySample> = {},
): InboxAutonomySample[] {
  return Array.from({ length: count }, (_, index) =>
    verifiedSample(index + 1, overrides),
  );
}

export function baseInput(
  overrides: Partial<InboxAutonomyOptimizerInput> = {},
): InboxAutonomyOptimizerInput {
  return {
    routineId: 'pr-maintenance',
    currentLevel: 'recommend',
    hardCeiling: 'autonomous',
    sampleWindow: WINDOW,
    samples: verifiedSamples(5),
    now: BASE_TIME,
    ...overrides,
  };
}

export function makeCandidate(
  candidateId: string,
  overrides: Partial<InboxAutonomyCandidate> = {},
): InboxAutonomyCandidate {
  return {
    candidateId,
    routineId: 'pr-maintenance',
    currentLevel: 'recommend',
    hardCeiling: 'autonomous',
    workspaceId: 'ws-main',
    modelPoolId: 'pool-approved',
    permissions: ['pr:comment'],
    samples: verifiedSamples(5, { cost: 0.2 }),
    ...overrides,
  };
}

export const neutralNonSuccess = {
  outcome: 'unknown' as const,
  verification: 'verified' as const,
  feedback: 'unknown' as const,
};
