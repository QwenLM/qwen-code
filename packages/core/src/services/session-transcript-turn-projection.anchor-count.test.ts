/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  parsePersistedTurnHookProjection,
  serializePersistedTurnHookProjection,
  type CompactTurnHookProjection,
} from './session-transcript-turn-projection.js';

const filePath = '/project/.qwen/projects/p/chats/s1.jsonl';

function projection(
  patch: Partial<CompactTurnHookProjection> = {},
): CompactTurnHookProjection {
  return {
    filePath,
    fileIdentity: { dev: 1, ino: 2 },
    snapshotSize: 2048,
    lastUpdated: '2026-12-09T10:00:00.000Z',
    startTime: '2026-12-09T10:00:00.000Z',
    leafUuid: 'a1',
    anchorBaseLeafUuid: 'a0',
    anchorDepth: 1,
    sourceReadComplete: true,
    hasGaps: false,
    hasManagedHeader: false,
    replayLength: 2,
    physicalRecordCount: 2,
    navigationTurns: [
      {
        turnId: 'u1',
        replayPosition: 0,
        kind: 'prompt',
        promptId: 'dp-1',
        historyPromptId: 'dp-1',
        finalAssistantRecordId: 'a1',
        turnSegments: [
          { offset: 0, length: 100, sequence: 0, fragmentIndex: 0 },
        ],
        finalAssistantSegments: [
          { offset: 101, length: 120, sequence: 1, fragmentIndex: 0 },
        ],
      },
    ],
    turnPromptIds: new Set(['dp-1']),
    hookRecordsByPromptId: new Map(),
    telemetryFilter: {
      activeUuids: new Set(['u1', 'a1']),
      anchorUuids: ['a1'],
      deletedTelemetry: {},
    },
    ...patch,
  };
}

describe('persisted turn projection anchor-count invariant', () => {
  it('accepts a matching anchor depth and rejects any disagreement with the telemetry filter anchor list', () => {
    expect(
      parsePersistedTurnHookProjection(
        serializePersistedTurnHookProjection(projection()),
        filePath,
      ),
    ).toBeDefined();

    expect(
      parsePersistedTurnHookProjection(
        serializePersistedTurnHookProjection(projection({ anchorDepth: 2 })),
        filePath,
      ),
    ).toBeUndefined();

    expect(
      parsePersistedTurnHookProjection(
        serializePersistedTurnHookProjection(
          projection({
            telemetryFilter: {
              activeUuids: new Set(['u1', 'a1']),
              anchorUuids: [],
              deletedTelemetry: {},
            },
          }),
        ),
        filePath,
      ),
    ).toBeUndefined();
  });
});
