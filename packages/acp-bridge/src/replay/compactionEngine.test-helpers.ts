/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @internal
 *
 * Event factories and descriptor cases shared by the compaction engine
 * suites, so `compactionEngine.test.ts` and its split suites build the same
 * fixtures.
 */

import type { BridgeEvent } from '../eventBus.js';

export function makeTextChunk(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

export function makeThoughtChunk(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

export function makeTurnComplete(id: number): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'turn_complete',
    data: { stopReason: 'end_turn' },
  };
}

export const backgroundTurn = {
  turnId: 'background-a',
  taskId: 'task-a',
  kind: 'shell',
  sourceTurnId: 'source-a',
  startedAt: 1000,
} as const;

// Pairs of descriptors that differ in one field. Each change starts a new
// attribution, so two chunks carrying them stay two events.
export const descriptorChangeCases = [
  {
    name: 'first-chunk-only toolUseId',
    firstTurn: { ...backgroundTurn, toolUseId: 'tool-1' },
    secondTurn: backgroundTurn,
  },
  {
    name: 'same turnId with different taskId',
    firstTurn: backgroundTurn,
    secondTurn: { ...backgroundTurn, taskId: 'task-b' },
  },
  {
    name: 'same turnId with different kind',
    firstTurn: backgroundTurn,
    secondTurn: { ...backgroundTurn, kind: 'agent' },
  },
  {
    name: 'same turnId with different startedAt',
    firstTurn: backgroundTurn,
    secondTurn: { ...backgroundTurn, startedAt: 1001 },
  },
  {
    name: 'first-chunk-only sourceTurnId',
    firstTurn: backgroundTurn,
    secondTurn: {
      turnId: 'background-a',
      taskId: 'task-a',
      kind: 'shell',
      startedAt: 1000,
    },
  },
  {
    name: 'first-chunk-only label',
    firstTurn: { ...backgroundTurn, label: 'Background task' },
    secondTurn: backgroundTurn,
  },
  {
    name: 'different turnId',
    firstTurn: backgroundTurn,
    secondTurn: { ...backgroundTurn, turnId: 'background-b' },
  },
];
