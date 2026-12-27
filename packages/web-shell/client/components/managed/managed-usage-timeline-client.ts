/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ManagedTurnTimelineAvailability,
  ManagedTurnTimelineSnapshot,
  ManagedTurnTimelineSpan,
  ManagedTurnTimelineTurnSummary,
} from './managed-usage-timeline-types';

export const MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH =
  'Managed turn timeline identity mismatch';

const VALID_AVAILABILITIES = new Set<ManagedTurnTimelineAvailability>([
  'available',
  'partial',
  'not_recorded',
]);

export class ManagedTurnTimelineIdentityError extends Error {
  constructor(message: string = MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH) {
    super(message);
    this.name = 'ManagedTurnTimelineIdentityError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateManagedTurnTimelineSnapshot(
  raw: unknown,
  expectedSessionId: string,
): ManagedTurnTimelineSnapshot {
  if (!expectedSessionId || expectedSessionId.trim().length === 0) {
    throw new ManagedTurnTimelineIdentityError();
  }
  if (!isRecord(raw)) {
    throw new ManagedTurnTimelineIdentityError();
  }
  if (raw['schemaVersion'] !== 1) {
    throw new ManagedTurnTimelineIdentityError();
  }
  if (raw['sessionId'] !== expectedSessionId) {
    throw new ManagedTurnTimelineIdentityError();
  }
  const availability = raw['availability'];
  if (
    typeof availability !== 'string' ||
    !VALID_AVAILABILITIES.has(availability as ManagedTurnTimelineAvailability)
  ) {
    throw new ManagedTurnTimelineIdentityError();
  }
  const coverageReasons = raw['coverageReasons'];
  const truncated = raw['truncated'];
  const spans = raw['spans'];
  const turns = raw['turns'];
  if (
    !Array.isArray(coverageReasons) ||
    !coverageReasons.every((item) => typeof item === 'string') ||
    typeof truncated !== 'boolean' ||
    !Array.isArray(spans) ||
    !Array.isArray(turns)
  ) {
    throw new ManagedTurnTimelineIdentityError();
  }

  return {
    schemaVersion: 1,
    sessionId: expectedSessionId,
    availability: availability as ManagedTurnTimelineAvailability,
    coverageReasons: coverageReasons as readonly string[],
    truncated,
    spans: spans as readonly ManagedTurnTimelineSpan[],
    turns: turns as readonly ManagedTurnTimelineTurnSummary[],
  };
}
