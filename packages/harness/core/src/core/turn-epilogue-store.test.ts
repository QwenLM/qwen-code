/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  getTurnEpilogue,
  recordTurnEpilogue,
  resetTurnEpilogueStoreForTesting,
  type LastTurnEpilogue,
} from './turn-epilogue-store.js';

const configA = { id: 'config-a' } as never;
const configB = { id: 'config-b' } as never;

function makeEpilogue(
  overrides: Partial<LastTurnEpilogue> = {},
): LastTurnEpilogue {
  return {
    promptId: 'prompt-1',
    taskId: 'task-1',
    endedAt: 1_000,
    terminalReason: 'completed',
    businessStateFinal: 'complete',
    deniedToolNames: [],
    ...overrides,
  };
}

afterEach(() => {
  resetTurnEpilogueStoreForTesting();
});

describe('turn epilogue store', () => {
  it('returns undefined before any turn ends', () => {
    expect(getTurnEpilogue(configA, 'session-1')).toBeUndefined();
  });

  it('records and reads the latest epilogue per session', () => {
    recordTurnEpilogue(configA, 'session-1', makeEpilogue());
    expect(getTurnEpilogue(configA, 'session-1')).toEqual(makeEpilogue());

    recordTurnEpilogue(
      configA,
      'session-1',
      makeEpilogue({ promptId: 'prompt-2', taskId: 'task-2' }),
    );
    expect(getTurnEpilogue(configA, 'session-1')).toEqual(
      makeEpilogue({ promptId: 'prompt-2', taskId: 'task-2' }),
    );
  });

  it('keeps the entry after reading', () => {
    recordTurnEpilogue(configA, 'session-1', makeEpilogue());
    expect(getTurnEpilogue(configA, 'session-1')).toBeDefined();
    expect(getTurnEpilogue(configA, 'session-1')).toBeDefined();
  });

  it('isolates sessions within a config', () => {
    recordTurnEpilogue(configA, 'session-1', makeEpilogue());
    expect(getTurnEpilogue(configA, 'session-2')).toBeUndefined();
  });

  it('isolates configs', () => {
    recordTurnEpilogue(configA, 'session-1', makeEpilogue());
    expect(getTurnEpilogue(configB, 'session-1')).toBeUndefined();
  });

  it('evicts the oldest session past the cap', () => {
    for (let i = 0; i < 205; i++) {
      recordTurnEpilogue(
        configA,
        `session-${i}`,
        makeEpilogue({ taskId: `task-${i}` }),
      );
    }
    expect(getTurnEpilogue(configA, 'session-0')).toBeUndefined();
    expect(getTurnEpilogue(configA, 'session-4')).toBeUndefined();
    expect(getTurnEpilogue(configA, 'session-5')?.taskId).toBe('task-5');
    expect(getTurnEpilogue(configA, 'session-204')?.taskId).toBe('task-204');
  });

  it('updating an existing session at capacity evicts no other session', () => {
    for (let i = 0; i < 200; i++) {
      recordTurnEpilogue(
        configA,
        `session-${i}`,
        makeEpilogue({ taskId: `task-${i}` }),
      );
    }
    recordTurnEpilogue(
      configA,
      'session-0',
      makeEpilogue({ taskId: 'task-0-updated' }),
    );
    expect(getTurnEpilogue(configA, 'session-0')?.taskId).toBe(
      'task-0-updated',
    );
    // Every other session survives the update.
    expect(getTurnEpilogue(configA, 'session-199')?.taskId).toBe('task-199');
    for (let i = 1; i < 200; i++) {
      expect(getTurnEpilogue(configA, `session-${i}`)).toBeDefined();
    }
  });

  it('reset clears all state', () => {
    recordTurnEpilogue(configA, 'session-1', makeEpilogue());
    resetTurnEpilogueStoreForTesting();
    expect(getTurnEpilogue(configA, 'session-1')).toBeUndefined();
  });
});
