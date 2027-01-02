/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { TurnBoundaryCompactionEngine } from './compactionEngine.js';
import type { BridgeEvent } from '../eventBus.js';

function makeToolCall(
  id: number,
  toolCallId: string,
  status: string,
  extra: Record<string, unknown> = {},
): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId,
        status,
        ...extra,
      },
    },
  };
}

function makeToolCallUpdate(
  id: number,
  toolCallId: string,
  status: string,
  extra: Record<string, unknown> = {},
): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        ...extra,
      },
    },
  };
}

function makeTurnComplete(id: number): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'turn_complete',
    data: { stopReason: 'end_turn' },
  };
}

describe('TurnBoundaryCompactionEngine subagent session readiness', () => {
  it.each([
    ['both absent', {}, {}, undefined],
    ['existing undefined', { subagentSessionReady: undefined }, {}, undefined],
    ['incoming undefined', {}, { subagentSessionReady: undefined }, undefined],
    [
      'invalid values',
      { subagentSessionReady: 'false' },
      { subagentSessionReady: 123 },
      undefined,
    ],
    [
      'false then undefined',
      { subagentSessionReady: false },
      { subagentSessionReady: undefined },
      false,
    ],
    [
      'true then undefined',
      { subagentSessionReady: true },
      { subagentSessionReady: undefined },
      true,
    ],
    [
      'false then invalid',
      { subagentSessionReady: false },
      { subagentSessionReady: 'false' },
      false,
    ],
    [
      'true then invalid',
      { subagentSessionReady: true },
      { subagentSessionReady: 123 },
      true,
    ],
    [
      'invalid then false',
      { subagentSessionReady: 123 },
      { subagentSessionReady: false },
      false,
    ],
    [
      'true then false',
      { subagentSessionReady: true },
      { subagentSessionReady: false },
      true,
    ],
    [
      'false then true',
      { subagentSessionReady: false },
      { subagentSessionReady: true },
      true,
    ],
  ])(
    'compacts subagent session readiness with %s',
    (_, existing, incoming, expected) => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(
        makeToolCall(1, 'agent-call', 'in_progress', {
          _meta: { toolName: 'agent', ...existing },
        }),
      );
      engine.ingest(
        makeToolCallUpdate(2, 'agent-call', 'in_progress', {
          _meta: incoming,
        }),
      );
      engine.ingest(makeTurnComplete(3));

      const {
        update: { _meta: mergedMeta },
      } = engine.snapshot().compactedTurns[0]!.data as {
        update: { _meta: Record<string, unknown> };
      };
      expect(mergedMeta['toolName']).toBe('agent');
      expect('subagentSessionReady' in mergedMeta).toBe(expected !== undefined);
      expect(Object.hasOwn(mergedMeta, 'subagentSessionReady')).toBe(
        expected !== undefined,
      );
      expect(mergedMeta['subagentSessionReady']).toBe(expected);
    },
  );
});
