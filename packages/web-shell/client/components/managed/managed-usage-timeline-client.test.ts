/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH,
  ManagedTurnTimelineIdentityError,
  validateManagedTurnTimelineSnapshot,
} from './managed-usage-timeline-client';

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    sessionId: 'sess-1',
    availability: 'available',
    coverageReasons: [],
    truncated: false,
    spans: [
      {
        id: 'model:1',
        kind: 'model',
        category: 'model_call',
        label: 'qwen3-coder-plus',
        turnId: 'turn_1',
        startMs: 1_000,
        endMs: 2_500,
        inferred: false,
      },
    ],
    turns: [
      {
        turnId: 'turn_1',
        status: 'COMPLETED',
        createdAt: 800,
        completedAt: 2_600,
        wallMs: 1_800,
        setupWaitMs: 200,
        approvalWaitMs: 0,
        workMs: 1_500,
      },
    ],
    ...overrides,
  };
}

describe('validateManagedTurnTimelineSnapshot', () => {
  it('accepts a valid schemaVersion 1 payload matching the expected sessionId', () => {
    const validated = validateManagedTurnTimelineSnapshot(
      validPayload(),
      'sess-1',
    );
    expect(validated.schemaVersion).toBe(1);
    expect(validated.sessionId).toBe('sess-1');
    expect(validated.availability).toBe('available');
    expect(validated.spans).toHaveLength(1);
    expect(validated.turns).toHaveLength(1);
  });

  it('rejects mismatched sessionId, unsupported schemaVersion, or malformed fields', () => {
    const invalidCases: unknown[] = [
      null,
      'not-an-object',
      [],
      validPayload({ schemaVersion: 2 }),
      validPayload({ schemaVersion: '1' }),
      validPayload({ sessionId: 'sess-other' }),
      validPayload({ availability: 'unknown' }),
      validPayload({ coverageReasons: [123] }),
      validPayload({ truncated: 'false' }),
      validPayload({ spans: 'bad' }),
      validPayload({ turns: null }),
    ];

    for (const candidate of invalidCases) {
      expect(() =>
        validateManagedTurnTimelineSnapshot(candidate, 'sess-1'),
      ).toThrowError(ManagedTurnTimelineIdentityError);
      expect(() =>
        validateManagedTurnTimelineSnapshot(candidate, 'sess-1'),
      ).toThrowError(MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH);
    }

    expect(() =>
      validateManagedTurnTimelineSnapshot(validPayload(), '   '),
    ).toThrowError(ManagedTurnTimelineIdentityError);
  });
});
